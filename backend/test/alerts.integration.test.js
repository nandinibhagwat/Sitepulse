const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { atTheSameMoment } = require('./fixtures/overlap');

test('alerts', { skip: !process.env.DATABASE_URL || !process.env.REDIS_URL }, async (t) => {
    process.env.JWT_SECRET ||= 'integration-test-secret-longer-than-32-bytes';
    process.env.DASHBOARD_URL = 'https://dashboard.test/';
    const pool = require('../db');
    const webhook = require('../webhook');
    const { app } = require('../server');
    const { crawlQueue, connection } = require('../queue');
    const { checkFinishedScans, sendDueAlerts, MAX_ATTEMPTS } = require('../alerts');
    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const userIds = [];

    // A public IP address, so the test needs no DNS. Nothing is sent to it: the sender is replaced here.
    const HOOK = 'https://93.184.216.34/services/secret-token';
    const SITE = 'https://93.184.216.34/';
    let sent = [];
    let answer = null;
    t.mock.method(webhook, 'postJson', async (url, body) => { sent.push({ url, body }); return answer; });
    t.beforeEach(() => { sent = []; answer = null; });

    const call = async (token, method, path, body) => {
        const response = await fetch(base + path, {
            method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body && JSON.stringify(body),
        });
        const text = await response.text();
        return { status: response.status, text, ...(text.startsWith('{') ? JSON.parse(text) : {}) };
    };
    const signUp = async ({ hook = HOOK } = {}) => {
        const { data } = await call('', 'POST', '/auth/register', { email: `alert-${randomUUID()}@example.test`, password: 'integration-test-password-123' });
        userIds.push(data.user.id);
        await pool.query('UPDATE users SET alert_webhook_url=$2 WHERE id=$1', [data.user.id, hook]);
        const { rows: [{ id: scheduleId }] } = await pool.query(`INSERT INTO schedules(user_id,url,normalized_host,max_pages,max_depth,every_days,next_run_at)
            VALUES($1,$2,'93.184.216.34',5,1,7,now()+interval '7 days') RETURNING id`, [data.user.id, SITE]);
        return { id: data.user.id, token: data.token, scheduleId };
    };
    // Saves a finished scan in which every page has the same results. `checks` is like { title: 'fail' }.
    const scan = async (user, daysAgo, checks, { status = 'completed', error = null, scheduleId = user.scheduleId, urls = [SITE] } = {}) => {
        const { rows: [{ id }] } = await pool.query(`INSERT INTO crawls(user_id,url,normalized_host,status,error,max_pages,max_depth,schedule_id,created_at,site_audit)
            VALUES($1,$2,'93.184.216.34',$3,$4,5,1,$5,now()-$6*interval '1 day','{"checks":[]}') RETURNING id`, [user.id, SITE, status, error, scheduleId, daysAgo]);
        for (const url of urls) {
            const results = Object.entries(checks).map(([check, result]) => ({ check, status: result, message: 'm', url, recommendation: null }));
            await pool.query('INSERT INTO crawl_pages(crawl_id,url,status_code,checks) VALUES($1,$2,200,$3)', [id, url, JSON.stringify(results)]);
        }
        return id;
    };
    const newProblemsOf = async (id) => (await pool.query('SELECT new_problems FROM crawls WHERE id=$1', [id])).rows[0].new_problems;
    const alertOf = async (id) => (await pool.query('SELECT *, extract(epoch FROM next_attempt_at - now())/60 AS minutes FROM alerts WHERE crawl_id=$1', [id])).rows[0];
    const makeDue = (id) => pool.query('UPDATE alerts SET next_attempt_at=now() WHERE crawl_id=$1', [id]);
    const minutePasses = async () => { await checkFinishedScans(); await sendDueAlerts(); };

    try {
        await t.test('an address is saved only after it accepts a test message, and stays on the server', async () => {
            const [user, other] = [await signUp({ hook: null }), await signUp({ hook: null })];
            assert.equal((await call('', 'GET', '/alert-webhook')).status, 401);
            assert.equal((await call(user.token, 'PUT', '/alert-webhook', { url: 'http://93.184.216.34/' })).error.code, 'INVALID_REQUEST');
            assert.equal((await call(user.token, 'PUT', '/alert-webhook', { url: 'https://127.0.0.1/' })).error.code, 'UNSAFE_DESTINATION');
            assert.deepEqual(sent, []);

            answer = '93.184.216.34 answered with HTTP 404';
            const rejected = await call(user.token, 'PUT', '/alert-webhook', { url: HOOK });
            assert.deepEqual([rejected.status, rejected.error.code], [400, 'WEBHOOK_REJECTED']);
            assert.match(rejected.error.message, /HTTP 404/);
            assert.equal((await call(user.token, 'GET', '/alert-webhook')).data, null);

            answer = null;
            const saved = await call(user.token, 'PUT', '/alert-webhook', { url: HOOK });
            assert.deepEqual(saved.data, { host: '93.184.216.34', lastError: null });
            assert.deepEqual([sent[1].url, sent[1].body.event], [HOOK, 'test']);
            assert.ok(![saved, await call(user.token, 'GET', '/alert-webhook')].some(({ text }) => text.includes('secret-token')));
            assert.equal((await call(other.token, 'GET', '/alert-webhook')).data, null);

            assert.equal((await call(user.token, 'DELETE', '/alert-webhook')).status, 204);
            assert.equal((await call(user.token, 'GET', '/alert-webhook')).data, null);
        });

        await t.test('test messages cannot be used to flood another site', async () => {
            const user = await signUp({ hook: null });
            const statuses = [];
            for (let i = 0; i < 12; i += 1) statuses.push((await call(user.token, 'PUT', '/alert-webhook', { url: HOOK })).status);
            assert.deepEqual([statuses.filter((status) => status === 200).length, statuses.at(-1), sent.length], [10, 429, 10]);
        });

        await t.test('a scheduled scan with new problems raises one alert', async () => {
            const user = await signUp();
            const first = await scan(user, 21, { title: 'pass', h1: 'warning' });
            const worse = await scan(user, 14, { title: 'fail', h1: 'warning' });
            const same = await scan(user, 7, { title: 'fail', h1: 'warning' });
            const manual = await scan(user, 1, { title: 'fail', h1: 'fail' }, { scheduleId: null });
            await minutePasses();
            await minutePasses();
            assert.deepEqual([await newProblemsOf(first), await newProblemsOf(worse), await newProblemsOf(same), await newProblemsOf(manual)], [0, 1, 0, null]);
            assert.equal(sent.length, 1);
            assert.equal(sent[0].url, HOOK);
            const { text, problems, ...rest } = sent[0].body;
            assert.deepEqual(rest, { event: 'new_problems', scanId: worse, url: SITE, reportUrl: `https://dashboard.test/?scan=${worse}`, previousScore: 81, score: 19, problemCount: 1 });
            assert.deepEqual(problems, [{ check: 'title', label: 'Page title', status: 'fail', url: SITE, message: 'm' }]);
            assert.deepEqual(text.split('\n'), [
                `SitePulse found 1 new problem on ${SITE}`, 'Score: 81 → 19', `• Page title (critical): ${SITE}`, `Report: https://dashboard.test/?scan=${worse}`,
            ]);
            assert.equal((await call(user.token, 'GET', '/crawls')).data.find((crawl) => crawl.id === worse).new_problems, 1);
        });

        await t.test('a long alert is shortened to what Discord accepts', async () => {
            const user = await signUp({ hook: 'https://discord.com/api/webhooks/1/token' });
            // The cut at 199 characters falls inside an emoji.
            const urls = Array.from({ length: 60 }, (_, i) => `${SITE}${i + 10}${'🙂'.repeat(300)}`);
            await scan(user, 14, { title: 'pass' }, { urls });
            const worse = await scan(user, 7, { title: 'fail' }, { urls });
            await minutePasses();
            assert.equal((await alertOf(worse)).message.problems.length, 50);
            const { content } = sent[0].body;
            assert.ok(content.length < 2000 && content.isWellFormed(), `${content.length} characters`);
            assert.match(content, /^SitePulse found 60 new problems[^]*…and 55 more\nReport: /);
        });

        await t.test('several workers raise and send an alert once', async () => {
            const user = await signUp();
            await scan(user, 14, { title: 'pass' });
            const worse = await scan(user, 7, { title: 'fail' });
            const workers = (task) => [1, 2, 3].map(() => task);
            await atTheSameMoment(pool, { row: ['SELECT 1 FROM crawls WHERE id=$1 FOR UPDATE', [worse]], waitingFor: 'WITH checked AS%' }, workers(checkFinishedScans));
            assert.equal(await newProblemsOf(worse), 1);
            await atTheSameMoment(pool, { row: ['SELECT 1 FROM alerts WHERE crawl_id=$1 FOR UPDATE', [worse]], waitingFor: 'UPDATE alerts a SET attempts%' }, workers(sendDueAlerts));
            assert.equal(sent.length, 1);
        });

        await t.test('a failed delivery is shown, tried again later and given up after a while', async () => {
            const user = await signUp();
            await scan(user, 14, { title: 'pass' });
            const worse = await scan(user, 7, { title: 'fail' });
            answer = '93.184.216.34 answered with HTTP 500';
            await minutePasses();
            await minutePasses();
            assert.equal(sent.length, 1, 'it waits before the next try');
            assert.ok(Math.abs((await alertOf(worse)).minutes - 5) < 0.5);
            assert.equal((await call(user.token, 'GET', '/alert-webhook')).data.lastError, answer);

            for (let i = 1; i < MAX_ATTEMPTS; i += 1) { await makeDue(worse); await sendDueAlerts(); }
            assert.equal((await alertOf(worse)).next_attempt_at, null);
            await sendDueAlerts();
            assert.equal(sent.length, MAX_ATTEMPTS);

            await makeDue(worse);
            answer = null;
            await sendDueAlerts();
            const { sent_at: sentAt, next_attempt_at: next } = await alertOf(worse);
            assert.ok(sentAt && next === null);
            assert.equal((await call(user.token, 'GET', '/alert-webhook')).data.lastError, null);
        });

        await t.test('a site that stays down raises one alert, without technical details', async () => {
            const user = await signUp();
            const failed = (error) => ({ status: 'failed', error });
            await scan(user, 28, { title: 'pass' });
            await scan(user, 21, {}, failed(`The site could not be reached: ${SITE}`));
            await scan(user, 14, {}, failed(`The site could not be reached: ${SITE}`));
            await scan(user, 7, { title: 'pass' });
            await scan(user, 1, {}, failed('connect ECONNREFUSED 10.0.0.5:5432'));
            await minutePasses();
            // Alerts that are due together are sent in any order.
            assert.deepEqual(sent.map(({ body }) => [body.event, body.text.split('\n')[0]]).sort(), [
                ['scan_failed', `SitePulse could not scan ${SITE}: the scan did not finish.`],
                ['scan_failed', `SitePulse could not scan ${SITE}: the site did not answer.`],
            ]);
            assert.ok(!JSON.stringify(sent).includes('10.0.0.5'));
        });

        await t.test('nothing is sent without an address, or after it is removed', async () => {
            const user = await signUp({ hook: null });
            await scan(user, 21, { title: 'pass' });
            const worse = await scan(user, 14, { title: 'fail' });
            await minutePasses();
            assert.equal(await newProblemsOf(worse), 1, 'the dashboard still shows it');
            await call(user.token, 'PUT', '/alert-webhook', { url: HOOK });
            sent = [];
            await minutePasses();
            assert.equal(sent.length, 0, 'older problems are not sent afterwards');

            await scan(user, 7, { title: 'fail', h1: 'pass' });
            await scan(user, 1, { title: 'fail', h1: 'fail' });
            await checkFinishedScans();
            await call(user.token, 'DELETE', '/alert-webhook');
            await call(user.token, 'PUT', '/alert-webhook', { url: HOOK });
            sent = [];
            await sendDueAlerts();
            assert.equal(sent.length, 0, 'waiting alerts are cancelled');
        });

        await t.test('the report of a scheduled scan shows the same changes as its alert', async () => {
            const user = await signUp();
            const earlier = await scan(user, 14, { title: 'pass' });
            const manual = await scan(user, 10, { title: 'fail' }, { scheduleId: null });
            const worse = await scan(user, 7, { title: 'fail' });
            const later = await scan(user, 1, { title: 'fail' }, { scheduleId: null });
            const comparedWith = async (id) => (await call(user.token, 'GET', `/crawls/${id}/compare`)).data.previous.id;
            assert.equal(await comparedWith(worse), earlier);
            assert.equal(await comparedWith(manual), earlier);
            assert.equal(await comparedWith(later), worse);
        });
    } finally {
        await pool.query('DELETE FROM users WHERE id=ANY($1::uuid[])', [userIds]);
        for (const id of userIds) await connection.del(`sitepulse:login:webhook:${id}`);
        await new Promise((resolve) => server.close(resolve));
        await crawlQueue.close();
        await connection.quit();
        await pool.end();
    }
});
