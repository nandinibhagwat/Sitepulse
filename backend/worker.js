require('dotenv').config();
const { Worker } = require('bullmq');
const { spawn } = require('child_process');
const path = require('path');
const pool = require('./db');
const { connection } = require('./queue');
const workerMetrics = require('./workerMetrics');
const { createMetricsServer } = require('./metricsServer');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'sitepulse.py');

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
    const persistPage = async (page) => {
        const resultLabel = page.status_code === 0 ? 'fetch_error' : page.status_code >= 400 ? 'http_error' : 'success';
        workerMetrics.pageFetches.labels(resultLabel).inc();
        workerMetrics.pageFetchDuration.observe(Math.max(0, page.response_time_ms || 0) / 1000);
        if (pagesCompleted >= maxPages) {
            const existing = await pool.query('SELECT 1 FROM crawl_pages WHERE crawl_id=$1 AND url=$2', [crawlId, page.url]);
            if (!existing.rowCount) return;
        }
        const result = await pool.query(`INSERT INTO crawl_pages (crawl_id,url,status_code,response_time_ms,page_title,h1_present,meta_desc,has_analytics)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (crawl_id,url) DO UPDATE SET
            status_code=EXCLUDED.status_code,response_time_ms=EXCLUDED.response_time_ms,page_title=EXCLUDED.page_title,
            h1_present=EXCLUDED.h1_present,meta_desc=EXCLUDED.meta_desc,has_analytics=EXCLUDED.has_analytics
            RETURNING (xmax=0) AS inserted`,
        [crawlId, page.url, page.status_code, page.response_time_ms, page.page_title, page.h1_present, page.meta_desc, page.has_analytics]);
        if (result.rows[0]?.inserted) pagesCompleted += 1;
        await pool.query("UPDATE crawls SET pages_completed=$2,pages_discovered=$2 WHERE id=$1 AND status='running'", [crawlId, pagesCompleted]);
    };
    const runPython = new Promise((resolve, reject) => {
        child = spawn(process.env.PYTHON_EXECUTABLE || (process.platform === 'win32' ? 'python' : 'python3'),
            [SCRIPT, url, '--pages', String(maxPages), '--depth', String(maxDepth), '--results-file', '-'], {
                cwd: ROOT, env: { ...process.env, PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'],
            });
        let pending = '';
        child.stdout.on('data', (chunk) => {
            pending += chunk.toString('utf8');
            const lines = pending.split(/\r?\n/);
            pending = lines.pop();
            for (const line of lines) {
                if (!line.trim()) continue;
                pageWrites = pageWrites.then(async () => {
                    await persistPage(JSON.parse(line));
                }).catch(reject);
            }
        });
        child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-8000); });
        child.on('error', reject);
        child.on('close', async (code) => {
            try {
                if (pending.trim()) {
                    const finalLine = pending.trim();
                    pageWrites = pageWrites.then(async () => {
                        await persistPage(JSON.parse(finalLine));
                    });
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
        const started = await pool.query("UPDATE crawls SET status='running',started_at=COALESCE(started_at,now()),error=NULL WHERE id=$1 AND status='queued' RETURNING id", [crawlId]);
        if (!started.rows.length) {
            attemptOutcome = 'cancelled';
            return;
        }
        metricsTracked = true;
        workerMetrics.activeJobs.inc();
        if (Number.isFinite(job.timestamp)) workerMetrics.queueWait.observe(Math.max(0, Date.now() - job.timestamp) / 1000);
        await runPython;
        if (cancelled) { attemptOutcome = 'cancelled'; return; }
        const failedPage = await pool.query('SELECT url FROM crawl_pages WHERE crawl_id=$1 AND status_code=0 LIMIT 1', [crawlId]);
        if (failedPage.rows.length) throw new Error(`Crawler could not fetch the requested page: ${failedPage.rows[0].url}`);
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

const retentionDays = Math.max(1, Number(process.env.RETENTION_DAYS || 90));
async function purgeExpiredCrawls() {
    const result = await pool.query(`DELETE FROM crawls c WHERE c.status IN ('completed','failed','cancelled')
        AND c.created_at < now() - (COALESCE((SELECT u.retention_days FROM users u WHERE u.id=c.user_id), $1)::int * interval '1 day')`, [retentionDays]);
    if (result.rowCount) console.log(`Purged ${result.rowCount} expired crawls`);
}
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
    worker.on('completed', (job) => console.log(`Crawl ${job.data.crawlId} completed`));
    worker.on('failed', (job, err) => console.error(`Crawl ${job?.data.crawlId} failed:`, err.message));
    async function shutdown() {
        clearInterval(retentionTimer);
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
module.exports = { processCrawl, purgeExpiredCrawls, startWorker };
