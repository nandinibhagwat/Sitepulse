const formatDate = (value) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const signed = (value) => (value > 0 ? `+${value}` : String(value).replace('-', '−'));

const GROUPS = [
    { key: 'newIssues', title: 'New issues', tone: 'critical', open: true },
    { key: 'worsened', title: 'Got worse', tone: 'critical', open: true },
    { key: 'improved', title: 'Partly fixed', tone: 'good' },
    { key: 'resolved', title: 'Resolved', tone: 'good' },
    { key: 'notRechecked', title: 'Not re-checked', tone: '', note: 'These pages were not loaded in this scan, so the issues may still exist.' },
];

export default function ScanComparison({ comparison }) {
    const { previous, current, scoreChange } = comparison;
    const groups = GROUPS.filter((group) => comparison[group.key].length);
    const onNewPages = comparison.newIssues.filter((issue) => issue.onNewPage).length;

    return (
        <section className="card">
            <h3>Changes since {formatDate(previous.createdAt)}</h3>
            {scoreChange !== null && <p>
                Score {previous.score} → {current.score}{' '}
                <strong className={scoreChange > 0 ? 'change-up' : scoreChange < 0 ? 'change-down' : ''}>({scoreChange === 0 ? 'no change' : signed(scoreChange)})</strong>
            </p>}
            {!comparison.sameLimits && <p className="hint">The two scans used different page or depth limits, which can change the score by itself.</p>}
            {groups.map(({ key, title, tone, open, note }) => (
                <details key={key} open={open && comparison[key].length <= 10}>
                    <summary><span className={`badge ${tone}`}>{title}</span> ({comparison[key].length})</summary>
                    {note && <p className="hint">{note}</p>}
                    {key === 'newIssues' && onNewPages > 0 && <p className="hint">{onNewPages} of these are on pages the earlier scan did not reach.</p>}
                    <ul className="findings">{comparison[key].map((issue) => (
                        <li key={issue.check + issue.url}><strong>{issue.label}</strong>: {issue.url}</li>
                    ))}</ul>
                </details>
            ))}
            <p className="hint">{groups.length === 0 && 'No issues appeared or were fixed. '}Unchanged issues: {comparison.unchanged}.</p>
        </section>
    );
}
