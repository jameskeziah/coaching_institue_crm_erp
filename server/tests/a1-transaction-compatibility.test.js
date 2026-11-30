const test = require('node:test');
const assert = require('node:assert/strict');
const { withA1Fixture } = require('./a1-transaction-fixture');

// Historical probes are opt-in only for a direct run outside the required gate.
const requiredGate = process.env.GITHUB_ACTIONS === 'true' || process.env.npm_lifecycle_event === 'test:tenant-isolation';
const characterizeBaseline = !requiredGate && process.env.A1_CHARACTERIZATION_BASELINE === '1';
const engines = ['postgres', 'sqlite'];
const timeout = 30_000;

async function createProbe(raw) {
  const identity = raw.isPostgres ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY';
  await raw.run(`CREATE TABLE a1_compatibility_probe (
    id ${identity}, marker TEXT NOT NULL UNIQUE, numeric_value INTEGER, optional_value TEXT
  )`);
}

function gates() {
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  return { entered, finish };
}

function rejectsWith(error) {
  return (actual) => actual === error || actual?.cause === error;
}

function assertResult(result, engine, expectedChanges) {
  assert.equal(result.changes, expectedChanges);
  if (engine === 'postgres') assert.equal(result.rowCount, expectedChanges);
  else assert.equal(result.rowCount, undefined);
}

async function resultContract(engine, raw, service) {
  await createProbe(raw);
  const first = await raw.run(
    'INSERT INTO a1_compatibility_probe (marker, numeric_value, optional_value) VALUES (?, ?, ?)',
    ['typed raw marker', 7, null]
  );
  assertResult(first, engine, 1);
  assert.equal(first.lastID, 1);
  const second = await service.get(
    'INSERT INTO a1_compatibility_probe (marker, numeric_value, optional_value) VALUES (?, ?, ?) RETURNING id, numeric_value',
    ['explicit returning', 11, 'set']
  );
  assert.deepEqual(second, { id: 2, numeric_value: 11 });

  const projection = 'SELECT marker AS displayname, numeric_value, optional_value FROM a1_compatibility_probe';
  const expected = engine === 'postgres'
    ? { displayName: 'typed raw marker', numeric_value: 7, optional_value: null }
    : { displayname: 'typed raw marker', numeric_value: 7, optional_value: null };
  for (const adapter of [raw, service]) {
    assert.deepEqual(await adapter.get(`${projection} WHERE id = ?`, [first.lastID]), expected);
    assert.deepEqual(await adapter.all(`${projection} WHERE id = ? ORDER BY id`, [first.lastID]), [expected]);
    assert.equal(await adapter.get(`${projection} WHERE id = ?`, [100]), undefined);
    assert.deepEqual(await adapter.all(`${projection} WHERE id = ?`, [100]), []);
    assertResult(await adapter.run('UPDATE a1_compatibility_probe SET numeric_value = ? WHERE id = ?', [13, 100]), engine, 0);
  }

  await service.transaction(async () => {
    const result = await service.run(
      'INSERT INTO a1_compatibility_probe (marker, numeric_value, optional_value) VALUES (?, ?, ?)',
      ['transactional service marker', 19, null]
    );
    assertResult(result, engine, 1);
    assert.equal(result.lastID, 3);
    const selected = await service.get(`${projection} WHERE id = ?`, [result.lastID]);
    assert.deepEqual(selected, engine === 'postgres'
      ? { displayname: 'transactional service marker', numeric_value: 19, numericValue: 19, optional_value: null, optionalValue: null }
      : { displayname: 'transactional service marker', numeric_value: 19, optional_value: null });
    if (engine === 'postgres') {
      const explicit = await service.run(
        'INSERT INTO a1_compatibility_probe (marker, numeric_value) VALUES (?, ?) RETURNING id',
        ['transactional explicit run', 23]
      );
      assertResult(explicit, engine, 1);
      assert.equal(explicit.lastID, 4);
    }
  });

  const expectedError = engine === 'postgres' ? '23505' : 'SQLITE_CONSTRAINT';
  for (const adapter of [raw, service]) {
    await assert.rejects(adapter.run('INSERT INTO a1_compatibility_probe (marker) VALUES (?)', ['typed raw marker']),
      { code: expectedError });
  }
}

for (const engine of engines) {
  test(`TX-18 ${engine} retains typed bindings, IDs, counts, alias shapes, explicit RETURNING, empty results and errors`,
    { timeout }, () => withA1Fixture(engine, ({ raw, service }) => resultContract(engine, raw, service)));
}

test('TX-18 PostgreSQL characterizes raw participation in an outer service rollback', { timeout },
  () => withA1Fixture('postgres', async ({ raw, service }) => {
    await createProbe(raw);
    const failure = new Error('force outer rollback');
    await assert.rejects(service.transaction(async () => {
      await service.run('INSERT INTO a1_compatibility_probe (marker) VALUES (?)', ['service-owned']);
      const row = await raw.get('SELECT marker FROM a1_compatibility_probe WHERE marker = ?', ['service-owned']);
      assert.equal(row?.marker, characterizeBaseline ? undefined : 'service-owned');
      await raw.run('INSERT INTO a1_compatibility_probe (marker) VALUES (?)', ['raw-writer']);
      throw failure;
    }), rejectsWith(failure));
    assert.deepEqual(await raw.all('SELECT marker FROM a1_compatibility_probe ORDER BY marker'),
      characterizeBaseline ? [{ marker: 'raw-writer' }] : []);
  }));

