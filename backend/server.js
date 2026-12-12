require('dotenv').config();
const express = require('express');
const cors = require('cors');
const dns = require('dns').promises;
const net = require('net');
const { randomUUID } = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');
const pool = require('./db');
const { crawlQueue, connection } = require('./queue');
const { validateRequest, validateSchedule, validateWebhook, isPublicAddress } = require('./validation');
const { quotaProblem, enqueueCrawl, loadPages } = require('./crawls');
const { listSchedules, createSchedule, deleteSchedule, startIfDue } = require('./schedules');
const { getWebhook, setWebhook, sendTest } = require('./alerts');
const { signToken, hashPassword, verifyPassword, requireAuth } = require('./auth');
const { buildReport } = require('./report');
const { compareCrawls } = require('./compare');
const { pageExportRow, EXPORT_COLUMNS, csvLine } = require('./csvExport');
const apiMetrics = require('./apiMetrics');
const { allowAttempt, clearAttempts } = require('./loginLimit');

const app = express();
const PORT = Number(process.env.PORT || 5000);
const requestContext = new AsyncLocalStorage();
const allowedOrigins = new Set(
    (process.env.CORS_ORIGINS || (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:5173,http://127.0.0.1:5173'))
        .split(',').map((origin) => origin.trim()).filter(Boolean),
);
// Behind a proxy, req.ip is the proxy's address unless Express knows how many proxies to trust.
app.set('trust proxy', Number.parseInt(process.env.TRUST_PROXY, 10) || false);
app.use(cors({
    origin(origin, callback) {
        callback(null, !origin || allowedOrigins.has(origin));
    },
}));
app.use(express.json({ limit: '16kb' }));
app.use((req, res, next) => {
    const requestId = req.get('x-request-id') || crypto.randomUUID();
    const traceId = req.get('traceparent')?.split('-')[1] || crypto.randomBytes(16).toString('hex');
    const started = Date.now();
    res.setHeader('x-request-id', requestId);
    const trackRequest = req.path !== '/metrics';
    if (trackRequest) apiMetrics.httpInFlight.inc();
    requestContext.run({ requestId, traceId }, () => {
        let observed = false;
        const finishMetrics = () => {
            if (!trackRequest || observed) return;
            observed = true;
            const route = req.route?.path || 'unmatched';
            const labels = { method: req.method, route, status_code: String(res.statusCode) };
            apiMetrics.httpRequests.labels(labels.method, labels.route, labels.status_code).inc();
            apiMetrics.httpDuration.labels(labels.method, labels.route, labels.status_code).observe((Date.now() - started) / 1000);
            apiMetrics.httpInFlight.dec();
        };
        res.once('finish', finishMetrics);
        res.once('close', finishMetrics);
        res.on('finish', () => {
            console.log(JSON.stringify({ level: res.statusCode >= 500 ? 'error' : 'info', event: 'http_request', requestId, traceId, method: req.method, route: req.route?.path || req.path, status: res.statusCode, durationMs: Date.now() - started }));
        });
        next();
    });
});

async function ensurePublicHost(host) {
    const addresses = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) throw new Error('URL host must resolve only to public IP addresses');
}

const error = (res, status, code, message) => res.status(status).json({ error: { code, message } });
app.get('/health/live', (_req, res) => res.json({ status: 'ok' }));
app.get('/metrics', async (req, res, next) => {
    const metricsToken = process.env.METRICS_TOKEN;
    if ((process.env.NODE_ENV === 'production' && !metricsToken)
        || (metricsToken && req.get('authorization') !== `Bearer ${metricsToken}`)) {
        return res.sendStatus(metricsToken ? 401 : 404);
    }
    try {
        const postgresState = pool.query("SELECT count(*)::int AS count FROM crawls WHERE status='running'")
            .then((result) => { apiMetrics.dependencyUp.labels('postgres').set(1); return result; })
            .catch((err) => { apiMetrics.dependencyUp.labels('postgres').set(0); throw err; });
        const queueState = Promise.all([
            crawlQueue.getJobCounts('waiting', 'active', 'delayed', 'failed'),
            // BullMQ's waiting list is FIFO; its tail is the oldest queued job.
            crawlQueue.getWaiting(-1, -1),
        ]).then((result) => { apiMetrics.dependencyUp.labels('redis').set(1); return result; })
            .catch((err) => { apiMetrics.dependencyUp.labels('redis').set(0); throw err; });
        const [queueCounts, active, oldestWaiting] = await Promise.all([
            queueState.then(([counts]) => counts),
            postgresState,
            queueState.then(([, waiting]) => waiting),
        ]);
        for (const state of ['waiting', 'active', 'delayed', 'failed']) apiMetrics.queueJobs.labels(state).set(queueCounts[state] || 0);
        apiMetrics.queueOldestWait.set(oldestWaiting.length ? Math.max(0, Date.now() - oldestWaiting[0].timestamp) / 1000 : 0);
        apiMetrics.crawlsRunning.set(active.rows[0].count);
        res.set('Content-Type', apiMetrics.registry.contentType).send(await apiMetrics.registry.metrics());
    } catch (err) { next(err); }
});

app.post('/api/v1/auth/register', async (req, res, next) => {
    try {
        const email = String(req.body.email || '').trim().toLowerCase();
        const password = String(req.body.password || '');
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return error(res, 400, 'INVALID_EMAIL', 'Provide a valid email address');
        if (password.length < 12 || password.length > 256) return error(res, 400, 'WEAK_PASSWORD', 'Password must be between 12 and 256 characters');
        const result = await pool.query('INSERT INTO users (email,password_hash) VALUES ($1,$2) RETURNING id,email,created_at', [email, hashPassword(password)]);
        const user = result.rows[0];
        res.status(201).json({ data: { user, token: signToken(user), expiresIn: 3600 } });
    } catch (err) {
        if (err.code === '23505') return error(res, 409, 'EMAIL_EXISTS', 'An account with this email already exists');
        next(err);
    }
});

app.post('/api/v1/auth/login', async (req, res, next) => {
    try {
        if (!await allowAttempt(connection, req.ip)) return error(res, 429, 'LOGIN_RATE_LIMIT', 'Too many login attempts; try again later');
        const email = String(req.body.email || '').trim().toLowerCase();
        const { rows } = await pool.query('SELECT id,email,password_hash FROM users WHERE email=$1', [email]);
        if (!rows.length || !verifyPassword(String(req.body.password || ''), rows[0].password_hash)) return error(res, 401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
        await clearAttempts(connection, req.ip);
        const user = { id: rows[0].id, email: rows[0].email };
        res.json({ data: { user, token: signToken(user), expiresIn: 3600 } });
    } catch (err) { next(err); }
});

app.use('/api/v1', (req, res, next) => req.path.startsWith('/auth/') ? next() : requireAuth(req, res, next));
app.get('/health/ready', async (_req, res) => {
    try {
        await pool.query('SELECT 1');
        apiMetrics.dependencyUp.labels('postgres').set(1);
        const redis = await connection.ping();
        apiMetrics.dependencyUp.labels('redis').set(redis === 'PONG' ? 1 : 0);
        res.json({ status: 'ready', database: 'connected', queue: redis });
    } catch {
        apiMetrics.dependencyUp.labels('postgres').set(0);
        apiMetrics.dependencyUp.labels('redis').set(0);
        res.status(503).json({ status: 'unavailable', database: 'unknown', queue: 'unknown' });
    }
});

app.post('/api/v1/crawls', async (req, res, next) => {
    try {
        const validated = validateRequest(req.body);
        if (validated.error) return error(res, 400, 'INVALID_REQUEST', validated.error);
        try { await ensurePublicHost(new URL(validated.value.url).hostname); }
        catch (err) { return error(res, 400, 'UNSAFE_DESTINATION', err.message); }
        const { url, normalizedHost, maxPages, maxDepth } = validated.value;
        const problem = await quotaProblem(req.user.sub, validated.value);
        if (problem) return error(res, problem.status, problem.code, problem.message);
        const id = randomUUID();
        const result = await pool.query(`INSERT INTO crawls (id,user_id,url,normalized_host,status,max_pages,max_depth)
            VALUES ($1,$2,$3,$4,'queued',$5,$6) RETURNING *`, [id, req.user.sub, url, normalizedHost, maxPages, maxDepth]);
        try { await enqueueCrawl(result.rows[0]); }
        catch (queueError) {
            await pool.query("UPDATE crawls SET status='failed', error=$2, completed_at=now() WHERE id=$1", [id, 'Queue unavailable: ' + queueError.message]);
            throw queueError;
        }
        const crawl = result.rows[0];
        apiMetrics.crawlsSubmitted.inc();
        return res.status(202).location(`/api/v1/crawls/${id}`).json({ data: crawl, links: { self: `/api/v1/crawls/${id}`, pages: `/api/v1/crawls/${id}/pages` } });
    } catch (err) { next(err); }
});

app.get('/api/v1/crawls', async (req, res, next) => {
    try {
        const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
        const { rows } = await pool.query('SELECT * FROM crawls WHERE user_id=$1 ORDER BY created_at DESC LIMIT $2', [req.user.sub, limit]);
        res.json({ data: rows, meta: { limit, count: rows.length } });
    } catch (err) { next(err); }
});

app.get('/api/v1/crawls/:id', async (req, res, next) => {
    try {
        const { rows } = await pool.query('SELECT * FROM crawls WHERE id=$1 AND user_id=$2', [req.params.id, req.user.sub]);
        if (!rows.length) return error(res, 404, 'NOT_FOUND', 'crawl was not found');
        res.json({ data: rows[0], links: { self: `/api/v1/crawls/${req.params.id}`, pages: `/api/v1/crawls/${req.params.id}/pages` } });
    } catch (err) { if (err.code === '22P02') return error(res, 400, 'INVALID_ID', 'crawl id is invalid'); next(err); }
});

app.get('/api/v1/crawls/:id/pages', async (req, res, next) => {
    try {
        const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
        const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
        const [crawl, pages, total] = await Promise.all([
            pool.query('SELECT status FROM crawls WHERE id=$1 AND user_id=$2', [req.params.id, req.user.sub]),
            pool.query('SELECT url,status_code,response_time_ms,page_title,h1_present,meta_desc,has_analytics,checks FROM crawl_pages WHERE crawl_id=$1 AND EXISTS (SELECT 1 FROM crawls WHERE id=$1 AND user_id=$4) ORDER BY id LIMIT $2 OFFSET $3', [req.params.id, limit, offset, req.user.sub]),
            pool.query('SELECT count(*)::int AS count FROM crawl_pages WHERE crawl_id=$1 AND EXISTS (SELECT 1 FROM crawls WHERE id=$1 AND user_id=$2)', [req.params.id, req.user.sub]),
        ]);
        if (!crawl.rows.length) return error(res, 404, 'NOT_FOUND', 'crawl was not found');
        res.json({ data: pages.rows, meta: { offset, limit, count: total.rows[0].count, status: crawl.rows[0].status } });
    } catch (err) { if (err.code === '22P02') return error(res, 400, 'INVALID_ID', 'crawl id is invalid'); next(err); }
});

// Loads an owned, completed crawl for the report endpoints, or answers the request with the reason it cannot.
async function completedCrawl(req, res, id) {
    const { rows } = await pool.query('SELECT * FROM crawls WHERE id=$1 AND user_id=$2', [id, req.user.sub]);
    if (!rows.length) { error(res, 404, 'NOT_FOUND', 'crawl was not found'); return null; }
    if (rows[0].status !== 'completed') { error(res, 409, 'REPORT_NOT_READY', `crawl is ${rows[0].status}; a report exists only for completed crawls`); return null; }
    return rows[0];
}

app.get('/api/v1/crawls/:id/report', async (req, res, next) => {
    try {
        const crawl = await completedCrawl(req, res, req.params.id);
        if (crawl) res.json({ data: buildReport(crawl, await loadPages(crawl.id)) });
    } catch (err) { if (err.code === '22P02') return error(res, 400, 'INVALID_ID', 'crawl id is invalid'); next(err); }
});

// Compares a crawl with ?with=<id>, or with the last earlier crawl of the same start URL. A scheduled
// crawl prefers the one before it in its schedule, so that the report matches the alert.
app.get('/api/v1/crawls/:id/compare', async (req, res, next) => {
    try {
        const crawl = await completedCrawl(req, res, req.params.id);
        if (!crawl) return;
        let previous;
        if (req.query.with) {
            previous = await completedCrawl(req, res, String(req.query.with));
            if (!previous) return;
            if (previous.normalized_host !== crawl.normalized_host || previous.id === crawl.id) return error(res, 400, 'NOT_COMPARABLE', 'Choose another crawl of the same site');
        } else {
            // Crawls without a site audit predate the checks, so there is nothing to compare.
            const { rows } = await pool.query(`SELECT * FROM crawls WHERE user_id=$1 AND url=$2 AND status='completed' AND site_audit IS NOT NULL
                AND created_at < $3 ORDER BY COALESCE(schedule_id=$4,false) DESC, created_at DESC LIMIT 1`, [req.user.sub, crawl.url, crawl.created_at, crawl.schedule_id]);
            if (!rows.length) return res.json({ data: null });
            [previous] = rows;
        }
        const [previousPages, pages] = await Promise.all([loadPages(previous.id), loadPages(crawl.id)]);
        res.json({ data: compareCrawls({ crawl: previous, pages: previousPages }, { crawl, pages }) });
    } catch (err) { if (err.code === '22P02') return error(res, 400, 'INVALID_ID', 'crawl id is invalid'); next(err); }
});

app.get('/api/v1/crawls/:id/export.csv', async (req, res, next) => {
    try {
        const crawl = await pool.query('SELECT id,status FROM crawls WHERE id=$1 AND user_id=$2', [req.params.id, req.user.sub]);
        if (!crawl.rows.length) return error(res, 404, 'NOT_FOUND', 'crawl was not found');
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="sitepulse-${req.params.id}.csv"`);
        res.write(csvLine(EXPORT_COLUMNS));
        let offset = 0;
        const batchSize = 500;
        while (true) {
            const { rows } = await pool.query(`SELECT url,status_code,response_time_ms,page_title,meta_desc,h1_present,has_analytics,checks FROM crawl_pages WHERE crawl_id=$1 ORDER BY id LIMIT $2 OFFSET $3`, [req.params.id, batchSize, offset]);
            if (!rows.length) break;
            for (const row of rows) res.write(csvLine(pageExportRow(row)));
            offset += rows.length;
            if (rows.length < batchSize) break;
        }
        res.end();
    } catch (err) { if (err.code === '22P02') return error(res, 400, 'INVALID_ID', 'crawl id is invalid'); next(err); }
});

app.post('/api/v1/crawls/:id/cancel', async (req, res, next) => {
    try {
        const job = await crawlQueue.getJob(req.params.id);
        const result = await pool.query(`UPDATE crawls SET status='cancelled',completed_at=now() WHERE id=$1 AND user_id=$2 AND status IN ('queued','running') RETURNING id,status,completed_at`, [req.params.id, req.user.sub]);
        if (!result.rows.length) {
            const existing = await pool.query('SELECT status FROM crawls WHERE id=$1 AND user_id=$2', [req.params.id, req.user.sub]);
            if (!existing.rows.length) return error(res, 404, 'NOT_FOUND', 'crawl was not found');
            return error(res, 409, 'INVALID_STATE', `crawl is already ${existing.rows[0].status}`);
        }
        if (job) { if (!(await job.isActive())) await job.remove(); }
        res.json({ data: result.rows[0] });
    } catch (err) { if (err.code === '22P02') return error(res, 400, 'INVALID_ID', 'crawl id is invalid'); next(err); }
});

app.get('/api/v1/schedules', async (req, res, next) => {
    try { res.json({ data: await listSchedules(req.user.sub) }); } catch (err) { next(err); }
});

// Saves a repeating scan and starts the first one now. If a quota holds it back, a worker starts it later.
app.post('/api/v1/schedules', async (req, res, next) => {
    try {
        const validated = validateSchedule(req.body);
        if (validated.error) return error(res, 400, 'INVALID_REQUEST', validated.error);
        try { await ensurePublicHost(new URL(validated.value.url).hostname); }
        catch (err) { return error(res, 400, 'UNSAFE_DESTINATION', err.message); }
        const problem = await quotaProblem(req.user.sub, validated.value);
        if (problem && problem.status !== 429) return error(res, problem.status, problem.code, problem.message);
        const id = await createSchedule(req.user.sub, validated.value);
        if (!id) return error(res, 429, 'SCHEDULE_LIMIT', 'Remove a scheduled scan before adding another');
        const crawl = await startIfDue(id);
        if (crawl) {
            // A worker adds the crawl to the queue within a minute if this fails.
            await enqueueCrawl(crawl).catch((err) => console.error('Could not queue a scheduled crawl:', err.message));
            apiMetrics.crawlsSubmitted.inc();
        }
        const schedule = (await listSchedules(req.user.sub)).find((item) => item.id === id);
        res.status(201).json({ data: { schedule, crawl } });
    } catch (err) {
        if (err.code === '23505') return error(res, 409, 'SCHEDULE_EXISTS', 'This URL already has a scheduled scan');
        next(err);
    }
});

app.delete('/api/v1/schedules/:id', async (req, res, next) => {
    try {
        if (!await deleteSchedule(req.user.sub, req.params.id)) return error(res, 404, 'NOT_FOUND', 'schedule was not found');
        res.sendStatus(204);
    } catch (err) { if (err.code === '22P02') return error(res, 400, 'INVALID_ID', 'schedule id is invalid'); next(err); }
});

app.get('/api/v1/alert-webhook', async (req, res, next) => {
    try { res.json({ data: await getWebhook(req.user.sub) }); } catch (err) { next(err); }
});

// Sends a test message and saves the address only if the receiver accepts it.
app.put('/api/v1/alert-webhook', async (req, res, next) => {
    try {
        const validated = validateWebhook(req.body);
        if (validated.error) return error(res, 400, 'INVALID_REQUEST', validated.error);
        // Without a limit, the test message could be used to flood another site.
        if (!await allowAttempt(connection, `webhook:${req.user.sub}`)) return error(res, 429, 'WEBHOOK_RATE_LIMIT', 'Too many attempts; try again later');
        try { await ensurePublicHost(new URL(validated.value).hostname); }
        catch (err) { return error(res, 400, 'UNSAFE_DESTINATION', err.message); }
        const problem = await sendTest(validated.value);
        if (problem) return error(res, 400, 'WEBHOOK_REJECTED', `The test message was not accepted: ${problem}`);
        await setWebhook(req.user.sub, validated.value);
        res.json({ data: await getWebhook(req.user.sub) });
    } catch (err) { next(err); }
});

app.delete('/api/v1/alert-webhook', async (req, res, next) => {
    try {
        await setWebhook(req.user.sub, null);
        res.sendStatus(204);
    } catch (err) { next(err); }
});

app.use((err, _req, res, _next) => { console.error(err); error(res, 500, 'INTERNAL_ERROR', 'An unexpected server error occurred'); });

async function start() {
    if ((process.env.JWT_SECRET || '').length < 32) throw new Error('JWT_SECRET must contain at least 32 characters');
    await pool.query('SELECT 1');
    await connection.ping();
    app.listen(PORT, () => console.log(`SitePulse API listening on ${PORT}`));
}
if (require.main === module) start().catch((err) => { console.error('API startup failed:', err.message); process.exit(1); });
module.exports = { app };
