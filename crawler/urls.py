"""URL normalization and crawl-scope rules. Pure functions, no I/O."""
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

DEFAULT_PORTS = {'http': 80, 'https': 443}
MAX_URL_LENGTH = 2000
# A path segment repeated more often than this is almost always a
# relative-link loop (/a/b/a/b/a/b/...), not real content.
MAX_SEGMENT_REPEATS = 3

TRACKING_PARAMS = {'gclid', 'fbclid', 'msclkid', 'mc_cid', 'mc_eid'}

IGNORED_EXTENSIONS = (
    '.zip', '.tgz', '.exe', '.asc', '.sigstore', '.json', '.msi', '.tar.gz', '.msix', '.apk', '.dmg', '.bin',
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.chm', '.tar', '.rar', '.7z', '.iso',
    '.jpg', '.jpeg', '.png', '.gif', '.svg', '.ico', '.webp', '.mp4', '.mp3', '.avi', '.wav',
)
# Compared with whole path segments, so /account is skipped but /accounting is not.
IGNORED_SEGMENTS = {'login', 'cart', 'checkout', 'admin', 'account', 'wp-admin', 'register'}


def normalize_url(url):
    """Return the form of ``url`` to request, or None if it is not a usable HTTP(S) URL.

    Lowercases scheme and host, drops default ports, fragments and tracking
    parameters, and gives an empty path a slash.
    """
    try:
        parts = urlsplit(url.strip())
        port = parts.port
    except ValueError:
        return None
    scheme = parts.scheme.lower()
    if scheme not in DEFAULT_PORTS or not parts.hostname or parts.username or parts.password:
        return None
    host = parts.hostname.lower()
    if ':' in host:
        host = f'[{host}]'
    if port and port != DEFAULT_PORTS[scheme]:
        host = f'{host}:{port}'
    query = parts.query
    if query:
        pairs = parse_qsl(query, keep_blank_values=True)
        kept = [(k, v) for k, v in pairs if k.lower() not in TRACKING_PARAMS and not k.lower().startswith('utm_')]
        # Re-encode only when something was removed, so other queries stay byte-identical.
        if len(kept) != len(pairs):
            query = urlencode(kept)
    return urlunsplit((scheme, host, parts.path or '/', query, ''))


def url_key(url):
    """Identity used for de-duplication: /about and /about/ count as one page."""
    normalized = normalize_url(url)
    if normalized is None:
        return None
    parts = urlsplit(normalized)
    return urlunsplit((parts.scheme, parts.netloc, parts.path.rstrip('/') or '/', parts.query, ''))


def origin(url):
    """(scheme, host, port) of a URL, or None when it has no valid HTTP(S) origin."""
    try:
        parts = urlsplit(url)
        scheme = parts.scheme.lower()
        if scheme not in DEFAULT_PORTS or not parts.hostname:
            return None
        return scheme, parts.hostname.lower(), parts.port or DEFAULT_PORTS[scheme]
    except ValueError:
        return None


def is_equivalent_origin(start, final):
    """True when a start-page redirect only upgraded HTTP to HTTPS or toggled ``www.``."""
    a, b = origin(start), origin(final)
    if not a or not b:
        return False
    if a == b:
        return True
    same_host = a[1].removeprefix('www.') == b[1].removeprefix('www.')
    default_ports = a[2] == DEFAULT_PORTS[a[0]] and b[2] == DEFAULT_PORTS[b[0]]
    downgrade = a[0] == 'https' and b[0] == 'http'
    return same_host and default_ports and not downgrade


def is_crawlable(url, site_origin):
    """Whether a link is on the audited site and points at an auditable page."""
    if len(url.encode('utf-8', 'replace')) > MAX_URL_LENGTH or site_origin is None or origin(url) != site_origin:
        return False
    path = urlsplit(url).path.lower()
    if path.endswith(IGNORED_EXTENSIONS):
        return False
    segments = [segment for segment in path.split('/') if segment]
    if any(segment in IGNORED_SEGMENTS for segment in segments):
        return False
    return not any(segments.count(segment) > MAX_SEGMENT_REPEATS for segment in set(segments))
