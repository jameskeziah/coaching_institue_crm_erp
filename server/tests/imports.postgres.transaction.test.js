const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const { startActiveSessionFixture } = require('./active-session-fixture');
const { requireFixtureUrl } = require('./postgres-fixture');

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const DB_FAILURE = { error: 'Import transaction failed' };
const nativeErrors = [];
let fixture;

before(async () => {
  fixture = await startActiveSessionFixture('postgres', {
    mount(app) {
      app.use('/api/imports', require('../routes/imports.routes'));
      app.use('/api/imports', (error, _req, res, _next) => {
        nativeErrors.push({ code: error.code, message: error.message });
        res.status(500).json(DB_FAILURE);
      });
    },
  });
  assert.equal(fixture.raw.isPostgres, true);
  const url = requireFixtureUrl(process.env.DATABASE_URL, 'a1');
  const identity = await fixture.raw.get(
    `SELECT current_database() AS database_name, current_user AS login_role,
            current_setting('transaction_isolation') AS isolation,
            current_setting('server_version_num') AS version`
  );
  assert.equal(identity.database_name, url.pathname.slice(1));
  assert.equal(identity.login_role, url.username);
  assert.equal(identity.isolation, 'read committed');
  assert.match(identity.version, /^18\d{4}$/);
});

after(async () => { await fixture?.close(); });

async function createTenant(label) {
  const scope = `a2b-${label}-${randomUUID()}`;
  const tenantId = await fixture.tenant(scope);
  assert.ok(Number.isSafeInteger(tenantId) && tenantId > 0);
  const owner = await fixture.user(tenantId);
  const { accessToken } = await fixture.login(owner);
  return { scope, tenantId, ownerId: owner.id, accessToken };
}

async function importPost(accessToken, path, status, body) {
  nativeErrors.length = 0;
  const response = await fixture.request(`/imports/${path}`, { method: 'POST', token: accessToken, body });
  assert.equal(response.status, status, `/api/imports/${path} (native SQLSTATE ${nativeErrors[0]?.code ?? 'none'})`);
  if (status !== 500) assert.equal(nativeErrors.length, 0);
  return response.body;
}

function operation(batch, action, status, actor = batch.tenant) {
  return importPost(actor.accessToken, `${batch.id}/${action}`, status);
}

async function readImport(batch) {
  const params = [batch.id, batch.tenant.tenantId];
  const { raw } = fixture;
  return {
    batch: await raw.get(
      'SELECT * FROM data_import_batches WHERE id = ? AND tenant_id = ?', params
    ),
    rows: await raw.all(
      'SELECT * FROM data_import_rows WHERE batch_id = ? AND tenant_id = ? ORDER BY row_number', params
    ),
    audits: await raw.all(
      `SELECT id, tenant_id, actor_user_id, action, entity_type, entity_id,
              old_values, new_values, metadata, created_at
       FROM audit_logs
       WHERE entity_id = ? AND tenant_id = ? AND entity_type = 'data_import_batch'
       ORDER BY action, id`, params
    ),
  };
}

function assertTimestamp(value) {
  assert.match(value, /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/);
}

function assertAudits(batch, audits, operations = {}) {
  const expected = new Map(Object.entries({ VALIDATED: batch.validationAudit, ...operations })
    .map(([action, payload]) => [`${batch.entityType}_IMPORT_${action}`, payload]));
  assert.deepEqual(audits.map(log => log.action), [...expected.keys()].sort());
  for (const log of audits) {
    assert.match(log.id, UUID);
    assert.equal(log.tenant_id, String(batch.tenant.tenantId));
    assert.equal(log.actor_user_id, String(batch.tenant.ownerId));
    assert.equal(log.entity_id, batch.id);
    assert.equal(log.entity_type, 'data_import_batch');
    assertTimestamp(log.created_at);
    assert.deepEqual(JSON.parse(log.old_values), {});
    assert.deepEqual(JSON.parse(log.metadata), {});
    assert.deepEqual(JSON.parse(log.new_values), expected.get(log.action));
  }
}

