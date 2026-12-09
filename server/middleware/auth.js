const { verifyAccessToken } = require('../services/token.service');
const { findSession } = require('../services/session.service');
const { denyInactiveTenant } = require('./tenant-status');

function authenticate({ allowUnverified = false, allowInactiveTenant = false } = {}) {
  return async function authMiddleware(req, res, next) {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !/^Bearer(?: |$)/i.test(header)) {
      return res.status(401).json({ message: 'Unauthorized', code: 'AUTH_REQUIRED' });
    }

    const token = /^Bearer (\S+)$/i.exec(header)?.[1];
    let binding;
    try {
      binding = token && verifyAccessToken(token);
    } catch (error) {
      if (error.name === 'TokenExpiredError') {
        return res.status(401).json({ message: 'Session expired', code: 'TOKEN_EXPIRED' });
      }
    }
    if (!binding) {
      return res.status(401).json({ message: 'Invalid token', code: 'INVALID_TOKEN' });
    }

    let session;
    try {
      session = await findSession(binding);
    } catch {
      return res.status(500).json({ message: 'Unable to validate session', code: 'AUTH_UNAVAILABLE' });
    }
    if (!session) {
      return res.status(401).json({ message: 'Session expired. Please log in again.', code: 'SESSION_EXPIRED' });
    }
    if (!allowInactiveTenant && !session.tenantAccessEnabled) {
      return denyInactiveTenant(res);
    }
    if (!allowUnverified && !session.emailVerifiedAt) {
      return res.status(403).json({
        message: 'Please verify your email before continuing',
        code: 'EMAIL_NOT_VERIFIED',
      });
    }

    if (Math.floor(Date.now() / 1000) >= binding.expiresAt) {
      return res.status(401).json({ message: 'Session expired', code: 'TOKEN_EXPIRED' });
    }

    req.user = {
      id: session.userId,
      username: session.username,
      email: session.email,
      role: session.role,
      tenantId: session.tenantId,
      tenant_id: session.tenantId,
      sessionId: session.id,
      emailVerifiedAt: session.emailVerifiedAt,
      tenantAccessEnabled: session.tenantAccessEnabled,
    };
    return next();
  };
}

const authMiddleware = authenticate();
authMiddleware.allowUnverified = authenticate({ allowUnverified: true });
authMiddleware.forLogout = authenticate({ allowUnverified: true, allowInactiveTenant: true });
module.exports = authMiddleware;
