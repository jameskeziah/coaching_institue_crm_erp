const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { after, before, test } = require('node:test');
const jwt = require('jsonwebtoken');
const { startActiveSessionFixture } = require('./active-session-fixture');

let fixture;
let admissionCount = 0;
before(async () => {
  fixture = await startActiveSessionFixture('postgres', {
    mount(app) {
      const authMiddleware = require('../middleware/auth');
      const { requireTenant } = require('../middleware/tenant');
      app.post('/api/a3a-expiry-probe', authMiddleware, requireTenant, (_req, res) => {
        admissionCount += 1;
        res.json({ admitted: true });
      });
    },
  });
});
after(async () => { await fixture?.close(); });

async function waitForBlockedWrite(gate, blocker, queryContains) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rows } = await gate.query(
      `SELECT pid FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'
         AND $1 = ANY(pg_blocking_pids(pid)) AND strpos(query, $2) > 0`,
      [blocker, queryContains]
    );
    if (rows.length === 1) return rows[0].pid;
    await delay(25);
  }
  assert.fail('A lifecycle write did not reach its expected PostgreSQL lock boundary');
}

const PASSWORD_WRITE = { table: 'users', event: 'UPDATE OF password_hash' };
const SESSION_INSERT = { table: 'user_sessions', event: 'INSERT' };

async function withPausedWrite({ table, event }, exercise) {
  const { raw } = fixture;
  const gate = await raw.db.connect();
  const requests = [];
  let held = false;
  try {
    await gate.query(`CREATE FUNCTION a3a_pause_lifecycle_write() RETURNS trigger LANGUAGE plpgsql AS $barrier$
      BEGIN PERFORM pg_advisory_xact_lock(793645, 3); RETURN NEW; END;
      $barrier$`);
    await gate.query(`CREATE TRIGGER a3a_lifecycle_barrier BEFORE ${event} ON ${table}
      FOR EACH ROW EXECUTE FUNCTION a3a_pause_lifecycle_write()`);
    await gate.query('SELECT pg_advisory_lock(793645, 3)');
    held = true;

    const start = (path, body) => {
      const work = fixture.request(path, { body });
      requests.push(work);
      work.catch(() => {});
      return work;
    };
    const open = async () => {
      await gate.query('SELECT pg_advisory_unlock(793645, 3)');
      held = false;
    };
    await exercise({ gate, start, open });
  } finally {
    try {
      if (held) await gate.query('SELECT pg_advisory_unlock(793645, 3)');
    } finally {
      gate.release(held);
      await Promise.allSettled(requests);
      await raw.run(`DROP TRIGGER IF EXISTS a3a_lifecycle_barrier ON ${table}`);
      await raw.run('DROP FUNCTION IF EXISTS a3a_pause_lifecycle_write()');
    }
  }
}

function newPassword() {
  return 'A3a!' + randomBytes(20).toString('hex');
}

test('password reset wins against login that checked the old credential', { timeout: 20000 }, async () => {
  const user = await fixture.user(await fixture.tenant('reset-versus-login'));
  const oldSession = await fixture.login(user);
  const reset = await fixture.resetToken(user);
  const password = newPassword();

  await withPausedWrite(PASSWORD_WRITE, async ({ gate, start, open }) => {
    const resetting = start('/auth/reset-password', { token: reset.token, newPassword: password });
    const resetPid = await waitForBlockedWrite(gate, gate.processID, 'SET password =');
    const loggingIn = start('/auth/login', { email: user.email, password: user.password });
    await waitForBlockedWrite(gate, resetPid, 'SET last_login_at');
    await open();
    assert.equal((await resetting).status, 200);
    assert.equal((await loggingIn).status, 401);
  });

  assert.equal((await fixture.request('/users', { token: oldSession.accessToken })).status, 401);
  const live = await fixture.raw.get('SELECT COUNT(*) AS count FROM user_sessions WHERE user_id = ? AND revoked_at IS NULL', [user.id]);
  assert.equal(Number(live.count), 0);
  assert.ok((await fixture.login(user, password)).accessToken);
});

test('refresh admitted before logout cannot authorize any request after revocation', { timeout: 15000 }, async t => {
  const user = await fixture.user(await fixture.tenant('refresh-versus-logout'));
  const credentials = await fixture.login(user);
  const snapshotTaken = Promise.withResolvers();
  const resumeRefresh = Promise.withResolvers();
  const pool = fixture.raw.db;
  const query = pool.query.bind(pool);
  let paused = false;
  const pause = t.mock.method(pool, 'query', async (...args) => {
    const result = await query(...args);
    if (!paused && args[0]?.text?.includes('WHERE s.refresh_token_hash =')) {
      paused = true;
      snapshotTaken.resolve();
      await resumeRefresh.promise;
    }
    return result;
  });
  const refresh = fixture.request('/auth/refresh', { body: { refreshToken: credentials.refreshToken } });
  try {
    const admitted = await Promise.race([
      snapshotTaken.promise.then(() => true),
      refresh.then(() => false),
      delay(5000, false, { ref: false }),
    ]);
    assert.ok(admitted, 'refresh did not read the live session before logout');
    assert.equal((await fixture.request('/auth/logout', { method: 'POST', token: credentials.accessToken })).status, 200);
    resumeRefresh.resolve();
    const result = await refresh;
    assert.equal(result.status, 200);
    assert.ok(result.body.accessToken);
    assert.equal((await fixture.request('/users', { token: result.body.accessToken })).status, 401);
    assert.equal((await fixture.request('/auth/refresh', { body: { refreshToken: credentials.refreshToken } })).status, 401);
  } finally {
    resumeRefresh.resolve();
    await Promise.allSettled([refresh]);
    pause.mock.restore();
  }
});

