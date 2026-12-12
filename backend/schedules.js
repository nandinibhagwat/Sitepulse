const pool = require('./db');
const { quotaProblem, enqueueCrawl } = require('./crawls');

const COLUMNS = 'id,url,normalized_host,max_pages,max_depth,every_days,next_run_at,waiting_reason,created_at';

async function listSchedules(userId) {
    return (await pool.query(`SELECT ${COLUMNS} FROM schedules WHERE user_id=$1 ORDER BY created_at DESC`, [userId])).rows;
}

// Returns undefined when the account has no room for another schedule.
async function createSchedule(userId, { url, normalizedHost, maxPages, maxDepth, everyDays }) {
    const { rows } = await pool.query(`INSERT INTO schedules (user_id,url,normalized_host,max_pages,max_depth,every_days)
        SELECT u.id,$2,$3,$4,$5,$6 FROM users u
        WHERE u.id=$1 AND (SELECT count(*) FROM schedules s WHERE s.user_id=u.id) < u.max_schedules
        RETURNING id`, [userId, url, normalizedHost, maxPages, maxDepth, everyDays]);
    return rows[0]?.id;
}

async function deleteSchedule(userId, id) {
    return (await pool.query('DELETE FROM schedules WHERE id=$1 AND user_id=$2', [id, userId])).rowCount > 0;
}

// Starts the scan of a due schedule. A scan that a quota holds back stays due and is tried again later.
async function startIfDue(id) {
    const { rows: [schedule] } = await pool.query('SELECT user_id,max_pages,max_depth FROM schedules WHERE id=$1 AND next_run_at <= now()', [id]);
    if (!schedule) return null;
    const problem = await quotaProblem(schedule.user_id, { maxPages: schedule.max_pages, maxDepth: schedule.max_depth });
    if (problem) {
        await pool.query('UPDATE schedules SET waiting_reason=$2 WHERE id=$1', [id, problem.message]);
        return null;
    }
    // One statement moves the schedule on and creates the crawl, so a run is neither lost nor started
    // twice when several workers look at once. Runs missed while no worker was up are skipped.
    const { rows: [crawl] } = await pool.query(`WITH due AS (
            UPDATE schedules SET waiting_reason=NULL, next_run_at = next_run_at + every_days * interval '24 hours'
                * (floor(extract(epoch FROM now() - next_run_at) / (every_days * 86400)) + 1)
            WHERE id=$1 AND next_run_at <= now() RETURNING *
        )
        INSERT INTO crawls (user_id,url,normalized_host,status,max_pages,max_depth,schedule_id)
        SELECT user_id,url,normalized_host,'queued',max_pages,max_depth,id FROM due RETURNING *`, [id]);
    return crawl || null;
}

// Adds scheduled crawls to the queue. This repeats safely, so a crawl that Redis
// missed is picked up the next time.
async function enqueueScheduledCrawls() {
    const { rows } = await pool.query("SELECT * FROM crawls WHERE schedule_id IS NOT NULL AND status='queued'");
    for (const crawl of rows) await enqueueCrawl(crawl);
}

async function runDueSchedules() {
    const { rows } = await pool.query('SELECT id FROM schedules WHERE next_run_at <= now() ORDER BY next_run_at');
    let started = 0;
    for (const { id } of rows) if (await startIfDue(id)) started += 1;
    await enqueueScheduledCrawls();
    return started;
}

module.exports = { listSchedules, createSchedule, deleteSchedule, startIfDue, runDueSchedules };
