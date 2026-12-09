const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const test = require('node:test');
const jwt = require('jsonwebtoken');
const { startActiveSessionFixture } = require('./active-session-fixture');

let fixture;
let writeBarrier;

test.before(async () => {
  fixture = await startActiveSessionFixture('postgres', {
    mount(app) {
      const authorize = require('../middleware/auth');
      app.post('/api/a3a-authorization-probe', authorize, async (req, res, next) => {
        const barrier = writeBarrier;
        barrier.entered.resolve();
        await barrier.release.promise;
        try {
          await fixture.raw.run('INSERT INTO a3a_probe_writes (user_id) VALUES (?)', [req.user.id]);
          res.status(201).json({ committed: true });
        } catch (error) {
          next(error);
        }
      });
    },
  });
  await fixture.raw.run('CREATE TABLE a3a_probe_writes (id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL)');
});

test.after(async () => {
  await fixture?.close();
});

function signTenantClaims(claims, expiresIn = '5m') {
  const { env } = require('../config/env');
  return jwt.sign(claims, env.JWT_SECRET, { expiresIn });
}

function userClaims(token) {
  const { exp, iat, ...claims } = jwt.decode(token);
  return claims;
}

async function withTenant(slug, userOptions) {
  const tenantId = await fixture.tenant(slug);
  const user = await fixture.user(tenantId, userOptions);
  const session = await fixture.login(user);
  return { ...session, tenantId, user };
}

async function deniedUserWrite(token, expectedStatus, code, { headers } = {}) {
  const email = `denied-${randomBytes(8).toString('hex')}@example.test`;
  const response = await fixture.request('/users', {
    token, headers, body: { email, password: 'Synthetic+Denied1', role: 'user' },
  });
  assert.equal(response.status, expectedStatus);
  if (code) assert.equal(response.body.code, code);
  assert.equal(await fixture.raw.get('SELECT id FROM users WHERE email = ?', [email]), undefined);
}

async function readSession(token) {
  return fixture.raw.get('SELECT * FROM user_sessions WHERE id = ?', [jwt.decode(token).sessionId]);
}

function refresh(refreshToken) {
  return fixture.request('/auth/refresh', { body: { refreshToken } });
}

test('a valid session authorizes a protected write using current database data', async () => {
  const { tenantId, token } = await withTenant('a3a-valid-session');
  const email = 'successful-session-write@example.test';
  const response = await fixture.request('/users', { token, body: { email, password: 'Synthetic+Allowed1', role: 'user' } });
  assert.equal(response.status, 200);
  const created = await fixture.raw.get('SELECT email, tenant_id FROM users WHERE email = ?', [email]);
  assert.equal(created.email, email);
  assert.equal(String(created.tenant_id), String(tenantId));

  const snapshot = userClaims(token);
  const staleMetadata = signTenantClaims({ ...snapshot, role: 'user', username: 'stale', emailVerifiedAt: null });
  assert.equal((await fixture.request('/users', { token: staleMetadata })).status, 200);
});

test('missing malformed expired legacy and wrong-purpose credentials cannot authorize a write', async () => {
  const { token, refreshToken } = await withTenant('a3a-credential-formats');
  const claims = userClaims(token);
  const { tokenType, sessionId, ...legacyClaims } = claims;
  await deniedUserWrite(undefined, 401, 'AUTH_REQUIRED');
  await deniedUserWrite(undefined, 401, 'AUTH_REQUIRED', { headers: { Authorization: 'Basic ZmFrZQ==' } });
  await deniedUserWrite('unparseable-token', 401, 'INVALID_TOKEN');
  await deniedUserWrite(signTenantClaims(claims, -60), 401, 'TOKEN_EXPIRED');
  await deniedUserWrite(signTenantClaims(legacyClaims), 401, 'INVALID_TOKEN');
  await deniedUserWrite(signTenantClaims({ ...legacyClaims, tokenType }), 401, 'INVALID_TOKEN');
  await deniedUserWrite(signTenantClaims({ ...legacyClaims, sessionId }), 401, 'INVALID_TOKEN');
  await deniedUserWrite(signTenantClaims({ ...claims, tokenType: 'platform_admin' }), 401, 'INVALID_TOKEN');
  await deniedUserWrite(refreshToken, 401, 'INVALID_TOKEN');
  assert.equal((await refresh(token)).status, 401);
  assert.equal((await fixture.request('/super-admin/summary', { token })).status, 403);
});

