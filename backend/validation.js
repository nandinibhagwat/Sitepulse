const net = require('net');

function validateRequest(body = {}) {
    let parsed;
    try { parsed = new URL(body.url); } catch { return { error: 'url must be a valid absolute URL' }; }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return { error: 'url must use http or https and cannot contain credentials' };
    const maxPages = body.maxPages === undefined ? 50 : Number(body.maxPages);
    const maxDepth = body.maxDepth === undefined ? 3 : Number(body.maxDepth);
    if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 500) return { error: 'maxPages must be an integer from 1 to 500' };
    if (!Number.isInteger(maxDepth) || maxDepth < 0 || maxDepth > 10) return { error: 'maxDepth must be an integer from 0 to 10' };
    return { value: { url: parsed.toString(), normalizedHost: parsed.host.toLowerCase(), maxPages, maxDepth } };
}

function validateSchedule(body = {}) {
    const request = validateRequest(body);
    if (request.error) return request;
    if (![1, 7, 30].includes(body.everyDays)) return { error: 'everyDays must be 1, 7 or 30' };
    return { value: { ...request.value, everyDays: body.everyDays } };
}

function validateWebhook(body = {}) {
    let parsed;
    try { parsed = new URL(body.url); } catch { return { error: 'url must be a valid absolute URL' }; }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return { error: 'url must use https and cannot contain credentials' };
    return { value: parsed.toString() };
}

function isPublicAddress(address) {
    if (net.isIP(address) === 4) {
        const [a, b] = address.split('.').map(Number);
        return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)));
    }
    const ip = address.toLowerCase();
    return net.isIP(address) === 6 && ip !== '::' && ip !== '::1' && !ip.startsWith('fc') && !ip.startsWith('fd') && !ip.startsWith('fe80:') && !ip.startsWith('ff') && !(ip.startsWith('::ffff:') && !isPublicAddress(ip.slice(7)));
}

module.exports = { validateRequest, validateSchedule, validateWebhook, isPublicAddress };
