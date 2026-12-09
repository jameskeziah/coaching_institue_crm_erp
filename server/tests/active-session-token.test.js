const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const test = require('node:test');
const dotenv = require('dotenv');
const jwt = require('jsonwebtoken');

const secret = randomBytes(32).toString('hex');
Object.assign(process.env, {
  NODE_ENV: 'test',
  JWT_SECRET: secret,
  PORT: '4000',
  DATABASE_URL: ':memory:',
  DATABASE_SSL: 'false',
  APP_URL: 'http://127.0.0.1:5173',
  API_URL: 'http://127.0.0.1:4000/api',
  CORS_ORIGINS: 'http://127.0.0.1:5173',
});

const restoreDotenv = dotenv.config;
let tokenService;
try {
  dotenv.config = () => ({ parsed: {} });
  tokenService = require('../services/token.service');
} finally {
  dotenv.config = restoreDotenv;
}
const { createAccessToken, generateId, verifyAccessToken } = tokenService;

test('issued tenant credentials expose only the signed session binding to authorization', () => {
  const sessionId = generateId('ses');
  const token = createAccessToken({
    id: 2, tenant_id: 7, username: 'synthetic-admin', email: 'admin@example.test', role: 'admin',
  }, sessionId);
  const claims = jwt.decode(token);
  assert.equal(claims.tokenType, 'tenant_access');
  assert.deepEqual(verifyAccessToken(token), { sessionId, userId: 2, tenantId: 7, expiresAt: claims.exp });
});

test('tenant credential verification rejects invalid purpose bindings algorithms and expiry', () => {
  const claims = { id: 2, tenantId: 7, sessionId: generateId('ses'), tokenType: 'tenant_access' };
  const sign = (payload, options = { expiresIn: '1m' }) => jwt.sign(payload, secret, options);
  for (const override of [
    { tokenType: 'platform_admin' }, { tokenType: undefined }, { sessionId: undefined },
    { sessionId: 'invalid' }, { id: '2' }, { id: 0 }, { tenantId: 1.5 }, { tenantId: undefined },
  ]) {
    assert.equal(verifyAccessToken(sign({ ...claims, ...override })), null);
  }
  assert.equal(verifyAccessToken(sign(claims, {})), null);
  assert.throws(() => verifyAccessToken(sign(claims, { expiresIn: '1m', algorithm: 'HS384' })), /invalid algorithm/);
  assert.throws(() => verifyAccessToken(sign(claims, { expiresIn: -60 })), { name: 'TokenExpiredError' });
});
