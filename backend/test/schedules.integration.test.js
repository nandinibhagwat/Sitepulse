const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

const DAY = 24 * 60 * 60 * 1000;

test('scheduled scans', { skip: !process.env.DATABASE_URL || !process.env.REDIS_URL }, async (t) => {
    process.env.JWT_SECRET ||= 'integration-test-secret-longer-than-32-bytes';
    const pool = require('../db');
    const { app } = require('../server');
    const { crawlQueue, connection } = require('../queue');
    const { runDueSchedules } = require('../schedules');
    const { purgeExpiredCrawls } = require('../worker');
    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const userIds = [];

    const call = async (token, method, path, body) => {
        const response = await fetch(base + path, {
            method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body && JSON.stringify(body),
        });
        const text = await response.text();
        return { status: response.status, ...(text.startsWith('{') ? JSON.parse(text) : {}) };
    };
    const signUp = async () => {
        const { data } = await call('', 'POST', '/auth/register', { email: `schedule-${randomUUID()}@example.test`, password: 'integration-test-password-123' });
        userIds.push(data.user.id);
        return { id: data.user.id, token: data.token };
    };
    // A public IP address, so the test needs no DNS. Nothing is requested from it: no worker is running.
    const weekly = (path = '') => ({ url: `https://93.184.216.34/${path}`, maxPages: 5, maxDepth: 1, everyDays: 7 });
    const crawlsOf = async (userId) => (await pool.query('SELECT * FROM crawls WHERE user_id=$1 ORDER BY created_at', [userId])).rows;
    const finishCrawls = async (userId) => {
        await pool.query("UPDATE crawls SET status='running' WHERE user_id=$1 AND status='queued'", [userId]);
        await pool.query("UPDATE crawls SET status='completed' WHERE user_id=$1 AND status='running'", [userId]);
    };
    // Holds the schedule's row until every task is about to change it, so that they really overlap.
    const atTheSameMoment = async (id, tasks) => {
        const holder = await pool.connect();
        try {
            await holder.query('BEGIN');
            await holder.query('SELECT 1 FROM schedules WHERE id=$1 FOR UPDATE', [id]);
            const finished = Promise.all(tasks.map((task) => task()));
            const waiting = async () => (await pool.query(`SELECT count(*)::int AS count FROM pg_stat_activity
                WHERE wait_event_type='Lock' AND query LIKE 'WITH due AS%'`)).rows[0].count;
            const deadline = Date.now() + 5000;
            while (await waiting() < tasks.length) {
                assert.ok(Date.now() < deadline, 'the tasks did not overlap');
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            await holder.query('COMMIT');
            await finished;
        } finally { holder.release(true); }
    };
    const makeDue = (id, ago) => pool.query('UPDATE schedules SET next_run_at = now() - $2::interval WHERE id=$1', [id, ago]);

    try {
        await t.test('the first scan starts at once and the next one is an interval later', async () => {
            const user = await signUp();
            const { status, data } = await call(user.token, 'POST', '/schedules', weekly());
            assert.equal(status, 201);
            assert.equal(data.crawl.status, 'queued');
            assert.equal((await crawlQueue.getJob(data.crawl.id)).data.url, weekly().url);
            const wait = new Date(data.schedule.next_run_at) - Date.now();
            assert.ok(wait > 6.9 * DAY && wait <= 7 * DAY, `next scan in ${wait / DAY} days`);
            await runDueSchedules();
            assert.equal((await crawlsOf(user.id)).length, 1);
        });

        await t.test('requests are validated and belong to one account', async () => {
            const [user, other] = [await signUp(), await signUp()];
            assert.equal((await call('', 'GET', '/schedules')).status, 401);
            assert.equal((await call(user.token, 'POST', '/schedules', { ...weekly(), everyDays: 2 })).status, 400);
            assert.equal((await call(user.token, 'POST', '/schedules', { ...weekly(), url: 'http://127.0.0.1/' })).error.code, 'UNSAFE_DESTINATION');
            const { data: { schedule } } = await call(user.token, 'POST', '/schedules', weekly());
            assert.equal((await call(user.token, 'POST', '/schedules', weekly())).error.code, 'SCHEDULE_EXISTS');

            assert.deepEqual((await call(other.token, 'GET', '/schedules')).data, []);
            assert.equal((await call(other.token, 'DELETE', `/schedules/${schedule.id}`)).status, 404);
            assert.equal((await call(user.token, 'DELETE', '/schedules/not-an-id')).status, 400);
            assert.equal((await call(user.token, 'GET', '/schedules')).data.length, 1);

            assert.equal((await call(user.token, 'DELETE', `/schedules/${schedule.id}`)).status, 204);
            assert.deepEqual((await call(user.token, 'GET', '/schedules')).data, []);
            assert.equal((await crawlsOf(user.id)).length, 1, 'past scans are kept');
        });

        await t.test('account limits apply', async () => {
            const user = await signUp();
            await pool.query('UPDATE users SET max_schedules=1,max_pages_per_crawl=5 WHERE id=$1', [user.id]);
            assert.equal((await call(user.token, 'POST', '/schedules', { ...weekly(), maxPages: 6 })).error.code, 'PLAN_LIMIT');
            assert.equal((await call(user.token, 'POST', '/schedules', weekly())).status, 201);
            assert.equal((await call(user.token, 'POST', '/schedules', weekly('second'))).error.code, 'SCHEDULE_LIMIT');
        });

        await t.test('several workers start a due scan once and skip missed runs', async () => {
            const user = await signUp();
            const { data: { schedule } } = await call(user.token, 'POST', '/schedules', weekly());
            await finishCrawls(user.id);
            await makeDue(schedule.id, '17 days');
            await atTheSameMoment(schedule.id, [1, 2, 3].map(() => runDueSchedules));
            assert.equal((await crawlsOf(user.id)).length, 2);
            // Due 17 days ago and every 7 days: the next slot is 21 days after that, in 4 days.
            const [{ next_run_at: next }] = (await call(user.token, 'GET', '/schedules')).data;
            assert.ok(Math.abs(new Date(next) - Date.now() - 4 * DAY) < 60_000, next);
        });

        await t.test('a scan held back by a quota waits and then runs', async () => {
            const user = await signUp();
            await pool.query('UPDATE users SET max_concurrent_crawls=1 WHERE id=$1', [user.id]);
            assert.equal((await call(user.token, 'POST', '/schedules', weekly('first'))).data.crawl.status, 'queued');
            const second = await call(user.token, 'POST', '/schedules', weekly('second'));
            assert.equal(second.status, 201);
            assert.equal(second.data.crawl, null);
            assert.equal(second.data.schedule.waiting_reason, 'Too many active crawls');
            await runDueSchedules();
            assert.equal((await crawlsOf(user.id)).length, 1);
            await finishCrawls(user.id);
            await runDueSchedules();
            assert.equal((await crawlsOf(user.id)).length, 2);
            assert.deepEqual((await call(user.token, 'GET', '/schedules')).data.map((item) => item.waiting_reason), [null, null]);
        });

        await t.test('a scan that never reached the queue is added later', async () => {
            const user = await signUp();
            const { data: { crawl } } = await call(user.token, 'POST', '/schedules', weekly());
            await crawlQueue.remove(crawl.id);
            assert.equal(await crawlQueue.getJob(crawl.id), undefined);
            await runDueSchedules();
            assert.equal((await crawlQueue.getJob(crawl.id)).data.crawlId, crawl.id);
        });

        await t.test('retention keeps the two latest scans of a schedule', async () => {
            const user = await signUp();
            const { data: { schedule } } = await call(user.token, 'POST', '/schedules', { ...weekly(), everyDays: 30 });
            await finishCrawls(user.id);
            for (const age of ['60 days', '90 days']) {
                await pool.query(`INSERT INTO crawls(user_id,url,normalized_host,status,max_pages,max_depth,schedule_id,created_at)
                    VALUES($1,$2,'93.184.216.34','completed',5,1,$3,now()-$4::interval)`, [user.id, weekly().url, schedule.id, age]);
            }
            await purgeExpiredCrawls();
            const kept = await crawlsOf(user.id);
            assert.deepEqual(kept.map((crawl) => Math.round((Date.now() - crawl.created_at) / DAY)), [60, 0]);

            await call(user.token, 'DELETE', `/schedules/${schedule.id}`);
            await purgeExpiredCrawls();
            assert.equal((await crawlsOf(user.id)).length, 1, 'without a schedule the usual retention applies');
        });
    } finally {
        const { rows } = await pool.query('SELECT id FROM crawls WHERE user_id=ANY($1::uuid[])', [userIds]);
        for (const { id } of rows) await crawlQueue.remove(id).catch(() => {});
        await pool.query('DELETE FROM users WHERE id=ANY($1::uuid[])', [userIds]);
        await new Promise((resolve) => server.close(resolve));
        await crawlQueue.close();
        await connection.quit();
        await pool.end();
    }
});
