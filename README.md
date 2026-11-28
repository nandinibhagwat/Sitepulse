# SitePulse

SitePulse is an asynchronous website auditing crawler. It crawls same-host pages, follows the site's `robots.txt` policy, records HTTP response times, and checks basic SEO metadata and common analytics tags.

## Features

- Concurrent HTTP fetching with a five-request limit and request timeouts
- Same-host link discovery, page/depth limits, and `robots.txt` checks
- MySQL persistence for status, latency, page title, H1, description, and analytics detection
- Command-line CSV report generation and a React dashboard backed by an Express API

## Run the backend stack

Docker Compose starts PostgreSQL, Redis, runs the schema migration, and then starts the API and a separate crawl worker:

```powershell
docker compose up --build
```

Copy `.env.example` to `.env` and change `POSTGRES_PASSWORD` for local use. PostgreSQL stores crawl jobs and per-crawl page records. Redis/BullMQ queues work, and a separate worker runs the Python crawler. Compose mounts persistent volumes for PostgreSQL and Redis.

## Monitor performance

Docker Compose also starts Prometheus and Grafana. Open Grafana at `http://localhost:3001` (local default `admin` / `sitepulse-local`) to view the provisioned **SitePulse Performance** dashboard. Prometheus is at `http://localhost:9090`; API metrics are available at `http://localhost:5000/metrics`. Change `GRAFANA_ADMIN_PASSWORD` in `.env` before sharing or exposing the monitoring stack. See [`performance/README.md`](performance/README.md) for the metric definitions and repeatable k6/load-test procedure.

## Run a crawl

```powershell
python sitepulse.py https://books.toscrape.com --pages 50 --depth 3
```

The crawler stays on the starting host and checks its `robots.txt` rules. Run it only against sites you own or are authorized to audit. The standalone CLI still supports MySQL and CSV reports; queued API crawls write job-specific page records to PostgreSQL.

## Run the dashboard

For local development without Docker, start PostgreSQL and Redis, configure `DATABASE_URL` and `REDIS_URL`, apply the migration, then run API and worker in separate terminals:

```powershell
cd backend
npm install
npm run migrate
npm start
```

In a second backend terminal: `npm run worker`.

In another terminal:

```powershell
cd frontend
npm install
npm run dev
```

The UI expects the API at `http://localhost:5000`.

## Project layout

- `crawler/`: async crawler, HTML parsing, and MySQL persistence
- `sitepulse.py`: command-line entry point
- `report.py`: report generation from stored crawl results
- `backend/`: Express API, PostgreSQL migration, Redis/BullMQ queue, and worker
- `frontend/`: React/Vite dashboard
- `app/`: separate FastAPI authentication and website API prototype

The FastAPI app under `app/` is an inactive prototype and is not part of the supported run path. The dashboard uses the Express API in `backend/`, which launches the Python crawler. The root of this repository is the only authoritative project tree; the old nested duplicate has been removed from version control.

## Architecture and demo path

See [the architecture overview](docs/architecture.md) and [OpenAPI specification](docs/openapi.yaml). For a reviewer demo, start the stack with Compose, register an account in the dashboard, audit a site you are authorized to scan, watch status/progress update, and download the full server-generated CSV.

## Accounts and operations

The API supports registration and login at `/api/v1/auth/register` and `/api/v1/auth/login`. Passwords are stored using salted scrypt hashes; the API returns a one-hour HMAC-signed bearer token. Set a random `JWT_SECRET` of at least 32 characters in `.env`. Crawl APIs require authentication and only return records owned by the signed-in user. Default account limits are 20 crawls per day, 3 active crawls, 500 pages per crawl, depth 10, and 30-day retention. Login attempts are rate-limited per API process. Metrics are exposed in Prometheus text format at `/metrics`; JSON request logs include request and trace IDs.

## Crawl API contract (v1)

The API persists crawl lifecycle and page results in PostgreSQL; BullMQ/Redis dispatches jobs to the independent worker. Readiness checks PostgreSQL and Redis connectivity. Versioned SQL migrations are tracked in `backend/migrations` and run using `npm run migrate`. Completed, failed, and cancelled crawls are automatically deleted after `RETENTION_DAYS` (default 90); cascading foreign keys remove their page rows. Retention cleanup runs on worker startup and every 24 hours.

### `POST /api/v1/crawls`

Request JSON:

```json
{ "url": "https://books.toscrape.com", "maxPages": 50, "maxDepth": 3 }
```

`maxPages` and `maxDepth` are optional (defaults `50` and `3`; bounds `1–500` and `0–10`). Only absolute HTTP(S) URLs without embedded credentials are accepted. A valid request returns `202 Accepted` with the crawl record in `data` and `Location: /api/v1/crawls/{id}`. The lifecycle status is `queued`, `running`, `completed`, `failed`, or `cancelled`. Failures include a short `error` message.

### Read endpoints

- `GET /api/v1/crawls?limit=20` lists recent crawl records (limit 1–100).
- `GET /api/v1/crawls/{id}` returns status, timestamps, limits, host, progress counters, and error details.
- `GET /api/v1/crawls/{id}/pages?offset=0&limit=50` returns page results (limit 1–100) with pagination metadata.
- `GET /api/v1/crawls/{id}/export.csv` streams the complete stored result set as CSV.
- `GET /health/live` checks that the process is responding; `GET /health/ready` checks PostgreSQL and Redis connectivity.

Errors use `{ "error": { "code": "...", "message": "..." } }`. A crawl's page results include URL, HTTP status, response time, title, H1 presence, description, and detected analytics. The worker streams page results from the crawler into PostgreSQL while the crawl runs.

## Crawl safety limits

The API accepts only HTTP(S) URLs without URL credentials and checks that DNS resolves only to public addresses. The Python crawler repeats public-address validation when connecting (including redirect destinations), follows at most five redirects, retries selected transient responses at most twice, caps each response at 2 MiB, uses bounded connect/read/total timeouts, caps crawls at ten minutes, and paces requests to the target host. Requests are limited to the starting host and the crawler checks `robots.txt`. These controls reduce SSRF and resource-exhaustion risk, but the current service is not a hardened multi-tenant deployment; keep it behind trusted access until security tests and deployment controls are in place.

## Quality checks

Run backend unit/integration tests with `cd backend; npm test` after configuring PostgreSQL (`DATABASE_URL`) and applying migrations. Run Python tests with `python -m unittest discover -s tests -v`; run frontend checks with `cd frontend; npm run lint` and `npm run build`. GitHub Actions runs these checks for pushes and pull requests, with PostgreSQL and Redis services for backend integration tests.