test('absent revoked and expired sessions and mismatched principal bindings deny writes', async () => {
  const tenantId = await fixture.tenant('a3a-session-bindings');
  const foreignTenantId = await fixture.tenant('a3a-session-other-tenant');
  const owner = await fixture.user(tenantId);
  const other = await fixture.user(tenantId, { role: 'user' });
  const { token, refreshToken } = await fixture.login(owner);
  const { generateId } = require('../services/token.service');
  const claims = userClaims(token);

  await deniedUserWrite(signTenantClaims({ ...claims, sessionId: generateId('ses') }), 401, 'SESSION_EXPIRED');
  await deniedUserWrite(signTenantClaims({ ...claims, id: other.id }), 401, 'SESSION_EXPIRED');
  await deniedUserWrite(signTenantClaims({ ...claims, tenantId: foreignTenantId }), 401, 'SESSION_EXPIRED');
  await deniedUserWrite(signTenantClaims({ ...claims, id: Number.MAX_SAFE_INTEGER }), 401, 'SESSION_EXPIRED');
  for (const expiresAt of ['2000-01-01T00:00:00.000Z', 'invalid-datetime']) {
    await fixture.raw.run('UPDATE user_sessions SET expires_at = ? WHERE id = ?', [expiresAt, claims.sessionId]);
    await deniedUserWrite(token, 401, 'SESSION_EXPIRED');
    assert.equal((await refresh(refreshToken)).status, 401);
  }

  const staleBinding = await fixture.login(owner);
  const staleSessionId = jwt.decode(staleBinding.token).sessionId;
  await fixture.raw.run('UPDATE user_sessions SET authenticated_role = NULL WHERE id = ?', [staleSessionId]);
  await deniedUserWrite(staleBinding.token, 401, 'SESSION_EXPIRED');
  await fixture.raw.run(
    'UPDATE user_sessions SET authenticated_role = ?, tenant_session_epoch = tenant_session_epoch + 1 WHERE id = ?',
    [owner.role, staleSessionId]
  );
  await deniedUserWrite(staleBinding.token, 401, 'SESSION_EXPIRED');
  assert.equal((await refresh(staleBinding.refreshToken)).status, 401);

  const fresh = await fixture.login(owner);
  await fixture.raw.run('UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE id = ?', [jwt.decode(fresh.token).sessionId]);
  await deniedUserWrite(fresh.token, 401, 'SESSION_EXPIRED');
  assert.equal((await refresh(fresh.refreshToken)).status, 401);
});

test('logout revokes its session while another session for that account stays active', async () => {
  const { user, token, refreshToken } = await withTenant('a3a-logout');
  const other = await fixture.login(user);
  assert.equal((await fixture.request('/auth/logout', { method: 'POST', token })).status, 200);
  assert.ok((await readSession(token)).revoked_at);
  assert.equal((await readSession(other.token)).revoked_at, null);
  await deniedUserWrite(token, 401, 'SESSION_EXPIRED');
  assert.equal((await refresh(refreshToken)).status, 401);
  assert.equal((await fixture.request('/users', { token: other.token })).status, 200);
});

test('disablement revokes all sessions and account reactivation requires a fresh login', async () => {
  const { user, tenantId, token, refreshToken } = await withTenant('a3a-disable');
  const second = await fixture.login(user);
  const unrelated = await fixture.login(await fixture.user(tenantId, { role: 'admin' }));
  await fixture.raw.run('UPDATE users SET is_active = 0 WHERE id = ?', [user.id]);
  assert.ok((await readSession(token)).revoked_at);
  assert.ok((await readSession(second.token)).revoked_at);
  await deniedUserWrite(token, 401, 'SESSION_EXPIRED');
  assert.equal((await refresh(refreshToken)).status, 401);
  assert.equal((await fixture.request('/auth/login', { body: { email: user.email, password: user.password } })).status, 403);
  await fixture.raw.run('UPDATE users SET is_active = 1 WHERE id = ?', [user.id]);
  await deniedUserWrite(second.token, 401, 'SESSION_EXPIRED');
  assert.equal((await refresh(second.refreshToken)).status, 401);
  assert.equal((await fixture.request('/users', { token: unrelated.token })).status, 200);
  const fresh = await fixture.login(user);
  assert.equal((await fixture.request('/users', { token: fresh.token })).status, 200);
});

