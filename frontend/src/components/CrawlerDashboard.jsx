import { useCallback, useEffect, useState } from 'react';

const API = import.meta.env.VITE_API_URL || 'http://localhost:5000';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(path, options, onUnauthorized) {
    const token = localStorage.getItem('sitepulse_token');
    const headers = { ...(options?.headers || {}) };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(`${API}${path}`, { ...options, headers });
    const payload = await response.json().catch(() => ({}));
    if (response.status === 401 && !path.startsWith('/api/v1/auth/')) {
        onUnauthorized?.();
        throw new Error('Your session has expired or is invalid. Please sign in again.');
    }
    if (!response.ok) throw new Error(payload.error?.message || 'Request failed');
    return payload;
}

const columns = [
    ['url', 'URL'], ['status_code', 'Status'], ['response_time_ms', 'Speed (ms)'],
    ['page_title', 'Title'], ['meta_desc', 'Description'], ['h1_present', 'H1'], ['has_analytics', 'Analytics'],
];

export default function CrawlerDashboard() {
    const [url, setUrl] = useState('');
    const [status, setStatus] = useState('');
    const [crawl, setCrawl] = useState(null);
    const [auditData, setAuditData] = useState([]);
    const [isLoading, setIsLoading] = useState(false);
    const [token, setToken] = useState(() => localStorage.getItem('sitepulse_token') || '');
    const [isCheckingSession, setIsCheckingSession] = useState(() => Boolean(localStorage.getItem('sitepulse_token')));
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [authMode, setAuthMode] = useState('login');

    const expireSession = useCallback(() => {
        localStorage.removeItem('sitepulse_token');
        setToken('');
        setCrawl(null);
        setAuditData([]);
        setIsLoading(false);
        setIsCheckingSession(false);
        setStatus('Your session has expired or is invalid. Sign in again to continue.');
    }, []);

    useEffect(() => {
        if (!token) return undefined;
        let active = true;
        request('/api/v1/crawls?limit=1', undefined, () => {
            if (active) expireSession();
        }).catch((error) => {
            if (active && !error.message.startsWith('Your session has expired')) {
                setStatus(`Could not validate the saved session: ${error.message}`);
            }
        }).finally(() => {
            if (active) setIsCheckingSession(false);
        });
        return () => { active = false; };
    }, [token, expireSession]);

    const authenticate = async (event) => {
        event.preventDefault();
        try {
            const response = await request(`/api/v1/auth/${authMode}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, password }),
            });
            localStorage.setItem('sitepulse_token', response.data.token);
            setToken(response.data.token);
            setIsCheckingSession(true);
            setStatus(`Signed in as ${response.data.user.email}`);
        } catch (error) { setStatus(`Authentication error: ${error.message}`); }
    };

    const handleCrawl = async (event) => {
        event.preventDefault();
        setIsLoading(true);
        setStatus('Submitting crawl…');
        setAuditData([]);
        setCrawl(null);
        try {
            const submitted = await request('/api/v1/crawls', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url, maxPages: 50, maxDepth: 3 }),
            }, expireSession);
            const crawlPath = submitted.links.self;
            let current;
            do {
                current = await request(crawlPath, undefined, expireSession);
                setCrawl(current.data);
                setStatus(`Crawl ${current.data.status}${current.data.pages_completed ? ` · ${current.data.pages_completed} pages` : ''}`);
                if (!['completed', 'failed', 'cancelled'].includes(current.data.status)) await sleep(1500);
            } while (!['completed', 'failed', 'cancelled'].includes(current.data.status));
            if (current.data.status === 'completed') {
                const pages = await request(`${submitted.links.pages}?limit=100`, undefined, expireSession);
                setAuditData(pages.data);
                setStatus(`Completed · ${pages.meta.count} pages audited`);
            } else {
                setStatus(`Crawl ${current.data.status}: ${current.data.error || 'No additional details'}`);
            }
        } catch (error) {
            if (!error.message.startsWith('Your session has expired')) setStatus(`Error: ${error.message}`);
        } finally {
            setIsLoading(false);
        }
    };

    const cancelCrawl = async () => {
        if (!crawl?.id) return;
        try {
            await request(`/api/v1/crawls/${crawl.id}/cancel`, { method: 'POST' }, expireSession);
            setStatus('Cancellation requested');
        } catch (error) { if (!error.message.startsWith('Your session has expired')) setStatus(`Error: ${error.message}`); }
    };

    const downloadCSV = async () => {
        try {
            const response = await fetch(`${API}/api/v1/crawls/${crawl?.id}/export.csv`, {
                headers: { Authorization: `Bearer ${token}` },
            });
            if (response.status === 401) {
                expireSession();
                return;
            }
            if (!response.ok) throw new Error('Could not download crawl export');
            const blob = await response.blob();
            const link = document.createElement('a');
            link.href = URL.createObjectURL(blob);
            link.download = `sitepulse-${crawl?.id || 'audit'}.csv`;
            link.click();
            URL.revokeObjectURL(link.href);
        } catch (error) {
            setStatus(error.message);
        }
    };

    return (
        <main style={{ padding: '2rem', maxWidth: '1100px', margin: '0 auto', fontFamily: 'sans-serif' }}>
            <h1>SitePulse website audit</h1>
            {status && <p role="status">{status}</p>}
            {!token ? <form onSubmit={authenticate} style={{ display: 'grid', gap: '10px', maxWidth: '420px' }}>
                <h2>{authMode === 'login' ? 'Sign in' : 'Create account'}</h2>
                <input type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="Email" required />
                <input type="password" autoComplete={authMode === 'login' ? 'current-password' : 'new-password'} value={password} onChange={(event) => setPassword(event.target.value)} placeholder="Password (12+ characters)" minLength={12} required />
                <button type="submit">{authMode === 'login' ? 'Sign in' : 'Register'}</button>
                <button type="button" onClick={() => setAuthMode(authMode === 'login' ? 'register' : 'login')}>{authMode === 'login' ? 'Create an account' : 'I already have an account'}</button>
            </form> : <>
            <button type="button" onClick={() => { localStorage.removeItem('sitepulse_token'); setToken(''); setCrawl(null); setAuditData([]); setIsCheckingSession(false); setStatus('Signed out.'); }}>Sign out</button>
            <form onSubmit={handleCrawl} style={{ display: 'flex', gap: '10px', marginBottom: '20px' }}>
                <input type="url" placeholder="https://example.com" value={url} onChange={(event) => setUrl(event.target.value)} required style={{ flex: 1, padding: '10px', fontSize: '16px' }} />
                <button type="submit" disabled={isLoading || isCheckingSession}>{isCheckingSession ? 'Checking session…' : isLoading ? 'Auditing…' : 'Start audit'}</button>
                {isLoading && crawl && !['completed', 'failed', 'cancelled'].includes(crawl.status) && <button type="button" onClick={cancelCrawl}>Cancel</button>}
            </form>
            {crawl && <p>Job {crawl.id} · {crawl.normalized_host} · {crawl.pages_completed}/{crawl.max_pages} pages</p>}
            {auditData.length > 0 && <section style={{ overflowX: 'auto' }}>
                <button onClick={downloadCSV}>Download CSV</button>
                <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: '12px' }}>
                    <thead><tr>{columns.map(([, label]) => <th key={label} style={{ textAlign: 'left', padding: '10px', borderBottom: '2px solid #ccc' }}>{label}</th>)}</tr></thead>
                    <tbody>{auditData.map((row) => <tr key={row.url}>{columns.map(([key]) => <td key={key} style={{ padding: '10px', borderBottom: '1px solid #ddd' }}>{String(row[key] ?? '')}</td>)}</tr>)}</tbody>
                </table>
            </section>}
            </>}
        </main>
    );
}