async function dryRun(tenant, endpoint, entityType, inputs, expectedRows, totalAmount) {
  const sourceName = `${tenant.scope}.csv`;
  const result = await importPost(tenant.accessToken, `${endpoint}/dry-run`, 201, { rows: inputs, sourceName });
  const { batchId: id, ...body } = result;
  assert.match(id, UUID);
  const invalidRows = expectedRows.filter(row => row.status === 'INVALID').length;
  const status = invalidRows ? 'REJECTED' : 'VALIDATED';
  const counts = { totalRows: inputs.length, validRows: inputs.length - invalidRows, invalidRows };
  const amount = totalAmount === undefined ? {} : { totalAmount };
  assert.deepEqual(body, {
    ...(entityType === 'STUDENT' ? {} : { entityType }),
    status, ...counts, ...amount, rows: expectedRows,
  });

  const batch = {
    id, tenant, entityType,
    validationAudit: { status, totalRows: counts.totalRows, invalidRows, ...amount },
  };
  const stored = await readImport(batch);
  const checksum = createHash('sha256').update(JSON.stringify(expectedRows.map(row => row.normalized))).digest('hex');
  assertTimestamp(stored.batch.created_at);
  assert.deepEqual(stored.batch, {
    id,
    tenant_id: tenant.tenantId,
    entity_type: entityType,
    status,
    source_name: sourceName,
    payload_sha256: checksum,
    total_rows: counts.totalRows,
    valid_rows: counts.validRows,
    invalid_rows: invalidRows,
    created_by: tenant.ownerId,
    created_at: stored.batch.created_at,
    committed_at: null,
    rolled_back_at: null,
  });
  assert.equal(new Set(stored.rows.map(row => row.id)).size, inputs.length);
  assert.deepEqual(stored.rows.map(({ id: rowId, normalized_data, errors, ...row }, index) => {
    assert.match(rowId, UUID);
    assert.deepEqual(JSON.parse(normalized_data), expectedRows[index].normalized);
    assert.deepEqual(JSON.parse(errors), expectedRows[index].errors);
    return row;
  }), expectedRows.map(row => ({
    batch_id: id,
    tenant_id: tenant.tenantId,
    row_number: row.rowNumber,
    status: row.status,
    entity_id: null,
    created_at: stored.batch.created_at,
  })));
  assertAudits(batch, stored.audits);
  return batch;
}

function previewRows(rows, errorsByIndex = {}) {
  return rows.map((normalized, index) => {
    const errors = errorsByIndex[index] ?? [];
    return { rowNumber: index + 1, status: errors.length ? 'INVALID' : 'VALID', errors, normalized };
  });
}

