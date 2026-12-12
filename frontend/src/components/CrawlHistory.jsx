const formatDate = (value) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export default function CrawlHistory({ crawls, selectedId, onSelect }) {
    return (
        <section className="card history" aria-labelledby="history-title">
            <h2 id="history-title">Scan history</h2>
            {!crawls.length && <p className="hint">Your scans will appear here.</p>}
            <ul>
                {crawls.map((crawl) => (
                    <li key={crawl.id}>
                        <button type="button" aria-current={crawl.id === selectedId} onClick={() => onSelect(crawl.id)}>
                            <span className="history-host">{crawl.normalized_host}</span>
                            <span className="hint">{formatDate(crawl.created_at)} · {crawl.pages_completed} pages</span>
                            <span className={`badge ${crawl.status}`}>{crawl.status}</span>
                        </button>
                    </li>
                ))}
            </ul>
        </section>
    );
}
