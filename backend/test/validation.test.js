const test = require('node:test');
const assert = require('node:assert/strict');
const { validateRequest, validateSchedule, isPublicAddress } = require('../validation');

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

test('a schedule needs a valid crawl and a supported interval', () => {
    const url = 'https://example.com/';
    for (const everyDays of [1, 7, 30]) assert.equal(validateSchedule({ url, everyDays }).value.everyDays, everyDays);
    for (const everyDays of [undefined, 0, 2, 7.5, '7', [7]]) assert.ok(validateSchedule({ url, everyDays }).error, String(everyDays));
    assert.ok(validateSchedule({ url: 'ftp://example.com', everyDays: 7 }).error);
});