function literal(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function precedingMetadata(batch, phase, precedingEntityId) {
  const committing = phase === 'commit';
  return `EXISTS (
    SELECT 1
    FROM data_import_batches b
    JOIN data_import_rows r ON r.batch_id = b.id AND r.tenant_id = b.tenant_id
    WHERE b.id = ${literal(batch.id)} AND b.tenant_id = ${batch.tenant.tenantId}
      AND b.status = '${committing ? 'COMMITTING' : 'ROLLING_BACK'}'
      AND r.row_number = 1 AND r.status = '${committing ? 'IMPORTED' : 'ROLLED_BACK'}'
      AND r.entity_id = ${precedingEntityId}
      AND EXISTS (
        SELECT 1 FROM data_import_rows second
        WHERE second.batch_id = b.id AND second.tenant_id = b.tenant_id AND second.row_number = 2
          AND second.status = '${committing ? 'VALID' : 'IMPORTED'}'
      )
  )`;
}

async function injectFailure(batch, phase, { table, event, target, preceding, precedingEntityId }) {
  const name = `a2b_fault_${randomUUID().replaceAll('-', '')}`;
  const { raw } = fixture;
  await raw.run(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $fault$
    BEGIN
      IF ((${preceding}) AND (${precedingMetadata(batch, phase, precedingEntityId)})) IS NOT TRUE THEN
        RAISE EXCEPTION USING ERRCODE = 'A2B02', MESSAGE = '${name}';
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'A2B01', MESSAGE = '${name}';
    END;
    $fault$`);
  try {
    await raw.run(`CREATE TRIGGER ${name} BEFORE ${event} ON ${table}
      FOR EACH ROW WHEN (${target}) EXECUTE FUNCTION ${name}()`);
    assert.deepEqual(await operation(batch, phase, 500), DB_FAILURE);
    assert.equal(nativeErrors.length, 1);
    assert.equal(nativeErrors[0].code, 'A2B01', 'the expected PostgreSQL fault must observe preceding writes');
    assert.ok(nativeErrors[0].message === name, 'the native exception must come from this fixture trigger');
  } finally {
    try {
      await raw.run(`DROP TRIGGER IF EXISTS ${name} ON ${table}`);
    } finally {
      await raw.run(`DROP FUNCTION ${name}()`);
    }
  }
}

async function exerciseLifecycle(batch, readDomain, {
  commitFault, rollbackFault, checkCommittedDomain, prepareReversal, checkReversedDomain,
}) {
  const snapshot = async () => ({ ...await readImport(batch), domain: await readDomain() });
  const validated = await snapshot();
  await injectFailure(batch, 'commit', commitFault);
  assert.deepEqual(await snapshot(), validated, 'failed commit must restore preview, domain data and audit');

  assert.deepEqual(await operation(batch, 'commit', 200), {
    batchId: batch.id, entityType: batch.entityType, status: 'COMMITTED', importedRows: 2,
  });
  const committed = await snapshot();
  const ids = checkCommittedDomain(committed.domain, validated.domain);
  assert.equal(new Set(ids).size, 2);
  assertTimestamp(committed.batch.committed_at);
  assert.deepEqual(committed.batch, {
    ...validated.batch, status: 'COMMITTED', committed_at: committed.batch.committed_at,
  });
  assert.deepEqual(committed.rows, validated.rows.map((row, index) => ({
    ...row, status: 'IMPORTED', entity_id: ids[index],
  })));
  assertAudits(batch, committed.audits, { COMMITTED: { importedRows: 2 } });
  assert.deepEqual(committed.audits.filter(log => !log.action.endsWith('_COMMITTED')), validated.audits);
  assert.deepEqual(await operation(batch, 'commit', 409), { error: 'Import batch cannot be committed from COMMITTED' });
  assert.deepEqual(await snapshot(), committed, 'commit replay must preserve the committed snapshot');

  if (prepareReversal) await prepareReversal(ids, snapshot);
  const beforeReversal = await snapshot();
  assert.deepEqual(beforeReversal.batch, committed.batch);
  assert.deepEqual(beforeReversal.rows, committed.rows);
  assert.deepEqual(beforeReversal.audits, committed.audits);
  await injectFailure(batch, 'rollback', rollbackFault(ids));
  assert.deepEqual(await snapshot(), beforeReversal, 'failed reversal must restore the full committed snapshot');

  assert.deepEqual(await operation(batch, 'rollback', 200), {
    batchId: batch.id, entityType: batch.entityType, status: 'ROLLED_BACK', rolledBackRows: 2,
  });
  const reversed = await snapshot();
  assertTimestamp(reversed.batch.rolled_back_at);
  assert.deepEqual(reversed.batch, {
    ...committed.batch, status: 'ROLLED_BACK', rolled_back_at: reversed.batch.rolled_back_at,
  });
  assert.deepEqual(reversed.rows, committed.rows.map(row => ({ ...row, status: 'ROLLED_BACK' })));
  assertAudits(batch, reversed.audits, { COMMITTED: { importedRows: 2 }, ROLLED_BACK: { rolledBackRows: 2 } });
  assert.deepEqual(reversed.audits.filter(log => !log.action.endsWith('_ROLLED_BACK')), committed.audits);
  checkReversedDomain(reversed.domain, beforeReversal.domain, validated.domain, ids);
  assert.deepEqual(await operation(batch, 'rollback', 409), { error: 'Import batch cannot be rolled back from ROLLED_BACK' });
  assert.deepEqual(await operation(batch, 'commit', 409), { error: 'Import batch cannot be committed from ROLLED_BACK' });
  assert.deepEqual(await snapshot(), reversed, 'terminal replays must preserve the reversed snapshot');
}

async function seedStudent(tenant, studentCode) {
  const name = `Synthetic sentinel ${studentCode}`;
  const result = await fixture.raw.run(
    `INSERT INTO students (tenant_id, student_code, name, student_name, display_name, status, data, legacy_data)
     VALUES (?, ?, ?, ?, ?, 'ACTIVE', '{}', '{}')`,
    [tenant.tenantId, studentCode, name, name, name]
  );
  return result.lastID;
}

function readStudents(tenant) {
  return fixture.raw.all('SELECT * FROM students WHERE tenant_id = ? ORDER BY id', [tenant.tenantId]);
}

async function seedAcademicBatch(tenant) {
  const { raw } = fixture;
  const branchId = randomUUID();
  const courseId = randomUUID();
  const batchId = randomUUID();
  await raw.run(
    'INSERT INTO branches (id, tenant_id, name, code, created_by) VALUES (?, ?, ?, ?, ?)',
    [branchId, tenant.tenantId, 'Synthetic roster branch', tenant.scope, String(tenant.ownerId)]
  );
  await raw.run(
    'INSERT INTO courses (id, tenant_id, name, code, class_level) VALUES (?, ?, ?, ?, ?)',
    [courseId, tenant.tenantId, 'Synthetic roster course', tenant.scope, '10']
  );
  await raw.run(
    `INSERT INTO batches (id, tenant_id, branch_id, course_id, name, code, academic_year,
                          start_date, end_date, capacity, status)
     VALUES (?, ?, ?, ?, ?, ?, '2027', '2027-01-01', '2027-12-31', 20, 'ACTIVE')`,
    [batchId, tenant.tenantId, branchId, courseId, 'Synthetic roster batch', tenant.scope]
  );
  return batchId;
}

async function addMembership(tenant, batchId, studentId) {
  const id = randomUUID();
  await fixture.raw.run(
    `INSERT INTO batch_students (id, tenant_id, batch_id, student_id, joined_at, status)
     VALUES (?, ?, ?, ?, '2027-02-01', 'ACTIVE')`,
    [id, tenant.tenantId, batchId, String(studentId)]
  );
  return id;
}

test('PostgreSQL student roster import commit and business reversal are atomic', { timeout: 60_000 }, async () => {
  const tenant = await createTenant('students');
  const sentinel = await seedStudent(tenant, `${tenant.scope}-sentinel`);
  const academicBatch = await seedAcademicBatch(tenant);
  await addMembership(tenant, academicBatch, sentinel);
  const readDomain = async () => ({
    students: await readStudents(tenant),
    memberships: await fixture.raw.all('SELECT * FROM batch_students WHERE tenant_id = ? ORDER BY id', [tenant.tenantId]),
  });
  const initial = await readDomain();
  const expected = ['One', 'Two'].map(label => ({
    studentCode: `${tenant.scope}-${label}`, name: `Synthetic roster ${label}`,
    classLevel: '10', studentEmail: null, studentPhone: null, parentName: null, parentPhone: null,
    dateOfBirth: null, admissionDate: null, status: 'ACTIVE',
  }));
  const inputs = expected.map(row => ({ ...row, studentCode: ` ${row.studentCode} `, status: 'active' }));
  const batch = await dryRun(tenant, 'students', 'STUDENT', inputs, previewRows(expected));
  assert.deepEqual(await readDomain(), initial);

  const [first, second] = expected;
  const forTenant = `tenant_id = ${tenant.tenantId}`;
  const precedingStudent = `SELECT id::text FROM students
    WHERE ${forTenant} AND student_code = ${literal(first.studentCode)}`;
  let membershipIds;
  await exerciseLifecycle(batch, readDomain, {
    commitFault: {
      table: 'students', event: 'INSERT',
      target: `NEW.${forTenant} AND NEW.student_code = ${literal(second.studentCode)}`,
      preceding: `EXISTS (${precedingStudent})`,
      precedingEntityId: `(${precedingStudent})`,
    },
    checkCommittedDomain(domain, validated) {
      assert.equal(domain.students.length, validated.students.length + 2);
      assert.deepEqual(domain.students.filter(row => row.id === sentinel), validated.students);
      assert.deepEqual(domain.memberships, validated.memberships);
      return expected.map(student => {
        const matches = domain.students.filter(row => row.student_code === student.studentCode);
        assert.equal(matches.length, 1);
        const [row] = matches;
        assert.deepEqual(
          [row.tenant_id, row.name, row.student_name, row.display_name, row.class_level, row.status],
          [tenant.tenantId, student.name, student.name, student.name, student.classLevel, student.status]
        );
        assert.ok(Number.isSafeInteger(row.id) && row.id > 0);
        return String(row.id);
      });
    },
    async prepareReversal(ids, snapshot) {
      membershipIds = [await addMembership(tenant, academicBatch, ids[0]), await addMembership(tenant, academicBatch, ids[1])];
      const { domain } = await snapshot();
      assert.equal(domain.memberships.length, initial.memberships.length + 2);
      assert.deepEqual(membershipIds.map(id => domain.memberships.find(member => member.id === id)?.student_id), ids);
    },
    rollbackFault(ids) {
      return {
        table: 'students', event: 'DELETE',
        target: `OLD.${forTenant} AND OLD.id::text = ${literal(ids[1])}`,
        preceding: `NOT EXISTS (SELECT 1 FROM students WHERE ${forTenant} AND id::text = ${literal(ids[0])})
          AND NOT EXISTS (SELECT 1 FROM batch_students WHERE ${forTenant}
            AND id IN (${membershipIds.map(literal).join(', ')}))`,
        precedingEntityId: literal(ids[0]),
      };
    },
    checkReversedDomain(domain, _committed, validated) {
      assert.deepEqual(domain, validated);
    },
  });
});

function guardian(studentCode, name, phone, isPrimary = false) {
  return {
    studentCode, name, relationship: 'GUARDIAN', phone, alternatePhone: null,
    email: null, occupation: null, address: null, isPrimary,
    isEmergencyContact: false, canReceiveNotifications: true,
  };
}

async function seedGuardian(tenant, studentId) {
  await fixture.raw.run(
    'INSERT INTO student_guardians (id, tenant_id, student_id, name) VALUES (?, ?, ?, ?)',
    [randomUUID(), String(tenant.tenantId), String(studentId), 'Synthetic existing guardian']
  );
}

test('PostgreSQL guardian import commit and business reversal are atomic', { timeout: 60_000 }, async () => {
  const tenant = await createTenant('guardians');
  const foreign = await createTenant('guardians-foreign');
  const firstCode = `${tenant.scope}-1`;
  const secondCode = `${tenant.scope}-2`;
  const foreignOnlyCode = `${foreign.scope}-only`;
  const firstStudent = await seedStudent(tenant, firstCode);
  const secondStudent = await seedStudent(tenant, secondCode);
  const foreignStudent = await seedStudent(foreign, firstCode);
  await seedStudent(foreign, foreignOnlyCode);
  await seedGuardian(tenant, firstStudent);
  await seedGuardian(foreign, foreignStudent);

  const readDomain = async () => ({
    students: await readStudents(tenant),
    guardians: await fixture.raw.all('SELECT * FROM student_guardians WHERE tenant_id = ? ORDER BY id', [String(tenant.tenantId)]),
    foreignStudents: await readStudents(foreign),
    foreignGuardians: await fixture.raw.all('SELECT * FROM student_guardians WHERE tenant_id = ? ORDER BY id', [String(foreign.tenantId)]),
  });
  const initial = await readDomain();
  const expected = [
    guardian(firstCode, 'Synthetic Guardian One', '9000000001', true),
    guardian(secondCode, 'Synthetic Guardian Two', '9000000002'),
  ];
  const rejectedRows = [
    expected[0],
    guardian(`${tenant.scope}-missing`, 'Synthetic Missing Student Guardian', null),
    guardian(foreignOnlyCode, 'Synthetic Foreign Student Guardian', null),
  ];
  const rejected = await dryRun(tenant, 'guardians', 'GUARDIAN', rejectedRows, previewRows(rejectedRows, {
    1: ['STUDENT_NOT_FOUND'],
    2: ['STUDENT_NOT_FOUND'],
  }));
  const rejection = await readImport(rejected);
  assert.deepEqual(await operation(rejected, 'commit', 409), { error: 'Import batch cannot be committed from REJECTED' });
  assert.deepEqual(await readImport(rejected), rejection);
  assert.deepEqual(await readDomain(), initial);

  const batch = await dryRun(tenant, 'guardians', 'GUARDIAN', expected, previewRows(expected));
  const preview = await readImport(batch);
  assert.deepEqual(await operation(batch, 'commit', 404, foreign), { error: 'Import batch not found' });
  assert.deepEqual(await readImport(batch), preview);
  assert.deepEqual(await readDomain(), initial);

  const forTenant = `tenant_id = ${literal(tenant.tenantId)}`;
  const precedingGuardian = `SELECT id FROM student_guardians WHERE ${forTenant}
    AND student_id = ${literal(firstStudent)} AND name = ${literal(expected[0].name)}`;
  await exerciseLifecycle(batch, readDomain, {
    commitFault: {
      table: 'student_guardians', event: 'INSERT',
      target: `NEW.${forTenant} AND NEW.student_id = ${literal(secondStudent)} AND NEW.name = ${literal(expected[1].name)}`,
      preceding: `EXISTS (${precedingGuardian})`,
      precedingEntityId: `(${precedingGuardian})`,
    },
    checkCommittedDomain({ guardians, ...other }, { guardians: existing, ...original }) {
      assert.deepEqual(other, original);
      const existingIds = new Set(existing.map(row => row.id));
      assert.deepEqual(guardians.filter(row => existingIds.has(row.id)), existing);
      const imported = guardians.filter(row => !existingIds.has(row.id));
      assert.equal(imported.length, 2);
      return expected.map((row, index) => {
        const found = imported.find(guardian => guardian.name === row.name);
        assert.ok(found);
        assert.match(found.id, UUID);
        assert.deepEqual(
          [found.tenant_id, found.student_id, found.relationship, found.phone, found.is_primary, found.can_receive_notifications],
          [String(tenant.tenantId), String([firstStudent, secondStudent][index]), row.relationship, row.phone, Number(row.isPrimary), 1]
        );
        return found.id;
      });
    },
    async prepareReversal(_ids, snapshot) {
      const committed = await snapshot();
      assert.deepEqual(await operation(batch, 'rollback', 404, foreign), { error: 'Import batch not found' });
      assert.deepEqual(await snapshot(), committed);
    },
    rollbackFault(ids) {
      return {
        table: 'student_guardians', event: 'DELETE',
        target: `OLD.${forTenant} AND OLD.id = ${literal(ids[1])}`,
        preceding: `NOT EXISTS (SELECT 1 FROM student_guardians WHERE ${forTenant} AND id = ${literal(ids[0])})`,
        precedingEntityId: literal(ids[0]),
      };
    },
    checkReversedDomain(domain, _committed, validated) {
      assert.deepEqual(domain, validated);
    },
  });
});

async function seedOpeningBalanceSentinel(tenant, studentId) {
  const planId = randomUUID();
  const { raw } = fixture;
  await raw.run(
    `INSERT INTO student_fee_plans (id, tenant_id, student_id, course_name, academic_year, total_amount,
                                    discount_amount, payable_amount, paid_amount, pending_amount, status)
     VALUES (?, ?, ?, 'Synthetic existing plan', '2027', 950, 50, 900, 100, 800, 'ACTIVE')`,
    [planId, String(tenant.tenantId), String(studentId)]
  );
  await raw.run(
    `INSERT INTO student_fee_installments (id, tenant_id, student_fee_plan_id, installment_number, title,
                                           amount, paid_amount, pending_amount, due_date, status)
     VALUES (?, ?, ?, 1, 'Synthetic existing installment', 900, 100, 800, '2027-01-01', 'PENDING')`,
    [randomUUID(), String(tenant.tenantId), planId]
  );
}

test('PostgreSQL fee opening-balance import commit and business reversal are atomic', { timeout: 60_000 }, async () => {
  const tenant = await createTenant('opening-balances');
  const expected = [
    { studentCode: `${tenant.scope}-1`, courseName: 'Synthetic Opening Course One', academicYear: '2027', openingBalance: 1100, dueDate: '2027-02-01' },
    { studentCode: `${tenant.scope}-2`, courseName: 'Synthetic Opening Course Two', academicYear: '2027', openingBalance: 2200, dueDate: '2027-03-01' },
  ];
  const studentIds = [await seedStudent(tenant, expected[0].studentCode), await seedStudent(tenant, expected[1].studentCode)];
  const sentinelStudent = await seedStudent(tenant, `${tenant.scope}-sentinel`);
  await seedOpeningBalanceSentinel(tenant, sentinelStudent);
  const { raw } = fixture;
  const readDomain = async () => ({
    students: await readStudents(tenant),
    plans: await raw.all('SELECT * FROM student_fee_plans WHERE tenant_id = ? ORDER BY id', [String(tenant.tenantId)]),
    installments: await raw.all('SELECT * FROM student_fee_installments WHERE tenant_id = ? ORDER BY id', [String(tenant.tenantId)]),
    payments: await raw.all('SELECT * FROM fee_payments WHERE tenant_id = ? ORDER BY id', [tenant.tenantId]),
  });
  const initial = await readDomain();
  const batch = await dryRun(
    tenant, 'fee-opening-balances', 'FEE_OPENING_BALANCE', expected, previewRows(expected), 3300
  );
  assert.deepEqual(await readDomain(), initial);

  const forTenant = `tenant_id = ${literal(tenant.tenantId)}`;
  const firstPlanCondition = `p.${forTenant} AND p.student_id = ${literal(studentIds[0])}
    AND p.course_name = ${literal(expected[0].courseName)} AND p.pending_amount = 1100 AND p.status = 'ACTIVE'`;
  await exerciseLifecycle(batch, readDomain, {
    commitFault: {
      table: 'student_fee_installments', event: 'INSERT',
      target: `NEW.${forTenant} AND NEW.due_date = ${literal(expected[1].dueDate)} AND NEW.amount = 2200`,
      preceding: `EXISTS (
        SELECT 1 FROM student_fee_plans p JOIN student_fee_installments i
          ON i.student_fee_plan_id = p.id AND i.tenant_id = p.tenant_id
        WHERE ${firstPlanCondition} AND i.amount = 1100 AND i.pending_amount = 1100 AND i.status = 'PENDING'
      ) AND EXISTS (
        SELECT 1 FROM student_fee_plans p WHERE p.${forTenant} AND p.id = NEW.student_fee_plan_id
          AND p.student_id = ${literal(studentIds[1])} AND p.course_name = ${literal(expected[1].courseName)}
          AND p.total_amount = 2200 AND p.pending_amount = 2200
      )`,
      precedingEntityId: `(SELECT p.id FROM student_fee_plans p WHERE ${firstPlanCondition})`,
    },
    checkCommittedDomain({ plans, installments, ...other }, { plans: existingPlans, installments: existingInstallments, ...original }) {
      assert.deepEqual(other, original);
      assert.equal(plans.length, existingPlans.length + 2);
      assert.equal(installments.length, existingInstallments.length + 2);
      assert.deepEqual(plans.filter(row => row.id === existingPlans[0].id), existingPlans);
      assert.deepEqual(installments.filter(row => row.id === existingInstallments[0].id), existingInstallments);
      return expected.map((row, index) => {
        const plansForRow = plans.filter(plan => plan.course_name === row.courseName);
        assert.equal(plansForRow.length, 1);
        const [plan] = plansForRow;
        assert.match(plan.id, UUID);
        assert.deepEqual(
          [plan.tenant_id, plan.student_id, plan.academic_year, plan.total_amount, plan.discount_amount,
            plan.payable_amount, plan.paid_amount, plan.pending_amount, plan.status],
          [String(tenant.tenantId), String(studentIds[index]), row.academicYear, row.openingBalance, 0,
            row.openingBalance, 0, row.openingBalance, 'ACTIVE']
        );
        const linked = installments.filter(installment => installment.student_fee_plan_id === plan.id);
        assert.equal(linked.length, 1);
        const [installment] = linked;
        assert.match(installment.id, UUID);
        assert.deepEqual(
          [installment.tenant_id, installment.installment_number, installment.title, installment.amount,
            installment.paid_amount, installment.pending_amount, installment.due_date, installment.status],
          [String(tenant.tenantId), 1, 'Opening Balance', row.openingBalance, 0, row.openingBalance, row.dueDate, 'PENDING']
        );
        return plan.id;
      });
    },
    async prepareReversal(ids, snapshot) {
      const payment = await raw.run(
        `INSERT INTO fee_payments (tenant_id, student_id, student_fee_plan_id, amount, status)
         VALUES (?, ?, ?, 100, 'CAPTURED')`,
        [tenant.tenantId, studentIds[0], ids[0]]
      );
      const blockedByPayment = await snapshot();
      assert.deepEqual(await operation(batch, 'rollback', 409), {
        error: 'Cannot reverse an opening balance after a payment has been posted', code: 'IMPORT_HAS_DEPENDENCIES',
      });
      assert.deepEqual(await snapshot(), blockedByPayment);
      const cancelled = await raw.run(
        `UPDATE fee_payments SET status = 'CANCELLED' WHERE id = ? AND tenant_id = ? AND student_fee_plan_id = ?`,
        [payment.lastID, tenant.tenantId, ids[0]]
      );
      assert.equal(cancelled.changes, 1);
    },
    rollbackFault(ids) {
      return {
        table: 'student_fee_plans', event: 'UPDATE OF status',
        target: `OLD.${forTenant} AND OLD.id = ${literal(ids[1])} AND NEW.status = 'REVERSED'`,
        preceding: `EXISTS (SELECT 1 FROM student_fee_plans WHERE ${forTenant}
          AND id = ${literal(ids[0])} AND status = 'REVERSED' AND pending_amount = 0)
          AND (SELECT COUNT(DISTINCT student_fee_plan_id) FROM student_fee_installments WHERE ${forTenant}
            AND student_fee_plan_id IN (${ids.map(literal).join(', ')})
            AND status = 'REVERSED' AND pending_amount = 0) = 2`,
        precedingEntityId: literal(ids[0]),
      };
    },
    checkReversedDomain(reversed, committed, _validated, ids) {
      const changed = (old, rows) => {
        const row = rows.find(current => current.id === old.id);
        assert.ok(row);
        assertTimestamp(row.updated_at);
        return { ...old, pending_amount: 0, status: 'REVERSED', updated_at: row.updated_at };
      };
      assert.deepEqual(reversed, {
        ...committed,
        plans: committed.plans.map(row => ids.includes(row.id) ? changed(row, reversed.plans) : row),
        installments: committed.installments.map(row =>
          ids.includes(row.student_fee_plan_id) ? changed(row, reversed.installments) : row),
      });
    },
  });
});
