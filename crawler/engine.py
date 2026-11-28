import aiohttp
import asyncio
import time
import socket  # Added for Windows networking stability
from crawler.parser import get_links
from urllib.parse import urlparse
from crawler.database import DatabaseManager
from bs4 import BeautifulSoup
import urllib.robotparser
import json
import ipaddress
import sys
from urllib.parse import urlsplit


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
        if not addresses or any(not ipaddress.ip_address(address.split('%')[0]).is_global for address in addresses):
            raise OSError(f"Blocked non-public destination: {host}")
        return [{"hostname": host, "host": address, "port": port, "family": socket.AF_INET6 if ':' in address else socket.AF_INET,
                 "proto": 0, "flags": socket.AI_NUMERICHOST} for address in addresses]

    async def close(self):
        return None

class CrawlerEngine:
    # Added max_pages and max_depth with safe default values
    def __init__(self, start_url, db_host, db_user, db_password, db_name, max_pages=50, max_depth=3, results_file=None):
        self.start_url = start_url
        self.visited = set()
        self.queue = asyncio.Queue()
        self.semaphore = asyncio.Semaphore(5)
        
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
        
        self.db = DatabaseManager(
            host=db_host,
            user=db_user,
            password=db_password,
            db=db_name
        )

    async def fetch(self, session, url):
        headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36'
        }
        
        # --- TIMEOUT FIX INCORPORATED HERE ---
        timeout = aiohttp.ClientTimeout(total=20, connect=8, sock_read=12)
        
        async with self.semaphore:
            try:
                async with self._host_lock:
                    delay = self.host_delay_seconds - (time.monotonic() - self._last_request_at)
                    if delay > 0:
                        await asyncio.sleep(delay)
                    self._last_request_at = time.monotonic()
                start_time = time.perf_counter()
                for attempt in range(3):
                    async with session.get(url, headers=headers, timeout=timeout, allow_redirects=True, max_redirects=5) as response:
                        if response.status in {408, 429, 500, 502, 503, 504} and attempt < 2:
                            await asyncio.sleep(0.5 * (2 ** attempt))
                            continue
                        content_length = response.content_length
                        if content_length is not None and content_length > self.max_response_bytes:
                            raise ValueError(f"Response exceeds {self.max_response_bytes} byte limit")
                        chunks = bytearray()
                        async for chunk in response.content.iter_chunked(65536):
                            chunks.extend(chunk)
                            if len(chunks) > self.max_response_bytes:
                                raise ValueError(f"Response exceeds {self.max_response_bytes} byte limit")
                        html = bytes(chunks).decode(response.charset or 'utf-8', errors='replace') if response.status == 200 else None
                        return response.status, html, int((time.perf_counter() - start_time) * 1000)
                    
            except Exception as e:
                print(f"Error fetching {url}: {repr(e)}")
                
        return 0, None, 0
        
    def is_valid_url(self, url: str) -> bool:
        ignored_extensions = ('.zip', '.tgz', '.exe', '.asc', '.sigstore', '.json', '.msi', '.tar.gz', '.msix', '.apk', '.dmg', '.bin', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.chm', '.tar', '.rar', '.7z', '.iso', '.jpg', '.jpeg', '.png', '.gif', '.svg', '.ico', '.mp4', '.mp3', '.avi', '.wav')
        
        # --- Filter out non-landing page paths ---
        ignored_paths = ['/login', '/cart', '/checkout', '/admin', '/account', '/wp-admin', '/register']
        
        if url.lower().endswith(ignored_extensions):
            return False
            
        parsed_url = urlparse(url)
        
        # Check if the URL path contains any of the excluded strings
        for path in ignored_paths:
            if path in parsed_url.path.lower():
                return False
        # ----------------------------------------------
                
        target = urlsplit(self.start_url)
        try:
            return parsed_url.scheme == target.scheme and parsed_url.hostname is not None and parsed_url.hostname.lower() == (target.hostname or '').lower() and parsed_url.port == target.port
        except ValueError:
            return False

    def reserve_page_slot(self) -> bool:
        """Claim a crawl slot synchronously before network work begins."""
        if self.pages_started >= self.max_pages:
            return False
        self.pages_started += 1
        return True

    async def worker(self, session, worker_id):
        while True:
            # Wait for a URL from the queue
            current_url, current_depth = await self.queue.get()
            
            # Stop processing if we hit the limit, but mark task as done to drain the queue
            if self.pages_started >= self.max_pages:
                self.queue.task_done()
                continue
            # --- NEW: Respect robots.txt ---
            if not self.rp.can_fetch("*", current_url):
                print(f"[Worker {worker_id}] ⚠️ Blocked by robots.txt: {current_url}")
                self.queue.task_done()
                continue
            if not self.reserve_page_slot():
                self.queue.task_done()
                continue
            print(f"[Worker {worker_id}] Crawling [Depth {current_depth}]: {current_url}")
            
            status, html, response_time_ms = await self.fetch(session, current_url)
            
            # --- SEO & ANALYTICS PARSING LOGIC ---
            page_title = "Missing Title"
            h1_present = False
            meta_desc = "Missing"  
            has_analytics = "None"  # Default is now a string instead of False
            
            if html:
                # EDGE CASE HANDLING: Wrap BeautifulSoup in a try/except in case of malformed HTML crashing the parser
                try:
                    soup = BeautifulSoup(html, 'html.parser')
                    
                    # Extract the Title
                    title_tag = soup.find('title')
                    page_title = title_tag.string.strip() if title_tag and title_tag.string else "Missing Title"
                    
                    # Check for an H1 tag
                    h1_present = True if soup.find('h1') else False

                    # Extract Meta Description
                    meta_tag = soup.find('meta', attrs={'name': 'description'})
                    if meta_tag and meta_tag.get('content'):
                        meta_desc = meta_tag['content'].strip()
                        
                    # --- Upgraded Analytics & Pixel Detection ---
                    script_tags = soup.find_all('script')
                    tracking_types = []
                    
                    for script in script_tags:
                        content = script.string.lower() if script.string else ""
                        src = script.get('src', '').lower()
                        
                        # Google Tag Manager / Analytics
                        if 'gtm-' in content or 'gtm-' in src or 'google-analytics.com' in src:
                            if "Google" not in tracking_types: tracking_types.append("Google")
                            
                        # Meta / Facebook Pixel
                        if 'fbevents.js' in content or 'fbq(' in content:
                            if "Meta Pixel" not in tracking_types: tracking_types.append("Meta Pixel")
                            
                        # Google Ads Conversion Tracking
                        if 'aw-' in content or 'gtag(\'config\', \'aw-' in content:
                            if "Google Ads" not in tracking_types: tracking_types.append("Google Ads")

                    if tracking_types:
                        has_analytics = ", ".join(tracking_types)
                    # --------------------------------------------
                            
                except Exception as e:
                    print(f"[!] Error parsing HTML for {current_url}: {e}")

            # Passed ALL variables to the database manager
            if not self.results_file:
                await self.db.insert_health_data(current_url, status, response_time_ms, page_title, h1_present, meta_desc, has_analytics)
            if self.results_file:
                result = {
                    'url': current_url, 'status_code': status, 'response_time_ms': response_time_ms,
                    'page_title': page_title, 'h1_present': h1_present,
                    'meta_desc': meta_desc, 'has_analytics': has_analytics,
                }
                async with self.results_lock:
                    if self.results_file == '-':
                        print(json.dumps(result, ensure_ascii=False), file=sys.__stdout__, flush=True)
                    else:
                        with open(self.results_file, 'a', encoding='utf-8') as stream:
                            stream.write(json.dumps(result, ensure_ascii=False) + '\n')
            
            # Formatted the print statement to show the analytics status
            print(f"[{status}] Recorded ({response_time_ms}ms) | Tracking: {has_analytics} | H1: {h1_present} | Desc: {meta_desc[:20]}...")
            
            self.pages_crawled += 1
            
            # Only parse and add new links if we haven't hit the max depth
            if html and current_depth < self.max_depth:
                links = get_links(html, current_url)
                for link in links:
                    if link not in self.visited and self.is_valid_url(link):
                        self.visited.add(link)
                        # Add the new link to the queue with incremented depth
                        await self.queue.put((link, current_depth + 1))
            
            # Notify the queue that the item has been fully processed
            self.queue.task_done()

    async def run(self):
        if not self.results_file:
            await self.db.connect()
            await self.db.init_db()
        workers = []
        
        # Initialize the robot parser
        self.rp = urllib.robotparser.RobotFileParser()
        robots_url = f"{self.start_url.rstrip('/')}/robots.txt"
        self.rp.set_url(robots_url)
        
        try:
            connector = aiohttp.TCPConnector(resolver=PublicOnlyResolver(), use_dns_cache=False)
            async with aiohttp.ClientSession(connector=connector) as session:
                
                # --- NEW: Fetch and parse robots.txt asynchronously ---
                print(f"[*] Checking robots.txt policies at {robots_url}...")
                status, html, _ = await self.fetch(session, robots_url)
                if status == 200 and html:
                    self.rp.parse(html.splitlines())
                    print("[+] robots.txt parsed successfully.")
                else:
                    self.rp.parse(["User-agent: *", "Allow: /"]) # Default open policy
                    print("[-] No robots.txt found. Proceeding with open crawl.")
                # --------------------------------------------------------

                # Queue now holds a tuple: (url, current_depth)
                await self.queue.put((self.start_url, 0))
                self.visited.add(self.start_url)
                
                workers = [asyncio.create_task(self.worker(session, i)) for i in range(5)]
                await asyncio.wait_for(self.queue.join(), timeout=self.crawl_timeout_seconds)
                    
        finally:
            for worker in workers:
                worker.cancel()
            if workers:
                await asyncio.gather(*workers, return_exceptions=True)
            if not self.results_file:
                await self.db.close()
            print(f"\n[+] Diagnostic complete! Crawled {self.pages_crawled} pages. Database connection closed.")
