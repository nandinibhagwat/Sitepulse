const http = require('http');
const { registry } = require('./workerMetrics');

function createMetricsServer(port = Number(process.env.WORKER_METRICS_PORT || 9101), host = '0.0.0.0') {
    const server = http.createServer(async (req, res) => {
        if (req.method !== 'GET' || req.url !== '/metrics') {
            res.statusCode = 404;
            return res.end('not found');
        }
        try {
            res.statusCode = 200;
            res.setHeader('Content-Type', registry.contentType);
            res.end(await registry.metrics());
        } catch (err) {
            console.error('Worker metrics scrape failed:', err.message);
            res.statusCode = 500;
            res.end('metrics unavailable');
        }
    });
    server.on('error', (err) => console.error('Worker metrics server failed:', err.message));
    server.listen(port, host);
    return server;
}

module.exports = { createMetricsServer };
