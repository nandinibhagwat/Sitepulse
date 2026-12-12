const test = require('node:test');
const assert = require('node:assert/strict');
const { compareCrawls, newProblems } = require('../compare');

const HOME = 'https://e.com/';
const url = (path) => `${HOME}${path}`;
const check = (name, status, target) => ({ check: name, status, message: `${name} ${status}`, url: target, recommendation: null });
const page = (target, checks, status = 200) => ({
    url: target, status_code: status, response_time_ms: 5, page_title: 'T',
    checks: Object.entries(checks).map(([name, result]) => check(name, result, target)),
});
const scan = (id, pages, siteChecks = [], limits = {}) => ({
    crawl: { id, url: HOME, status: 'completed', created_at: id, max_pages: 10, max_depth: 2, ...limits, site_audit: { checks: siteChecks } }, pages,
});
const ids = (list) => list.map((issue) => `${issue.check} ${issue.url}`);

test('sorts issues into new, worsened, improved, resolved and unchanged', () => {
    const result = compareCrawls(
        scan('a', [page(HOME, { title: 'pass', h1: 'warning', canonical: 'fail', image_alt: 'warning', https: 'fail' })]),
        scan('b', [page(HOME, { title: 'fail', h1: 'pass', canonical: 'warning', image_alt: 'warning', https: 'fail' })]),
    );
    assert.deepEqual(ids(result.newIssues), [`title ${HOME}`]);
    assert.deepEqual(ids(result.resolved), [`h1 ${HOME}`]);
    assert.deepEqual(result.improved.map((issue) => [issue.check, issue.previousStatus, issue.status]), [['canonical', 'fail', 'warning']]);
    assert.deepEqual(result.worsened, []);
    assert.equal(result.unchanged, 2);
    assert.equal(result.scoreChange, result.current.score - result.previous.score);
});

test('an issue on a page that was not crawled or failed to load is not called resolved', () => {
    const result = compareCrawls(
        scan('a', [page(HOME, {}), page(url('gone'), { title: 'fail' }), page(url('down'), { http_status: 'pass', h1: 'warning' })]),
        scan('b', [page(HOME, {}), page(url('down'), { http_status: 'fail' }, 500)]),
    );
    assert.deepEqual(result.resolved, []);
    assert.deepEqual(ids(result.notRechecked), [`title ${url('gone')}`, `h1 ${url('down')}`]);
    assert.deepEqual(ids(result.newIssues), [`http_status ${url('down')}`]);
    assert.deepEqual([result.pagesAdded, result.pagesRemoved], [[], [url('gone')]]);
});

test('a broken link is resolved only when its target loads', () => {
    const broken = [check('broken_links', 'fail', url('x')), check('broken_links', 'fail', url('y'))];
    const result = compareCrawls(
        scan('a', [page(HOME, {}), page(url('x'), {}, 404), page(url('y'), {}, 404)], broken),
        scan('b', [page(HOME, {}), page(url('x'), {})], [check('broken_links', 'pass', HOME)]),
    );
    assert.deepEqual(ids(result.resolved), [`broken_links ${url('x')}`]);
    assert.deepEqual(ids(result.notRechecked), [`broken_links ${url('y')}`]);
});

test('marks issues on pages the earlier scan did not reach, and different limits', () => {
    const result = compareCrawls(
        scan('a', [page(HOME, { title: 'pass' })]),
        scan('b', [page(HOME, { title: 'fail' }), page(url('new'), { title: 'fail' })], [], { max_pages: 50 }),
    );
    assert.deepEqual(result.newIssues.map((issue) => [issue.url, issue.onNewPage]), [[HOME, false], [url('new'), true]]);
    assert.deepEqual(result.pagesAdded, [url('new')]);
    assert.equal(result.sameLimits, false);
});

test('identical scans have no changes', () => {
    const pages = [page(HOME, { title: 'fail', h1: 'pass' })];
    const result = compareCrawls(scan('a', pages), scan('b', pages));
    assert.equal(result.scoreChange, 0);
    assert.equal(result.unchanged, 1);
    for (const list of ['newIssues', 'worsened', 'improved', 'resolved', 'notRechecked', 'pagesAdded', 'pagesRemoved']) assert.deepEqual(result[list], [], list);
});

const whole = { links_checked: 5, links_unchecked: 1, blocked_by_robots: 1, timed_out: false };
const withCoverage = (item, coverage) => { item.crawl.site_audit.coverage = coverage; return item; };
const problemsIn = (before, after) => ids(newProblems(compareCrawls(before, after), before.crawl));

test('alerts name issues that became worse and checks that used to pass, critical first', () => {
    assert.deepEqual(problemsIn(
        scan('a', [page(HOME, { title: 'warning', h1: 'pass', canonical: 'pass', image_alt: 'warning', https: 'fail' })]),
        scan('b', [page(HOME, { title: 'fail', h1: 'warning', canonical: 'fail', image_alt: 'warning', https: 'fail' })]),
    ), [`title ${HOME}`, `canonical ${HOME}`, `h1 ${HOME}`]);
});

test('a page that works again does not raise alerts for its old issues', () => {
    const before = scan('a', [page(url('x'), { http_status: 'fail' }, 503)], [], {});
    const after = scan('b', [page(url('x'), { http_status: 'pass', h1: 'warning' })]);
    assert.equal(compareCrawls(before, after).newIssues[0].passedBefore, false);
    assert.deepEqual(problemsIn(withCoverage(before, whole), after), []);
});

test('one slow answer does not raise an alert', () => {
    assert.deepEqual(problemsIn(scan('a', [page(HOME, { response_time: 'pass' })]), scan('b', [page(HOME, { response_time: 'warning' })])), []);
});

test('a page missing from the earlier scan counts only if that scan saw the whole site', () => {
    const before = () => scan('a', [page(HOME, {})]);
    const after = scan('b', [page(HOME, {}), page(url('new'), { title: 'fail' })]);
    assert.deepEqual(problemsIn(withCoverage(before(), whole), after), [`title ${url('new')}`]);
    assert.deepEqual(problemsIn(withCoverage(before(), { ...whole, links_unchecked: 2 }), after), []);
    assert.deepEqual(problemsIn(withCoverage(before(), { ...whole, timed_out: true }), after), []);
    assert.deepEqual(problemsIn(before(), after), []);
});

test('a link that breaks is a new problem only if its target loaded before', () => {
    const broken = [check('broken_links', 'fail', url('x'))];
    const after = scan('b', [page(HOME, {}), page(url('x'), {}, 404)], broken);
    assert.deepEqual(problemsIn(scan('a', [page(HOME, {}), page(url('x'), {})]), after), [`broken_links ${url('x')}`]);
    assert.deepEqual(problemsIn(scan('a', [page(HOME, {})]), after), []);
    assert.deepEqual(problemsIn(scan('a', [page(HOME, {}), page(url('x'), {}, 404)], broken), after), []);
});
