const { denyInactiveTenant } = require('./tenant-status');

function tenantGuard({ requireAccess = true } = {}) {
  return function requireTenant(req, res, next) {
    if (!req.user) {
      return res.status(401).json({
        message: 'Unauthorized',
      });
    }

    if (!req.user.tenantId || req.user.tenant_id !== req.user.tenantId) {
      return res.status(403).json({
        message: 'Forbidden: tenant context missing',
      });
    }

    if (requireAccess && req.user.tenantAccessEnabled !== true) return denyInactiveTenant(res);
    return next();
  };
}

const requireTenant = tenantGuard();
requireTenant.bound = tenantGuard({ requireAccess: false });

module.exports = {
  requireTenant,
};
