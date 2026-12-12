const pool = require('./db');
const { crawlQueue } = require('./queue');

// Returns why the account may not start this crawl now, or null. Status 429 means it may work later.
async function quotaProblem(userId, { maxPages, maxDepth }) {
    const { rows } = await pool.query(`SELECT u.daily_crawl_limit,u.max_concurrent_crawls,u.max_pages_per_crawl,u.max_depth,
        (SELECT count(*)::int FROM crawls c WHERE c.user_id=u.id AND c.created_at >= date_trunc('day',now())) AS today_count,
        (SELECT count(*)::int FROM crawls c WHERE c.user_id=u.id AND c.status IN ('queued','running')) AS active_count
        FROM users u WHERE u.id=$1`, [userId]);
    if (!rows.length) return { status: 401, code: 'UNAUTHENTICATED', message: 'Account no longer exists' };
    const [limits] = rows;
    if (maxPages > limits.max_pages_per_crawl || maxDepth > limits.max_depth) return { status: 400, code: 'PLAN_LIMIT', message: 'Requested crawl exceeds account limits' };
    if (limits.today_count >= limits.daily_crawl_limit) return { status: 429, code: 'DAILY_QUOTA', message: 'Daily crawl quota exceeded' };
    if (limits.active_count >= limits.max_concurrent_crawls) return { status: 429, code: 'CONCURRENCY_LIMIT', message: 'Too many active crawls' };
    return null;
}

// The job id is the crawl id, so adding the same crawl twice has no effect.
const enqueueCrawl = (crawl) => crawlQueue.add('crawl',
    { crawlId: crawl.id, url: crawl.url, maxPages: crawl.max_pages, maxDepth: crawl.max_depth },
    { jobId: crawl.id, attempts: 3, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: 100, removeOnFail: 500 });

// Page count is bounded by max_pages (at most 500 rows).
const loadPages = async (crawlId) => (await pool.query('SELECT url,status_code,response_time_ms,page_title,checks FROM crawl_pages WHERE crawl_id=$1 ORDER BY id', [crawlId])).rows;

module.exports = { quotaProblem, enqueueCrawl, loadPages };
