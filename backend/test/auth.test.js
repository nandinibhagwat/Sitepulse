const test = require('node:test');
const assert = require('node:assert/strict');
process.env.JWT_SECRET = 'test-secret-with-more-than-thirty-two-characters';
const { signToken, verifyToken, hashPassword, verifyPassword } = require('../auth');

test('passwords are stored as salted scrypt hashes and verified', () => {
    const hash = hashPassword('correct horse battery staple');
    assert.notEqual(hash, 'correct horse battery staple');
    assert.match(hash, /^scrypt\$/);
    assert.equal(verifyPassword('correct horse battery staple', hash), true);
    assert.equal(verifyPassword('wrong password', hash), false);
});

test('JWT bearer tokens include user identity and reject tampering', () => {
    const token = signToken({ id: 'user-123', email: 'person@example.com' });
    assert.equal(verifyToken(token).sub, 'user-123');
    const parts = token.split('.');
    parts[1] = Buffer.from(JSON.stringify({ sub: 'attacker', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
    assert.throws(() => verifyToken(parts.join('.')));
});
