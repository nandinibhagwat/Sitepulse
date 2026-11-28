import http from 'k6/http';
import { check, sleep } from 'k6';

const baseUrl = (__ENV.SITEPULSE_BASE_URL || 'http://localhost:5000').replace(/\/$/, '');
const token = __ENV.SITEPULSE_TOKEN;

if (!token) {
  throw new Error('Set SITEPULSE_TOKEN to a valid API bearer token before running this test.');
}

export const options = {
  stages: [
    { duration: '30s', target: 1 },
    { duration: '60s', target: 5 },
    { duration: '60s', target: 10 },
    { duration: '30s', target: 0 },
  ],
  thresholds: {
    checks: ['rate>0.99'],
  },
};

export default function () {
  const ready = http.get(`${baseUrl}/health/ready`, { tags: { route: '/health/ready' } });
  check(ready, { 'readiness endpoint returns 200': (response) => response.status === 200 });

  const crawls = http.get(`${baseUrl}/api/v1/crawls?limit=20`, {
    headers: { Authorization: `Bearer ${token}` },
    tags: { route: '/api/v1/crawls' },
  });
  check(crawls, {
    'authenticated crawl list returns 200': (response) => response.status === 200,
    'crawl list returns JSON data': (response) => {
      try { return Array.isArray(response.json('data')); } catch { return false; }
    },
  });
  sleep(1);
}
