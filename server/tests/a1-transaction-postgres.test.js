const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const { withA1Fixture } = require('./a1-transaction-fixture');

async function withConnectionFault(pool, { acquireError, query }, exercise) {
  const connect = pool.connect;
  const calls = { acquisitions: 0, commands: [], releases: [] };
  const checkedOut = new Map();
  pool.connect = async function connectFixture(...args) {
    if (args.length) return connect.apply(this, args);
    calls.acquisitions += 1;
    if (acquireError) throw acquireError;
    const client = await connect.call(this);
    const originalQuery = client.query;
    const release = client.release;
    checkedOut.set(client, () => {
      client.query = originalQuery;
      client.release = release;
      release.call(client, true);
    });
    client.query = function queryFixture(statement, ...parameters) {
      const text = typeof statement === 'string' ? statement : statement.text;
      calls.commands.push(text);
      const execute = (replacement = statement) => originalQuery.call(this, replacement, ...parameters);
      return query ? query(text, execute) : execute();
    };
    client.release = function releaseFixture(discard) {
      calls.releases.push(discard);
      checkedOut.delete(client);
      client.query = originalQuery;
      client.release = release;
      return release.call(this, discard);
    };
    return client;
  };
  try {
    await exercise(calls);
  } finally {
    pool.connect = connect;
    // A failing release assertion must not strand a client in the fixture pool.
    for (const discard of checkedOut.values()) discard();
  }
}

function hasCause(error, cause) {
  for (let current = error; current; current = current.cause) {
    if (current === cause) return true;
  }
  return false;
}

async function assertIndependentSuccess(service) {
  const row = await service.transaction(() => service.get('SELECT 7 AS value'));
  assert.equal(row.value, 7);
}

test('TX-12 PostgreSQL acquisition failure does not start the callback or leak a client', async () => {
  await withA1Fixture('postgres', async ({ raw, service }) => {
    const fault = new Error('synthetic acquisition failure');
    await withConnectionFault(raw.db, { acquireError: fault }, async (calls) => {
      await assert.rejects(service.transaction(() => assert.fail('callback ran without ownership')), (error) => hasCause(error, fault));
      assert.equal(calls.acquisitions, 1);
      assert.deepEqual(calls.commands, []);
      assert.deepEqual(calls.releases, []);
    });
    await assertIndependentSuccess(service);
  });
});

test('TX-12 PostgreSQL BEGIN failure preserves the cause and releases the acquired client once', async () => {
  await withA1Fixture('postgres', async ({ raw, service }) => {
    const fault = new Error('synthetic begin failure');
    await withConnectionFault(raw.db, {
      query: (sql, execute) => sql === 'BEGIN' ? Promise.reject(fault) : execute(),
    }, async (calls) => {
      await assert.rejects(service.transaction(() => assert.fail('callback ran after failed BEGIN')), (error) => hasCause(error, fault));
      assert.equal(calls.acquisitions, 1);
      assert.equal(calls.commands.includes('COMMIT'), false);
      assert.equal(calls.releases.length, 1);
    });
    await assertIndependentSuccess(service);
  });
});

test('TX-13 PostgreSQL deferred constraint failure at COMMIT rejects without persisting rows', async () => {
  await withA1Fixture('postgres', async ({ raw, service }) => {
    await raw.run(`CREATE TABLE a1_deferred_markers (
      id INTEGER PRIMARY KEY, label TEXT NOT NULL UNIQUE DEFERRABLE INITIALLY DEFERRED
    )`);
    let callbackFinished = false;
    await assert.rejects(service.transaction(async () => {
      await service.run("INSERT INTO a1_deferred_markers (id, label) VALUES (1, 'repeat'), (2, 'repeat')");
      callbackFinished = true;
    }), (error) => error.code === '23505');
    assert.equal(callbackFinished, true);
    assert.deepEqual(await raw.all('SELECT id FROM a1_deferred_markers'), []);
    await assertIndependentSuccess(service);
  });
});

test('TX-13 PostgreSQL ROLLBACK command tag cannot be reported as a successful COMMIT', async () => {
  await withA1Fixture('postgres', async ({ raw, service }) => {
    await raw.run('CREATE TABLE a1_rollback_markers (id INTEGER PRIMARY KEY)');
    await withConnectionFault(raw.db, {
      async query(sql, execute) {
        if (sql !== 'COMMIT') return execute();
        // The driver may return a successful protocol message with a rollback tag.
        // Start by performing an actual rollback on the fixture client.
        return execute('ROLLBACK');
      },
    }, async (calls) => {
      await assert.rejects(service.transaction(async () => {
        await service.run('INSERT INTO a1_rollback_markers (id) VALUES (1)');
        return 'not committed';
      }), (error) => error.transactionCode === 'TX_ROLLBACK_ONLY');
      assert.equal(calls.commands.filter(sql => sql === 'COMMIT').length, 1);
      assert.equal(calls.releases.length, 1);
    });
    assert.deepEqual(await raw.all('SELECT id FROM a1_rollback_markers'), []);
    await assertIndependentSuccess(service);
  });
});

