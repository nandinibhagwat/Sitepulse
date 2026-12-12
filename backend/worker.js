require('dotenv').config();
const { Worker } = require('bullmq');
const { spawn } = require('child_process');
const path = require('path');
const pool = require('./db');
const { connection } = require('./queue');
const { runDueSchedules } = require('./schedules');
const { checkFinishedScans, sendDueAlerts } = require('./alerts');
const workerMetrics = require('./workerMetrics');
const { createMetricsServer } = require('./metricsServer');

const ROOT = path.resolve(__dirname, '..');
// CRAWLER_SCRIPT lets tests substitute a scripted crawler.
const crawlerScript = () => process.env.CRAWLER_SCRIPT || path.join(ROOT, 'sitepulse.py');

async function processCrawl(job) {
    const { crawlId, url, maxPages, maxDepth } = job.data;
    const attemptStartedAt = process.hrtime.bigint();
    let attemptOutcome = 'failed';
    let metricsTracked = false;
    let child;
    // Remove rows left by older crawler versions that could exceed maxPages
    // because concurrent fetches each passed the same pre-fetch limit check.
    await pool.query(`DELETE FROM crawl_pages WHERE id IN (
        SELECT id FROM crawl_pages WHERE crawl_id=$1 ORDER BY id OFFSET $2
    )`, [crawlId, maxPages]);
    const existingPages = await pool.query('SELECT count(*)::int AS count FROM crawl_pages WHERE crawl_id=$1', [crawlId]);
    let pagesCompleted = existingPages.rows[0].count;
    let cancelled = false;
    let stderr = '';
    let pageWrites = Promise.resolve();
    const persistSiteAudit = ({ checks, coverage }) => pool.query('UPDATE crawls SET site_audit=$2 WHERE id=$1',
        [crawlId, JSON.stringify({ checks, coverage })]);
    const persistPage = async (page) => {
        const resultLabel = page.status_code === 0 ? 'fetch_error' : page.status_code >= 400 ? 'http_error' : 'success';
        workerMetrics.pageFetches.labels(resultLabel).inc();
        workerMetrics.pageFetchDuration.observe(Math.max(0, page.response_time_ms || 0) / 1000);
        if (pagesCompleted >= maxPages) {
            const existing = await pool.query('SELECT 1 FROM crawl_pages WHERE crawl_id=$1 AND url=$2', [crawlId, page.url]);
            if (!existing.rowCount) return;
        }
        const result = await pool.query(`INSERT INTO crawl_pages (crawl_id,url,status_code,response_time_ms,page_title,h1_present,meta_desc,has_analytics,checks)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (crawl_id,url) DO UPDATE SET
            status_code=EXCLUDED.status_code,response_time_ms=EXCLUDED.response_time_ms,page_title=EXCLUDED.page_title,
            h1_present=EXCLUDED.h1_present,meta_desc=EXCLUDED.meta_desc,has_analytics=EXCLUDED.has_analytics,checks=EXCLUDED.checks
            RETURNING (xmax=0) AS inserted`,
        [crawlId, page.url, page.status_code, page.response_time_ms, page.page_title, page.h1_present, page.meta_desc, page.has_analytics, page.checks ? JSON.stringify(page.checks) : null]);
        if (result.rows[0]?.inserted) pagesCompleted += 1;
        await pool.query("UPDATE crawls SET pages_completed=$2,pages_discovered=$2 WHERE id=$1 AND status='running'", [crawlId, pagesCompleted]);
    };
    const persistRecord = (line) => {
        const record = JSON.parse(line);
        return record.type === 'site' ? persistSiteAudit(record) : persistPage(record);
    };
    const runPython = new Promise((resolve, reject) => {
        child = spawn(process.env.PYTHON_EXECUTABLE || (process.platform === 'win32' ? 'python' : 'python3'),
            [crawlerScript(), url, '--pages', String(maxPages), '--depth', String(maxDepth), '--results-file', '-'], {
                cwd: ROOT, env: { ...process.env, PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'],
            });
        let pending = '';
        // Decode as a stream: a multi-byte character can be split across two chunks.
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
            pending += chunk;
            const lines = pending.split(/\r?\n/);
            pending = lines.pop();
            for (const line of lines) {
                if (!line.trim()) continue;
                pageWrites = pageWrites.then(() => persistRecord(line)).catch(reject);
            }
        });
        child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-8000); });
        child.on('error', reject);
        child.on('close', async (code) => {
            try {
                if (pending.trim()) {
                    const finalLine = pending.trim();
                    pageWrites = pageWrites.then(() => persistRecord(finalLine));
                }
                await pageWrites;
                if (code === 0) resolve(); else reject(new Error(stderr.trim() || `Crawler exited with ${code}`));
            } catch (err) { reject(err); }
        });
    });
    // Attach a rejection observer immediately: spawn errors can arrive while the
    // worker is still updating the crawl row, before it awaits this promise.
    runPython.catch(() => {});

    const monitor = setInterval(async () => {
        try {
            const { rows } = await pool.query('SELECT status FROM crawls WHERE id=$1', [crawlId]);
            if (!rows.length || rows[0].status === 'cancelled') { cancelled = true; child?.kill('SIGTERM'); }
        } catch (err) { console.error('Worker status check failed:', err.message); }
    }, 500);
    try {
        // The crawl is already 'running' when the worker that had it died and the queue passed it on.
        const started = await pool.query("UPDATE crawls SET status='running',started_at=COALESCE(started_at,now()),error=NULL WHERE id=$1 AND status IN ('queued','running') RETURNING id", [crawlId]);
        if (!started.rows.length) {
            attemptOutcome = 'cancelled';
            return;
        }
        metricsTracked = true;
        workerMetrics.activeJobs.inc();
        if (Number.isFinite(job.timestamp)) workerMetrics.queueWait.observe(Math.max(0, Date.now() - job.timestamp) / 1000);
        await runPython;
        if (cancelled) { attemptOutcome = 'cancelled'; return; }
        // A page that cannot be fetched is a finding in the report, not a failed
        // crawl. The crawl fails only when the site never answered at all.
        const reach = await pool.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE status_code <> 0)::int AS answered
            FROM crawl_pages WHERE crawl_id=$1`, [crawlId]);
        if (reach.rows[0].total > 0 && reach.rows[0].answered === 0) throw new Error(`The site could not be reached: ${url}`);
        await pool.query("UPDATE crawls SET status='completed',completed_at=now() WHERE id=$1 AND status='running'", [crawlId]);
        attemptOutcome = 'completed';
        workerMetrics.lastSuccess.set(Date.now() / 1000);
    } catch (err) {
        if (cancelled) { attemptOutcome = 'cancelled'; return; }
        const willRetry = job.attemptsMade + 1 < job.opts.attempts;
        attemptOutcome = willRetry ? 'retrying' : 'failed';
        if (willRetry) workerMetrics.retries.inc();
        await pool.query(`UPDATE crawls SET status=$2,error=$3,completed_at=CASE WHEN $2='failed' THEN now() ELSE NULL END
            WHERE id=$1 AND status <> 'cancelled'`, [crawlId, willRetry ? 'queued' : 'failed', err.message.slice(0, 2000)]);
        throw err;
    } finally {
        clearInterval(monitor);
        if (child && child.exitCode === null) child.kill('SIGTERM');
        if (metricsTracked) workerMetrics.activeJobs.dec();
        workerMetrics.attempts.labels(attemptOutcome).inc();
        workerMetrics.attemptDuration.labels(attemptOutcome).observe(Number(process.hrtime.bigint() - attemptStartedAt) / 1e9);
    }
}

// When workers die during the same crawl twice, the queue gives up without calling processCrawl,
// so the crawl has to be closed here. Otherwise it would count as active forever.
async function closeAbandonedCrawl(job, err) {
    if (!job?.finishedOn) return; // The queue will try this job again.
    const reason = /stalled/.test(err.message) ? 'The scan was interrupted twice and was not tried again.' : err.message.slice(0, 2000);
    await pool.query("UPDATE crawls SET status='failed',error=$2,completed_at=now() WHERE id=$1 AND status IN ('queued','running')", [job.data.crawlId, reason]);
}

const retentionDays = Math.max(1, Number(process.env.RETENTION_DAYS || 90));
async function purgeExpiredCrawls() {
    // The two latest completed scans of a schedule are kept, so its newest report always has
    // an earlier scan to compare with, even when the interval is longer than the retention.
    const result = await pool.query(`DELETE FROM crawls c WHERE c.status IN ('completed','failed','cancelled')
        AND c.created_at < now() - (COALESCE((SELECT u.retention_days FROM users u WHERE u.id=c.user_id), $1)::int * interval '1 day')
        AND NOT (c.schedule_id IS NOT NULL AND c.status='completed' AND (SELECT count(*) FROM crawls newer
            WHERE newer.schedule_id=c.schedule_id AND newer.status='completed' AND newer.created_at > c.created_at) < 2)`, [retentionDays]);
    if (result.rowCount) console.log(`Purged ${result.rowCount} expired crawls`);
}

// Each task returns how many items it handled. Workers can run them at the same time.
const MINUTE_TASKS = {
    'Starting scheduled crawls': runDueSchedules,
    'Creating alerts': checkFinishedScans,
    'Sending alerts': sendDueAlerts,
};

function startWorker() {
    let metricsServer;
    if (process.env.WORKER_METRICS_ENABLED !== 'false') {
        metricsServer = createMetricsServer();
    }
    const worker = new Worker('sitepulse-crawls', processCrawl, {
        connection, concurrency: Number(process.env.WORKER_CONCURRENCY || 2),
        limiter: { max: Number(process.env.QUEUE_RATE_MAX || 10), duration: Number(process.env.QUEUE_RATE_DURATION_MS || 60000) },
    });
    purgeExpiredCrawls().catch((err) => console.error('Initial retention cleanup failed:', err.message));
    const retentionTimer = setInterval(() => purgeExpiredCrawls().catch((err) => console.error('Retention cleanup failed:', err.message)), 24 * 60 * 60 * 1000);
    let minuteTimer;
    const everyMinute = async () => {
        for (const [name, task] of Object.entries(MINUTE_TASKS)) {
            try {
                const count = await task();
                if (count) console.log(`${name}: ${count}`);
            } catch (err) { console.error(`${name} failed:`, err.message); }
        }
        minuteTimer = setTimeout(everyMinute, 60 * 1000);
    };
    everyMinute();
    worker.on('completed', (job) => console.log(`Crawl ${job.data.crawlId} completed`));
    worker.on('failed', (job, err) => {
        console.error(`Crawl ${job?.data.crawlId} failed:`, err.message);
        closeAbandonedCrawl(job, err).catch((dbError) => console.error('Could not close the crawl:', dbError.message));
    });
    async function shutdown() {
        clearInterval(retentionTimer);
        clearTimeout(minuteTimer);
        if (metricsServer) await new Promise((resolve) => metricsServer.close(resolve));
        await worker.close();
        await connection.quit();
        await pool.end();
        process.exit(0);
    }
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
    return worker;
}

if (require.main === module) startWorker();
module.exports = { processCrawl, closeAbandonedCrawl, purgeExpiredCrawls, startWorker };
