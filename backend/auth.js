const crypto = require('crypto');

const secret = process.env.JWT_SECRET || '';
const b64 = (value) => Buffer.from(value).toString('base64url');

function signToken(user) {
    if (secret.length < 32) throw new Error('JWT_SECRET must contain at least 32 characters');
    const now = Math.floor(Date.now() / 1000);
    const head = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const payload = b64(JSON.stringify({ sub: user.id, email: user.email, iat: now, exp: now + 3600 }));
    const unsigned = `${head}.${payload}`;
    return `${unsigned}.${crypto.createHmac('sha256', secret).update(unsigned).digest('base64url')}`;
}

function verifyToken(token) {
    if (secret.length < 32) throw new Error('JWT_SECRET is not configured');
    const [head, payload, signature, extra] = token.split('.');
    if (!head || !payload || !signature || extra) throw new Error('Invalid token');
    const expected = crypto.createHmac('sha256', secret).update(`${head}.${payload}`).digest();
    const actual = Buffer.from(signature, 'base64url');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) throw new Error('Invalid token');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!claims.sub || !claims.exp || claims.exp <= Math.floor(Date.now() / 1000)) throw new Error('Expired token');
    return claims;
}

function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const hash = crypto.scryptSync(password, salt, 64);
    return `scrypt$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

function verifyPassword(password, stored) {
    const [algorithm, saltText, hashText] = stored.split('$');
    if (algorithm !== 'scrypt' || !saltText || !hashText) return false;
    const salt = Buffer.from(saltText, 'base64url');
    const expected = Buffer.from(hashText, 'base64url');
    const actual = crypto.scryptSync(password, salt, expected.length);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function requireAuth(req, res, next) {
    const match = /^Bearer\s+(.+)$/i.exec(req.get('authorization') || '');
    if (!match) return res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Bearer token required' } });
    try { req.user = verifyToken(match[1]); next(); }
    catch { res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Token is invalid or expired' } }); }
}

module.exports = { signToken, verifyToken, hashPassword, verifyPassword, requireAuth };
