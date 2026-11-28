require('dotenv').config();
const { Worker } = require('bullmq');
const { spawn } = require('child_process');
const path = require('path');
const pool = require('./db');
const { connection } = require('./queue');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'sitepulse.py');

async function processCrawl(job) {
    const { crawlId, url, maxPages, maxDepth } = job.data;
    let child;
    const existingPages = await pool.query('SELECT count(*)::int AS count FROM crawl_pages WHERE crawl_id=$1', [crawlId]);
    let pagesCompleted = existingPages.rows[0].count;
    let cancelled = false;
    let stderr = '';
    let pageWrites = Promise.resolve();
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
                    const page = JSON.parse(line);
                    const inserted = await pool.query(`INSERT INTO crawl_pages (crawl_id,url,status_code,response_time_ms,page_title,h1_present,meta_desc,has_analytics)
                        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (crawl_id,url) DO NOTHING RETURNING id`,
                    [crawlId, page.url, page.status_code, page.response_time_ms, page.page_title, page.h1_present, page.meta_desc, page.has_analytics]);
                    if (inserted.rowCount) pagesCompleted += 1;
                    await pool.query("UPDATE crawls SET pages_completed=$2,pages_discovered=$2 WHERE id=$1 AND status='running'", [crawlId, pagesCompleted]);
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
                        const page = JSON.parse(finalLine);
                        const inserted = await pool.query(`INSERT INTO crawl_pages (crawl_id,url,status_code,response_time_ms,page_title,h1_present,meta_desc,has_analytics)
                            VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (crawl_id,url) DO NOTHING RETURNING id`,
                        [crawlId, page.url, page.status_code, page.response_time_ms, page.page_title, page.h1_present, page.meta_desc, page.has_analytics]);
                        if (inserted.rowCount) pagesCompleted += 1;
                        await pool.query("UPDATE crawls SET pages_completed=$2,pages_discovered=$2 WHERE id=$1 AND status='running'", [crawlId, pagesCompleted]);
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
        if (!started.rows.length) return;
        await runPython;
        if (cancelled) return;
        await pool.query("UPDATE crawls SET status='completed',completed_at=now() WHERE id=$1 AND status='running'", [crawlId]);
    } catch (err) {
        if (cancelled) return;
        const willRetry = job.attemptsMade + 1 < job.opts.attempts;
        await pool.query(`UPDATE crawls SET status=$2,error=$3,completed_at=CASE WHEN $2='failed' THEN now() ELSE NULL END
            WHERE id=$1 AND status <> 'cancelled'`, [crawlId, willRetry ? 'queued' : 'failed', err.message.slice(0, 2000)]);
        throw err;
    } finally {
        clearInterval(monitor);
        if (child && child.exitCode === null) child.kill('SIGTERM');
    }
}

const retentionDays = Math.max(1, Number(process.env.RETENTION_DAYS || 90));
async function purgeExpiredCrawls() {
    const result = await pool.query(`DELETE FROM crawls c WHERE c.status IN ('completed','failed','cancelled')
        AND c.created_at < now() - (COALESCE((SELECT u.retention_days FROM users u WHERE u.id=c.user_id), $1)::int * interval '1 day')`, [retentionDays]);
    if (result.rowCount) console.log(`Purged ${result.rowCount} expired crawls`);
}
function startWorker() {
    const worker = new Worker('sitepulse-crawls', processCrawl, {
        connection, concurrency: Number(process.env.WORKER_CONCURRENCY || 2),
        limiter: { max: Number(process.env.QUEUE_RATE_MAX || 10), duration: Number(process.env.QUEUE_RATE_DURATION_MS || 60000) },
    });
    purgeExpiredCrawls().catch((err) => console.error('Initial retention cleanup failed:', err.message));
    const retentionTimer = setInterval(() => purgeExpiredCrawls().catch((err) => console.error('Retention cleanup failed:', err.message)), 24 * 60 * 60 * 1000);
    worker.on('completed', (job) => console.log(`Crawl ${job.data.crawlId} completed`));
    worker.on('failed', (job, err) => console.error(`Crawl ${job?.data.crawlId} failed:`, err.message));
    async function shutdown() { clearInterval(retentionTimer); await worker.close(); await connection.quit(); await pool.end(); process.exit(0); }
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
    return worker;
}

if (require.main === module) startWorker();
module.exports = { processCrawl, purgeExpiredCrawls, startWorker };
