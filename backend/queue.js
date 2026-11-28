const { Queue } = require('bullmq');
const IORedis = require('ioredis');

const connection = new IORedis(process.env.REDIS_URL || 'redis://localhost:6379', { maxRetriesPerRequest: null });
const crawlQueue = new Queue('sitepulse-crawls', { connection });

module.exports = { connection, crawlQueue };
