from urllib.parse import urljoin

from bs4 import BeautifulSoup

from crawler.urls import normalize_url


def get_links(html, base_url: str) -> list:
    """Return the unique HTTP(S) links of a page as normalized absolute URLs, in page order.

    Accepts markup or an already parsed BeautifulSoup document. Links that are
    malformed or use another scheme (mailto:, javascript:) are left out.
    """
    soup = html if isinstance(html, BeautifulSoup) else BeautifulSoup(html, 'html.parser')
    links = {}
    for tag in soup.find_all('a', href=True):
        try:
            url = normalize_url(urljoin(base_url, tag['href'].strip()))
        except ValueError:
            continue
        if url:
            links[url] = None
    return list(links)
