async function createTestAccessToken(db, user) {
  const { createAccessToken, generateId, generateRawToken, getFutureDate, hashToken } = require('../services/token.service');
  const sessionId = generateId('ses');
  const { session_epoch: epoch } = await db.get('SELECT session_epoch FROM tenants WHERE id = ?', [user.tenant_id]);
  await db.run(
    `INSERT INTO user_sessions
      (id, user_id, tenant_id, refresh_token_hash, expires_at, authenticated_role, tenant_session_epoch)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [sessionId, user.id, user.tenant_id, hashToken(generateRawToken()), getFutureDate({ days: 1 }), user.role, epoch]
  );
  return createAccessToken(user, sessionId);
}

module.exports = { createTestAccessToken };
