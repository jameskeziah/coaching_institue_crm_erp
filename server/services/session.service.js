const { all } = require('./db.service');
const { isSessionId, isPrincipalId } = require('./token.service');
const { ROLES } = require('../config/roles');

const ACCESS_ENABLED_STATUSES = new Set(['active', 'trialing']);
const TENANT_ROLES = new Set(Object.values(ROLES));

function normalizeStatus(status) {
  return String(status ?? '').trim().toLowerCase();
}

function isTenantAccessEnabled({ tenant_status, subscription_access_enabled }) {
  return ACCESS_ENABLED_STATUSES.has(normalizeStatus(tenant_status))
    && (subscription_access_enabled === true || subscription_access_enabled === 1);
}

async function findSession({ sessionId, userId, tenantId, refreshTokenHash }) {
  let selector;
  let params;
  if (refreshTokenHash !== undefined) {
    if (sessionId !== undefined || userId !== undefined || tenantId !== undefined
      || typeof refreshTokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(refreshTokenHash)) return null;
    selector = 's.refresh_token_hash = ?';
    params = [refreshTokenHash];
  } else {
    if (!isSessionId(sessionId) || !isPrincipalId(userId) || !isPrincipalId(tenantId)) return null;
    selector = 's.id = ? AND s.user_id = CAST(? AS BIGINT) AND s.tenant_id = CAST(? AS BIGINT)';
    params = [sessionId, userId, tenantId];
  }

  // One statement observes the session, account and institution at the same database snapshot.
  const rows = await all(
    `SELECT s.id, s.user_id, s.tenant_id, s.expires_at,
            u.username, u.name, u.email, u.role, u.email_verified_at,
            t.status AS tenant_status,
            EXISTS (
              SELECT 1
              FROM tenant_subscriptions ts
              WHERE ts.tenant_id = t.id
                AND ts.deleted_at IS NULL
                AND LOWER(ts.status) IN ('active', 'trialing')
            ) AS subscription_access_enabled
     FROM user_sessions s
     JOIN users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id
     JOIN tenants t ON t.id = s.tenant_id
     WHERE ${selector}
       AND s.revoked_at IS NULL
       AND u.is_active = 1
       AND u.deleted_at IS NULL
       AND t.deleted_at IS NULL
       AND s.authenticated_role = u.role
       AND s.tenant_session_epoch = t.session_epoch
     LIMIT 2`,
    params
  );
  if (rows.length !== 1) return null;

  const row = rows[0];
  const role = typeof row.role === 'string' ? row.role.toLowerCase() : null;
  if (!isSessionId(row.id) || !TENANT_ROLES.has(role) || !(Date.parse(row.expires_at) > Date.now())) return null;

  return {
    id: row.id,
    userId: row.user_id,
    tenantId: row.tenant_id,
    username: row.username,
    name: row.name,
    email: row.email,
    role,
    emailVerifiedAt: row.email_verified_at,
    tenantAccessEnabled: isTenantAccessEnabled(row),
  };
}

module.exports = { findSession, isTenantAccessEnabled, normalizeStatus };
