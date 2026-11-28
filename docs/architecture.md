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

The API owns request validation, identity, quota enforcement, crawl records, and queue submission. Workers are independent processes and can be scaled separately. Redis carries retryable job messages; PostgreSQL is the source of truth for job state and page results. The worker streams crawler results into PostgreSQL as they arrive, so progress survives worker restarts after each committed page.

## Operational boundaries

- Redis persistence is enabled with append-only files in Compose. PostgreSQL and Redis use named volumes.
- API readiness checks PostgreSQL and Redis. Liveness checks only the process.
- Database migrations are ordered SQL files in `backend/migrations` and are recorded in `schema_migrations`.
- Crawl history and its page rows are removed according to the account's retention setting.
- The standalone Python CLI remains available for local diagnostics and uses the legacy MySQL/report path. The HTTP product path uses PostgreSQL.
- Metrics are exposed at `/metrics`; request logs are JSON and include request and trace IDs. The current trace ID propagation supports correlation but does not yet export OpenTelemetry spans to a collector.
