"""Whole crawls against a real local HTTP server, reading the JSON Lines the API worker reads."""
import asyncio
import json

import pytest
from aiohttp import web

from crawler import engine as engine_module
from crawler.engine import CrawlerEngine


class LocalResolver(engine_module.PublicOnlyResolver):
    """Send every hostname to the test server."""
    async def resolve(self, host, port=0, family=0):
        return [{'hostname': host, 'host': '127.0.0.1', 'port': port, 'family': 2, 'proto': 0, 'flags': 0}]


def page(*links, title='Page'):
    return f'<title>{title}</title><h1>{title}</h1>' + ''.join(f'<a href="{link}">x</a>' for link in links)


def crawl(tmp_path, monkeypatch, routes, start='/', **options):
    """Serve ``routes`` (path -> html, or an async handler) and return (pages, site, request paths)."""
    monkeypatch.setattr(engine_module, 'PublicOnlyResolver', LocalResolver)
    output = tmp_path / 'out.jsonl'
    requests = []

    async def handler(request):
        requests.append(request.path_qs)
        route = routes.get(request.path)
        if route is None:
            return web.Response(status=404, text='missing')
        if callable(route):
            return await route(request)
        return web.Response(text=route, content_type='text/plain' if request.path.endswith('.txt') else 'text/html')

    async def main():
        app = web.Application()
        app.router.add_get('/{path:.*}', handler)
        runner = web.AppRunner(app, shutdown_timeout=0.1)
        await runner.setup()
        tcp = web.TCPSite(runner, '127.0.0.1', 0)
        await tcp.start()
        port = runner.addresses[0][1]
        timeout = options.pop('timeout', 30)
        crawler = CrawlerEngine(f'http://site.test:{port}{start}', '', '', '', '', results_file=str(output), **options)
        crawler.host_delay_seconds = 0
        crawler.crawl_timeout_seconds = timeout
        try:
            await crawler.run()
        finally:
            await runner.cleanup()
        return f'http://site.test:{port}'

    base = asyncio.run(main())
    records = [json.loads(line) for line in output.read_text(encoding='utf-8').splitlines()]
    pages = {record['url'].removeprefix(base): record for record in records if record['type'] == 'page'}
    assert records[-1]['type'] == 'site'
    return pages, records[-1], requests


def check(record, name):
    return next(entry for entry in record['checks'] if entry['check'] == name)


def test_crawl_reports_broken_links_and_survives_failing_pages(tmp_path, monkeypatch):
    async def drop(request):
        request.transport.close()
        return web.Response()

    pages, site, _ = crawl(tmp_path, monkeypatch, {
        '/': page('/ok', '/gone', '/drops', 'http://[bad', 'mailto:a@b.c'), '/ok': page('/gone'), '/drops': drop,
        '/robots.txt': 'User-agent: *\nAllow: /', '/sitemap.xml': '<urlset></urlset>',
    })
    assert {path: record['status_code'] for path, record in pages.items()} == {'/': 200, '/ok': 200, '/gone': 404, '/drops': 0}
    broken = {entry['url'].rsplit('/', 1)[1]: entry for entry in site['checks'] if entry['check'] == 'broken_links'}
    assert set(broken) == {'gone', 'drops'}
    assert '/ok' in broken['gone']['message']
    assert check(site, 'sitemap')['status'] == check(site, 'robots_txt')['status'] == 'pass'


def test_duplicate_urls_are_fetched_once(tmp_path, monkeypatch):
    _, _, requests = crawl(tmp_path, monkeypatch, {
        '/': page('/about', '/about/', '/about#team', '/about?utm_source=x', '/'), '/about': page('/')})
    assert requests.count('/about') == 1 and requests.count('/') == 1
    assert not any(path.startswith('/about') and path != '/about' for path in requests)


def test_redirect_and_its_target_are_audited_once(tmp_path, monkeypatch):
    async def moved(_request):
        raise web.HTTPFound('/new')

    pages, _, _ = crawl(tmp_path, monkeypatch, {'/': page('/new', '/old'), '/old': moved, '/new': page()})
    assert len(pages['/new']['checks']) > 2
    assert [entry['check'] for entry in pages['/old']['checks']] == ['http_status', 'response_time']


def test_robots_txt_is_read_from_the_host_root_and_respected(tmp_path, monkeypatch):
    pages, site, requests = crawl(tmp_path, monkeypatch, {
        '/docs/': page('/docs/open', '/private/x'), '/docs/open': page(), '/private/x': page(),
        '/robots.txt': 'User-agent: *\nDisallow: /private/'}, start='/docs/')
    assert '/robots.txt' in requests and '/private/x' not in requests
    assert set(pages) == {'/docs/', '/docs/open'}
    assert site['coverage']['blocked_by_robots'] == 1


def test_page_and_depth_limits(tmp_path, monkeypatch):
    routes = {'/': page(*[f'/p{n}' for n in range(20)]), **{f'/p{n}': page(f'/deep{n}') for n in range(20)}}
    pages, site, _ = crawl(tmp_path, monkeypatch, routes, max_pages=6)
    assert len(pages) == 6 and site['coverage']['links_unchecked'] >= 15
    (tmp_path / 'out.jsonl').unlink()
    pages, _, _ = crawl(tmp_path, monkeypatch, routes, max_depth=1)
    assert len(pages) == 21 and not any(path.startswith('/deep') for path in pages)


def test_crawler_handles_timeout(tmp_path, monkeypatch):
    async def hang(_request):
        await asyncio.sleep(30)

    pages, site, _ = crawl(tmp_path, monkeypatch, {'/': page('/slow', '/ok'), '/ok': page(), '/slow': hang}, timeout=1.5)
    assert set(pages) == {'/', '/ok'}
    assert site['coverage']['timed_out'] is True


def test_non_html_pages_get_no_content_checks(tmp_path, monkeypatch):
    async def feed(_request):
        return web.Response(text='<rss/>', content_type='application/rss+xml')

    pages, _, _ = crawl(tmp_path, monkeypatch, {'/': page('/feed'), '/feed': feed})
    assert [entry['check'] for entry in pages['/feed']['checks']] == ['http_status', 'response_time']


@pytest.mark.parametrize('body', ['<title>a\x00b</title>', '<title>Ünïcode ✓</title>'])
def test_unusual_text_is_safe_to_store(tmp_path, monkeypatch, body):
    pages, _, _ = crawl(tmp_path, monkeypatch, {'/': body})
    assert pages['/']['page_title'] in ('ab', 'Ünïcode ✓')
