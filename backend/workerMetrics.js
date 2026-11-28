const {
    Registry, Counter, Gauge, Histogram, collectDefaultMetrics,
} = require('@prometheus-io/client');

const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: 'sitepulse_worker_' });

const attempts = new Counter({
    name: 'sitepulse_crawl_attempts_total',
    help: 'Crawler attempts by outcome, including attempts that will be retried.',
    labelNames: ['outcome'],
    registers: [registry],
});
const retries = new Counter({
    name: 'sitepulse_crawl_retries_total',
    help: 'Crawler attempts scheduled for retry.',
    registers: [registry],
});
const attemptDuration = new Histogram({
    name: 'sitepulse_crawl_attempt_duration_seconds',
    help: 'Duration of a single crawler attempt in seconds.',
    labelNames: ['outcome'],
    buckets: [1, 5, 10, 30, 60, 120, 300, 600],
    registers: [registry],
});
const queueWait = new Histogram({
    name: 'sitepulse_queue_wait_duration_seconds',
    help: 'Time between queue submission and worker start in seconds.',
    buckets: [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300],
    registers: [registry],
});
const activeJobs = new Gauge({
    name: 'sitepulse_worker_active_jobs',
    help: 'Crawl attempts currently being processed by this worker.',
    registers: [registry],
});
const pageFetches = new Counter({
    name: 'sitepulse_crawl_page_fetches_total',
    help: 'Page fetch results emitted by the crawler.',
    labelNames: ['result'],
    registers: [registry],
});
const pageFetchDuration = new Histogram({
    name: 'sitepulse_crawl_page_fetch_duration_seconds',
    help: 'Per-page HTTP fetch duration reported by the crawler in seconds.',
    buckets: [0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20],
    registers: [registry],
});
const lastSuccess = new Gauge({
    name: 'sitepulse_worker_last_success_timestamp_seconds',
    help: 'Unix timestamp of the most recent completed crawl.',
    registers: [registry],
});

for (const outcome of ['completed', 'retrying', 'failed', 'cancelled']) attempts.labels(outcome).inc(0);
for (const result of ['success', 'http_error', 'fetch_error']) pageFetches.labels(result).inc(0);
activeJobs.set(0);
lastSuccess.set(0);

module.exports = {
    registry,
    attempts,
    retries,
    attemptDuration,
    queueWait,
    activeJobs,
    pageFetches,
    pageFetchDuration,
    lastSuccess,
};
