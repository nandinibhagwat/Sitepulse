# SitePulse performance measurement

## Local metrics stack

Start the app and monitoring services from the repository root:

```powershell
docker compose up --build -d
```

- Grafana: <http://localhost:3001> (default local login: `admin` / `sitepulse-local`; change `GRAFANA_ADMIN_PASSWORD` in `.env`)
- Prometheus: <http://localhost:9090>
- API metrics: <http://localhost:5000/metrics>
- Readiness: <http://localhost:5000/health/ready>

Prometheus scrapes the API and worker every 15 seconds and retains 15 days of local metrics. The worker metrics port is only available inside the Compose network. Grafana provisions the **SitePulse Performance** dashboard automatically.

The API metrics include request count by normalized route/status, latency histograms, in-flight requests, queue depth and age, running crawls, and PostgreSQL/Redis readiness. Worker metrics include attempt outcomes/duration, retry count, queue wait, page fetch results/latency, active jobs, and last successful crawl time. Default Node.js runtime metrics are collected separately for the API and worker processes.

Prometheus counters and histograms are process-local and reset when a service restarts; Prometheus stores the sampled history in its named volume. Do not add user IDs, crawl IDs, email addresses, or full URLs as metric labels.

## Repeatable API load test

Install k6 using its official instructions, then create a demo account and obtain a token by logging in:

```powershell
$body = @{ email = 'YOUR_DEMO_EMAIL'; password = 'YOUR_DEMO_PASSWORD' } | ConvertTo-Json
$login = Invoke-RestMethod -Uri 'http://localhost:5000/api/v1/auth/login' -Method Post -ContentType 'application/json' -Body $body
$env:SITEPULSE_TOKEN = $login.data.token
k6 run -e SITEPULSE_TOKEN=$env:SITEPULSE_TOKEN performance/k6-api.js
```

The script is read-only: it exercises readiness and authenticated crawl listing, ramps from 1 to 10 virtual users, and reports request count, failure rate, and p95/p99 request latency. It does not submit jobs or consume crawl quotas. Use the Grafana dashboard at the same time to observe API and dependency behavior.

## Crawl throughput measurement

To measure queue and crawler performance, submit a small, recorded batch from the dashboard against a site you own or are explicitly authorized to audit. Keep the page/depth limits low at first, respect `robots.txt`, and stay within the account's concurrency and daily quotas. The dashboard records queue wait, attempt duration, pages per second, retries, and outcomes. Do not load-test unrelated public sites.

For every benchmark, record the commit SHA, machine/service sizes, virtual users or number of crawl jobs, target pages/depth, run duration, and any warm-up period. Repeat the same workload at least three times and report the median and range. Useful résumé evidence includes API p95 latency, 5xx rate, jobs completed per minute, pages fetched per second, and crawl success/retry rates. Report only values observed in the test output/dashboard; don't infer production capacity from a local run.
