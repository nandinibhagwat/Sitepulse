require('dotenv').config();
const fs = require('fs');
const path = require('path');
const pool = require('./db');

(async () => {
    await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const files = fs.readdirSync(path.join(__dirname, 'migrations')).filter((name) => name.endsWith('.sql')).sort();
        for (const file of files) {
            const exists = await client.query('SELECT 1 FROM schema_migrations WHERE version=$1', [file]);
            if (exists.rowCount) continue;
            const migration = fs.readFileSync(path.join(__dirname, 'migrations', file), 'utf8');
            await client.query(migration);
            await client.query('INSERT INTO schema_migrations(version) VALUES ($1)', [file]);
            console.log(`Applied migration ${file}`);
        }
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally { client.release(); }
    await pool.end();
})().catch(async (error) => {
    console.error('Migration failed:', error.message);
    await pool.end();
    process.exit(1);
});
