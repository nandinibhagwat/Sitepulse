const test = require('node:test');
const assert = require('node:assert/strict');
const { validateRequest, isPublicAddress } = require('../validation');

test('accepts and normalizes valid HTTP URLs with defaults', () => {
    const result = validateRequest({ url: 'https://Example.com/path' });
    assert.deepEqual(result.value, {
        url: 'https://example.com/path', normalizedHost: 'example.com', maxPages: 50, maxDepth: 3,
    });
});

test('rejects malformed URLs, unsafe schemes, and embedded credentials', () => {
    for (const url of ['not-a-url', 'file:///etc/passwd', 'ftp://example.com', 'https://user:secret@example.com']) {
        assert.ok(validateRequest({ url }).error, `expected rejection for ${url}`);
    }
});

test('enforces page and depth bounds and integer values', () => {
    for (const body of [
        { url: 'https://example.com', maxPages: 0 },
        { url: 'https://example.com', maxPages: 501 },
        { url: 'https://example.com', maxPages: 1.5 },
        { url: 'https://example.com', maxDepth: -1 },
        { url: 'https://example.com', maxDepth: 11 },
    ]) assert.ok(validateRequest(body).error);
});

test('public address filter blocks private, local, link-local, and mapped private IPs', () => {
    for (const address of ['127.0.0.1', '10.0.0.1', '172.20.0.1', '192.168.1.2', '169.254.1.1', '::1', 'fc00::1', '::ffff:127.0.0.1']) {
        assert.equal(isPublicAddress(address), false, address);
    }
    assert.equal(isPublicAddress('93.184.216.34'), true);
});