test('TX-13 PostgreSQL lost commit acknowledgement discards the client and never replays the unit', async () => {
  await withA1Fixture('postgres', async ({ raw, service }) => {
    await raw.run('CREATE TABLE a1_commit_markers (id INTEGER PRIMARY KEY)');
    const fault = Object.assign(new Error('synthetic lost acknowledgement'), { code: 'ECONNRESET' });
    let executions = 0;
    await withConnectionFault(raw.db, {
      async query(sql, execute) {
        const result = await execute();
        if (sql === 'COMMIT') throw fault;
        return result;
      },
    }, async (calls) => {
      await assert.rejects(service.transaction(async () => {
        executions += 1;
        await service.run('INSERT INTO a1_commit_markers (id) VALUES (1)');
      }), (error) => error.transactionCode === 'TX_COMMIT_UNKNOWN' && hasCause(error, fault));
      assert.equal(executions, 1);
      assert.equal(calls.acquisitions, 1);
      assert.equal(calls.commands.filter(sql => sql === 'COMMIT').length, 1);
      assert.equal(calls.releases.length, 1);
      assert.ok(calls.releases[0], 'connection with an uncertain outcome was returned to the pool');
    });
    assert.deepEqual(await raw.all('SELECT id FROM a1_commit_markers'), [{ id: 1 }]);
    await assertIndependentSuccess(service);
  });
});

test('TX-14 PostgreSQL rollback failure preserves the callback cause and discards the unsafe client once', async () => {
  await withA1Fixture('postgres', async ({ raw, service }) => {
    await raw.run('CREATE TABLE a1_cleanup_markers (id INTEGER PRIMARY KEY)');
    const failure = new Error('synthetic callback failure');
    const rollbackError = new Error('synthetic rollback failure');
    await withConnectionFault(raw.db, {
      query: (sql, execute) => sql === 'ROLLBACK' ? Promise.reject(rollbackError) : execute(),
    }, async (calls) => {
      await assert.rejects(service.transaction(async () => {
        await service.run('INSERT INTO a1_cleanup_markers (id) VALUES (1)');
        throw failure;
      }), (error) => {
        assert.ok(hasCause(error, failure), 'rollback failure masked the original callback error');
        assert.equal(error.cleanupError, rollbackError, 'rollback failure was not attached for diagnostics');
        return true;
      });
      assert.equal(calls.commands.filter(sql => sql === 'ROLLBACK').length, 1);
      assert.equal(calls.releases.length, 1);
      assert.ok(calls.releases[0], 'connection with failed cleanup was returned to the pool');
    });
    assert.deepEqual(await raw.all('SELECT id FROM a1_cleanup_markers'), []);
    await assertIndependentSuccess(service);
  });
});

