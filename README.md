# SitePulse

[![CI](https://github.com/nandinibhagwat/Sitepulse/actions/workflows/ci.yml/badge.svg)](https://github.com/nandinibhagwat/Sitepulse/actions/workflows/ci.yml)

Small technical faults pile up on a website without anyone noticing: a link breaks, a page loses its title, an image loads over HTTP. Checking every page by hand does not scale, and a bare score does not say what to fix.

SitePulse crawls a website and tells you what is wrong with it: broken links, missing metadata, insecure resources, slow pages and indexing problems. Every finding names the affected URL and how to fix it, and the score can be re-derived from the checks behind it.

![Audit report with score, issue counts, changes since the last scan and recommended actions, next to a weekly scheduled scan](docs/images/audit-report.png)

## Features

- **Asynchronous crawler** (Python, `aiohttp`): five concurrent workers, request pacing, timeouts, retries with backoff, and page, depth and time limits. One failing page becomes a finding; it does not stop the crawl.
- **12 technical SEO checks**, each returning pass, warning or critical with an explanation and a recommended fix.
- **Explainable score**: the report shows the points each check earned.
- **Scan comparison**: each report shows what changed since the last scan of the same site: new, worse, partly fixed and resolved issues.
- **Queued scans**: the API accepts a scan and returns at once; a separate worker runs it, with live progress, cancellation and retries.
- **Scheduled scans** every day, every week or every 30 days. Each report shows what changed since the scan before it.
- **Alerts** in Slack, Discord or your own service when a scheduled scan finds new problems or fails.
- **Scan history** for each account, with reports, CSV export and automatic retention cleanup.
- **SSRF protection**: every address, including each redirect hop, must be public before it is requested.
- **Monitoring**: Prometheus metrics and a provisioned Grafana dashboard.

## How it works

```mermaid
flowchart LR
    Browser[React dashboard] -->|REST + bearer token| API[Express API]
    API --> PG[(PostgreSQL)]
    API -->|job| Redis[(Redis + BullMQ)]
    Redis --> Worker[Node worker]
    Worker -->|spawns| Crawler[Python crawler + SEO checks]
    Crawler -->|JSON Lines| Worker
    Worker -->|pages, checks, progress| PG
    Crawler --> Web[Audited website]
```

1. The API validates the URL and the account's quota, stores the crawl and queues a job.
2. A worker starts the Python crawler, which reads `robots.txt` and then follows links on the same site.
3. Each page is checked as it arrives and streamed to the worker, which commits it to PostgreSQL.
4. When the crawl ends, site-wide checks (broken links, `robots.txt`, sitemap) are added.
5. The report endpoint aggregates the stored checks into a score, a breakdown and an ordered list of actions.

### Comparing scans

An issue counts as resolved only if the newer scan ran the same check on the same URL and it passed. If the page was not reached or failed to load, the issue is listed as "not re-checked" instead. Scans with different page or depth limits reach different pages, so the report points that out next to the score change.

### Alerts

Schedule a scan, then paste a webhook address from [Slack](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks), Discord or your own service under **Alerts**. SitePulse sends a test message first and saves the address only if it is accepted. The message lists the first problems and links to the report:

```text
SitePulse found 3 new problems on http://shop.example/
Score: 86 → 63
• HTTP status (critical): http://shop.example/about.html
• Broken internal links (critical): http://shop.example/about.html
• Page title (critical): http://shop.example/products.html
Report: http://localhost:5173/?scan=fa804657-739f-442a-99fd-b7a904943b6e
```

To avoid false alarms, an alert counts only problems that the scan before it checked for and did not find:

- A page that was down does not raise alerts for its old issues when it comes back.
- If the earlier scan stopped at a page or depth limit, problems on pages it did not reach are left out. The report still lists them.
- Slow responses are left out, because one slow answer says little about a site.
- A site that stays down raises one alert, not one for every scan.

An undelivered alert is sent again up to four times over about 13 hours, and the dashboard shows the reason. Your own service receives the same message as JSON, with up to 50 problems. Its format is in [docs/openapi.yaml](docs/openapi.yaml).

More detail, including the trade-offs: [docs/architecture.md](docs/architecture.md).

### Checks

| Check | Warning | Critical | Weight |
| --- | --- | --- | --- |
| HTTP status | | 4xx, 5xx or no response | 10 |
| Broken internal links | | Link target returns an error | 8 |
| HTTPS | | HTTP page, or resources loaded over HTTP | 8 |
| Page title | Over 60 characters | Missing or empty | 8 |
| Indexing directives | `noindex` in the page or the `X-Robots-Tag` header | | 6 |
| Meta description | Missing, or over 160 characters | | 5 |
| H1 heading | Missing, empty or more than one | | 5 |
| Canonical URL | Missing, or points to another host | Invalid or conflicting | 4 |
| Image alt text | Images without an `alt` attribute | | 4 |
| Response time | Over 3 seconds | | 4 |
| `robots.txt` | Missing | Blocks the start page | 3 |
| XML sitemap | Missing or not a sitemap | | 3 |

A pass earns the full weight, a warning half and a critical issue none, averaged over the pages where the check ran. The score is points earned divided by points possible.

## Tech stack

| Part | Technology |
| --- | --- |
| Crawler | Python, aiohttp, Beautiful Soup |
| API and worker | Node.js 22, Express 5, BullMQ |
| Storage | PostgreSQL 17, Redis 7 |
| Dashboard | React 19, Vite |
| Monitoring | Prometheus, Grafana |
| Delivery | Docker Compose, GitHub Actions, Render blueprint |

## Run it

You need Docker with Compose.

1. Copy `.env.example` to `.env`.
2. In `.env`, set `POSTGRES_PASSWORD` and a random `JWT_SECRET` of at least 32 characters.
3. Start the API, worker, databases and monitoring:

   ```powershell
   docker compose up --build
   ```

4. In a second terminal, start the dashboard:

   ```powershell
   cd frontend
   npm ci
   npm run dev
   ```

5. Open <http://localhost:5173>, create an account and start an audit.

Scan only sites you own or are allowed to audit. <https://books.toscrape.com> is a public practice site.

The crawler connects to sites directly and does not use an HTTP proxy.

### Configuration

| Variable | Purpose | Default |
| --- | --- | --- |
| `DATABASE_URL` | PostgreSQL connection string | Set by Compose |
| `REDIS_URL` | Redis connection string | `redis://localhost:6379` |
| `JWT_SECRET` | Signs access tokens; at least 32 characters | Required |
| `CORS_ORIGINS` | Comma-separated dashboard origins | Local Vite origins outside production |
| `PORT` | API port | `5000` |
| `TRUST_PROXY` | Number of proxies in front of the API. Set it behind a proxy; otherwise all visitors share one sign-in limit | None |
| `WORKER_CONCURRENCY` | Crawls run in parallel by one worker | `2` |
| `RETENTION_DAYS` | Retention for crawls without an account setting | `90` |
| `DASHBOARD_URL` | Dashboard address used for report links in alerts | `http://localhost:5173` in Compose, otherwise no link |
| `METRICS_TOKEN` | Protects `/metrics`; without it, the endpoint is off in production | None |
| `VITE_API_URL` | API address used by the dashboard build | `http://localhost:5000` |

### Without Docker

Start PostgreSQL and Redis and set `DATABASE_URL`, `REDIS_URL` and `JWT_SECRET`. Install the crawler's packages with `pip install -r requirements.txt`. In `backend`, run `npm ci` and `npm run migrate`, then `npm start` and `npm run worker` in separate terminals.

## API

Except for the first row and the operations row, every endpoint needs an `Authorization: Bearer <token>` header and covers only the caller's own account. The full contract is in [docs/openapi.yaml](docs/openapi.yaml).

| Method and path | Purpose |
| --- | --- |
| `POST /api/v1/auth/register`, `POST /api/v1/auth/login` | Get a one-hour access token |
| `POST /api/v1/crawls` | Queue a crawl; returns `202` |
| `GET /api/v1/crawls` | List recent crawls |
| `GET /api/v1/crawls/{id}` | Status and progress |
| `GET /api/v1/crawls/{id}/report` | Audit report; `409` until the crawl completes |
| `GET /api/v1/crawls/{id}/compare` | Changes since the last scan of the same URL, or since `?with={id}` |
| `GET /api/v1/crawls/{id}/pages` | Page results, paginated |
| `GET /api/v1/crawls/{id}/export.csv` | Page results with their issues as CSV |
| `POST /api/v1/crawls/{id}/cancel` | Cancel a queued or running crawl |
| `GET /api/v1/schedules`, `POST /api/v1/schedules`, `DELETE /api/v1/schedules/{id}` | List, add and remove scheduled scans |
| `GET`, `PUT` and `DELETE /api/v1/alert-webhook` | See, set and turn off where alerts go |
| `GET /health/live`, `GET /health/ready`, `GET /metrics` | Operations |

```json
POST /api/v1/crawls
{ "url": "https://books.toscrape.com", "maxPages": 50, "maxDepth": 3 }
```

Each finding in a report has the same shape:

```json
{
  "check": "https",
  "status": "fail",
  "message": "The page loads 1 resource(s) over HTTP, for example http://ajax.googleapis.com/ajax/libs/jquery/1.9.1/jquery.min.js",
  "url": "https://books.toscrape.com/index.html",
  "recommendation": "Load every script, stylesheet, image and frame over HTTPS."
}
```

Errors use `{ "error": { "code": "...", "message": "..." } }`.

## Tests

```powershell
pip install -r requirements-dev.txt
pytest
```

```powershell
cd backend
npm test
```

- **Crawler** (`tests/`): every SEO check, URL normalization and scope, SSRF cases, and whole crawls against a local HTTP server covering broken links, dropped connections, redirects, `robots.txt`, limits and timeouts.
- **API** (`backend/test/`): authentication, validation, metrics, scoring, scan comparison and CSV safety. With `DATABASE_URL` and `REDIS_URL` set, integration tests also cover ownership, cancellation, retries, retention, scheduled scans, alerts and the full path from worker to report.

GitHub Actions runs both suites, with real PostgreSQL and Redis, plus the dashboard's lint and build. It also fails on known high-severity vulnerabilities in production packages.

## Deploy

[`render.yaml`](render.yaml) is a [Render](https://render.com) blueprint for the API, worker, dashboard, PostgreSQL and Redis. Its services use paid plans. Create a blueprint from this repository, then set `CORS_ORIGINS` on the API and `DASHBOARD_URL` on the worker to the dashboard's address, and `TRUST_PROXY` on the API to the number of proxies in front of it. Render generates `JWT_SECRET` and `METRICS_TOKEN`, and migrations run before each deploy.

## Security

- The crawler connects only to public addresses and checks every redirect before following it. Alerts also go only to public addresses, and never follow redirects.
- Passwords are hashed, access tokens last one hour, and every query is limited to the signed-in account.
- Accounts have daily, concurrent, page, depth and schedule limits, and sign-in attempts are limited across all API processes.
- CSV cells are escaped so that page text cannot run as a spreadsheet formula.

See [SECURITY.md](SECURITY.md) to report a problem, and [CONTRIBUTING.md](CONTRIBUTING.md) to propose a change.

## Project layout

| Path | Contents |
| --- | --- |
| `crawler/` | `engine.py` (crawl), `seo.py` (checks), `urls.py` (normalization and scope), `parser.py` (links) |
| `backend/` | API, worker, report builder, SQL migrations |
| `frontend/` | React dashboard |
| `monitoring/`, `performance/` | Prometheus and Grafana setup, k6 load test |
| `sitepulse.py`, `report.py` | Standalone command-line crawl with MySQL storage and a CSV report |
| `app/` | Unused FastAPI prototype; not part of the running system |

## Limits

- The crawler reads HTML as served and does not run JavaScript, so pages rendered only in the browser look empty.
- Broken-link checks cover internal links reached within the page and depth limits. The report states how many links were not checked.
- Recommendations are rule-based, not AI-generated.
- Alerts go to one webhook address per account. Email is not supported, because SitePulse does not verify email addresses.

## Possible next steps

- A separate alert address for each scheduled scan
- Rendering JavaScript pages

## License

[MIT](LICENSE)
