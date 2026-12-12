import pytest
from bs4 import BeautifulSoup

from crawler import seo

URL = 'https://example.com/page'
GOOD = '''<html><head><title>A good title</title><meta name="description" content="A summary.">
<link rel="canonical" href="https://example.com/page"></head>
<body><h1>Topic</h1><img src="/a.png" alt="A chart"><img src="/line.png" alt=""></body></html>'''


def soup(html):
    return BeautifulSoup(html, 'html.parser')


def test_good_page_passes_every_check():
    checks = seo.audit_page(URL, 200, 120, soup(GOOD))
    assert {check['check'] for check in checks} == {
        'http_status', 'response_time', 'title', 'meta_description', 'h1', 'canonical', 'image_alt', 'https', 'robots_directives'}
    assert all(check['status'] == 'pass' and check['recommendation'] is None for check in checks)


def test_every_finding_is_explainable():
    for check in seo.audit_page(URL, 200, 9000, soup('<img src="http://cdn.test/a.png">')):
        assert set(check) == {'check', 'status', 'message', 'url', 'recommendation'}
        assert check['message'] and check['url'] == URL
        assert (check['status'] == 'pass') == (check['recommendation'] is None)


@pytest.mark.parametrize('html, status', [
    ('', 'fail'), ('<title>  </title>', 'fail'), ('<svg><title>Icon</title></svg>', 'fail'),
    (f'<title>{"x" * 61}</title>', 'warning'), (f'<title>{"x" * 60}</title>', 'pass'),
])
def test_missing_title(html, status):
    assert seo.check_title(soup(html), URL)['status'] == status


@pytest.mark.parametrize('html, status', [
    ('', 'warning'), ('<meta name="description" content="">', 'warning'),
    (f'<meta name="description" content="{"x" * 161}">', 'warning'), ('<meta name="Description" content="Fine">', 'pass'),
])
def test_missing_meta_description(html, status):
    assert seo.check_meta_description(soup(html), URL)['status'] == status


@pytest.mark.parametrize('html, status', [
    ('', 'warning'), ('<h1></h1>', 'warning'), ('<h1>A</h1><h1>B</h1>', 'warning'),
    ('<h1>A</h1>', 'pass'), ('<h1><img src="l.png" alt="Acme"></h1>', 'pass'),
])
def test_multiple_h1(html, status):
    assert seo.check_h1(soup(html), URL)['status'] == status


@pytest.mark.parametrize('html, status', [
    ('', 'warning'), ('<link rel="canonical" href="">', 'fail'), ('<link rel="canonical" href="mailto:x@y.z">', 'fail'),
    ('<link rel="canonical" href="http://[bad">', 'fail'), ('<link rel="canonical" href="/a"><link rel="canonical" href="/b">', 'fail'),
    ('<link rel="canonical" href="https://other.test/">', 'warning'), ('<link rel="canonical" href="/page">', 'pass'),
])
def test_canonical(html, status):
    assert seo.check_canonical(soup(html), URL)['status'] == status


def test_image_alt_counts_missing_attributes_only():
    check = seo.check_image_alt(soup('<img src="a"><img src="b" alt=""><img src="c" alt="C">'), URL)
    assert check['status'] == 'warning' and check['message'].startswith('1 of 3')


def test_https_flags_insecure_pages_and_resources_but_not_links():
    assert seo.check_https(soup(''), 'http://example.com/')['status'] == 'fail'
    assert seo.check_https(soup('<script src="http://cdn.test/a.js"></script>'), URL)['status'] == 'fail'
    assert seo.check_https(soup('<a href="http://old.test/">x</a><link rel="canonical" href="http://example.com/">'), URL)['status'] == 'pass'


@pytest.mark.parametrize('html, header, status', [
    ('<meta name="robots" content="noindex, follow">', '', 'warning'), ('<meta name="googlebot" content="none">', '', 'warning'),
    ('', 'googlebot: noindex', 'warning'), ('<meta name="robots" content="max-image-preview:none">', '', 'pass'), ('', '', 'pass'),
])
def test_robots_directives(html, header, status):
    assert seo.check_robots_directives(soup(html), URL, header)['status'] == status


@pytest.mark.parametrize('code, status', [(200, 'pass'), (404, 'fail'), (503, 'fail'), (0, 'fail')])
def test_http_status(code, status):
    checks = seo.audit_page(URL, code, 10, error='timeout' if code == 0 else None)
    assert checks[0]['status'] == status
    # Content checks must not punish a page that has no content to inspect.
    assert {check['check'] for check in checks} <= {'http_status', 'response_time'}


def test_broken_internal_link():
    statuses = {'https://e.com/': 200, 'https://e.com/gone': 404, 'https://e.com/unlinked': 500}
    sources = {'https://e.com/gone': {f'https://e.com/{n}' for n in range(7)}}
    [finding] = seo.check_broken_links(statuses, sources, 'https://e.com/')
    assert finding['url'] == 'https://e.com/gone' and 'HTTP 404' in finding['message'] and 'and 2 more' in finding['message']
    assert seo.check_broken_links({'https://e.com/': 200}, {}, 'https://e.com/')[0]['status'] == 'pass'
