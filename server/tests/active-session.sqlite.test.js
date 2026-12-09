const assert = require('node:assert/strict');
const test = require('node:test');
const jwt = require('jsonwebtoken');
const { startActiveSessionFixture } = require('./active-session-fixture');

let fixture;

test.before(async () => {
  fixture = await startActiveSessionFixture('sqlite');
});

test.after(async () => {
  await fixture?.close();
});

async function assertRevoked(token) {
  const { sessionId } = jwt.decode(token);
  const session = await fixture.raw.get('SELECT revoked_at FROM user_sessions WHERE id = ?', [sessionId]);
  assert.ok(session.revoked_at);
  assert.equal((await fixture.request('/users', { token })).status, 401);
}

test('SQLite logout and user disablement revoke only the intended sessions', async () => {
  const tenantId = await fixture.tenant('sqlite-a3a-logout');
  const user = await fixture.user(tenantId);
  const { token } = await fixture.login(user);
  const other = await fixture.login(user);
  assert.equal((await fixture.request('/auth/logout', { method: 'POST', token })).status, 200);
  await assertRevoked(token);
  assert.equal((await fixture.request('/users', { token: other.token })).status, 200);

  await fixture.raw.run('UPDATE users SET is_active = 0 WHERE id = ?', [user.id]);
  await fixture.raw.run('UPDATE users SET is_active = 1 WHERE id = ?', [user.id]);
  await assertRevoked(other.token);
  assert.equal((await fixture.request('/users', { token: (await fixture.login(user)).token })).status, 200);
});

test('SQLite role changes and tenant reactivation require new sessions', async () => {
  const tenantId = await fixture.tenant('sqlite-a3a-epoch');
  const owner = await fixture.user(tenantId);
  const staff = await fixture.user(tenantId, { role: 'teacher' });
  const ownerSession = await fixture.login(owner);
  const teacherSession = await fixture.login(staff);
  const transition = await fixture.request(`/users/${staff.id}/role`, {
    method: 'PATCH', token: ownerSession.token, body: { role: 'admin' },
  });
  assert.equal(transition.status, 200);
  await assertRevoked(teacherSession.token);
  assert.equal((await fixture.request('/auth/refresh', { body: { refreshToken: teacherSession.refreshToken } })).status, 401);
  const adminSession = await fixture.login(staff);
  assert.equal((await fixture.request('/users', { token: adminSession.token })).status, 200);

  await fixture.raw.run("UPDATE tenants SET status = 'suspended' WHERE id = ?", [tenantId]);
  await fixture.raw.run("UPDATE tenants SET status = 'active' WHERE id = ?", [tenantId]);
  await assertRevoked(ownerSession.token);
  await assertRevoked(adminSession.token);
  const fresh = await fixture.login(staff);
  assert.equal((await fixture.request('/users', { token: fresh.token })).status, 200);
});

test('SQLite rolls back a role change when its session revocation fails', async () => {
  const tenantId = await fixture.tenant('sqlite-a3a-role-rollback');
  const owner = await fixture.login(await fixture.user(tenantId));
  const staff = await fixture.user(tenantId, { role: 'admin' });
  const staffSession = await fixture.login(staff);
  const changeRole = () => fixture.request(`/users/${staff.id}/role`, {
    method: 'PATCH', token: owner.token, body: { role: 'user' },
  });
  await fixture.raw.run(`CREATE TRIGGER a3a_abort_revocation BEFORE UPDATE OF revoked_at ON user_sessions
    WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'synthetic revocation failure'); END`);
  try {
    assert.equal((await changeRole()).status, 500);
    assert.equal((await fixture.raw.get('SELECT role FROM users WHERE id = ?', [staff.id])).role, 'admin');
    assert.equal((await fixture.request('/users', { token: staffSession.token })).status, 200);
  } finally {
    await fixture.raw.run('DROP TRIGGER a3a_abort_revocation');
  }
  assert.equal((await changeRole()).status, 200);
  await assertRevoked(staffSession.token);
});
