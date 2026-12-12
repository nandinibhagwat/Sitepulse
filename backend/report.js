// Turns stored check results into the audit report. Pure: no database, no clock.

// Weight = how much a check matters to the score. A check that did not run
// (for example, content checks on a 404 page) does not count for or against it.
const CHECKS = {
    http_status: { label: 'HTTP status', weight: 10 },
    broken_links: { label: 'Broken internal links', weight: 8 },
    https: { label: 'HTTPS', weight: 8 },
    title: { label: 'Page title', weight: 8 },
    robots_directives: { label: 'Indexing directives', weight: 6 },
    meta_description: { label: 'Meta description', weight: 5 },
    h1: { label: 'H1 heading', weight: 5 },
    canonical: { label: 'Canonical URL', weight: 4 },
    image_alt: { label: 'Image alt text', weight: 4 },
    response_time: { label: 'Response time', weight: 4 },
    robots_txt: { label: 'robots.txt', weight: 3 },
    sitemap: { label: 'XML sitemap', weight: 3 },
};
const CREDIT = { pass: 1, warning: 0.5, fail: 0 };
const round = (value) => Math.round(value * 10) / 10;

function summarizeCheck(id, results) {
    const { label, weight } = CHECKS[id] || { label: id, weight: 1 };
    const count = (status) => results.filter((result) => result.status === status).length;
    const credit = results.reduce((sum, result) => sum + (CREDIT[result.status] ?? 0), 0) / results.length;
    return {
        check: id, label, weight,
        passed: count('pass'), warnings: count('warning'), critical: count('fail'),
        pointsEarned: round(weight * credit), credit,
    };
}

// The score is the weighted share of checks that passed; a warning earns half.
// `breakdown` carries every term, so the number can be re-derived by hand.
function scoreOf(breakdown) {
    const possible = breakdown.reduce((sum, entry) => sum + entry.weight, 0);
    if (!possible) return null;
    return Math.round(100 * breakdown.reduce((sum, entry) => sum + entry.weight * entry.credit, 0) / possible);
}

function recommendedActions(issues) {
    const actions = new Map();
    for (const issue of issues) {
        const key = `${issue.check}|${issue.recommendation}`;
        const action = actions.get(key) || {
            check: issue.check, label: CHECKS[issue.check]?.label || issue.check,
            severity: 'warning', recommendation: issue.recommendation, affectedUrls: [],
        };
        if (issue.status === 'fail') action.severity = 'critical';
        if (!action.affectedUrls.includes(issue.url)) action.affectedUrls.push(issue.url);
        actions.set(key, action);
    }
    const weightOf = (action) => CHECKS[action.check]?.weight || 1;
    return [...actions.values()].sort((a, b) => (
        (b.severity === 'critical') - (a.severity === 'critical')
        || weightOf(b) * b.affectedUrls.length - weightOf(a) * a.affectedUrls.length
    ));
}

const siteChecksOf = (crawl) => crawl.site_audit?.checks || [];
const collectResults = (crawl, pages) => [...pages.flatMap((page) => page.checks || []), ...siteChecksOf(crawl)];

function buildReport(crawl, pages) {
    const siteChecks = siteChecksOf(crawl);
    const results = collectResults(crawl, pages);
    const issues = results.filter((result) => result.status !== 'pass');

    const byCheck = new Map();
    for (const result of results) {
        if (!byCheck.has(result.check)) byCheck.set(result.check, []);
        byCheck.get(result.check).push(result);
    }
    const breakdown = [...byCheck].map(([id, checkResults]) => summarizeCheck(id, checkResults))
        .sort((a, b) => b.critical - a.critical || b.warnings - a.warnings || b.weight - a.weight);

    return {
        crawl: { id: crawl.id, url: crawl.url, status: crawl.status, createdAt: crawl.created_at, completedAt: crawl.completed_at },
        // Crawls stored before checks were recorded have pages but nothing to score.
        hasChecks: results.length > 0,
        summary: {
            score: scoreOf(breakdown),
            pagesCrawled: pages.length,
            issues: issues.length,
            critical: issues.filter((issue) => issue.status === 'fail').length,
            warnings: issues.filter((issue) => issue.status === 'warning').length,
            passed: results.length - issues.length,
        },
        coverage: crawl.site_audit?.coverage || null,
        breakdown: breakdown.map(({ credit, ...entry }) => entry),
        recommendedActions: recommendedActions(issues),
        siteChecks,
        pages: pages.map((page) => {
            const found = (page.checks || []).filter((check) => check.status !== 'pass');
            return {
                url: page.url, statusCode: page.status_code, responseTimeMs: page.response_time_ms, title: page.page_title,
                critical: found.filter((check) => check.status === 'fail').length,
                warnings: found.filter((check) => check.status === 'warning').length,
                issues: found,
            };
        }),
    };
}

module.exports = { buildReport, collectResults, CHECKS };
