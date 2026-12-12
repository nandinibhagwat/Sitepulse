const test = require('node:test');
const assert = require('node:assert/strict');
const { buildReport, CHECKS } = require('../report');
const { csvLine, pageExportRow, EXPORT_COLUMNS } = require('../csvExport');

const check = (name, status, url = 'https://e.com/') => ({ check: name, status, message: `${name} ${status}`, url, recommendation: status === 'pass' ? null : `fix ${name}` });
const page = (url, checks) => ({ url, status_code: 200, response_time_ms: 10, page_title: 'T', checks });
const crawl = { id: '1', url: 'https://e.com/', status: 'completed', site_audit: { checks: [check('sitemap', 'pass')], coverage: { links_checked: 1 } } };

test('score is 100 when everything passes and is derivable from the breakdown otherwise', () => {
    assert.equal(buildReport(crawl, [page('https://e.com/', [check('title', 'pass')])]).summary.score, 100);
    const report = buildReport(crawl, [
        page('https://e.com/', [check('title', 'pass'), check('h1', 'warning')]),
        page('https://e.com/b', [check('title', 'fail', 'https://e.com/b'), check('h1', 'warning', 'https://e.com/b')]),
    ]);
    const earned = CHECKS.title.weight / 2 + CHECKS.h1.weight / 2 + CHECKS.sitemap.weight;
    const possible = CHECKS.title.weight + CHECKS.h1.weight + CHECKS.sitemap.weight;
    assert.equal(report.summary.score, Math.round(100 * earned / possible));
    assert.equal(report.breakdown.reduce((sum, row) => sum + row.pointsEarned, 0), earned);
    assert.deepEqual([report.summary.critical, report.summary.warnings, report.summary.issues], [1, 2, 3]);
});

test('recommended actions are grouped, with critical issues first', () => {
    const { recommendedActions } = buildReport(crawl, ['a', 'b', 'c'].map((path) => {
        const url = `https://e.com/${path}`;
        return page(url, [check('image_alt', 'warning', url), check('title', path === 'a' ? 'fail' : 'pass', url)]);
    }));
    assert.deepEqual(recommendedActions.map((action) => [action.check, action.severity, action.affectedUrls.length]), [['title', 'critical', 1], ['image_alt', 'warning', 3]]);
});

test('crawls stored before checks existed have no score instead of a made-up one', () => {
    const report = buildReport({ ...crawl, site_audit: null }, [page('https://e.com/', null)]);
    assert.equal(report.hasChecks, false);
    assert.equal(report.summary.score, null);
    assert.equal(report.summary.pagesCrawled, 1);
});

test('CSV cells are quoted and page text cannot become a spreadsheet formula', () => {
    const row = pageExportRow({ ...page('https://e.com/', [check('title', 'fail'), check('h1', 'warning')]), page_title: '=HYPERLINK("http://evil")', meta_desc: 'a, "b"', h1_present: true, has_analytics: 'None' });
    assert.equal(row.length, EXPORT_COLUMNS.length);
    const line = csvLine(row);
    assert.ok(line.includes(`"'=HYPERLINK(""http://evil"")"`));
    assert.ok(line.includes('"a, ""b"""'));
    assert.ok(line.endsWith('"1","1","title fail | h1 warning"\r\n'));
    assert.equal(csvLine([-5]), '"-5"\r\n');
});
