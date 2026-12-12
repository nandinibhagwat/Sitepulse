import asyncio
import socket
import unittest
from unittest.mock import patch

import aiohttp

from crawler.engine import CrawlerEngine, PublicOnlyResolver


class FakeContent:
    def __init__(self, chunks):
        self.chunks = chunks

    async def iter_chunked(self, _size):
        for chunk in self.chunks:
            yield chunk


class FakeResponse:
    def __init__(self, status=200, chunks=(b'<html/>',), content_length=None, headers=None):
        self.status = status
        self.content = FakeContent(chunks)
        self.content_length = content_length
        self.charset = 'utf-8'
        self.headers = headers or {}

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return False


class FakeSession:
    def __init__(self, responses):
        self.responses = iter(responses)
        self.calls = []

    def get(self, url, **kwargs):
        self.calls.append((url, kwargs))
        response = next(self.responses)
        if isinstance(response, Exception):
            raise response
        return response


def make_engine():
    engine = CrawlerEngine('https://example.com', 'localhost', 'user', 'password', 'db')
    engine.host_delay_seconds = 0
    return engine


class PublicResolverTests(unittest.IsolatedAsyncioTestCase):
    async def test_rejects_loopback_and_private_ip_literals(self):
        resolver = PublicOnlyResolver()
        for host in ('127.0.0.1', '10.2.3.4', '169.254.1.1', '::1', 'fd00::1'):
            with self.subTest(host=host), self.assertRaises(OSError):
                await resolver.resolve(host, 80)

    async def test_rejects_hostname_with_any_private_dns_answer(self):
        resolver = PublicOnlyResolver()
        fake_records = [
            (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('93.184.216.34', 0)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('127.0.0.1', 0)),
        ]
        with patch('asyncio.BaseEventLoop.getaddrinfo', return_value=fake_records):
            with self.assertRaises(OSError):
                await resolver.resolve('mixed.example', 443)

    async def test_accepts_public_dns_address(self):
        resolver = PublicOnlyResolver()
        fake_records = [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('93.184.216.34', 0))]
        with patch('asyncio.BaseEventLoop.getaddrinfo', return_value=fake_records):
            result = await resolver.resolve('public.example', 443)
        self.assertEqual(result[0]['host'], '93.184.216.34')


class CrawlerSafetyTests(unittest.IsolatedAsyncioTestCase):
    async def test_concurrent_workers_cannot_reserve_more_than_page_limit(self):
        engine = make_engine()
        engine.max_pages = 7

        async def reserve_after_scheduling():
            await asyncio.sleep(0)
            return engine.reserve_page_slot()

        reservations = await asyncio.gather(*(reserve_after_scheduling() for _ in range(50)))
        self.assertEqual(sum(reservations), 7)
        self.assertEqual(engine.pages_started, 7)

    async def test_stays_on_same_host_and_port_and_only_http(self):
        engine = make_engine()
        self.assertTrue(engine.is_valid_url('https://example.com/path'))
        self.assertFalse(engine.is_valid_url('http://example.com/path'))
        self.assertFalse(engine.is_valid_url('https://example.com:444/path'))
        self.assertFalse(engine.is_valid_url('https://other.example/path'))
        self.assertFalse(engine.is_valid_url('file:///etc/passwd'))
        self.assertFalse(engine.is_valid_url('https://example.com/admin'))

    async def test_rejects_declared_oversized_response(self):
        engine = make_engine()
        engine.max_response_bytes = 4
        session = FakeSession([FakeResponse(content_length=5)])
        result = await engine.fetch(session, 'https://example.com')
        self.assertEqual((result.status, result.body, result.error), (0, None, 'too_large'))

    async def test_rejects_streamed_oversized_response(self):
        engine = make_engine()
        engine.max_response_bytes = 4
        session = FakeSession([FakeResponse(chunks=(b'123', b'456'))])
        result = await engine.fetch(session, 'https://example.com')
        self.assertEqual((result.status, result.body, result.error), (0, None, 'too_large'))

    async def test_redirect_limit_is_explicit(self):
        engine = make_engine()
        session = FakeSession([FakeResponse(302, headers={'Location': '/next'}) for _ in range(20)])
        result = await engine.fetch(session, 'https://example.com')
        self.assertEqual((result.status, result.error), (0, 'redirects'))
        self.assertEqual(len(session.calls), 6)

    async def test_redirect_to_private_ip_literal_is_never_requested(self):
        # aiohttp does not call the resolver for IP literals, so the engine must check them.
        for target in ('http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1:6379/', 'http://[::1]/'):
            with self.subTest(target=target):
                session = FakeSession([FakeResponse(302, headers={'Location': target}), FakeResponse()])
                result = await make_engine().fetch(session, 'https://example.com')
                self.assertEqual((result.status, result.error), (0, 'blocked'))
                self.assertEqual([url for url, _ in session.calls], ['https://example.com'])

    async def test_redirect_to_unusable_scheme_is_rejected(self):
        session = FakeSession([FakeResponse(302, headers={'Location': 'file:///etc/passwd'})])
        result = await make_engine().fetch(session, 'https://example.com')
        self.assertEqual((result.status, result.error), (0, 'redirects'))

    async def test_timeout_and_connection_errors_become_results(self):
        for error, expected in ((asyncio.TimeoutError(), 'timeout'), (aiohttp.ClientConnectionError(), 'connection')):
            with self.subTest(expected=expected):
                result = await make_engine().fetch(FakeSession([error]), 'https://example.com')
                self.assertEqual((result.status, result.error), (0, expected))

    async def test_retries_transient_server_errors_at_most_twice(self):
        engine = make_engine()
        session = FakeSession([FakeResponse(503), FakeResponse(503), FakeResponse(200)])
        with patch('asyncio.sleep', return_value=None):
            result = await engine.fetch(session, 'https://example.com')
        self.assertEqual((result.status, result.body), (200, '<html/>'))
        self.assertEqual(len(session.calls), 3)

    async def test_retryable_status_has_three_attempts_maximum(self):
        engine = make_engine()
        session = FakeSession([FakeResponse(503), FakeResponse(503), FakeResponse(503)])
        with patch('asyncio.sleep', return_value=None):
            result = await engine.fetch(session, 'https://example.com')
        self.assertEqual((result.status, result.body), (503, None))
        self.assertEqual(len(session.calls), 3)

    async def test_fetch_timeout_is_bounded(self):
        engine = make_engine()
        session = FakeSession([FakeResponse()])
        await engine.fetch(session, 'https://example.com')
        timeout = session.calls[0][1]['timeout']
        self.assertEqual(timeout.total, 20)
        self.assertEqual(timeout.connect, 8)
        self.assertEqual(timeout.sock_read, 12)


if __name__ == '__main__':
    unittest.main()
