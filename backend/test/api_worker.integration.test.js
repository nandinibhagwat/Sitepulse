const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

test('authenticated API export/ownership/cancellation, retries, and retention work with PostgreSQL + Redis', {
    skip: !process.env.DATABASE_URL || !process.env.REDIS_URL,
}, async () => {
    process.env.JWT_SECRET ||= 'integration-test-secret-longer-than-32-bytes';
    const pool = require('../db');
    const { app } = require('../server');
    const { crawlQueue, connection } = require('../queue');
    const { processCrawl, closeAbandonedCrawl, purgeExpiredCrawls } = require('../worker');
    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const email = `integration-${randomUUID()}@example.test`;
    let userId;
    const ids = [];
    const otherUserIds = [];
    const authHeader = (token) => ({ Authorization: `Bearer ${token}` });
    const createCrawlRow = async (ownerId, status = 'queued') => {
        const result = await pool.query(`INSERT INTO crawls(user_id,url,normalized_host,status,max_pages,max_depth)
            VALUES($1,'https://example.com','example.com',$2,5,1) RETURNING id`, [ownerId, status]);
        ids.push(result.rows[0].id);
        return result.rows[0].id;
    };
    try {
        const registered = await fetch(`${base}/api/v1/auth/register`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email, password: 'integration-test-password-123' }),
        });
        assert.equal(registered.status, 201);
        const { data: account } = await registered.json();
        userId = account.user.id;
        const loggedIn = await fetch(`${base}/api/v1/auth/login`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email, password: 'integration-test-password-123' }),
        });
        assert.equal(loggedIn.status, 200);
        const token = (await loggedIn.json()).data.token;

        const metricsResponse = await fetch(`${base}/metrics`);
        assert.equal(metricsResponse.status, 200);
        const metricsText = await metricsResponse.text();
        assert.match(metricsText, /sitepulse_http_request_duration_seconds_bucket/);
        assert.match(metricsText, /sitepulse_queue_jobs\{state="waiting"\}/);
        assert.match(metricsText, /sitepulse_dependency_up\{dependency="postgres"\}/);

        const completedId = await createCrawlRow(userId, 'completed');
        await pool.query(`INSERT INTO crawl_pages(crawl_id,url,status_code,response_time_ms,page_title,h1_present,meta_desc,has_analytics)
            VALUES($1,'https://example.com/',200,120,'Example',true,'Description','Google')`, [completedId]);
        const pagesResponse = await fetch(`${base}/api/v1/crawls/${completedId}/pages`, { headers: authHeader(token) });
        assert.equal(pagesResponse.status, 200);
        assert.equal((await pagesResponse.json()).data.length, 1);
        const csvResponse = await fetch(`${base}/api/v1/crawls/${completedId}/export.csv`, { headers: authHeader(token) });
        assert.equal(csvResponse.status, 200);
        assert.match(await csvResponse.text(), /https:\/\/example\.com\//);

        const outsider = await fetch(`${base}/api/v1/auth/register`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email: `outsider-${randomUUID()}@example.test`, password: 'integration-test-password-123' }),
        });
        const outsiderAccount = (await outsider.json()).data;
        otherUserIds.push(outsiderAccount.user.id);
        const outsiderToken = outsiderAccount.token;
        const hidden = await fetch(`${base}/api/v1/crawls/${completedId}`, { headers: authHeader(outsiderToken) });
        assert.equal(hidden.status, 404);

        // Ownership and readiness of the report.
        assert.equal((await fetch(`${base}/api/v1/crawls/${completedId}/report`, { headers: authHeader(outsiderToken) })).status, 404);
        const pendingId = await createCrawlRow(userId);
        assert.equal((await fetch(`${base}/api/v1/crawls/${pendingId}/report`, { headers: authHeader(token) })).status, 409);

        // A crawl with one unreachable page completes and reports it; a crawl
        // that never gets an answer fails.
        const crawlerEnv = { python: process.env.PYTHON_EXECUTABLE, script: process.env.CRAWLER_SCRIPT };
        process.env.PYTHON_EXECUTABLE = process.execPath;
        process.env.CRAWLER_SCRIPT = path.join(__dirname, 'fixtures', 'fake-crawler.js');
        const run = async (url) => {
            const id = await createCrawlRow(userId);
            const job = { data: { crawlId: id, url, maxPages: 5, maxDepth: 1 }, attemptsMade: 2, opts: { attempts: 3 } };
            const outcome = await processCrawl(job).then(() => 'ok', (err) => err.message);
            return { id, outcome };
        };
        try {
            const partial = await run('https://partial.test/');
            assert.equal(partial.outcome, 'ok');
            const { data: report } = await (await fetch(`${base}/api/v1/crawls/${partial.id}/report`, { headers: authHeader(token) })).json();
            assert.equal(report.summary.pagesCrawled, 2);
            assert.equal(report.summary.critical, 2);
            assert.equal(report.pages[0].title, 'Ünïcode ✓');
            assert.equal(report.coverage.links_checked, 1);
            assert.deepEqual(report.recommendedActions.map((action) => action.check).sort(), ['broken_links', 'http_status']);
            // Comparison: nothing earlier, then the earlier scan by default, then an explicit one.
            const compare = async (id, query = '', as = token) => {
                const response = await fetch(`${base}/api/v1/crawls/${id}/compare${query}`, { headers: authHeader(as) });
                return { status: response.status, body: await response.json() };
            };
            assert.deepEqual(await compare(partial.id), { status: 200, body: { data: null } });
            const second = await run('https://partial.test/');
            const { body: { data: comparison } } = await compare(second.id);
            assert.equal(comparison.previous.id, partial.id);
            assert.equal(comparison.scoreChange, 0);
            assert.equal(comparison.unchanged, 2);
            assert.deepEqual([comparison.newIssues, comparison.resolved], [[], []]);
            assert.equal((await compare(second.id, `?with=${partial.id}`)).body.data.previous.id, partial.id);
            assert.equal((await compare(second.id, `?with=${second.id}`)).status, 400);
            assert.equal((await compare(second.id, '?with=not-an-id')).status, 400);
            assert.equal((await compare(second.id, `?with=${pendingId}`)).status, 409);
            assert.equal((await compare(second.id, '', outsiderToken)).status, 404);
            assert.equal((await compare(second.id, `?with=${randomUUID()}`)).status, 404);

            // A worker died during this crawl, after saving one page, and the queue passed the job on.
            const crawlOf = async (id) => (await pool.query('SELECT status,error,pages_completed FROM crawls WHERE id=$1', [id])).rows[0];
            const interruptedId = await createCrawlRow(userId, 'running');
            await pool.query("INSERT INTO crawl_pages(crawl_id,url,status_code) VALUES($1,'https://partial.test/',200)", [interruptedId]);
            await processCrawl({ data: { crawlId: interruptedId, url: 'https://partial.test/', maxPages: 5, maxDepth: 1 }, attemptsMade: 0, opts: { attempts: 3 } });
            assert.deepEqual(await crawlOf(interruptedId), { status: 'completed', error: null, pages_completed: 2 });

            // The queue gave up after a second interruption. A job that will be retried is left alone.
            const abandonedId = await createCrawlRow(userId, 'running');
            const stalled = new Error('job stalled more than allowable limit');
            await closeAbandonedCrawl({ data: { crawlId: abandonedId } }, stalled);
            assert.equal((await crawlOf(abandonedId)).status, 'running');
            await closeAbandonedCrawl({ data: { crawlId: abandonedId }, finishedOn: Date.now() }, stalled);
            assert.equal((await crawlOf(abandonedId)).status, 'failed');
            assert.match((await crawlOf(abandonedId)).error, /interrupted twice/);
            await closeAbandonedCrawl({ data: { crawlId: interruptedId }, finishedOn: Date.now() }, stalled);
            assert.equal((await crawlOf(interruptedId)).status, 'completed');

            const unreachable = await run('https://down.test/');
            assert.match(unreachable.outcome, /could not be reached/);
            assert.equal((await pool.query('SELECT status FROM crawls WHERE id=$1', [unreachable.id])).rows[0].status, 'failed');
        } finally {
            for (const [name, value] of [['PYTHON_EXECUTABLE', crawlerEnv.python], ['CRAWLER_SCRIPT', crawlerEnv.script]]) {
                if (value === undefined) delete process.env[name]; else process.env[name] = value;
            }
        }

        const cancelId = await createCrawlRow(userId);
        await crawlQueue.add('crawl', { crawlId: cancelId }, { jobId: cancelId });
        const cancelled = await fetch(`${base}/api/v1/crawls/${cancelId}/cancel`, { method: 'POST', headers: authHeader(token) });
        assert.equal(cancelled.status, 200);
        assert.equal((await cancelled.json()).data.status, 'cancelled');
        const cancelledState = await pool.query('SELECT status FROM crawls WHERE id=$1', [cancelId]);
        assert.equal(cancelledState.rows[0].status, 'cancelled');

        const retryId = await createCrawlRow(userId);
        const originalPython = process.env.PYTHON_EXECUTABLE;
        process.env.PYTHON_EXECUTABLE = 'sitepulse-intentionally-missing-python';
        try {
            for (let attempt = 0; attempt < 3; attempt += 1) {
                await assert.rejects(processCrawl({ data: { crawlId: retryId, url: 'https://example.com', maxPages: 1, maxDepth: 0 }, attemptsMade: attempt, opts: { attempts: 3 } }));
                const state = await pool.query('SELECT status FROM crawls WHERE id=$1', [retryId]);
                assert.equal(state.rows[0].status, attempt < 2 ? 'queued' : 'failed');
            }
        } finally {
            if (originalPython === undefined) delete process.env.PYTHON_EXECUTABLE;
            else process.env.PYTHON_EXECUTABLE = originalPython;
        }

        const retentionUser = await pool.query(`INSERT INTO users(email,password_hash,retention_days)
            VALUES($1,'test-hash',1) RETURNING id`, [`retention-${randomUUID()}@example.test`]);
        const expiredId = await createCrawlRow(retentionUser.rows[0].id, 'completed');
        await pool.query("UPDATE crawls SET created_at=now()-interval '2 days' WHERE id=$1", [expiredId]);
        await pool.query(`INSERT INTO crawl_pages(crawl_id,url) VALUES($1,'https://example.com/old')`, [expiredId]);
        await purgeExpiredCrawls();
        const expired = await pool.query('SELECT id FROM crawls WHERE id=$1', [expiredId]);
        assert.equal(expired.rowCount, 0);
        const cascaded = await pool.query('SELECT id FROM crawl_pages WHERE crawl_id=$1', [expiredId]);
        assert.equal(cascaded.rowCount, 0);
        await pool.query('DELETE FROM users WHERE id=$1', [retentionUser.rows[0].id]);
    } finally {
        for (const id of ids) await crawlQueue.remove(id).catch(() => {});
        if (userId) await pool.query('DELETE FROM users WHERE id=$1', [userId]);
        if (otherUserIds.length) await pool.query('DELETE FROM users WHERE id=ANY($1::uuid[])', [otherUserIds]);
        await new Promise((resolve) => server.close(resolve));
        await crawlQueue.close();
        await connection.quit();
        await pool.end();
    }
});
