const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const bcrypt = require('bcryptjs');
const express = require('express');
const { withA1Fixture } = require('./a1-transaction-fixture');

const legacyId = 'ses_00000000000000000000000000000001';
const alreadyRevokedId = 'ses_00000000000000000000000000000002';
const priorTimestamp = '2026-01-01T00:00:00.000Z';
const fixtureFailure = 'A3A_FIXTURE_LATE_FAILURE';
const expectedColumns = ['authenticated_role', 'session_epoch', 'tenant_session_epoch'];
const expectedObjects = [
  'idx_user_sessions_live_tenant',
  'tenant_delete_revoke_sessions',
  'tenant_lifecycle_revoke_sessions',
  'user_delete_revoke_sessions',
  'user_lifecycle_revoke_sessions',
];

function hash(rawToken) {
  return createHash('sha256').update(rawToken).digest('hex');
}

function primaryKey(engine) {
  return engine === 'postgres' ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
}

async function seedPreA3a(raw, engine) {
  // The pinned pre-A3a schema has no session role, session epoch, or tenant epoch.
  const idColumn = primaryKey(engine);
  await raw.run(`CREATE TABLE tenants (
    id ${idColumn}, name TEXT, slug TEXT UNIQUE, subscriptionPlan TEXT DEFAULT 'local',
    subscriptionStatus TEXT DEFAULT 'active', billingEmail TEXT, status TEXT DEFAULT 'Active',
    createdAt TEXT, updatedAt TEXT, deleted_at TEXT
  )`);
  await raw.run(`CREATE TABLE users (
    id ${idColumn}, username TEXT UNIQUE, password TEXT, role TEXT, tenant_id INTEGER REFERENCES tenants(id),
    name TEXT, email TEXT, password_hash TEXT, email_verified_at TEXT, is_active INTEGER DEFAULT 1,
    created_at TEXT, updated_at TEXT, deleted_at TEXT
  )`);
  await raw.run(`CREATE TABLE tenant_subscriptions (
    id TEXT PRIMARY KEY, tenant_id INTEGER NOT NULL, plan TEXT NOT NULL DEFAULT 'trial',
    status TEXT NOT NULL DEFAULT 'trialing', monthly_amount INTEGER NOT NULL DEFAULT 0, currency TEXT NOT NULL DEFAULT 'INR',
    trial_started_at TEXT, trial_ends_at TEXT, current_period_start TEXT, current_period_end TEXT, canceled_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, deleted_at TEXT
  )`);
  await raw.run(`CREATE TABLE user_sessions (
    id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, tenant_id INTEGER NOT NULL,
    refresh_token_hash TEXT NOT NULL, user_agent TEXT, ip_address TEXT, expires_at TEXT NOT NULL, revoked_at TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  )`);

  const tenant = await raw.run(
    "INSERT INTO tenants (name, slug, status) VALUES ('Synthetic migration tenant', 'a3a-legacy-migration', 'active')"
  );
  await raw.run(
    "INSERT INTO tenant_subscriptions (id, tenant_id, plan, status) VALUES ('a3a-legacy-subscription', ?, 'local', 'active')",
    [tenant.lastID]
  );
  const email = 'a3a-legacy-owner@example.test';
  const password = 'A3a!' + randomBytes(16).toString('hex');
  const passwordHash = await bcrypt.hash(password, 10);
  const user = await raw.run(
    `INSERT INTO users (username, name, email, password, password_hash, role, tenant_id, email_verified_at, created_at, updated_at)
     VALUES (?, 'Synthetic migration owner', ?, ?, ?, 'owner', ?, ?, ?, ?)`,
    [email, email, passwordHash, passwordHash, tenant.lastID, priorTimestamp, priorTimestamp, priorTimestamp]
  );
  const refreshToken = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  for (const [id, refreshHash, revokedAt] of [
    [legacyId, hash(refreshToken), null],
    [alreadyRevokedId, hash(randomBytes(32).toString('hex')), priorTimestamp],
  ]) {
    await raw.run(
      `INSERT INTO user_sessions (id, user_id, tenant_id, refresh_token_hash, expires_at, revoked_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, user.lastID, tenant.lastID, refreshHash, expiresAt, revokedAt, priorTimestamp, priorTimestamp]
    );
  }
  return { email, password, refreshToken, tenantId: tenant.lastID };
}

async function migrationSchema(raw, engine) {
  const columns = await raw.all(engine === 'postgres'
    ? `SELECT column_name AS name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name IN ('user_sessions', 'tenants')`
    : `SELECT name FROM pragma_table_info('user_sessions') UNION ALL SELECT name FROM pragma_table_info('tenants')`);
  const objects = await raw.all(engine === 'postgres'
    ? `SELECT indexname AS name FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'user_sessions'
       UNION ALL SELECT trigger_name AS name FROM information_schema.triggers
       WHERE trigger_schema = 'public' AND event_object_table IN ('users', 'tenants')`
    : `SELECT name FROM sqlite_master WHERE (type = 'index' AND tbl_name = 'user_sessions')
       OR (type = 'trigger' AND tbl_name IN ('users', 'tenants'))`);
  const namesIn = (rows, expected) => rows.map(row => row.name).filter(name => expected.includes(name)).sort();
  const functions = engine === 'postgres' ? (await raw.all(
    `SELECT routine_name AS name FROM information_schema.routines WHERE routine_schema = 'public'
      AND routine_name IN ('revoke_sessions_for_tenant_lifecycle', 'revoke_sessions_for_user_lifecycle')
      ORDER BY routine_name`
  )).map(row => row.name) : [];
  return { columns: namesIn(columns, expectedColumns), objects: namesIn(objects, expectedObjects), functions };
}

function legacyRows(raw) {
  return raw.all(
    'SELECT id, user_id, tenant_id, expires_at, revoked_at, created_at, updated_at FROM user_sessions WHERE id IN (?, ?) ORDER BY id',
    [legacyId, alreadyRevokedId]
  );
}

async function assertMigrated(raw, engine, previousRows) {
  const schema = await migrationSchema(raw, engine);
  assert.deepEqual(schema.columns, expectedColumns);
  assert.deepEqual(schema.objects, expectedObjects);
  assert.deepEqual(schema.functions, engine === 'postgres'
    ? ['revoke_sessions_for_tenant_lifecycle', 'revoke_sessions_for_user_lifecycle'] : []);
  const [previouslyLive, previouslyRevoked] = await legacyRows(raw);
  assert.ok(previouslyLive.revoked_at, 'the legacy live session must be revoked by the migration');
  assert.notEqual(previouslyLive.updated_at, previousRows[0].updated_at);
  assert.equal(previouslyLive.created_at, previousRows[0].created_at);
  assert.equal(previouslyLive.expires_at, previousRows[0].expires_at);
  assert.deepEqual(previouslyRevoked, previousRows[1], 'the migration must preserve an existing revocation');
  const missingBindings = await raw.get(
    'SELECT COUNT(*) AS count FROM user_sessions WHERE authenticated_role IS NULL AND tenant_session_epoch IS NULL'
  );
  assert.equal(Number(missingBindings.count), 2, 'legacy sessions must not be granted new role or epoch bindings');
}

async function withAuthRoutes(check) {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', require('../routes/auth.routes'));
  app.use('/api/users', require('../routes/users.routes'));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    await check(async (path, { body, token } = {}) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
        method: body ? 'POST' : 'GET',
        headers: {
          ...(body && { 'Content-Type': 'application/json' }),
          ...(token && { Authorization: `Bearer ${token}` }),
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      return { status: response.status, body: await response.json() };
    });
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

async function installLateFailure(raw, engine) {
  await raw.run(`CREATE TABLE ontology_entities (
    id ${primaryKey(engine)}, name TEXT UNIQUE, displayName TEXT, description TEXT, metadata TEXT, createdAt TEXT
  )`);
  // The seed follows the A3a migration inside the same startup transaction.
  // Require the revocation to have happened before injecting the failure.
  const legacyRevoked = `EXISTS (
    SELECT 1 FROM user_sessions WHERE id = '${legacyId}' AND revoked_at IS NOT NULL
      AND authenticated_role IS NULL AND tenant_session_epoch IS NULL
  )`;
  if (engine === 'postgres') {
    await raw.run(`CREATE FUNCTION a3a_fixture_reject_seed() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        IF ${legacyRevoked} THEN RAISE EXCEPTION '${fixtureFailure}'; END IF;
        RAISE EXCEPTION 'A3A_FIXTURE_MIGRATION_NOT_REACHED';
      END
    $body$`);
    await raw.run(`CREATE TRIGGER a3a_fixture_reject_seed BEFORE INSERT ON ontology_entities
      FOR EACH ROW EXECUTE FUNCTION a3a_fixture_reject_seed()`);
  } else {
    await raw.run(`CREATE TRIGGER a3a_fixture_reject_seed BEFORE INSERT ON ontology_entities
      FOR EACH ROW BEGIN
        SELECT CASE WHEN ${legacyRevoked} THEN RAISE(ABORT, '${fixtureFailure}')
          ELSE RAISE(ABORT, 'A3A_FIXTURE_MIGRATION_NOT_REACHED') END;
      END`);
  }
}

async function verifyUpgradeAndRepeat(engine) {
  await withA1Fixture(engine, async ({ raw }) => {
    const legacy = await seedPreA3a(raw, engine);
    const before = await legacyRows(raw);
    assert.equal(before[0].revoked_at, null);
    assert.deepEqual(await migrationSchema(raw, engine), { columns: [], objects: [], functions: [] });
    await raw.migrate();
    await assertMigrated(raw, engine, before);

    await withAuthRoutes(async request => {
      const refresh = refreshToken => request('/auth/refresh', { body: { refreshToken } });
      const oldRefresh = await refresh(legacy.refreshToken);
      assert.equal(oldRefresh.status, 401);
      assert.equal(oldRefresh.body.code, 'SESSION_EXPIRED');
      assert.equal(Boolean(oldRefresh.body.accessToken), false);

      // Advance the epoch before creating the first A3a session so repeated
      // migration must preserve a non-default epoch as well as the live row.
      await raw.run("UPDATE tenants SET status = 'suspended' WHERE id = ?", [legacy.tenantId]);
      await raw.run("UPDATE tenants SET status = 'active' WHERE id = ?", [legacy.tenantId]);
      const login = await request('/auth/login', { body: { email: legacy.email, password: legacy.password } });
      assert.equal(login.status, 200);
      assert.ok(login.body.accessToken && login.body.refreshToken);
      const sessionId = require('jsonwebtoken').decode(login.body.accessToken).sessionId;
      const newSession = () => raw.get(
        'SELECT authenticated_role, tenant_session_epoch, expires_at, revoked_at, updated_at FROM user_sessions WHERE id = ?',
        [sessionId]
      );
      const expected = await newSession();
      assert.equal(expected.authenticated_role, 'owner');
      assert.equal(expected.tenant_session_epoch, 1);
      assert.equal(expected.revoked_at, null);
      assert.equal((await request('/users', { token: login.body.accessToken })).status, 200);
      const migratedLegacyRows = await legacyRows(raw);

      await raw.migrate();

      assert.deepEqual(await newSession(), expected);
      assert.deepEqual(await legacyRows(raw), migratedLegacyRows);
      const tenant = await raw.get('SELECT session_epoch FROM tenants WHERE id = ?', [legacy.tenantId]);
      assert.equal(tenant.session_epoch, 1);
      assert.equal((await request('/users', { token: login.body.accessToken })).status, 200);
      const freshRefresh = await refresh(login.body.refreshToken);
      assert.equal(freshRefresh.status, 200);
      assert.ok(freshRefresh.body.accessToken);
      assert.equal((await request('/users', { token: freshRefresh.body.accessToken })).status, 200);
      assert.equal((await refresh(legacy.refreshToken)).status, 401);
    });
  });
}

async function verifyRollbackAndRetry(engine) {
  await withA1Fixture(engine, async ({ raw }) => {
    await seedPreA3a(raw, engine);
    const before = await legacyRows(raw);
    assert.equal(before[0].revoked_at, null);
    await installLateFailure(raw, engine);
    const schemaBefore = await migrationSchema(raw, engine);

    await assert.rejects(raw.migrate(), /A3A_FIXTURE_LATE_FAILURE/);

    assert.deepEqual(await legacyRows(raw), before);
    assert.deepEqual(await migrationSchema(raw, engine), schemaBefore);
    if (engine === 'postgres') {
      await raw.run('DROP TRIGGER a3a_fixture_reject_seed ON ontology_entities');
      await raw.run('DROP FUNCTION a3a_fixture_reject_seed()');
    } else {
      await raw.run('DROP TRIGGER a3a_fixture_reject_seed');
    }

    await raw.migrate();
    await assertMigrated(raw, engine, before);
  });
}

module.exports = { verifyUpgradeAndRepeat, verifyRollbackAndRetry };
