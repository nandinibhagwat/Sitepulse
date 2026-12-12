const API = import.meta.env.VITE_API_URL || 'http://localhost:5000';
const TOKEN_KEY = 'sitepulse_token';

export class SessionExpiredError extends Error {
    constructor() { super('Your session has expired. Sign in again to continue.'); }
}

export const getToken = () => localStorage.getItem(TOKEN_KEY) || '';
export const saveToken = (token) => localStorage.setItem(TOKEN_KEY, token);
export const clearToken = () => localStorage.removeItem(TOKEN_KEY);

async function send(path, options = {}) {
    const token = getToken();
    const headers = { ...(options.body ? { 'Content-Type': 'application/json' } : {}) };
    if (token) headers.Authorization = `Bearer ${token}`;
    let response;
    try { response = await fetch(`${API}${path}`, { ...options, headers }); }
    catch { throw new Error('The SitePulse API could not be reached. Check that it is running.'); }
    if (response.ok) return response;
    if (response.status === 401 && !path.startsWith('/api/v1/auth/')) throw new SessionExpiredError();
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload.error?.message || `The request failed (HTTP ${response.status})`);
}

const json = async (path, options) => (await send(path, options)).json();
const post = (path, body) => json(path, { method: 'POST', body: body && JSON.stringify(body) });

export const authenticate = async (mode, email, password) => (await post(`/api/v1/auth/${mode}`, { email, password })).data;
export const listCrawls = async () => (await json('/api/v1/crawls?limit=20')).data;
export const getCrawl = async (id) => (await json(`/api/v1/crawls/${id}`)).data;
export const getReport = async (id) => (await json(`/api/v1/crawls/${id}/report`)).data;
export const getComparison = async (id) => (await json(`/api/v1/crawls/${id}/compare`)).data;
export const startCrawl = async (options) => (await post('/api/v1/crawls', options)).data;
export const listSchedules = async () => (await json('/api/v1/schedules')).data;
export const createSchedule = async (options) => (await post('/api/v1/schedules', options)).data;
export const removeSchedule = (id) => send(`/api/v1/schedules/${id}`, { method: 'DELETE' });
export const getAlertWebhook = async () => (await json('/api/v1/alert-webhook')).data;
export const saveAlertWebhook = async (url) => (await json('/api/v1/alert-webhook', { method: 'PUT', body: JSON.stringify({ url }) })).data;
export const removeAlertWebhook = () => send('/api/v1/alert-webhook', { method: 'DELETE' });
export const cancelCrawl = (id) => post(`/api/v1/crawls/${id}/cancel`);

export async function downloadCsv(id) {
    const blob = await (await send(`/api/v1/crawls/${id}/export.csv`)).blob();
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `sitepulse-${id}.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
}
