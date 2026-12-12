// Compares two completed crawls of the same site. Pure: no database, no clock.

const { buildReport, collectResults, CHECKS } = require('./report');

const SEVERITY = { pass: 0, warning: 1, fail: 2 };
const keyOf = (result) => `${result.check}|${result.url}`;

// One entry per check and URL, keeping the most serious result.
function index(results) {
    const byKey = new Map();
    for (const result of results) {
        const known = byKey.get(keyOf(result));
        if (!known || SEVERITY[result.status] > SEVERITY[known.status]) byKey.set(keyOf(result), result);
    }
    return byKey;
}

function describe(result, previousStatus) {
    return {
        check: result.check, label: CHECKS[result.check]?.label || result.check, url: result.url,
        status: result.status, message: result.message, ...(previousStatus && { previousStatus }),
    };
}

function compareCrawls(previous, current) {
    const before = index(collectResults(previous.crawl, previous.pages));
    const after = index(collectResults(current.crawl, current.pages));
    const urls = ({ pages }) => new Set(pages.map((page) => page.url));
    const [oldUrls, newUrls] = [urls(previous), urls(current)];
    const loaded = ({ pages }) => new Set(pages.filter((page) => page.status_code >= 200 && page.status_code < 400).map((page) => page.url));
    const [loadedBefore, loadedNow] = [loaded(previous), loaded(current)];

    // An issue is resolved only if the newer crawl looked again and found nothing.
    // Broken links are stored under the link target, which has no passing result of its own.
    const passes = (issue, results, loadedUrls) => (issue.check === 'broken_links'
        ? loadedUrls.has(issue.url)
        : results.get(keyOf(issue))?.status === 'pass');

    const changes = { newIssues: [], worsened: [], improved: [], resolved: [], notRechecked: [] };
    let unchanged = 0;
    for (const [key, result] of after) {
        if (result.status === 'pass') continue;
        const earlier = before.get(key)?.status;
        if (!earlier || earlier === 'pass') {
            changes.newIssues.push({
                ...describe(result),
                onNewPage: newUrls.has(result.url) && !oldUrls.has(result.url),
                // False when the earlier crawl did not run this check here, so the issue may be older.
                passedBefore: passes(result, before, loadedBefore),
            });
        }
        else if (SEVERITY[result.status] > SEVERITY[earlier]) changes.worsened.push(describe(result, earlier));
        else if (SEVERITY[result.status] < SEVERITY[earlier]) changes.improved.push(describe(result, earlier));
        else unchanged += 1;
    }
    for (const [key, issue] of before) {
        const stillFound = after.has(key) && after.get(key).status !== 'pass';
        if (issue.status === 'pass' || stillFound) continue;
        changes[passes(issue, after, loadedNow) ? 'resolved' : 'notRechecked'].push(describe(issue));
    }
    const weightOf = (issue) => CHECKS[issue.check]?.weight || 1;
    for (const list of Object.values(changes)) {
        list.sort((a, b) => SEVERITY[b.status] - SEVERITY[a.status] || weightOf(b) - weightOf(a) || a.url.localeCompare(b.url));
    }

    const summarize = ({ crawl, pages }) => {
        const { summary } = buildReport(crawl, pages);
        return { id: crawl.id, createdAt: crawl.created_at, score: summary.score, pagesCrawled: summary.pagesCrawled, critical: summary.critical, warnings: summary.warnings };
    };
    const [from, to] = [summarize(previous), summarize(current)];
    return {
        previous: from,
        current: to,
        scoreChange: from.score === null || to.score === null ? null : to.score - from.score,
        // Different limits reach different pages, which moves the score by itself.
        sameLimits: previous.crawl.max_pages === current.crawl.max_pages && previous.crawl.max_depth === current.crawl.max_depth,
        ...changes,
        unchanged,
        pagesAdded: [...newUrls].filter((url) => !oldUrls.has(url)),
        pagesRemoved: [...oldUrls].filter((url) => !newUrls.has(url)),
    };
}

// One slow answer says little about a site, and it would raise alerts at random.
const NOT_ALERTED = new Set(['response_time']);

// The problems to alert about: those that the earlier scan looked for and did not find. A scan that
// stops at a limit reaches slightly different pages each time, so a page it did not reach may have
// had the problem already.
function newProblems(comparison, previousCrawl) {
    const coverage = previousCrawl.site_audit?.coverage;
    const sawWholeSite = Boolean(coverage) && !coverage.timed_out && coverage.links_unchecked <= coverage.blocked_by_robots;
    return [...comparison.worsened, ...comparison.newIssues.filter((issue) => issue.passedBefore || (issue.onNewPage && sawWholeSite))]
        .filter((issue) => !NOT_ALERTED.has(issue.check));
}

module.exports = { compareCrawls, newProblems };
