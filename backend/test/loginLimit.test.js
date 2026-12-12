const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { allowAttempt, clearAttempts, MAX_ATTEMPTS, WINDOW_SECONDS } = require('../loginLimit');

const withRedis = { skip: !process.env.REDIS_URL };
const attempts = async (redis, ip, n) => {
    const allowed = [];
    for (let i = 0; i < n; i += 1) allowed.push(await allowAttempt(redis, ip));
    return allowed;
};

test('sign-in attempts are still limited while Redis is down', async () => {
    const down = { status: 'reconnecting' };
    assert.deepEqual(await attempts(down, 'a', MAX_ATTEMPTS + 1), [...Array(MAX_ATTEMPTS).fill(true), false]);
    assert.equal(await allowAttempt(down, 'b'), true);
    await clearAttempts(down, 'a');
    assert.equal(await allowAttempt(down, 'a'), true);
});

test('two API processes share one sign-in limit', withRedis, async () => {
    const IORedis = require('ioredis');
    const [one, two] = [new IORedis(process.env.REDIS_URL), new IORedis(process.env.REDIS_URL)];
    const ip = `test-${randomUUID()}`;
    const key = `sitepulse:login:${ip}`;
    try {
        await Promise.all([one.ping(), two.ping()]);
        assert.ok((await attempts(one, ip, MAX_ATTEMPTS / 2)).every(Boolean));
        assert.ok((await attempts(two, ip, MAX_ATTEMPTS / 2)).every(Boolean));
        assert.equal(await allowAttempt(one, ip), false);
        assert.equal(await allowAttempt(two, ip), false);

        // Refused attempts must not extend the wait.
        await one.expire(key, 60);
        await allowAttempt(one, ip);
        assert.ok(await one.ttl(key) <= 60);

        await clearAttempts(two, ip);
        assert.equal(await allowAttempt(one, ip), true);
        const ttl = await one.ttl(key);
        assert.ok(ttl > 0 && ttl <= WINDOW_SECONDS);
    } finally {
        await one.del(key);
        one.disconnect();
        two.disconnect();
    }
});

test('the API limits sign-in attempts per visitor behind a proxy', {
    skip: !process.env.DATABASE_URL || !process.env.REDIS_URL,
}, async () => {
    process.env.JWT_SECRET ||= 'integration-test-secret-longer-than-32-bytes';
    process.env.TRUST_PROXY = '1';
    const pool = require('../db');
    const { app } = require('../server');
    const { crawlQueue, connection } = require('../queue');
    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/auth`;
    const account = { email: `limit-${randomUUID()}@example.test`, password: 'integration-test-password-123' };
    const post = (path, body, ip) => fetch(`${base}/${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify(body),
    });
    const [visitor, other] = ['203.0.113.7', '203.0.113.8'];
    try {
        await connection.ping();
        await Promise.all([visitor, other].map((ip) => clearAttempts(connection, ip)));
        assert.equal((await post('register', account, visitor)).status, 201);
        const wrong = { ...account, password: 'not-the-password' };
        for (let i = 0; i < MAX_ATTEMPTS - 1; i += 1) assert.equal((await post('login', wrong, visitor)).status, 401);
        // Signing in clears the count.
        assert.equal((await post('login', account, visitor)).status, 200);
        for (let i = 0; i < MAX_ATTEMPTS; i += 1) assert.equal((await post('login', wrong, visitor)).status, 401);
        assert.equal((await post('login', account, visitor)).status, 429);
        assert.equal((await post('login', account, other)).status, 200);
        // A visitor cannot get a new limit by sending a made-up address; the proxy adds the real one last.
        assert.equal((await post('login', account, `198.51.100.1, ${visitor}`)).status, 429);
    } finally {
        await Promise.all([visitor, other].map((ip) => clearAttempts(connection, ip)));
        await pool.query('DELETE FROM users WHERE email=$1', [account.email]);
        await new Promise((resolve) => server.close(resolve));
        await crawlQueue.close();
        connection.disconnect();
        await pool.end();
    }
});
