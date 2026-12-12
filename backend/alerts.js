const pool = require('./db');
const webhook = require('./webhook');
const { compareCrawls, newProblems } = require('./compare');
const { loadPages } = require('./crawls');

const MAX_ATTEMPTS = 5;
const LISTED_IN_TEXT = 5;
const LISTED_IN_DATA = 50;

// Cuts between whole characters: PostgreSQL refuses JSON that contains half of an emoji.
const shorten = (text) => (text.length > 200 ? `${text.slice(0, 199).toWellFormed().replace(/\uFFFD$/, '')}…` : text);
const reportUrl = (crawlId) => (process.env.DASHBOARD_URL ? `${process.env.DASHBOARD_URL.replace(/\/+$/, '')}/?scan=${crawlId}` : null);
const withReportLink = (lines, crawl) => [...lines, reportUrl(crawl.id) && `Report: ${reportUrl(crawl.id)}`].filter(Boolean).join('\n');

// `text` stays under the 2,000 characters that Discord accepts.
function problemsMessage(crawl, problems, comparison) {
    const [before, now] = [comparison.previous.score, comparison.current.score];
    const hidden = problems.length - LISTED_IN_TEXT;
    return {
        event: 'new_problems', scanId: crawl.id, url: crawl.url, reportUrl: reportUrl(crawl.id),
        previousScore: before, score: now, problemCount: problems.length,
        problems: problems.slice(0, LISTED_IN_DATA).map(({ check, label, status, url, message }) => ({ check, label, status, url, message })),
        text: withReportLink([
            `SitePulse found ${problems.length} new problem${problems.length === 1 ? '' : 's'} on ${shorten(crawl.url)}`,
            before !== null && now !== null && `Score: ${before} → ${now}`,
            ...problems.slice(0, LISTED_IN_TEXT).map((problem) => `• ${problem.label} (${problem.status === 'fail' ? 'critical' : 'warning'}): ${shorten(problem.url)}`),
            hidden > 0 && `…and ${hidden} more`,
        ], crawl),
    };
}

function failedMessage(crawl) {
    // Other errors can contain technical details that should not leave the system.
    const reason = /^The site could not be reached/.test(crawl.error) ? 'the site did not answer' : 'the scan did not finish';
    return {
        event: 'scan_failed', scanId: crawl.id, url: crawl.url, reportUrl: reportUrl(crawl.id),
        text: withReportLink([`SitePulse could not scan ${shorten(crawl.url)}: ${reason}.`], crawl),
    };
}

async function checkScan(crawl) {
    const failed = crawl.status === 'failed';
    const { rows: [previous] } = await pool.query(`SELECT * FROM crawls WHERE schedule_id=$1 AND created_at < $2 AND status=ANY($3)
        ORDER BY created_at DESC LIMIT 1`, [crawl.schedule_id, crawl.created_at, failed ? ['completed', 'failed'] : ['completed']]);
    let problems = [];
    let message = null;
    if (failed) {
        // A site that stays down raises one alert, not one for every scan.
        if (previous?.status !== 'failed') message = failedMessage(crawl);
    } else if (previous) {
        const [previousPages, pages] = await Promise.all([loadPages(previous.id), loadPages(crawl.id)]);
        const comparison = compareCrawls({ crawl: previous, pages: previousPages }, { crawl, pages });
        problems = newProblems(comparison, previous);
        if (problems.length) message = problemsMessage(crawl, problems, comparison);
    }
    // One statement marks the scan as checked and saves its alert, so an alert is neither lost nor
    // saved twice when several workers look at once.
    const { rowCount } = await pool.query(`WITH checked AS (
            UPDATE crawls SET new_problems=$2 WHERE id=$1 AND new_problems IS NULL RETURNING id,user_id
        )
        INSERT INTO alerts (crawl_id,message) SELECT checked.id,$3::jsonb FROM checked JOIN users u ON u.id=checked.user_id
        WHERE $3::jsonb IS NOT NULL AND u.alert_webhook_url IS NOT NULL`, [crawl.id, problems.length, message && JSON.stringify(message)]);
    return rowCount;
}

