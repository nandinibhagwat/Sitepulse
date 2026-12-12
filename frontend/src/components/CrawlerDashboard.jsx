import { useCallback, useEffect, useState } from 'react';
import * as api from '../api';
import { FREQUENCIES } from '../frequencies';
import AlertSettings from './AlertSettings';
import AuditReport from './AuditReport';
import AuthForm from './AuthForm';
import CrawlHistory from './CrawlHistory';
import ScheduleList from './ScheduleList';

const POLL_MS = 1500;
// The selected scan is kept in the address, so that an alert can link to its report.
const scanInAddress = () => new URLSearchParams(window.location.search).get('scan');
const showInAddress = (id) => window.history.replaceState(null, '', id ? `?scan=${encodeURIComponent(id)}` : window.location.pathname);
const isFinished = (crawl) => ['completed', 'failed', 'cancelled'].includes(crawl.status);

export default function CrawlerDashboard() {
    const [token, setToken] = useState(api.getToken);
    const [notice, setNotice] = useState('');
    const [crawls, setCrawls] = useState([]);
    const [schedules, setSchedules] = useState([]);
    const [webhook, setWebhook] = useState(null);
    const [selectedId, setSelectedId] = useState(scanInAddress);
    const [crawl, setCrawl] = useState(null);
    const [report, setReport] = useState(null);
    const [comparison, setComparison] = useState(null);
    const [options, setOptions] = useState({ url: '', maxPages: 50, maxDepth: 3 });
    const [everyDays, setEveryDays] = useState(0);
    const [submitting, setSubmitting] = useState(false);

    const signOut = useCallback((message = '') => {
        api.clearToken();
        setToken('');
        setCrawls([]);
        setSchedules([]);
        setWebhook(null);
        setCrawl(null);
        setReport(null);
        setComparison(null);
        setNotice(message);
    }, []);

    // After an expired session, signing in again returns to the same scan.
    const handleError = useCallback((error) => {
        if (error instanceof api.SessionExpiredError) signOut(error.message);
        else setNotice(error.message);
    }, [signOut]);

    const refreshHistory = useCallback(() => Promise.all([
        api.listCrawls().then(setCrawls),
        api.listSchedules().then(setSchedules),
        api.getAlertWebhook().then(setWebhook),
    ]).catch(handleError), [handleError]);

    useEffect(() => { if (token) refreshHistory(); }, [token, refreshHistory]);

    // Follow the selected crawl until it finishes, then load its report.
    useEffect(() => {
        if (!token || !selectedId) return undefined;
        let active = true;
        let timer;
        const poll = async () => {
            try {
                const current = await api.getCrawl(selectedId);
                if (!active) return;
                setCrawl(current);
                if (!isFinished(current)) { timer = setTimeout(poll, POLL_MS); return; }
                refreshHistory();
                if (current.status !== 'completed') return;
                const [loaded, changes] = await Promise.all([api.getReport(selectedId), api.getComparison(selectedId)]);
                if (!active) return;
                setReport(loaded);
                setComparison(changes);
            } catch (error) { if (active) handleError(error); }
        };
        poll();
        return () => { active = false; clearTimeout(timer); };
    }, [token, selectedId, handleError, refreshHistory]);

    const select = (id) => {
        if (id === selectedId) return;
        setNotice('');
        setCrawl(null);
        setReport(null);
        setComparison(null);
        setSelectedId(id);
        showInAddress(id);
    };

    const submit = async (event) => {
        event.preventDefault();
        setSubmitting(true);
        setNotice('');
        try {
            const created = everyDays ? (await api.createSchedule({ ...options, everyDays })).crawl : await api.startCrawl(options);
            if (created) select(created.id);
            setEveryDays(0);
            refreshHistory();
        } catch (error) { handleError(error); }
        finally { setSubmitting(false); }
    };

    const removeSchedule = async (id) => {
        setNotice('');
        try { await api.removeSchedule(id); refreshHistory(); } catch (error) { handleError(error); }
    };

    // Returns whether the address was saved.
    const saveWebhook = async (url) => {
        setNotice('');
        try { setWebhook(await api.saveAlertWebhook(url)); return true; } catch (error) { handleError(error); return false; }
    };

    const removeWebhook = async () => {
        setNotice('');
        try { await api.removeAlertWebhook(); setWebhook(null); } catch (error) { handleError(error); }
    };

    const setNumber = (name) => (event) => setOptions({ ...options, [name]: event.target.valueAsNumber });

    return (
        <main>
            <header className="topbar">
                <h1>SitePulse</h1>
                {token && <button type="button" className="link" onClick={() => { signOut(); setSelectedId(null); showInAddress(null); }}>Sign out</button>}
            </header>
            {notice && <p className="notice" role="alert">{notice}</p>}
            {!token ? <AuthForm onSignedIn={(value) => { api.saveToken(value); setNotice(''); setToken(value); }} /> : <>
                <form className="card scan-form" onSubmit={submit}>
                    <label className="grow">Website URL
                        <input type="url" placeholder="https://example.com" value={options.url} onChange={(event) => setOptions({ ...options, url: event.target.value })} required />
                    </label>
                    <label>Max pages
                        <input type="number" min="1" max="500" value={Number.isNaN(options.maxPages) ? '' : options.maxPages} onChange={setNumber('maxPages')} required />
                    </label>
                    <label>Max depth
                        <input type="number" min="0" max="10" value={Number.isNaN(options.maxDepth) ? '' : options.maxDepth} onChange={setNumber('maxDepth')} required />
                    </label>
                    <label>Repeat
                        <select value={everyDays} onChange={(event) => setEveryDays(Number(event.target.value))}>
                            <option value={0}>Never</option>
                            {Object.entries(FREQUENCIES).map(([days, name]) => <option key={days} value={days}>{name}</option>)}
                        </select>
                    </label>
                    <button type="submit" disabled={submitting}>Start audit</button>
                </form>
                <div className="layout">
                    <div className="content">
                        {schedules.length > 0 && <ScheduleList schedules={schedules} onRemove={removeSchedule} />}
                        {(schedules.length > 0 || webhook) && <AlertSettings webhook={webhook} onSave={saveWebhook} onRemove={removeWebhook} />}
                        <CrawlHistory crawls={crawls} selectedId={selectedId} onSelect={select} />
                    </div>
                    <div className="content">
                        {crawl && !isFinished(crawl) && <section className="card" role="status">
                            <div className="report-head">
                                <h2>{crawl.status === 'queued' ? 'Waiting to start' : 'Scanning'} {crawl.normalized_host}</h2>
                                <button type="button" className="secondary" onClick={() => api.cancelCrawl(crawl.id).catch(handleError)}>Cancel</button>
                            </div>
                            <progress value={crawl.pages_completed} max={crawl.max_pages} aria-label="Pages scanned" />
                            <p className="hint">{crawl.pages_completed} pages scanned (limit {crawl.max_pages})</p>
                        </section>}
                        {crawl?.status === 'cancelled' && <section className="card"><h2>Scan cancelled</h2><p>Start a new audit to get a report.</p></section>}
                        {crawl?.status === 'failed' && <section className="card"><h2>Scan failed</h2><p>{crawl.error || 'The scan could not be completed.'}</p></section>}
                        {report && <AuditReport key={report.crawl.id} report={report} comparison={comparison} onDownload={() => api.downloadCsv(report.crawl.id).catch(handleError)} />}
                        {!selectedId && <section className="card"><h2>No scan selected</h2><p>Start an audit, or open one from your history.</p></section>}
                    </div>
                </div>
            </>}
        </main>
    );
}
