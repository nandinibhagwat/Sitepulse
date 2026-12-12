import pytest

from crawler.urls import is_crawlable, is_equivalent_origin, normalize_url, origin, url_key

SITE = origin('https://example.com')


@pytest.mark.parametrize('raw, expected', [
    ('HTTPS://Example.COM', 'https://example.com/'),
    ('https://example.com:443/a', 'https://example.com/a'),
    ('http://example.com:8080/a', 'http://example.com:8080/a'),
    ('https://example.com/a#section', 'https://example.com/a'),
    ('https://example.com/a?utm_source=x&id=2&gclid=y', 'https://example.com/a?id=2'),
    ('https://example.com/Case/Matters', 'https://example.com/Case/Matters'),
    ('https://example.com/s?q=a%20b&r=', 'https://example.com/s?q=a%20b&r='),
])
def test_normalize_url(raw, expected):
    assert normalize_url(raw) == expected


@pytest.mark.parametrize('raw', ['mailto:a@b.c', 'javascript:void(0)', 'http://[bad', 'https://example.com:99999/', '/relative', 'https://u:p@example.com/'])
def test_unusable_urls_are_rejected(raw):
    assert normalize_url(raw) is None


def test_duplicate_urls():
    variants = ['https://example.com/about', 'https://example.com/about/', 'https://EXAMPLE.com:443/about#team', 'https://example.com/about?utm_medium=mail']
    assert len({url_key(url) for url in variants}) == 1
    assert url_key('https://example.com/a?page=1') != url_key('https://example.com/a?page=2')


@pytest.mark.parametrize('path, expected', [
    ('/accounting', True), ('/account', False), ('/blog/login-tips', True), ('/user/login', False),
    ('/file.PDF', False), ('/a/b/a/b/a/b', True), ('/a/b/a/b/a/b/a/b', False), ('/' + 'x' * 3000, False),
])
def test_crawl_scope(path, expected):
    assert is_crawlable('https://example.com' + path, SITE) is expected


@pytest.mark.parametrize('start, final, expected', [
    ('http://example.com/', 'https://example.com/', True),
    ('https://example.com/', 'https://www.example.com/home', True),
    ('https://example.com/', 'http://example.com/', False),
    ('https://example.com/', 'https://evil.test/', False),
    ('http://example.com:8080/', 'https://example.com/', False),
])
def test_equivalent_origin(start, final, expected):
    assert is_equivalent_origin(start, final) is expected
