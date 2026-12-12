const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { postJson, publicLookup, bodyFor } = require('../webhook');
const { validateWebhook } = require('../validation');

// Stands in for DNS: every name leads to this computer.
const lookup = (_host, options, callback) => (options.all ? callback(null, [{ address: '127.0.0.1', family: 4 }]) : callback(null, '127.0.0.1', 4));

async function receiver(t, handler) {
    const server = http.createServer(handler).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    return `http://hooks.test:${server.address().port}`;
}

test('a message is accepted only with a 2xx answer, and redirects are not followed', async (t) => {
    const seen = [];
    const base = await receiver(t, async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        seen.push([req.method, req.url, body && JSON.parse(body)]);
        const status = Number(req.url.slice(1));
        res.writeHead(status, status === 302 ? { location: '/200' } : {}).end('answer');
    });
    const host = new URL(base).host;
    assert.equal(await postJson(`${base}/200`, { text: 'Ünïcode ✓' }, { lookup }), null);
    assert.equal(await postJson(`${base}/204`, {}, { lookup }), null);
    assert.equal(await postJson(`${base}/302`, {}, { lookup }), `${host} answered with HTTP 302`);
    assert.equal(await postJson(`${base}/404`, {}, { lookup }), `${host} answered with HTTP 404`);
    assert.deepEqual(seen[0], ['POST', '/200', { text: 'Ünïcode ✓' }]);
    assert.equal(seen.length, 4);
});

test('a slow or endless answer does not hold the worker up', async (t) => {
    const base = await receiver(t, (req, res) => {
        if (req.url === '/silent') return;
        res.writeHead(200);
        const timer = setInterval(() => res.write('x'.repeat(1000)), 1);
        res.on('close', () => clearInterval(timer));
    });
    assert.equal(await postJson(`${base}/endless`, {}, { lookup }), null);
    assert.equal(await postJson(`${base}/silent`, {}, { lookup, timeoutMs: 100 }), `${new URL(base).host} did not answer in time`);
});

test('private addresses are never contacted', async (t) => {
    let requests = 0;
    const base = await receiver(t, (_req, res) => { requests += 1; res.end(); });
    const { port } = new URL(base);
    for (const host of ['127.0.0.1', '[::1]', '[::ffff:127.0.0.1]', '2130706433', 'localhost']) {
        assert.match(await postJson(`http://${host}:${port}/`, {}), /could not be reached$/, host);
    }
    assert.equal(requests, 0);
    const error = await new Promise((resolve) => publicLookup('localhost', {}, resolve));
    assert.equal(error.message, 'The host is not public');
});

test('the reason for a failure does not repeat the secret part of the address', async () => {
    assert.equal(await postJson('http://127.0.0.1:1/services/secret-token', {}), '127.0.0.1:1 could not be reached');
});

test('Slack and Discord get their own formats, without notifying a channel', () => {
    const message = { event: 'new_problems', text: 'https://e.com/?a=1&b=<!channel> @everyone' };
    assert.deepEqual(bodyFor('https://hooks.slack.com/services/a/b/c', message), { text: 'https://e.com/?a=1&amp;b=&lt;!channel&gt; @everyone' });
    assert.deepEqual(bodyFor('https://discord.com/api/webhooks/1/a', message), { content: message.text, allowed_mentions: { parse: [] }, flags: 4 });
    assert.equal(bodyFor('https://hooks.slack.com.example.org/', message), message);
});

test('a webhook address must use https', () => {
    assert.equal(validateWebhook({ url: 'https://hooks.example.com/a' }).value, 'https://hooks.example.com/a');
    for (const url of [undefined, 'hooks.example.com', 'http://hooks.example.com/', 'https://user:pass@hooks.example.com/', 'file:///etc/passwd']) {
        assert.ok(validateWebhook({ url }).error, String(url));
    }
    assert.ok(validateWebhook().error);
});