test('TX-18 SQLite characterizes unrelated raw access while a service rollback is pending', { timeout },
  () => withA1Fixture('sqlite', async ({ raw, service }) => {
    await createProbe(raw);
    const failure = new Error('force SQLite rollback');
    const { entered, finish } = gates();
    const owner = service.transaction(async () => {
      await service.run('INSERT INTO a1_compatibility_probe (marker) VALUES (?)', ['provisional']);
      entered.resolve();
      await finish.promise;
      throw failure;
    });
    const ownership = assert.rejects(owner, rejectsWith(failure));
    try {
      await Promise.race([entered.promise, ownership.then(() => { throw new Error('Fixture ended before entry'); })]);
      const outsider = raw.get('SELECT marker FROM a1_compatibility_probe WHERE marker = ?', ['provisional']);
      if (characterizeBaseline) {
        assert.deepEqual(await outsider, { marker: 'provisional' });
      } else {
        finish.resolve();
        await ownership;
        assert.equal(await outsider, undefined);
      }
    } finally {
      finish.resolve();
      await ownership;
    }
    assert.deepEqual(await raw.all('SELECT marker FROM a1_compatibility_probe'), []);
  }));

for (const engine of engines) {
  test(`TX-18 ${engine} characterizes nested success and a caught nested failure`, { timeout },
    () => withA1Fixture(engine, async ({ raw, service }) => {
      await createProbe(raw);
      const failure = new Error('nested fixture failure');
      const transaction = service.transaction(async () => {
        await service.run('INSERT INTO a1_compatibility_probe (marker) VALUES (?)', ['outer']);
        await service.transaction(async () => {
          await service.run('INSERT INTO a1_compatibility_probe (marker) VALUES (?)', ['inner-success']);
        });
        await assert.rejects(service.transaction(async () => {
          await service.run('INSERT INTO a1_compatibility_probe (marker) VALUES (?)', ['inner-failure']);
          throw failure;
        }), rejectsWith(failure));
      });
      if (characterizeBaseline) await transaction;
      else await assert.rejects(transaction, rejectsWith(failure));
      assert.deepEqual(await raw.all('SELECT marker FROM a1_compatibility_probe ORDER BY marker'),
        characterizeBaseline ? ['inner-failure', 'inner-success', 'outer'].map((marker) => ({ marker })) : []);
    }));
}

async function sqliteSchema(raw) {
  return raw.all(`SELECT type, name, tbl_name, sql FROM sqlite_master
    WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`);
}

async function startupMarkers(raw) {
  return {
    tenants: await raw.all('SELECT id, slug FROM tenants ORDER BY id'),
    subscriptions: await raw.all('SELECT id, tenant_id FROM tenant_subscriptions ORDER BY id'),
    branches: await raw.all('SELECT id, tenant_id, code FROM branches ORDER BY id'),
    templates: await raw.all('SELECT id, templateKey, tenant_id FROM message_templates ORDER BY id'),
    ontology: await raw.all('SELECT id, name FROM ontology_entities ORDER BY id'),
    users: await raw.all('SELECT id, username, email_verified_at FROM users ORDER BY id'),
  };
}

