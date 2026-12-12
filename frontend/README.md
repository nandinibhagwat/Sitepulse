# SitePulse dashboard

React and Vite front end for the SitePulse API. See the [main README](../README.md) for the full setup.

```powershell
npm ci
npm run dev
```

Set `VITE_API_URL` when the API is not at `http://localhost:5000`.

- `src/api.js`: API client and session token
- `src/components/CrawlerDashboard.jsx`: page state and crawl polling
- `src/components/AuditReport.jsx`, `CrawlHistory.jsx`, `ScheduleList.jsx`, `AlertSettings.jsx`, `AuthForm.jsx`: views
