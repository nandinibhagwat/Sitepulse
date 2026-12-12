import asyncio
import ipaddress
import json
import socket
import sys
import time
import urllib.robotparser
from dataclasses import dataclass
from urllib.parse import urljoin, urlsplit

import aiohttp
from bs4 import BeautifulSoup

from crawler import seo
from crawler.database import DatabaseManager
from crawler.parser import get_links
from crawler.urls import is_crawlable, is_equivalent_origin, normalize_url, origin, url_key

USER_AGENT = 'SitePulseBot/1.0'
WORKER_COUNT = 5
MAX_REDIRECTS = 5
MAX_ATTEMPTS = 3
MAX_CRAWL_DELAY_SECONDS = 5
RETRYABLE_STATUSES = {408, 429, 500, 502, 503, 504}
REDIRECT_STATUSES = {301, 302, 303, 307, 308}
HTML_TYPES = {'', 'text/html', 'application/xhtml+xml'}


class BlockedDestination(OSError):
    """The destination is not a public address."""


class ResponseTooLarge(ValueError):
    """The body is larger than the crawler accepts."""


class RedirectError(ValueError):
    """A redirect chain is too long or leads to an unusable address."""


def is_public_ip(address):
    return ipaddress.ip_address(address.split('%')[0]).is_global


class PublicOnlyResolver(aiohttp.abc.AbstractResolver):
    """Resolve hosts only when every returned address is globally routable."""
    async def resolve(self, host, port=0, family=socket.AF_UNSPEC):
        try:
            literal = ipaddress.ip_address(host.split('%')[0])
            addresses = [str(literal)]
        except ValueError:
            loop = asyncio.get_running_loop()
            records = await loop.getaddrinfo(host, port, family=family, type=socket.SOCK_STREAM)
            addresses = list({record[4][0] for record in records})
        if not addresses or any(not is_public_ip(address) for address in addresses):
            raise BlockedDestination(f"Blocked non-public destination: {host}")
        return [{"hostname": host, "host": address, "port": port, "family": socket.AF_INET6 if ':' in address else socket.AF_INET,
                 "proto": 0, "flags": socket.AI_NUMERICHOST} for address in addresses]

    async def close(self):
        return None


def ensure_public_literal(url):
    """Reject non-public IP literals.

    aiohttp connects to literal addresses without calling the resolver, so a
    redirect to http://169.254.169.254/ would otherwise bypass PublicOnlyResolver.
    """
    host = urlsplit(url).hostname or ''
    try:
        public = is_public_ip(host)
    except ValueError:
        return  # A hostname: PublicOnlyResolver checks it at connect time.
    if not public:
        raise BlockedDestination(f"Blocked non-public destination: {host}")


@dataclass
class FetchResult:
    url: str
    status: int = 0
    body: str | None = None
    response_time_ms: int = 0
    content_type: str = ''
    x_robots_tag: str = ''
    error: str | None = None

    @property
    def is_html(self):
        return self.body is not None and self.content_type in HTML_TYPES


def classify_error(error):
    # aiohttp wraps resolver failures, so look through the cause chain.
    current = error
    while current is not None:
        if isinstance(current, BlockedDestination):
            return 'blocked'
        current = current.__cause__
    if isinstance(error, (asyncio.TimeoutError, TimeoutError)):
        return 'timeout'
    if isinstance(error, ResponseTooLarge):
        return 'too_large'
    if isinstance(error, RedirectError):
        return 'redirects'
    return 'connection'


def detect_analytics(soup):
    found = []
    for script in soup.find_all('script'):
        content = (script.string or '').lower()
        src = (script.get('src') or '').lower()
        if 'gtm-' in content or 'gtm-' in src or 'google-analytics.com' in src or 'googletagmanager.com' in src:
            found.append('Google')
        if 'fbevents.js' in content or 'fbq(' in content:
            found.append('Meta Pixel')
        if "'aw-" in content or '"aw-' in content:
            found.append('Google Ads')
    return ', '.join(dict.fromkeys(found)) or 'None'


