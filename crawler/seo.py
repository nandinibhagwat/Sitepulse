"""Technical SEO checks.

Every check returns the same explainable record: what was checked, whether it
passed, why, which URL is affected and how to fix it. Nothing here does I/O.
"""
from urllib.parse import urljoin, urlsplit

from crawler.urls import origin

PASS, WARNING, FAIL = 'pass', 'warning', 'fail'

MAX_TITLE_LENGTH = 60
MAX_DESCRIPTION_LENGTH = 160
SLOW_RESPONSE_MS = 3000
MAX_LISTED_SOURCES = 5

ERROR_MESSAGES = {
    'timeout': 'The request timed out.',
    'too_large': 'The response was larger than the crawler accepts.',
    'blocked': 'The address is not public, so it was not requested.',
    'redirects': 'The page redirects too many times or to an invalid address.',
    'connection': 'The connection failed.',
}


def result(check, status, message, url, recommendation=None):
    return {'check': check, 'status': status, 'message': message, 'url': url,
            'recommendation': None if status == PASS else recommendation}


def _text(tag):
    return ' '.join(tag.get_text().split()) if tag else ''


def _meta_contents(soup, name):
    return [(tag.get('content') or '').strip() for tag in soup.find_all('meta')
            if (tag.get('name') or '').strip().lower() == name]


def _rels(tag):
    rel = tag.get('rel') or []
    return {value.lower() for value in (rel.split() if isinstance(rel, str) else rel)}


def find_title(soup):
    """Title text, ignoring the <title> elements that inline SVGs contain."""
    return _text(next((tag for tag in soup.find_all('title') if tag.find_parent('svg') is None), None))


def find_description(soup):
    return next((content for content in _meta_contents(soup, 'description') if content), '')


def check_http_status(url, status_code, error=None):
    if status_code == 0:
        return result('http_status', FAIL, ERROR_MESSAGES.get(error, 'The page could not be fetched.'), url,
                      'Check that the server is reachable and responds within a few seconds.')
    if status_code >= 500:
        return result('http_status', FAIL, f'The server returned HTTP {status_code}.', url,
                      'Check the server logs for this URL and fix the error.')
    if status_code >= 400:
        return result('http_status', FAIL, f'The page returned HTTP {status_code}.', url,
                      'Restore the page, or redirect it to a relevant live page.')
    return result('http_status', PASS, f'The page returned HTTP {status_code}.', url)


def check_response_time(url, response_time_ms):
    message = f'The page took {response_time_ms} ms to download.'
    if response_time_ms > SLOW_RESPONSE_MS:
        return result('response_time', WARNING, message, url,
                      f'Bring the response under {SLOW_RESPONSE_MS} ms with caching or faster server work.')
    return result('response_time', PASS, message, url)


def check_title(soup, url):
    title = find_title(soup)
    if not title:
        return result('title', FAIL, 'The page title is missing or empty.', url,
                      f'Add a unique, descriptive <title> of up to {MAX_TITLE_LENGTH} characters.')
    if len(title) > MAX_TITLE_LENGTH:
        return result('title', WARNING, f'The title is {len(title)} characters and may be cut off in search results.', url,
                      f'Shorten the title to {MAX_TITLE_LENGTH} characters or fewer.')
    return result('title', PASS, f'The title is {len(title)} characters.', url)


def check_meta_description(soup, url):
    description = find_description(soup)
    if not description:
        return result('meta_description', WARNING, 'The page has no meta description.', url,
                      f'Add a meta description that summarizes the page in up to {MAX_DESCRIPTION_LENGTH} characters.')
    if len(description) > MAX_DESCRIPTION_LENGTH:
        return result('meta_description', WARNING,
                      f'The meta description is {len(description)} characters and may be cut off in search results.', url,
                      f'Shorten the description to {MAX_DESCRIPTION_LENGTH} characters or fewer.')
    return result('meta_description', PASS, f'The meta description is {len(description)} characters.', url)


def check_h1(soup, url):
    headings = soup.find_all('h1')
    # A logo heading is valid when its image carries the text.
    filled = [h for h in headings if _text(h) or any((img.get('alt') or '').strip() for img in h.find_all('img'))]
    if not filled:
        return result('h1', WARNING, 'The H1 heading is empty.' if headings else 'The page has no H1 heading.', url,
                      'Add one H1 that states the main topic of the page.')
    if len(filled) > 1:
        return result('h1', WARNING, f'The page has {len(filled)} H1 headings.', url,
                      'Keep one H1 and change the others to H2 or lower.')
    return result('h1', PASS, 'The page has one H1 heading.', url)


def check_canonical(soup, url):
    hrefs = {(tag.get('href') or '').strip() for tag in soup.find_all('link') if 'canonical' in _rels(tag)}
    advice = 'Add one <link rel="canonical"> with the absolute URL of the preferred version of this page.'
    if not hrefs:
        return result('canonical', WARNING, 'The page has no canonical URL.', url, advice)
    if len(hrefs) > 1:
        return result('canonical', FAIL, f'The page declares {len(hrefs)} different canonical URLs.', url, advice)
    href = hrefs.pop()
    try:
        target = urljoin(url, href) if href else ''
    except ValueError:
        target = ''
    if not origin(target):
        return result('canonical', FAIL, 'The canonical URL is empty or invalid.', url, advice)
    if origin(target)[1] != origin(url)[1]:
        return result('canonical', WARNING, f'The canonical URL points to another host: {target}', url,
                      'Confirm that the other host should be indexed instead of this page.')
    return result('canonical', PASS, f'The canonical URL is {target}', url)


