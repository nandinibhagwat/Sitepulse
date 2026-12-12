import { useState } from 'react';
import ScanComparison from './ScanComparison';

const Stat = ({ value, label, tone = '' }) => (
    <div className={`stat ${tone}`}><strong>{value}</strong><span>{label}</span></div>
);

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

function Coverage({ coverage }) {
    const notes = [];
    if (coverage.timed_out) notes.push('The crawl reached its time limit, so these results are partial.');
    if (coverage.links_unchecked) notes.push(`${plural(coverage.links_unchecked, 'internal link')} not checked because of the page or depth limit, or robots.txt.`);
    return notes.map((note) => <p className="hint" key={note}>{note}</p>);
}

function UrlList({ urls }) {
    return (
        <details>
            <summary>{plural(urls.length, 'affected URL')}</summary>
            <ul className="urls">{urls.map((url) => <li key={url}>{url}</li>)}</ul>
        </details>
    );
}

export default function AuditReport({ report, comparison, onDownload }) {
    const [onlyIssues, setOnlyIssues] = useState(false);
    const { summary } = report;
    const pages = onlyIssues ? report.pages.filter((page) => page.issues.length) : report.pages;
    const siteIssues = report.siteChecks.filter((check) => check.status !== 'pass');

    return (
        <article className="report">
            <header className="card">
                <div className="report-head">
                    <div><h2>Website audit report</h2><p className="hint">{report.crawl.url}</p></div>
                    <div className="actions">
                        <button type="button" className="secondary" onClick={() => window.print()}>Print</button>
                        <button type="button" className="secondary" onClick={onDownload}>Download CSV</button>
                    </div>
                </div>
                <div className="stats">
                    {summary.score !== null && <Stat value={`${summary.score}/100`} label="Score" />}
                    <Stat value={summary.pagesCrawled} label="Pages crawled" />
                    <Stat value={summary.critical} label="Critical issues" tone="critical" />
                    <Stat value={summary.warnings} label="Warnings" tone="warning" />
                </div>
                {report.coverage && <Coverage coverage={report.coverage} />}
                {!report.hasChecks && <p className="hint">This scan ran before SEO checks were recorded. Run a new scan to get them.</p>}
            </header>

            {comparison && <ScanComparison comparison={comparison} />}

            {report.recommendedActions.length > 0 && <section className="card">
                <h3>Recommended actions</h3>
                <ol className="action-list">
                    {report.recommendedActions.map((action) => (
                        <li key={`${action.check}${action.recommendation}`}>
                            <span className={`badge ${action.severity}`}>{action.severity}</span> <strong>{action.label}</strong>
                            <p>{action.recommendation}</p>
                            <UrlList urls={action.affectedUrls} />
                        </li>
                    ))}
                </ol>
            </section>}

            {siteIssues.length > 0 && <section className="card">
                <h3>Site-wide findings</h3>
                <ul className="findings">{siteIssues.map((issue) => <li key={issue.check + issue.url}><strong>{issue.url}</strong><br />{issue.message}</li>)}</ul>
            </section>}

            {report.hasChecks && <section className="card">
                <h3>How the score is calculated</h3>
                <p className="hint">Each check earns its full points when it passes, half for a warning and none for a critical issue, averaged over every page it ran on.</p>
                <div className="table-wrap"><table>
                    <thead><tr><th>Check</th><th>Passed</th><th>Warnings</th><th>Critical</th><th>Points</th></tr></thead>
                    <tbody>{report.breakdown.map((row) => (
                        <tr key={row.check}><td>{row.label}</td><td>{row.passed}</td><td>{row.warnings}</td><td>{row.critical}</td><td>{row.pointsEarned} / {row.weight}</td></tr>
                    ))}</tbody>
                </table></div>
            </section>}

            <section className="card">
                <div className="report-head">
                    <h3>Page results</h3>
                    <label className="check"><input type="checkbox" checked={onlyIssues} onChange={(event) => setOnlyIssues(event.target.checked)} /> Only pages with issues</label>
                </div>
                <div className="table-wrap"><table>
                    <thead><tr><th>Page</th><th>Status</th><th>Time</th><th>Issues</th></tr></thead>
                    <tbody>{pages.map((page) => (
                        <tr key={page.url}>
                            <td className="page-cell"><strong>{page.title}</strong><br /><span className="hint">{page.url}</span></td>
                            <td>{page.statusCode || 'No response'}</td>
                            <td>{page.statusCode ? `${page.responseTimeMs} ms` : '–'}</td>
                            <td>{page.issues.length === 0 ? 'None' : <details>
                                <summary>{page.critical} critical, {plural(page.warnings, 'warning')}</summary>
                                <ul className="findings">{page.issues.map((issue) => <li key={issue.check}>{issue.message}</li>)}</ul>
                            </details>}</td>
                        </tr>
                    ))}</tbody>
                </table></div>
            </section>
        </article>
    );
}
