import { useState } from 'react';

export default function AlertSettings({ webhook, onSave, onRemove }) {
    const [url, setUrl] = useState('');
    const [busy, setBusy] = useState(false);

    const save = async (event) => {
        event.preventDefault();
        setBusy(true);
        if (await onSave(url)) setUrl('');
        setBusy(false);
    };

    return (
        <section className="card alerts" aria-labelledby="alerts-title">
            <h2 id="alerts-title">Alerts</h2>
            {webhook ? <>
                <p className="hint">A message is sent to <strong>{webhook.host}</strong> when a scheduled scan finds new problems or fails.</p>
                {webhook.lastError && <p className="badge warning">The last alert was not delivered: {webhook.lastError}</p>}
                <button type="button" className="link" onClick={onRemove}>Turn off alerts</button>
            </> : <form onSubmit={save}>
                <p className="hint">Get a message when a scheduled scan finds new problems or fails.</p>
                <label>Webhook address
                    <input type="url" placeholder="https://hooks.slack.com/…" pattern="https://.*" title="An address that starts with https://" autoComplete="off"
                        value={url} onChange={(event) => setUrl(event.target.value)} required />
                </label>
                <p className="hint">Slack, Discord or any service that accepts JSON. Saving sends a test message.</p>
                <button type="submit" className="secondary" disabled={busy}>{busy ? 'Sending a test…' : 'Turn on alerts'}</button>
            </form>}
        </section>
    );
}