test('competing use of one reset token changes the password exactly once', { timeout: 20000 }, async () => {
  const user = await fixture.user(await fixture.tenant('competing-password-resets'));
  const reset = await fixture.resetToken(user);
  const winningPassword = newPassword();
  const losingPassword = newPassword();
  await withPausedWrite(PASSWORD_WRITE, async ({ gate, start, open }) => {
    const first = start('/auth/reset-password', { token: reset.token, newPassword: winningPassword });
    const firstPid = await waitForBlockedWrite(gate, gate.processID, 'SET password =');
    const second = start('/auth/reset-password', { token: reset.token, newPassword: losingPassword });
    await waitForBlockedWrite(gate, firstPid, 'SET password =');
    await open();
    assert.equal((await first).status, 200);
    assert.equal((await second).status, 400);
  });

  const used = await fixture.raw.get('SELECT used_at FROM password_reset_tokens WHERE id = ?', [reset.id]);
  assert.ok(used.used_at);
  const denied = await fixture.request('/auth/login', { body: { email: user.email, password: losingPassword } });
  assert.equal(denied.status, 401);
  assert.ok((await fixture.login(user, winningPassword)).accessToken);
});

test('suspension and reactivation during login cannot revive a stale tenant epoch', { timeout: 20000 }, async () => {
  const tenantId = await fixture.tenant('suspension-versus-login');
  const user = await fixture.user(tenantId);
  const previous = await fixture.login(user);
  await withPausedWrite(SESSION_INSERT, async ({ gate, start, open }) => {
    const login = start('/auth/login', { email: user.email, password: user.password });
    await waitForBlockedWrite(gate, gate.processID, 'INSERT INTO user_sessions');
    await fixture.raw.run("UPDATE tenants SET status = 'suspended' WHERE id = ?", [tenantId]);
    await fixture.raw.run("UPDATE tenants SET status = 'active' WHERE id = ?", [tenantId]);
    await open();
    const result = await login;
    assert.equal(result.status, 403);
    assert.equal(result.body.code, 'TENANT_ACCESS_DISABLED');
  });

  const tenant = await fixture.raw.get('SELECT session_epoch FROM tenants WHERE id = ?', [tenantId]);
  assert.equal(tenant.session_epoch, 1);
  const sessions = await fixture.raw.all('SELECT revoked_at FROM user_sessions WHERE user_id = ?', [user.id]);
  assert.equal(sessions.length, 1);
  assert.ok(sessions[0].revoked_at);
  assert.equal((await fixture.request('/users', { token: previous.accessToken })).status, 401);
  const current = await fixture.login(user);
  assert.equal((await fixture.request('/users', { token: current.accessToken })).status, 200);
});

test('access JWT expiring during the live session lookup cannot reach the protected handler', { timeout: 15000 }, async t => {
  const user = await fixture.user(await fixture.tenant('jwt-expiry-during-admission'));
  const { accessToken } = await fixture.login(user);
  const accessProbe = () => fixture.request('/a3a-expiry-probe', { method: 'POST', token: accessToken });
  assert.equal((await accessProbe()).status, 200);
  assert.equal(admissionCount, 1);

  const expiresAt = jwt.decode(accessToken).exp * 1000;
  const lookupComplete = Promise.withResolvers();
  const resumeLookup = Promise.withResolvers();
  const pool = fixture.raw.db;
  const query = pool.query.bind(pool);
  const pause = t.mock.method(pool, 'query', async (...args) => {
    const result = await query(...args);
    if (args[0]?.text?.includes('WHERE s.id =')) {
      lookupComplete.resolve(result.rowCount);
      await resumeLookup.promise;
    }
    return result;
  });

  t.mock.timers.enable({ apis: ['Date'], now: expiresAt - 500 });
  const outstanding = accessProbe();
  try {
    const matchedRows = await Promise.race([
      lookupComplete.promise,
      outstanding.then(() => null),
      delay(5000, null, { ref: false }),
    ]);
    assert.equal(matchedRows, 1, 'the request reached a live database session while its JWT was valid');
    t.mock.timers.setTime(expiresAt);
    resumeLookup.resolve();
    const result = await outstanding;
    assert.equal(result.status, 401);
    assert.equal(result.body.code, 'TOKEN_EXPIRED');
    assert.equal(admissionCount, 1, 'the request crossed into the protected handler');
  } finally {
    resumeLookup.resolve();
    await Promise.allSettled([outstanding]);
    t.mock.timers.reset();
    pause.mock.restore();
  }
  assert.equal((await accessProbe()).status, 200);
  assert.equal(admissionCount, 2);
});
