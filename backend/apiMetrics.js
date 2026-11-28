const {
    Registry, Counter, Gauge, Histogram, collectDefaultMetrics,
} = require('@prometheus-io/client');

const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: 'sitepulse_api_' });

const httpRequests = new Counter({
    name: 'sitepulse_http_requests_total',
    help: 'Completed HTTP requests handled by the API.',
    labelNames: ['method', 'route', 'status_code'],
    registers: [registry],
});
const httpDuration = new Histogram({
    name: 'sitepulse_http_request_duration_seconds',
    help: 'HTTP request duration in seconds.',
    labelNames: ['method', 'route', 'status_code'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
});
const httpInFlight = new Gauge({
    name: 'sitepulse_http_in_flight_requests',
    help: 'HTTP requests currently being handled by the API.',
    registers: [registry],
});
const crawlsSubmitted = new Counter({
    name: 'sitepulse_crawls_submitted_total',
    help: 'Crawl jobs successfully submitted to the queue.',
    registers: [registry],
});
const queueJobs = new Gauge({
    name: 'sitepulse_queue_jobs',
    help: 'BullMQ jobs by queue state.',
    labelNames: ['state'],
    registers: [registry],
});
const queueOldestWait = new Gauge({
    name: 'sitepulse_queue_oldest_wait_seconds',
    help: 'Age in seconds of the oldest currently waiting job.',
    registers: [registry],
});
const crawlsRunning = new Gauge({
    name: 'sitepulse_crawls_running',
    help: 'Crawls currently marked running in PostgreSQL.',
    registers: [registry],
});
const dependencyUp = new Gauge({
    name: 'sitepulse_dependency_up',
    help: 'Whether the API can reach a required dependency.',
    labelNames: ['dependency'],
    registers: [registry],
});

for (const state of ['waiting', 'active', 'delayed', 'failed']) queueJobs.labels(state).set(0);
queueOldestWait.set(0);
dependencyUp.labels('postgres').set(0);
dependencyUp.labels('redis').set(0);

module.exports = {
    registry,
    httpRequests,
    httpDuration,
    httpInFlight,
    crawlsSubmitted,
    queueJobs,
    queueOldestWait,
    crawlsRunning,
    dependencyUp,
};