class CrawlerEngine:
    def __init__(self, start_url, db_host, db_user, db_password, db_name, max_pages=50, max_depth=3, results_file=None):
        self.start_url = normalize_url(start_url) or start_url
        # Where the start page really lives. Updated when it redirects to HTTPS
        # or to/from www, so links on the final origin count as internal.
        self.site_url = self.start_url
        self.visited = set()
        self.queue = asyncio.Queue()
        self.semaphore = asyncio.Semaphore(WORKER_COUNT)

        self.max_pages = max_pages
        self.max_depth = max_depth
        self.pages_crawled = 0
        # Reserve slots before awaiting network I/O so concurrent workers cannot
        # collectively crawl more pages than max_pages.
        self.pages_started = 0
        self.results_file = results_file
        self.results_lock = asyncio.Lock()
        self.max_response_bytes = 2 * 1024 * 1024
        self.crawl_timeout_seconds = 600
        self.host_delay_seconds = 0.25
        self._last_request_at = 0.0
        self._host_lock = asyncio.Lock()

        # Evidence for the site-level checks, keyed by url_key().
        self.page_statuses = {}
        self.page_urls = {}
        self.link_sources = {}
        self.blocked_by_robots = set()
        self.timed_out = False
        self.rp = urllib.robotparser.RobotFileParser()

        self.db = DatabaseManager(
            host=db_host,
            user=db_user,
            password=db_password,
            db=db_name
        )

    async def _wait_for_turn(self):
        """Space out requests to the audited host, across all workers."""
        async with self._host_lock:
            delay = self.host_delay_seconds - (time.monotonic() - self._last_request_at)
            if delay > 0:
                await asyncio.sleep(delay)
            self._last_request_at = time.monotonic()

    async def _read_body(self, response):
        content_length = response.content_length
        if content_length is not None and content_length > self.max_response_bytes:
            raise ResponseTooLarge(f"Response exceeds {self.max_response_bytes} byte limit")
        chunks = bytearray()
        async for chunk in response.content.iter_chunked(65536):
            chunks.extend(chunk)
            if len(chunks) > self.max_response_bytes:
                raise ResponseTooLarge(f"Response exceeds {self.max_response_bytes} byte limit")
        try:
            text = bytes(chunks).decode(response.charset or 'utf-8', errors='replace')
        except LookupError:  # The server declared a charset Python does not know.
            text = bytes(chunks).decode('utf-8', errors='replace')
        return text.replace('\x00', '')  # PostgreSQL text cannot store NUL characters.

    async def _request(self, session, url):
        """One attempt. Redirects are followed by hand so every hop is checked before it is requested."""
        timeout = aiohttp.ClientTimeout(total=20, connect=8, sock_read=12)
        started = time.perf_counter()
        current = url
        for _ in range(MAX_REDIRECTS + 1):
            ensure_public_literal(current)
            async with session.get(current, headers={'User-Agent': USER_AGENT}, timeout=timeout, allow_redirects=False) as response:
                location = response.headers.get('Location')
                if response.status in REDIRECT_STATUSES and location:
                    try:
                        current = normalize_url(urljoin(current, location))
                    except ValueError:
                        current = None
                    if current is None:
                        raise RedirectError(f"Invalid redirect target: {location}")
                    continue
                body = await self._read_body(response) if response.status == 200 else None
                return FetchResult(
                    url=current, status=response.status, body=body,
                    response_time_ms=int((time.perf_counter() - started) * 1000),
                    content_type=response.headers.get('Content-Type', '').split(';')[0].strip().lower(),
                    x_robots_tag=response.headers.get('X-Robots-Tag', ''),
                )
        raise RedirectError(f"More than {MAX_REDIRECTS} redirects")

    async def fetch(self, session, url):
        """Fetch a URL. Failures come back as a result with status 0, never as an exception."""
        async with self.semaphore:
            try:
                for attempt in range(MAX_ATTEMPTS):
                    await self._wait_for_turn()
                    result = await self._request(session, url)
                    if result.status not in RETRYABLE_STATUSES or attempt == MAX_ATTEMPTS - 1:
                        return result
                    await asyncio.sleep(0.5 * (2 ** attempt))
            except Exception as e:
                print(f"Error fetching {url}: {e!r}")
                return FetchResult(url=url, error=classify_error(e))

    def is_valid_url(self, url: str) -> bool:
        return is_crawlable(url, origin(self.site_url))

    def reserve_page_slot(self) -> bool:
        """Claim a crawl slot synchronously before network work begins."""
        if self.pages_started >= self.max_pages:
            return False
        self.pages_started += 1
        return True

    async def emit(self, record):
        """Write one JSON line for the caller (the API worker reads these from stdout)."""
        line = json.dumps(record, ensure_ascii=False)
        async with self.results_lock:
            if self.results_file == '-':
                print(line, file=sys.__stdout__, flush=True)
            else:
                with open(self.results_file, 'a', encoding='utf-8') as stream:
                    stream.write(line + '\n')

    def _resolve_redirect(self, url, result):
        """Record where a page ended up and decide whether its content is audited here."""
        key, final_key = url_key(url), url_key(result.url)
        self.page_statuses[key] = result.status
        self.page_urls[key] = url
        if origin(result.url) != origin(self.site_url):
            return False  # Left the audited site.
        if final_key == key:
            return True
        if final_key in self.visited:
            return False  # The target is audited under its own URL.
        self.visited.add(final_key)
        self.page_statuses[final_key] = result.status
        self.page_urls[final_key] = result.url
        return True

    async def process_page(self, session, url, depth):
        if not self.rp.can_fetch(USER_AGENT, url):
            print(f"Blocked by robots.txt: {url}")
            self.blocked_by_robots.add(url)
            return
        if not self.reserve_page_slot():
            return
        result = await self.fetch(session, url)
        if depth == 0 and is_equivalent_origin(self.start_url, result.url):
            self.site_url = result.url
        audit_content = self._resolve_redirect(url, result)

        soup = None
        if audit_content and result.is_html:
            try:
                soup = BeautifulSoup(result.body, 'html.parser')
            except Exception as e:
                print(f"Error parsing HTML for {url}: {e!r}")

        page = {
            'url': url, 'status_code': result.status, 'response_time_ms': result.response_time_ms,
            'page_title': (seo.find_title(soup) if soup else '') or 'Missing Title',
            'h1_present': soup is not None and soup.find('h1') is not None,
            'meta_desc': (seo.find_description(soup) if soup else '') or 'Missing',
            'has_analytics': detect_analytics(soup) if soup else 'None',
        }
        if self.results_file:
            checks = seo.audit_page(result.url if soup else url, result.status, result.response_time_ms,
                                    soup, result.x_robots_tag, result.error)
            await self.emit({'type': 'page', **page, 'checks': checks})
        else:
            await self.db.insert_health_data(*page.values())
        self.pages_crawled += 1
        print(f"[{result.status}] {url} ({result.response_time_ms} ms, depth {depth})")

        if soup is None:
            return
        for link in get_links(soup, result.url):
            if not self.is_valid_url(link):
                continue
            key = url_key(link)
            self.link_sources.setdefault(key, set()).add(url)
            if depth < self.max_depth and key not in self.visited:
                self.visited.add(key)
                await self.queue.put((link, depth + 1))

    async def worker(self, session):
        while True:
            url, depth = await self.queue.get()
            try:
                await self.process_page(session, url, depth)
            except Exception as e:
                # One bad page must not stop the worker or leave the queue undrained.
                print(f"Error processing {url}: {e!r}")
            finally:
                self.queue.task_done()

    async def load_robots(self, session):
        """Apply robots.txt. It lives at the root of the host, not under the start path."""
        result = await self.fetch(session, urljoin(self.start_url, '/robots.txt'))
        if result.status == 200:
            self.rp.parse((result.body or '').splitlines())
        elif result.status >= 500:
            # RFC 9309: rules that may exist but cannot be read mean "do not crawl".
            self.rp.parse(['User-agent: *', 'Disallow: /'])
        else:
            self.rp.parse([])
        delay = self.rp.crawl_delay(USER_AGENT)
        if delay:
            self.host_delay_seconds = max(self.host_delay_seconds, min(float(delay), MAX_CRAWL_DELAY_SECONDS))
        return result

    async def find_sitemap(self, session):
        declared = self.rp.site_maps() or []
        sitemap_url = (normalize_url(declared[0]) if declared else None) or urljoin(self.site_url, '/sitemap.xml')
        result = await self.fetch(session, sitemap_url)
        if result.status == 200:
            body = result.body or ''
            found = '<urlset' in body or '<sitemapindex' in body or urlsplit(result.url).path.endswith('.gz')
        else:
            found = result.error == 'too_large'  # Present, just bigger than we download.
        return seo.check_sitemap(sitemap_url, found)

    def site_record(self, robots, sitemap_check):
        """Checks that need the whole crawl, plus what the crawl did not cover."""
        statuses = {self.page_urls[key]: status for key, status in self.page_statuses.items()}
        sources = {self.page_urls[key]: pages for key, pages in self.link_sources.items() if key in self.page_urls}
        checked = sum(key in self.page_statuses for key in self.link_sources)
        return {
            'type': 'site',
            'checks': [
                *seo.check_broken_links(statuses, sources, self.site_url),
                seo.check_robots_txt(robots.url, robots.status, len(self.blocked_by_robots),
                                     self.start_url in self.blocked_by_robots),
                sitemap_check,
            ],
            'coverage': {
                'links_checked': checked,
                'links_unchecked': len(self.link_sources) - checked,
                'blocked_by_robots': len(self.blocked_by_robots),
                'timed_out': self.timed_out,
            },
        }

    async def run(self):
        if not self.results_file:
            await self.db.connect()
            await self.db.init_db()
        workers = []
        try:
            connector = aiohttp.TCPConnector(resolver=PublicOnlyResolver(), use_dns_cache=False)
            async with aiohttp.ClientSession(connector=connector) as session:
                robots = await self.load_robots(session)
                self.visited.add(url_key(self.start_url))
                await self.queue.put((self.start_url, 0))

                workers = [asyncio.create_task(self.worker(session)) for _ in range(WORKER_COUNT)]
                try:
                    await asyncio.wait_for(self.queue.join(), timeout=self.crawl_timeout_seconds)
                except asyncio.TimeoutError:
                    # Keep what was collected; the report says the crawl is partial.
                    self.timed_out = True
                    print(f"Crawl stopped at the {self.crawl_timeout_seconds} second limit.")
                    for worker in workers:
                        worker.cancel()
                    await asyncio.gather(*workers, return_exceptions=True)
                if self.results_file:
                    await self.emit(self.site_record(robots, await self.find_sitemap(session)))
        finally:
            for worker in workers:
                worker.cancel()
            if workers:
                await asyncio.gather(*workers, return_exceptions=True)
            if not self.results_file:
                await self.db.close()
            print(f"\n[+] Crawled {self.pages_crawled} pages.")
