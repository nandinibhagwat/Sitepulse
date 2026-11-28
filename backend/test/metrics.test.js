const test = require('node:test');
const assert = require('node:assert/strict');
const { registry: apiRegistry, httpRequests, httpDuration } = require('../apiMetrics');
const workerMetrics = require('../workerMetrics');
const { createMetricsServer } = require('../metricsServer');

test('API registry records bounded-route request counters and latency histograms', async () => {
    httpRequests.labels('GET', '/api/v1/crawls/:id', '200').inc();
    httpDuration.labels('GET', '/api/v1/crawls/:id', '200').observe(0.125);
    const output = await apiRegistry.metrics();
    assert.match(output, /# TYPE sitepulse_http_requests_total counter/);
    assert.match(output, /sitepulse_http_requests_total\{method="GET",route="\/api\/v1\/crawls\/:id",status_code="200"\} 1/);
    assert.match(output, /sitepulse_http_request_duration_seconds_bucket/);
});

test('worker metrics endpoint exposes crawl metrics and rejects other paths', async (t) => {
    workerMetrics.attempts.labels('completed').inc();
    workerMetrics.attemptDuration.labels('completed').observe(2.5);
    const server = createMetricsServer(0, '127.0.0.1');
    await new Promise((resolve, reject) => {
        server.once('listening', resolve);
        server.once('error', reject);
    });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}`;
    const metricsResponse = await fetch(`${base}/metrics`);
    assert.equal(metricsResponse.status, 200);
    assert.match(await metricsResponse.text(), /sitepulse_crawl_attempt_duration_seconds_bucket/);
    const missing = await fetch(`${base}/`);
    assert.equal(missing.status, 404);
    await missing.text();
});