// Compares each finished scheduled scan with the one before it, once. Returns the number of new alerts.
async function checkFinishedScans() {
    const { rows } = await pool.query(`SELECT * FROM crawls WHERE schedule_id IS NOT NULL AND new_problems IS NULL
        AND status IN ('completed','failed') ORDER BY created_at`);
    let created = 0;
    for (const crawl of rows) {
        try { created += await checkScan(crawl); }
        catch (err) { console.error(`Could not compare crawl ${crawl.id}:`, err.message); }
    }
    return created;
}

// Returns whether the alert was sent.
async function sendAlert(crawlId) {
    // Taking the alert also sets the time of the next try, in 5, 25, 125 and 625 minutes. If this
    // worker dies while sending, the alert is sent again then.
    const { rows: [alert] } = await pool.query(`UPDATE alerts a SET attempts=a.attempts+1,
            next_attempt_at=CASE WHEN a.attempts+1 < $2 THEN now() + interval '1 minute' * power(5, a.attempts+1) END
        FROM crawls c JOIN users u ON u.id=c.user_id
        WHERE a.crawl_id=$1 AND a.next_attempt_at <= now() AND c.id=a.crawl_id AND u.alert_webhook_url IS NOT NULL
        RETURNING a.message,u.alert_webhook_url AS url`, [crawlId, MAX_ATTEMPTS]);
    if (!alert) return false;
    const problem = await webhook.postJson(alert.url, webhook.bodyFor(alert.url, alert.message));
    if (problem) {
        console.error(`Alert for crawl ${crawlId} was not delivered: ${problem}`);
        await pool.query('UPDATE alerts SET last_error=$2 WHERE crawl_id=$1', [crawlId, problem]);
        return false;
    }
    await pool.query('UPDATE alerts SET sent_at=now(),next_attempt_at=NULL,last_error=NULL WHERE crawl_id=$1', [crawlId]);
    return true;
}

// Returns the number of alerts sent.
async function sendDueAlerts() {
    const { rows } = await pool.query('SELECT crawl_id FROM alerts WHERE next_attempt_at <= now() ORDER BY next_attempt_at LIMIT 20');
    const sent = await Promise.all(rows.map(({ crawl_id: id }) => sendAlert(id)));
    return sent.filter(Boolean).length;
}

// The address stays on the server. `lastError` is set while the newest alert is undelivered.
async function getWebhook(userId) {
    const { rows: [row] } = await pool.query(`SELECT u.alert_webhook_url AS url, (SELECT a.last_error FROM alerts a JOIN crawls c ON c.id=a.crawl_id
        WHERE c.user_id=u.id ORDER BY a.created_at DESC LIMIT 1) AS last_error FROM users u WHERE u.id=$1`, [userId]);
    return row?.url ? { host: new URL(row.url).host, lastError: row.last_error } : null;
}

// Saves the address, or removes it when `url` is null. Alerts that are still waiting go to the new address.
async function setWebhook(userId, url) {
    await pool.query(`WITH saved AS (UPDATE users SET alert_webhook_url=$2 WHERE id=$1)
        UPDATE alerts a SET last_error=NULL,next_attempt_at=CASE WHEN $2::text IS NOT NULL THEN a.next_attempt_at END
        FROM crawls c WHERE c.id=a.crawl_id AND c.user_id=$1`, [userId, url]);
}

// Resolves to null when the receiver accepted the message, or to the reason it did not.
const sendTest = (url) => webhook.postJson(url, webhook.bodyFor(url, {
    event: 'test', text: 'SitePulse alerts are on. A message will arrive here when a scheduled scan finds new problems or fails.',
}));

module.exports = { checkFinishedScans, sendDueAlerts, getWebhook, setWebhook, sendTest, MAX_ATTEMPTS };