test('soft-deleted hard-deleted and unverified users cannot authorize protected writes', async () => {
  const { tenantId, user, token } = await withTenant('a3a-account-state');
  await fixture.raw.run('UPDATE users SET email_verified_at = NULL WHERE id = ?', [user.id]);
  await deniedUserWrite(token, 403, 'EMAIL_NOT_VERIFIED');
  const unverified = await fixture.login(await fixture.user(tenantId, { role: 'admin', verified: false }));
  await deniedUserWrite(unverified.token, 403, 'EMAIL_NOT_VERIFIED');
  assert.equal((await refresh(unverified.refreshToken)).status, 401);

  await fixture.raw.run('UPDATE users SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?', [user.id]);
  assert.ok((await readSession(token)).revoked_at);
  await deniedUserWrite(token, 401, 'SESSION_EXPIRED');
  const hardDeleted = await fixture.user(tenantId, { role: 'admin' });
  const session = await fixture.login(hardDeleted);
  await fixture.raw.run('DELETE FROM users WHERE id = ?', [hardDeleted.id]);
  assert.ok((await readSession(session.token)).revoked_at);
  await deniedUserWrite(session.token, 401, 'SESSION_EXPIRED');
});

test('a role downgrade immediately removes former write access and re-upgrade needs fresh credentials', async () => {
  const owner = await withTenant('a3a-downgrade');
  const staff = await fixture.user(owner.tenantId, { role: 'admin' });
  const session = await fixture.login(staff);
  const rolePath = `/users/${staff.id}/role`;
  assert.equal((await fixture.request('/users', { token: session.token })).status, 200);
  assert.equal((await fixture.request(rolePath, { method: 'PATCH', token: owner.token, body: { role: 'user' } })).status, 200);
  assert.equal((await fixture.raw.get('SELECT role FROM users WHERE id = ?', [staff.id])).role, 'user');
  await deniedUserWrite(session.token, 401, 'SESSION_EXPIRED');
  assert.equal((await refresh(session.refreshToken)).status, 401);
  const restricted = await fixture.login(staff);
  await deniedUserWrite(restricted.token, 403);

  assert.equal((await fixture.request(rolePath, { method: 'PUT', token: owner.token, body: { role: 'admin' } })).status, 200);
  await deniedUserWrite(session.token, 401, 'SESSION_EXPIRED');
  await deniedUserWrite(restricted.token, 401, 'SESSION_EXPIRED');
  assert.equal((await refresh(restricted.refreshToken)).status, 401);
  const fresh = await fixture.login(staff);
  assert.equal(fresh.user.role, 'admin');
  assert.equal((await fixture.request('/users', { token: fresh.token })).status, 200);
});

test('an incomparable role change cannot be acquired by an old access or refresh credential', async () => {
  const { tenantId, token } = await withTenant('a3a-incomparable');
  const staff = await fixture.user(tenantId, { role: 'accountant' });
  const before = await fixture.login(staff);
  const changed = await fixture.request(`/users/${staff.id}/role`, { method: 'PATCH', token, body: { role: 'teacher' } });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.role, 'teacher');
  assert.equal((await fixture.request('/tenant/current', { token: before.token })).status, 401);
  assert.equal((await refresh(before.refreshToken)).status, 401);
  const fresh = await fixture.login(staff);
  assert.equal(fresh.user.role, 'teacher');
  assert.equal((await fixture.request('/tenant/current', { token: fresh.token })).status, 200);
});

test('password reset revokes all existing sessions and consumes its reset credential once', async () => {
  const { user, token, refreshToken } = await withTenant('a3a-password-reset');
  const other = await fixture.login(user);
  const reset = await fixture.resetToken(user);
  const newPassword = 'Synthetic+Reset1';
  const resetRequest = () => fixture.request('/auth/reset-password', { body: { token: reset.token, newPassword } });
  assert.equal((await resetRequest()).status, 200);
  assert.ok((await fixture.raw.get('SELECT used_at FROM password_reset_tokens WHERE id = ?', [reset.id])).used_at);
  assert.ok((await readSession(token)).revoked_at);
  assert.ok((await readSession(other.token)).revoked_at);
  assert.equal((await resetRequest()).status, 400);
  await deniedUserWrite(token, 401, 'SESSION_EXPIRED');
  await deniedUserWrite(other.token, 401, 'SESSION_EXPIRED');
  assert.equal((await refresh(refreshToken)).status, 401);
  assert.equal((await fixture.request('/auth/login', { body: { email: user.email, password: user.password } })).status, 401);
  const fresh = await fixture.login(user, newPassword);
  assert.equal((await fixture.request('/users', { token: fresh.token })).status, 200);
});

