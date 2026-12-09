function denyInactiveTenant(res) {
  return res.status(403).json({
    message: 'Tenant access is disabled. Please contact support.',
    code: 'TENANT_ACCESS_DISABLED',
  });
}

module.exports = { denyInactiveTenant };
