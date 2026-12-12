const assert = require('node:assert/strict');

// Runs tasks that really overlap: locks the row they are about to change, waits until every task
// is blocked on it, and then lets them go. `waitingFor` matches the start of the blocked query.
async function atTheSameMoment(pool, { row, waitingFor }, tasks) {
    const holder = await pool.connect();
    try {
        await holder.query('BEGIN');
        await holder.query(...row);
        const finished = Promise.all(tasks.map((task) => task()));
        const waiting = async () => (await pool.query(`SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE wait_event_type='Lock' AND query LIKE $1`, [waitingFor])).rows[0].count;
        const deadline = Date.now() + 5000;
        while (await waiting() < tasks.length) {
            assert.ok(Date.now() < deadline, 'the tasks did not overlap');
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await holder.query('COMMIT');
        return await finished;
    } finally { holder.release(true); }
}

module.exports = { atTheSameMoment };