if (!characterizeBaseline) {
  test('TX-19 SQLite tolerates duplicate-column startup but rolls back an unexpected late failure and retries', { timeout },
    () => withA1Fixture('sqlite', async ({ raw }) => {
      await raw.run(`CREATE TABLE ontology_entities (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, displayName TEXT,
        description TEXT, metadata TEXT, createdAt TEXT
      )`);
      await raw.run('INSERT INTO ontology_entities (name) VALUES (?)', ['historical_fixture']);
      await raw.run(`CREATE TRIGGER a1_fixture_abort_seed BEFORE INSERT ON ontology_entities
        BEGIN SELECT RAISE(ABORT, 'A1_FIXTURE_UNEXPECTED_STARTUP_ERROR'); END`);
      const originalSchema = await sqliteSchema(raw);
      const originalRecords = await raw.all('SELECT * FROM ontology_entities');

      await assert.rejects(raw.migrate(), { code: 'SQLITE_CONSTRAINT', message: /A1_FIXTURE_UNEXPECTED_STARTUP_ERROR/ });
      assert.deepEqual(await sqliteSchema(raw), originalSchema, 'failed startup must roll back all earlier DDL');
      assert.deepEqual(await raw.all('SELECT * FROM ontology_entities'), originalRecords);

      await raw.run('DROP TRIGGER a1_fixture_abort_seed');
      await raw.migrate();
      // The initial DDL defines courseProgram and the additive migration always attempts it.
      const columns = await raw.all('PRAGMA table_info(fee_plans)');
      assert.equal(columns.filter((column) => column.name === 'courseProgram').length, 1);
      const completedSchema = await sqliteSchema(raw);
      await raw.migrate();
      assert.deepEqual(await sqliteSchema(raw), completedSchema);
      assert.deepEqual(await raw.all('SELECT * FROM ontology_entities WHERE name = ?', ['historical_fixture']), originalRecords);
    }));

  test('TX-20 SQLite fresh and concurrent startup create a complete, repeatable schema and safe seed state', { timeout },
    () => withA1Fixture('sqlite', async ({ raw }) => {
      assert.deepEqual(await sqliteSchema(raw), []);
      const { entered, finish } = gates();
      const run = raw.db.run;
      const beginModes = [];
      raw.db.run = function (sql, ...args) {
        if (/^\s*BEGIN\b/i.test(sql)) {
          beginModes.push(sql.trim().replace(/\s+/g, ' ').toUpperCase());
          if (beginModes.length === 1) {
            const callback = args.pop();
            return run.call(this, sql, ...args, function (error) {
              entered.resolve();
              finish.promise.then(() => callback.call(this, error));
            });
          }
        }
        return run.call(this, sql, ...args);
      };

      const startup = [];
      try {
        const first = raw.migrate();
        startup.push(first);
        // Hold the first driver's BEGIN callback so both calls overlap by construction.
        await Promise.race([entered.promise, first.then(() => { throw new Error('Startup finished without a BEGIN'); })]);
        startup.push(raw.migrate());
        finish.resolve();
        await Promise.all(startup);
        assert.deepEqual(beginModes, ['BEGIN IMMEDIATE']);

        const schema = await sqliteSchema(raw);
        const rows = await startupMarkers(raw);
        for (const name of ['students', 'student_guardians', 'tenant_subscriptions', 'audit_logs']) {
          assert.ok(schema.some((entry) => entry.type === 'table' && entry.name === name), `${name} missing after startup`);
        }
        assert.equal(rows.tenants.length, 1);
        assert.equal(rows.subscriptions.length, 1);
        assert.ok(rows.branches.some((branch) => branch.tenant_id === rows.tenants[0].id));
        assert.ok(rows.templates.length > 0);
        assert.ok(rows.templates.every((template) => template.tenant_id === rows.tenants[0].id));
        assert.ok(rows.ontology.length > 0);
        assert.deepEqual(rows.users.map(({ username, email_verified_at }) => ({ username, email_verified_at })),
          [{ username: 'a1-fixture-admin', email_verified_at: null }]);
        await raw.migrate();
        assert.deepEqual(beginModes, ['BEGIN IMMEDIATE', 'BEGIN IMMEDIATE']);
        assert.deepEqual(await sqliteSchema(raw), schema);
        assert.deepEqual(await startupMarkers(raw), rows);
      } finally {
        finish.resolve();
        await Promise.allSettled(startup);
        raw.db.run = run;
      }
    }));

  test('TX-20 SQLite legacy upgrade preserves two tenants, custom student fields, index and ID allocation', { timeout },
    () => withA1Fixture('sqlite', async ({ raw }) => {
      await raw.run(`CREATE TABLE tenants (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, slug TEXT UNIQUE,
        subscriptionPlan TEXT DEFAULT 'local', subscriptionStatus TEXT DEFAULT 'active',
        billingEmail TEXT, status TEXT DEFAULT 'Active', createdAt TEXT, updatedAt TEXT
      )`);
      await raw.run(`CREATE TABLE students (
        id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id INTEGER REFERENCES tenants(id), name TEXT,
        grade TEXT, batch TEXT, attendance TEXT, data TEXT, custom_note TEXT
      )`);
      await raw.run('CREATE INDEX a1_fixture_student_name ON students(name)');
      await raw.run('INSERT INTO tenants (id, name, slug) VALUES (?, ?, ?), (?, ?, ?)',
        [11, 'Synthetic Legacy Alpha', 'synthetic-legacy-alpha', 22, 'Synthetic Legacy Beta', 'synthetic-legacy-beta']);
      await raw.run(`INSERT INTO students (id, tenant_id, name, grade, custom_note)
        VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)`, [
        101, 11, 'Synthetic Alpha Learner', '10', 'Preserve alpha field',
        202, 22, 'Synthetic Beta Learner', '12', 'Preserve beta field',
      ]);
      const selected = 'SELECT id, tenant_id, name, grade, custom_note FROM students WHERE id IN (101, 202) ORDER BY id';
      const originalRows = await raw.all(selected);
      const originalTenants = await raw.all('SELECT id, slug FROM tenants WHERE id IN (11, 22) ORDER BY id');
      await raw.migrate();
      await raw.migrate();
      assert.deepEqual(await raw.all(selected), originalRows);
      assert.deepEqual(await raw.all('SELECT id, slug FROM tenants WHERE id IN (11, 22) ORDER BY id'), originalTenants);
      const schema = await sqliteSchema(raw);
      assert.ok(schema.some((entry) => entry.type === 'index' && entry.name === 'a1_fixture_student_name'));
      const next = await raw.run('INSERT INTO students (tenant_id, name) VALUES (?, ?)', [11, 'Synthetic New Learner']);
      assert.ok(next.lastID > 202);
    }));
}