test('authenticated password change keeps its current session and revokes sibling sessions', async () => {
  const { user, token, refreshToken } = await withTenant('a3a-password-change');
  const other = await fixture.login(user);
  const newPassword = 'Synthetic+Change1';
  const changed = await fixture.request('/auth/change-password', { token, body: { currentPassword: user.password, newPassword } });
  assert.equal(changed.status, 200);
  assert.equal((await readSession(token)).revoked_at, null);
  assert.ok((await readSession(other.token)).revoked_at);
  assert.equal((await fixture.request('/users', { token })).status, 200);
  assert.equal((await refresh(refreshToken)).status, 200);
  await deniedUserWrite(other.token, 401, 'SESSION_EXPIRED');
  assert.equal((await refresh(other.refreshToken)).status, 401);
  assert.equal((await fixture.request('/auth/login', { body: { email: user.email, password: user.password } })).status, 401);
  await fixture.login(user, newPassword);
});

test('platform suspension revokes institutional sessions and reactivation cannot restore them', async () => {
  const { tenantId, user, token, refreshToken } = await withTenant('a3a-suspension');
  const other = await withTenant('a3a-unsuspended-control');
  const { hashPassword } = require('../services/password.service');
  const adminPassword = 'Synthetic+Platform1';
  const adminEmail = 'a3a-platform-status@example.test';
  await fixture.raw.run(
    `INSERT INTO platform_admins (id, name, email, password_hash, role, is_active)
     VALUES ('a3a-platform-status-admin', 'A3a Platform Status Admin', ?, ?, 'super_admin', 1)`,
    [adminEmail, await hashPassword(adminPassword)]
  );
  const platform = await fixture.request('/platform-auth/login', { body: { email: adminEmail, password: adminPassword } });
  assert.equal(platform.status, 200);
  await deniedUserWrite(platform.body.token, 401, 'INVALID_TOKEN');
  async function status(status, expected = 200) {
    const response = await fixture.request(`/super-admin/institutes/${tenantId}/status`, {
      method: 'PATCH', token: platform.body.token, body: { status },
    });
    assert.equal(response.status, expected);
  }
  await fixture.raw.run(`CREATE FUNCTION a3a_abort_status_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic status audit failure'; END;
  $$`);
  await fixture.raw.run(`CREATE TRIGGER a3a_abort_status_audit BEFORE INSERT ON platform_audit_logs
    FOR EACH ROW WHEN (NEW.action = 'TENANT_STATUS_UPDATED') EXECUTE FUNCTION a3a_abort_status_audit()`);
  try {
    await status('suspended', 500);
    const liveTenant = await fixture.raw.get('SELECT status, session_epoch FROM tenants WHERE id = ?', [tenantId]);
    assert.equal(liveTenant.status, 'active');
    assert.equal(liveTenant.session_epoch, 0);
    assert.equal((await readSession(token)).revoked_at, null);
  } finally {
    await fixture.raw.run('DROP TRIGGER a3a_abort_status_audit ON platform_audit_logs');
    await fixture.raw.run('DROP FUNCTION a3a_abort_status_audit()');
  }
  await status('suspended');
  assert.ok((await readSession(token)).revoked_at);
  assert.equal((await fixture.request('/auth/login', { body: { email: user.email, password: user.password } })).status, 403);
  assert.equal((await fixture.request('/users', { token })).status, 401);
  assert.equal((await fixture.request('/users', { token: other.token })).status, 200);
  await status('active');
  await deniedUserWrite(token, 401, 'SESSION_EXPIRED');
  assert.equal((await refresh(refreshToken)).status, 401);
  assert.equal((await fixture.request('/users', { token: (await fixture.login(user)).token })).status, 200);
});

test('current subscription eligibility and tenant isolation deny changes to protected data', async () => {
  const local = await withTenant('a3a-subscription-scope');
  const foreign = await withTenant('a3a-foreign-scope');
  const target = await fixture.user(foreign.tenantId, { role: 'teacher' });
  const response = await fixture.request(`/users/${target.id}/role`, {
    method: 'PATCH', token: local.token, body: { role: 'admin' },
  });
  assert.equal(response.status, 404);
  assert.equal((await fixture.raw.get('SELECT role FROM users WHERE id = ?', [target.id])).role, 'teacher');

  await fixture.raw.run("UPDATE tenant_subscriptions SET status = 'past_due' WHERE tenant_id = ?", [local.tenantId]);
  await deniedUserWrite(local.token, 403, 'TENANT_ACCESS_DISABLED');
  assert.equal((await refresh(local.refreshToken)).status, 401);
  assert.equal((await fixture.request('/users', { token: foreign.token })).status, 200);
});