async function seedOwner(raw, name, passwordHash) {
  const email = `a1-${name}@example.test`;
  const tenant = await raw.run(`INSERT INTO tenants (name, slug, status, subscriptionPlan, subscriptionStatus)
    VALUES (?, ?, 'active', 'local', 'active')`, [`Synthetic A1 ${name}`, `a1-${name}`]);
  const tenantId = tenant.lastID;
  await raw.run(`INSERT INTO tenant_subscriptions (id, tenant_id, plan, status, monthly_amount, currency)
    VALUES (?, ?, 'local', 'active', 0, 'INR')`, [`a1-${name}-subscription`, tenantId]);
  const user = await raw.run(`INSERT INTO users
    (username, name, email, password, password_hash, role, tenant_id, is_active, email_verified_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'owner', ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
  [email, `Synthetic A1 ${name} owner`, email, passwordHash, passwordHash, tenantId]);
  const branch = `a1-${name}-branch`;
  const course = `a1-${name}-course`;
  const batch = `a1-${name}-batch`;
  await raw.run('INSERT INTO branches (id, tenant_id, name, code, created_by) VALUES (?, ?, ?, ?, ?)',
    [branch, tenantId, branch, branch, String(user.lastID)]);
  await raw.run('INSERT INTO courses (id, tenant_id, name, code, class_level) VALUES (?, ?, ?, ?, ?)',
    [course, tenantId, course, course, '11']);
  await raw.run(`INSERT INTO batches (id, tenant_id, branch_id, course_id, name, code, academic_year, start_date, end_date, capacity, status)
    VALUES (?, ?, ?, ?, ?, ?, '2026-27', '2026-04-01', '2027-03-31', 10, 'ACTIVE')`,
  [batch, tenantId, branch, course, batch, batch]);
  const student = await raw.run('INSERT INTO students (tenant_id, name, status) VALUES (?, ?, ?)',
    [tenantId, `Synthetic A1 ${name} student`, 'ACTIVE']);
  return { email, tenantId, batch, studentId: student.lastID };
}

async function request(server, path, { token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
    method: body ? 'POST' : 'GET',
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  return { status: response.status, data: await response.json() };
}

async function waitForBlockedAssignment(gate, alphaRequest) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rows: [row] } = await gate.query(`SELECT EXISTS (
      SELECT 1 FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND lower(wait_event) = 'advisory'
      AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
    ) AS blocked`);
    if (row.blocked) return;
    const finished = await Promise.race([alphaRequest.then(result => ({ result })), delay(25)]);
    if (finished) assert.fail(`alpha finished before reaching the synthetic barrier: HTTP ${finished.result.status}`);
  }
  assert.fail('alpha did not reach the synthetic PostgreSQL test barrier');
}

test('TX-15 mounted academic assignments isolate overlapping synthetic tenant transactions', { timeout: 60000 }, async () => {
  await withA1Fixture('postgres', async ({ raw }) => {
    await raw.migrate();
    const { hashPassword } = require('../services/password.service');
    const fixturePassword = `A1!${randomBytes(20).toString('hex')}`;
    const passwordHash = await hashPassword(fixturePassword);
    const alpha = await seedOwner(raw, 'alpha', passwordHash);
    const beta = await seedOwner(raw, 'beta', passwordHash);
    const inactive = await raw.run("INSERT INTO students (tenant_id, name, status) VALUES (?, 'Synthetic inactive student', 'INACTIVE')", [alpha.tenantId]);

    // This trigger exists only in this run's disposable database and only pauses
    // the designated fixture assignment. Beta uses the normal production route.
    await raw.run(`CREATE FUNCTION a1_wait_on_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(793645, 1); RETURN NEW; END;
    $$`);
    await raw.run(`CREATE TRIGGER a1_assignment_barrier AFTER INSERT ON batch_students
      FOR EACH ROW WHEN (NEW.batch_id = 'a1-alpha-batch') EXECUTE FUNCTION a1_wait_on_assignment()`);

    const app = express();
    app.use(express.json());
    app.use('/api/auth', require('../routes/auth.routes'));
    app.use('/api', require('../routes/academicMaster.routes'));
    const server = app.listen(0, '127.0.0.1');
    let gate;
    let held = false;
    let alphaRequest;
    try {
      await once(server, 'listening');
      for (const owner of [alpha, beta]) {
        const login = await request(server, '/auth/login', { body: { email: owner.email, password: fixturePassword } });
        assert.equal(login.status, 200);
        assert.equal(String(login.data.user.tenant_id), String(owner.tenantId));
        assert.ok(login.data.token);
        owner.token = login.data.token;
      }
      gate = await raw.db.connect();
      await gate.query('SELECT pg_advisory_lock(793645, 1)');
      held = true;
      alphaRequest = request(server, `/batches/${alpha.batch}/students`, {
        token: alpha.token, body: { studentIds: [alpha.studentId, inactive.lastID] },
      });
      alphaRequest.catch(() => {});
      await waitForBlockedAssignment(gate, alphaRequest);
      const during = await request(server, `/batches/${alpha.batch}`, { token: alpha.token });
      assert.equal(during.status, 200);
      assert.equal(during.data.data.students.length, 0, 'another request saw an uncommitted assignment');
      const betaCommit = await request(server, `/batches/${beta.batch}/students`, {
        token: beta.token, body: { studentId: beta.studentId },
      });
      assert.equal(betaCommit.status, 201);
      const visibleRows = await raw.all('SELECT tenant_id, batch_id, student_id FROM batch_students ORDER BY tenant_id');
      assert.deepEqual(visibleRows.map(row => [row.tenant_id, row.batch_id, row.student_id]),
        [[beta.tenantId, beta.batch, String(beta.studentId)]]);

      await gate.query('SELECT pg_advisory_unlock(793645, 1)');
      held = false;
      const alphaRollback = await alphaRequest;
      assert.equal(alphaRollback.status, 400);
      assert.match(alphaRollback.data.error, /only active students/i);
      for (const [owner, other, studentCount] of [[alpha, beta, 0], [beta, alpha, 1]]) {
        const own = await request(server, `/batches/${owner.batch}`, { token: owner.token });
        assert.equal(own.status, 200);
        assert.equal(own.data.data.students.length, studentCount);
        const foreign = await request(server, `/batches/${other.batch}`, { token: owner.token });
        assert.equal(foreign.status, 404);
      }
      assert.equal((await raw.get('SELECT primary_batch_id FROM students WHERE id = ?', [alpha.studentId])).primary_batch_id, null);
      assert.equal((await raw.get('SELECT primary_batch_id FROM students WHERE id = ?', [beta.studentId])).primary_batch_id, beta.batch);
      const audit = await raw.all("SELECT tenant_id FROM audit_logs WHERE action = 'STUDENT_ADDED_TO_BATCH'");
      assert.deepEqual(audit.map(row => String(row.tenant_id)), [String(beta.tenantId)]);
    } finally {
      try {
        if (held) await gate.query('SELECT pg_advisory_unlock(793645, 1)');
      } finally {
        if (gate) gate.release(held);
        if (alphaRequest) await Promise.allSettled([alphaRequest]);
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    }
  });
});
