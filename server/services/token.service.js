const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { env } = require('../config/env');
const TENANT_ACCESS_TOKEN = 'tenant_access';

function isSessionId(value) {
  return typeof value === 'string' && /^ses_[a-f0-9]{32}$/.test(value);
}

function isPrincipalId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function generateRawToken() {
  return crypto.randomBytes(32).toString('hex');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function generateId(prefix) {
  return `${prefix}_${crypto.randomBytes(16).toString('hex')}`;
}

function createAccessToken(user, sessionId) {
  return jwt.sign(
    {
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role,
      tenantId: user.tenant_id || user.tenantId,
      sessionId,
      emailVerifiedAt: user.email_verified_at || user.emailVerifiedAt || null,
      tokenType: TENANT_ACCESS_TOKEN,
    },
    env.JWT_SECRET,
    {
      algorithm: 'HS256',
      expiresIn: env.JWT_ACCESS_EXPIRES_IN,
    }
  );
}

function verifyAccessToken(token) {
  const claims = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
  if (claims?.tokenType !== TENANT_ACCESS_TOKEN
    || !isSessionId(claims.sessionId)
    || !isPrincipalId(claims.id)
    || !isPrincipalId(claims.tenantId)
    || !Number.isSafeInteger(claims.exp)) return null;

  return { sessionId: claims.sessionId, userId: claims.id, tenantId: claims.tenantId, expiresAt: claims.exp };
}

function getFutureDate({ minutes = 0, hours = 0, days = 0 }) {
  const date = new Date();
  date.setMinutes(date.getMinutes() + minutes);
  date.setHours(date.getHours() + hours);
  date.setDate(date.getDate() + days);
  return date.toISOString();
}

module.exports = {
  generateRawToken,
  hashToken,
  generateId,
  createAccessToken,
  verifyAccessToken,
  isSessionId,
  isPrincipalId,
  getFutureDate,
};