def check_image_alt(soup, url):
    # alt="" is the correct markup for decorative images, so only a missing attribute counts.
    images = soup.find_all('img')
    missing = [img for img in images if not img.has_attr('alt')]
    if missing:
        return result('image_alt', WARNING, f'{len(missing)} of {len(images)} images have no alt attribute.', url,
                      'Describe each meaningful image in its alt attribute; use alt="" for decorative images.')
    message = 'Every image has an alt attribute.' if images else 'The page has no images.'
    return result('image_alt', PASS, message, url)


def check_https(soup, url):
    if urlsplit(url).scheme != 'https':
        return result('https', FAIL, 'The page is served over HTTP.', url,
                      'Serve the site over HTTPS and redirect HTTP requests to it.')
    insecure = []
    for tag in soup.find_all(['script', 'img', 'iframe', 'audio', 'video', 'source', 'link']):
        if tag.name == 'link' and not _rels(tag) & {'stylesheet', 'icon', 'preload', 'modulepreload', 'manifest'}:
            continue
        source = (tag.get('href' if tag.name == 'link' else 'src') or '').strip()
        if source.lower().startswith('http://'):
            insecure.append(source)
    if insecure:
        return result('https', FAIL, f'The page loads {len(insecure)} resource(s) over HTTP, for example {insecure[0][:200]}', url,
                      'Load every script, stylesheet, image and frame over HTTPS.')
    return result('https', PASS, 'The page and its resources use HTTPS.', url)


def _blocks_indexing(directives):
    for directive in directives.lower().split(','):
        name, _, value = directive.strip().partition(':')
        # "googlebot: noindex" scopes a rule to one crawler, while in
        # "max-image-preview: none" the value says nothing about indexing.
        rule = name if not value or name.startswith('max-') else value
        if rule.strip() in {'noindex', 'none'}:
            return True
    return False


def check_robots_directives(soup, url, x_robots_tag=''):
    sources = [('meta robots', content) for name in ('robots', 'googlebot') for content in _meta_contents(soup, name)]
    sources.append(('X-Robots-Tag', x_robots_tag))
    for source, directives in sources:
        if _blocks_indexing(directives):
            return result('robots_directives', WARNING, f'The page asks search engines not to index it ({source}: {directives}).', url,
                          'Remove the noindex directive if this page should appear in search results.')
    return result('robots_directives', PASS, 'The page allows indexing.', url)


def audit_page(url, status_code, response_time_ms, soup=None, x_robots_tag='', error=None):
    """Run all page checks. Content checks need ``soup`` and are skipped without it."""
    checks = [check_http_status(url, status_code, error)]
    if status_code == 200:
        checks.append(check_response_time(url, response_time_ms))
    if soup is not None:
        checks += [
            check_title(soup, url), check_meta_description(soup, url), check_h1(soup, url),
            check_canonical(soup, url), check_image_alt(soup, url), check_https(soup, url),
            check_robots_directives(soup, url, x_robots_tag),
        ]
    return checks


def check_broken_links(statuses, link_sources, site_url):
    """One failure per broken target, naming the pages that link to it.

    ``statuses`` maps a crawled URL to its HTTP status (0 = fetch failure);
    ``link_sources`` maps a crawled URL to the pages where a link to it was found.
    """
    findings = []
    for target, status in statuses.items():
        sources = link_sources.get(target)
        if not sources or 0 < status < 400:
            continue
        listed = ', '.join(sorted(sources)[:MAX_LISTED_SOURCES])
        extra = len(sources) - MAX_LISTED_SOURCES
        more = f' and {extra} more' if extra > 0 else ''
        reason = f'returned HTTP {status}' if status else 'could not be fetched'
        findings.append(result('broken_links', FAIL, f'This link {reason}. Linked from: {listed}{more}', target,
                               'Fix or remove the link, or redirect the missing page.'))
    return findings or [result('broken_links', PASS, 'No crawled internal link is broken.', site_url)]


def check_robots_txt(robots_url, status_code, blocked_count, start_blocked):
    if start_blocked:
        return result('robots_txt', FAIL, 'robots.txt does not let this crawler open the start page.', robots_url,
                      'Allow crawling of the start page if the site should be audited and indexed.')
    if status_code != 200:
        return result('robots_txt', WARNING, 'No robots.txt file is available.', robots_url,
                      'Add a robots.txt file that states the crawl rules and links to the sitemap.')
    note = f' It blocks {blocked_count} discovered URL(s).' if blocked_count else ''
    return result('robots_txt', PASS, f'robots.txt is available.{note}', robots_url)


def check_sitemap(sitemap_url, found):
    if found:
        return result('sitemap', PASS, 'An XML sitemap is available.', sitemap_url)
    return result('sitemap', WARNING, 'No valid XML sitemap was found.', sitemap_url,
                  'Publish a sitemap.xml and reference it from robots.txt.')
