import unittest

from crawler.parser import get_links


class LinkParserTests(unittest.TestCase):
    def test_resolves_relative_and_absolute_links(self):
        html = '<a href="/about">About</a><a href="https://other.example/page">Other</a>'
        links = get_links(html, 'https://example.com/products/item')
        self.assertEqual(set(links), {'https://example.com/about', 'https://other.example/page'})

    def test_deduplicates_and_ignores_missing_href(self):
        html = '<a href="/docs">One</a><a href="/docs">Two</a><a>No href</a>'
        self.assertEqual(set(get_links(html, 'https://example.com')), {'https://example.com/docs'})

    def test_preserves_query_strings(self):
        links = get_links('<a href="/search?q=sitepulse">Search</a>', 'https://example.com')
        self.assertEqual(set(links), {'https://example.com/search?q=sitepulse'})


if __name__ == '__main__':
    unittest.main()
