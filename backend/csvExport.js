const EXPORT_COLUMNS = ['url', 'status_code', 'response_time_ms', 'page_title', 'meta_desc', 'h1_present', 'has_analytics', 'critical_issues', 'warnings', 'issues'];

// Titles and descriptions come from the audited site. A cell that starts with
// one of these characters would run as a formula when opened in a spreadsheet.
const FORMULA_START = /^[=+\-@\t\r]/;

function csvCell(value) {
    const text = String(value ?? '');
    const safe = typeof value === 'string' && FORMULA_START.test(text) ? `'${text}` : text;
    return `"${safe.replaceAll('"', '""')}"`;
}

const csvLine = (values) => values.map(csvCell).join(',') + '\r\n';

function pageExportRow(page) {
    const issues = (page.checks || []).filter((check) => check.status !== 'pass');
    return [
        page.url, page.status_code, page.response_time_ms, page.page_title, page.meta_desc, page.h1_present, page.has_analytics,
        issues.filter((check) => check.status === 'fail').length,
        issues.filter((check) => check.status === 'warning').length,
        issues.map((check) => check.message).join(' | '),
    ];
}

module.exports = { EXPORT_COLUMNS, csvLine, pageExportRow };
