const MAX_ATTEMPTS = 10;
const WINDOW_SECONDS = 15 * 60;
const keyFor = (ip) => `sitepulse:login:${ip}`;

// Used only while Redis is unreachable, so that people can still sign in to read their reports.
const local = new Map();

function countLocally(ip, now = Date.now()) {
    for (const [address, entry] of local) if (entry.until <= now) local.delete(address);
    const entry = local.get(ip) || { count: 0, until: now + WINDOW_SECONDS * 1000 };
    entry.count += 1;
    local.set(ip, entry);
    return entry.count;
}

// Counts a sign-in attempt and returns whether it is allowed. The count is in Redis, so every API
// process shares it. The window starts at the first attempt and later attempts do not extend it.
async function allowAttempt(redis, ip) {
    if (redis.status !== 'ready') return countLocally(ip) <= MAX_ATTEMPTS;
    const [, [err, count]] = await redis.multi()
        .set(keyFor(ip), 0, 'EX', WINDOW_SECONDS, 'NX')
        .incr(keyFor(ip))
        .exec();
    if (err) throw err;
    return count <= MAX_ATTEMPTS;
}

async function clearAttempts(redis, ip) {
    local.delete(ip);
    if (redis.status === 'ready') await redis.del(keyFor(ip));
}

module.exports = { allowAttempt, clearAttempts, MAX_ATTEMPTS, WINDOW_SECONDS };
