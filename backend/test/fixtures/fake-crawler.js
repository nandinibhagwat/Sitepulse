// Stands in for sitepulse.py: prints the JSON Lines a crawl would produce.
// It is loaded by the test runner too, so it does nothing without a URL argument.
const url = process.argv[2];
if (url?.startsWith('https://')) {
    const emit = (record) => process.stdout.write(JSON.stringify(record) + '\n');
    const page = (path, status, title) => emit({
        type: 'page', url: url + path, status_code: status, response_time_ms: 5, page_title: title, h1_present: true, meta_desc: 'd', has_analytics: 'None',
        checks: [{ check: 'http_status', status: status ? 'pass' : 'fail', message: 'm', url: url + path, recommendation: status ? null : 'fix' }],
    });
    if (url.includes('down.test')) {
        page('', 0, 'Missing Title');
    } else {
        page('', 200, 'Ünïcode ✓');
        page('gone', 0, 'Missing Title');
    }
    emit({
        type: 'site', coverage: { links_checked: 1, links_unchecked: 0, blocked_by_robots: 0, timed_out: false },
        checks: [{ check: 'broken_links', status: 'fail', message: 'm', url: `${url}gone`, recommendation: 'fix link' }],
    });
}
