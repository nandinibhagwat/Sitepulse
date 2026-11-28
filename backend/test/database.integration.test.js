const test = require('node:test');
const assert = require('node:assert/strict');
test('PostgreSQL migration enforces lifecycle transitions and cascades page rows', {
    skip: !process.env.DATABASE_URL,
}, async () => {
    const pool = require('../db');
    const client = await pool.connect();
    const crawlId = '11111111-1111-4111-8111-111111111111';
    try {
        await client.query('BEGIN');
        await client.query('DELETE FROM crawls WHERE id=$1', [crawlId]);
        await client.query(`INSERT INTO crawls (id,url,normalized_host,status,max_pages,max_depth)
            VALUES ($1,'https://example.com','example.com','queued',10,2)`, [crawlId]);
        await client.query("UPDATE crawls SET status='running' WHERE id=$1", [crawlId]);
        await client.query(`INSERT INTO crawl_pages (crawl_id,url) VALUES ($1,'https://example.com/')`, [crawlId]);
        await client.query("UPDATE crawls SET status='completed' WHERE id=$1", [crawlId]);
        await client.query('SAVEPOINT invalid_transition');
        await assert.rejects(client.query("UPDATE crawls SET status='running' WHERE id=$1", [crawlId]));
        await client.query('ROLLBACK TO SAVEPOINT invalid_transition');
        await client.query('DELETE FROM crawls WHERE id=$1', [crawlId]);
        const pages = await client.query('SELECT count(*)::int AS count FROM crawl_pages WHERE crawl_id=$1', [crawlId]);
        assert.equal(pages.rows[0].count, 0);
        await client.query('ROLLBACK');
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
        await pool.end();
    }
});