test('a database validation error fails closed before the mounted write', async () => {
  const { token } = await withTenant('a3a-db-failure');
  await fixture.raw.run('ALTER TABLE user_sessions RENAME TO a3a_unavailable_sessions');
  try {
    await deniedUserWrite(token, 500, 'AUTH_UNAVAILABLE');
  } finally {
    await fixture.raw.run('ALTER TABLE a3a_unavailable_sessions RENAME TO user_sessions');
  }
  assert.equal((await fixture.request('/users', { token })).status, 200);
});

test('revocation failure rolls back a password reset and token consumption together', async () => {
  const { user, token } = await withTenant('a3a-reset-rollback');
  const reset = await fixture.resetToken(user);
  await fixture.raw.run(`CREATE FUNCTION a3a_abort_revocation() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic revocation failure'; END;
  $$`);
  await fixture.raw.run(`CREATE TRIGGER a3a_abort_revocation BEFORE UPDATE OF revoked_at ON user_sessions
    FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
    EXECUTE FUNCTION a3a_abort_revocation()`);
  const request = () => fixture.request('/auth/reset-password', { body: { token: reset.token, newPassword: 'Synthetic+Retry1' } });
  try {
    assert.equal((await request()).status, 500);
    assert.equal((await fixture.raw.get('SELECT used_at FROM password_reset_tokens WHERE id = ?', [reset.id])).used_at, null);
    assert.equal((await readSession(token)).revoked_at, null);
    assert.equal((await fixture.request('/users', { token })).status, 200);
    await fixture.login(user);
  } finally {
    await fixture.raw.run('DROP TRIGGER a3a_abort_revocation ON user_sessions');
    await fixture.raw.run('DROP FUNCTION a3a_abort_revocation()');
  }
  assert.equal((await request()).status, 200);
  assert.ok((await readSession(token)).revoked_at);
});

test('logout denies later requests while a previously authorized in-flight write may complete', { timeout: 15_000 }, async () => {
  const { user, token } = await withTenant('a3a-in-flight');
  writeBarrier = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const inFlight = fixture.request('/a3a-authorization-probe', { method: 'POST', token });
  try {
    await Promise.race([
      writeBarrier.entered.promise,
      inFlight.then(() => assert.fail('protected handler finished before reaching its barrier')),
    ]);
    assert.equal((await fixture.request('/auth/logout', { method: 'POST', token })).status, 200);
    await deniedUserWrite(token, 401, 'SESSION_EXPIRED');
    assert.equal(await fixture.raw.get('SELECT * FROM a3a_probe_writes WHERE user_id = ?', [user.id]), undefined);
  } finally {
    writeBarrier.release.resolve();
    await Promise.allSettled([inFlight]);
  }
  assert.equal((await inFlight).status, 201);
  assert.ok(await fixture.raw.get('SELECT * FROM a3a_probe_writes WHERE user_id = ?', [user.id]));
});

test('logout revocation failure returns a controlled error and allows a successful retry', async () => {
  const { token, refreshToken } = await withTenant('a3a-logout-retry');
  const logout = () => fixture.request('/auth/logout', { method: 'POST', token });
  await fixture.raw.run(`CREATE FUNCTION a3a_abort_logout() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic logout revocation failure'; END;
  $$`);
  try {
    await fixture.raw.run(`CREATE TRIGGER a3a_abort_logout BEFORE UPDATE OF revoked_at ON user_sessions
      FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
      EXECUTE FUNCTION a3a_abort_logout()`);
    const failure = await logout();
    assert.equal(failure.status, 500);
    assert.deepEqual(failure.body, { message: 'Unable to revoke session. Please try again.', code: 'LOGOUT_FAILED' });
    assert.equal((await readSession(token)).revoked_at, null);
    assert.equal((await fixture.request('/users', { token })).status, 200);
  } finally {
    await fixture.raw.run('DROP TRIGGER IF EXISTS a3a_abort_logout ON user_sessions');
    await fixture.raw.run('DROP FUNCTION a3a_abort_logout()');
  }
  assert.equal((await logout()).status, 200);
  assert.ok((await readSession(token)).revoked_at);
  await deniedUserWrite(token, 401, 'SESSION_EXPIRED');
  assert.equal((await refresh(refreshToken)).status, 401);
});
