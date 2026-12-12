# SitePulse architecture

```mermaid
flowchart LR
    Browser[React dashboard] -->|Bearer token / REST| API[Express API]
    API --> PG[(PostgreSQL)]
    API --> Redis[(Redis + BullMQ)]
    Redis --> Worker[Node worker]
    Worker --> Crawler[Python async crawler]
    Crawler -->|JSON Lines over stdout| Worker
    Worker -->|job status + page rows| PG
    Worker --> Web[Authorized public websites]
```

The API owns request validation, identity, quota enforcement, crawl records, and queue submission. Workers are independent processes and can be scaled separately. Redis carries retryable job messages; PostgreSQL is the source of truth for job state and page results. The worker streams crawler results into PostgreSQL as they arrive, so progress survives worker restarts after each committed page. If a worker dies during a crawl, the queue passes the crawl to another worker within about a minute. A crawl that is interrupted twice is marked as failed.

## Crawl and audit design

- **Crawler protocol.** The crawler writes one JSON object per line: a `page` record for each page, then one `site` record with the checks that need the whole crawl. Logs go to stderr.
- **Evidence is stored, scores are not.** Check results live in `crawl_pages.checks` and `crawls.site_audit` (JSONB). `backend/report.js` computes the score on request, so changing a weight re-scores old crawls without a migration.
- **Failure handling.** A page that times out, drops the connection or returns an error is recorded as a finding. A crawl fails, and is retried, only when the site never answers. A crawl that reaches the ten-minute limit completes with the pages it has, and the report says it is partial.
- **Scheduled crawls.** Every worker looks for due schedules once a minute. One SQL statement moves the schedule to its next time and creates the crawl, so two workers cannot start the same run. Runs missed while no worker was up are skipped, except the latest. A quota delays a scheduled crawl but does not cancel it, and the dashboard shows the reason.
- **Alerts.** Once a minute, every worker compares finished scheduled crawls with the one before them in the same schedule. One SQL statement marks the crawl as compared and saves its alert, so a crash cannot lose an alert and two workers cannot save it twice. Sending is a separate step that also sets the time of the next try, so an alert is sent again if a worker dies while sending it. A receiver can therefore get the same alert twice; `scanId` identifies it. An alert arrives within about two minutes of the end of the scan.
- **Webhook requests.** The sender checks the resolved address when it connects, like the crawler, and does not follow redirects. The webhook address is a secret, so the API returns only its host.
- **URL identity.** Fragments, default ports, tracking parameters and trailing slashes are ignored when deciding whether a page was already visited. The URL is requested as it was first linked.
- **Crawl scope.** Links must share the start page's scheme, host and port. If the start page redirects to HTTPS or to or from `www`, the final origin is used.
- **SSRF defence.** `PublicOnlyResolver` validates DNS answers at connection time, which also covers DNS rebinding. aiohttp does not call a resolver for IP literals, so redirects are followed by hand and each hop is checked before it is requested.
- **robots.txt.** Rules are read from the host root for the `SitePulseBot` user agent. A 4xx response means no rules; a 5xx response means do not crawl, as RFC 9309 specifies. `Crawl-delay` is honoured up to five seconds.

## Operational boundaries

- Redis persistence is enabled with append-only files in Compose. PostgreSQL and Redis use named volumes.
- API readiness checks PostgreSQL and Redis. Liveness checks only the process.
- Database migrations are ordered SQL files in `backend/migrations` and are recorded in `schema_migrations`.
- Crawl history and its page rows are removed according to the account's retention setting. The two latest completed crawls of a schedule are kept, so there is always an earlier one to compare with.
- The standalone Python CLI remains available for local diagnostics and uses the legacy MySQL/report path. The HTTP product path uses PostgreSQL.
- Metrics are exposed at `/metrics`; request logs are JSON and include request and trace IDs. The current trace ID propagation supports correlation but does not yet export OpenTelemetry spans to a collector.
