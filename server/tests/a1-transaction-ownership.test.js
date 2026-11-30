const assert = require('node:assert/strict');
const { AsyncResource } = require('node:async_hooks');
const { setImmediate: nextTurn } = require('node:timers/promises');
const test = require('node:test');
const { withA1Fixture } = require('./a1-transaction-fixture');

const writeSql = 'INSERT INTO a1_tx_markers (label) VALUES (?)';
const selectSql = 'SELECT label FROM a1_tx_markers ORDER BY id';
const code = (error) => error.transactionCode || error.code;
const hasCode = (expected) => (error) => code(error) === expected;
const hasCause = (expected) => (error) => error === expected || error.cause === expected;

function barrier() {
  let open;
  const reached = new Promise((resolve) => { open = resolve; });
  return { reached, open };
}

async function usingMarkers(engine, callback) {
  return withA1Fixture(engine, async ({ raw, service, fixtureUrl }) => {
    const identity = engine === 'postgres' ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY';
    await raw.run(`CREATE TABLE a1_tx_markers (id ${identity}, label TEXT NOT NULL UNIQUE)`);
    const labels = async () => (await raw.all(selectSql)).map(row => row.label);
    const write = (label, adapter = service) => adapter.run(writeSql, [label]);
    return callback({ raw, service, fixtureUrl, labels, write });
  });
}

const cases = {
  'TX-01 mixed adapters commit exactly once': async ({ raw, service, write, labels }, engine) => {
    await service.transaction(async () => {
      if (engine === 'postgres') {
        const { pid } = await service.get('SELECT pg_backend_pid() AS pid');
        assert.equal((await raw.get('SELECT pg_backend_pid() AS pid')).pid, pid);
        assert.equal((await raw.get('SHOW transaction_isolation')).transaction_isolation, 'read committed');
      }
      assert.equal((await write('raw', raw)).changes, 1);
      assert.equal((await write('service')).changes, 1);
    });
    assert.deepEqual(await labels(), ['raw', 'service']);
  },
  'TX-02 late throw rolls back both interfaces': async ({ raw, service, write, labels }) => {
    const failure = new Error('outer failure');
    await assert.rejects(service.transaction(async () => {
      await write('raw', raw);
      await write('service');
      throw failure;
    }), hasCause(failure));
    assert.deepEqual(await labels(), []);
  },
  'TX-03 both interfaces see current owner writes': async ({ raw, service, write }) => {
    await service.transaction(async () => {
      await write('service');
      assert.deepEqual(await raw.get('SELECT label FROM a1_tx_markers'), { label: 'service' });
      await write('raw', raw);
      assert.deepEqual(await service.all(selectSql), [{ label: 'service' }, { label: 'raw' }]);
    });
  },
  'TX-04 sequential and re-entrant nesting remains provisional': async ({ raw, service, write, labels }) => {
    const failure = new Error('rollback after successful child');
    await assert.rejects(service.transaction(async () => {
      await service.transaction(async () => {
        await write('child');
        await service.transaction(() => write('grandchild', raw));
      });
      await service.transaction(() => write('next sibling'));
      assert.deepEqual(await labels(), ['child', 'grandchild', 'next sibling']);
      throw failure;
    }), hasCause(failure));
    assert.deepEqual(await labels(), []);
  },
  'TX-05 caught nested JavaScript failure retains first cause': async ({ raw, service, write, labels }) => {
    const failure = new Error('nested failure');
    await assert.rejects(service.transaction(async () => {
      await write('outer', raw);
      await assert.rejects(service.transaction(async () => {
        await write('inner');
        throw failure;
      }), hasCause(failure));
    }), hasCause(failure));
    assert.deepEqual(await labels(), []);
  },
  'TX-05 uncaught nested JavaScript failure rolls back outer': async ({ service, write, labels }) => {
    const failure = new Error('uncaught child failure');
    await assert.rejects(service.transaction(async () => {
      await write('outer');
      await service.transaction(async () => {
        await write('inner');
        throw failure;
      });
    }), hasCause(failure));
    assert.deepEqual(await labels(), []);
  },
  'TX-06 caught direct and nested SQL failures taint ownership': async ({ raw, service, write, labels }, engine) => {
    const native = engine === 'postgres' ? '23505' : 'SQLITE_CONSTRAINT';
    for (const nested of [false, true]) {
      await assert.rejects(service.transaction(async () => {
        await write('duplicate');
        const conflict = () => write('duplicate', raw);
        await assert.rejects(nested ? service.transaction(conflict) : conflict(), { code: native });
        await assert.rejects(write('rejected after failure'), (error) =>
          code(error) === 'TX_ROLLBACK_ONLY' || error.code === native);
      }), { code: native });
      assert.deepEqual(await labels(), []);
    }
  },
  'TX-06 uncaught direct and nested SQL failures preserve native code': async ({ raw, service, write, labels }, engine) => {
    const native = engine === 'postgres' ? '23505' : 'SQLITE_CONSTRAINT';
    for (const nested of [false, true]) {
      await assert.rejects(service.transaction(async () => {
        await write('duplicate', raw);
        const conflict = () => write('duplicate');
        await (nested ? service.transaction(conflict) : conflict());
      }), { code: native });
      assert.deepEqual(await labels(), []);
    }
    const result = await service.transaction(() => ({ status: 'already-verified' }));
    assert.deepEqual(result, { status: 'already-verified' });
  },
  'TX-07 overlapping siblings reject before second callback': async ({ service, write, labels }) => {
    const entered = barrier();
    const leave = barrier();
    let secondCalled = false;
    await assert.rejects(service.transaction(async () => {
      const first = service.transaction(async () => {
        await write('first sibling');
        entered.open();
        await leave.reached;
      });
      await entered.reached;
      try {
        await assert.rejects(service.transaction(() => { secondCalled = true; }), hasCode('TX_NESTED_OVERLAP'));
      } finally {
        leave.open();
        await first.catch(() => {});
      }
    }), hasCode('TX_NESTED_OVERLAP'));
    assert.equal(secondCalled, false);
    assert.deepEqual(await labels(), []);
  },
  'TX-08 awaited ordinary batches preserve dispatch and result order': async ({ raw, service, write, labels }) => {
    await service.transaction(async () => {
      // The later batch enters after the callback has returned its Promise.
      assert.equal(await service.get(selectSql), undefined);
      const results = await Promise.all([write('first'), write('second', raw), write('third')]);
      assert.deepEqual(results.map(result => result.lastID), [1, 2, 3]);
      assert.deepEqual(await Promise.all([service.all(selectSql), raw.all(selectSql)]), [
        [{ label: 'first' }, { label: 'second' }, { label: 'third' }],
        [{ label: 'first' }, { label: 'second' }, { label: 'third' }],
      ]);
    });
    assert.deepEqual(await labels(), ['first', 'second', 'third']);
    const direct = await service.transaction(async () => {
      await Promise.resolve();
      return write('direct result after await', raw);
    });
    assert.equal(direct.lastID, 4);
    assert.deepEqual(await labels(), ['first', 'second', 'third', 'direct result after await']);
  },
  'TX-08 missing ownership and direct transaction control fail closed': async ({ raw, service, write, labels }, engine) => {
    assert.throws(() => raw.requireBusinessTransaction(), hasCode('TX_CONTEXT_REQUIRED'));
    const outside = new AsyncResource('a1-outside-scope');
    try {
      await service.transaction(async () => {
        const owner = raw.requireBusinessTransaction();
        assert.equal(service.requireBusinessTransaction(owner), owner);
        assert.throws(() => outside.runInAsyncScope(() => raw.requireBusinessTransaction()), hasCode('TX_CONTEXT_REQUIRED'));
      });
      await assert.rejects(service.transaction(async () => {
        await write('provisional');
        await assert.rejects(raw.run('/* transaction API misuse */ COMMIT'), hasCode('TX_CONTEXT_REQUIRED'));
      }), hasCode('TX_CONTEXT_REQUIRED'));
      await assert.rejects(service.transaction(async () => {
        await write('also provisional');
        await assert.rejects(raw.close(), hasCode('TX_CONTEXT_REQUIRED'));
      }), hasCode('TX_CONTEXT_REQUIRED'));
      if (engine === 'postgres') {
        await assert.rejects(raw.all('SELECT 1; SELECT 2'), { code: '42601' });
        await assert.rejects(service.transaction(async () => {
          await write('single statement boundary');
          await assert.rejects(raw.all('SELECT 1; SELECT 2'), { code: '42601' });
        }), { code: '42601' });
      }
      assert.deepEqual(await labels(), []);
    } finally {
      outside.emitDestroy();
    }
  },
};

async function assertDetachedAfter(context, commit, engine) {
  const { raw, service, write, labels } = context;
  const later = barrier();
  const failure = new Error('deliberate rollback');
  let detached;
  const transaction = service.transaction(async () => {
    await write('owner');
    detached = later.reached.then(() => Promise.allSettled([
      raw.run(writeSql, ['leak']), service.get(selectSql), raw.all(selectSql),
      service.transaction(() => write('late transaction')),
    ]));
    if (!commit) throw failure;
  });
  if (commit) await transaction;
  else await assert.rejects(transaction, hasCause(failure));
  await observeDriverStatements(raw, engine, async statements => {
    later.open();
    for (const outcome of await detached) {
      assert.equal(outcome.status, 'rejected');
      assert.equal(code(outcome.reason), 'TX_SCOPE_CLOSED');
    }
    assert.deepEqual(statements, []);
  });
  await write('independent');
  assert.deepEqual(await labels(), commit ? ['owner', 'independent'] : ['independent']);
}

cases['TX-09 detached calls after commit reject before dispatch'] = async (context, engine) => {
  let late;
  const result = await context.service.transaction(() => {
    late = Promise.resolve().then(() => context.write('late synchronous callback'));
    late.catch(() => {});
    return 'confirmed';
  });
  assert.equal(result, 'confirmed');
  await assert.rejects(late, hasCode('TX_SCOPE_CLOSED'));
  await assertDetachedAfter(context, true, engine);
};
cases['TX-10 detached calls after rollback reject before dispatch'] = (context, engine) => assertDetachedAfter(context, false, engine);

async function observeDriverStatements(raw, engine, exercise) {
  const driver = engine === 'postgres' ? raw.db.Client.prototype : raw.db;
  const methods = engine === 'postgres' ? ['query'] : ['run', 'get', 'all'];
  const original = new Map(methods.map(method => [method, driver[method]]));
  const statements = [];
  for (const [method, execute] of original) {
    driver[method] = function (sql, ...args) {
      statements.push(typeof sql === 'string' ? sql : sql.text);
      return execute.call(this, sql, ...args);
    };
  }
  try {
    await exercise(statements);
  } finally {
    for (const [method, execute] of original) driver[method] = execute;
  }
}

cases['TX-09 async callback settlement blocks a detached nested callback'] =
  async ({ raw, service, write, labels }, engine) => {
    const fulfilledOutside = Promise.resolve('done');
    const callbackForms = [
      (late) => async () => { queueMicrotask(late); return 'done'; },
      (late) => async () => { await Promise.resolve(); queueMicrotask(late); return 'done'; },
      (late) => () => { queueMicrotask(late); return fulfilledOutside; },
      (late) => () => { queueMicrotask(late); return { then: resolve => resolve('done') }; },
    ];
    const begin = engine === 'postgres' ? 'BEGIN' : 'BEGIN TRANSACTION';
    for (const callback of callbackForms) {
      const detached = Promise.withResolvers();
      let invoked = false;
      await observeDriverStatements(raw, engine, async statements => {
        const owner = service.transaction(callback(() => {
          const request = service.transaction(() => { invoked = true; });
          detached.resolve(Promise.allSettled([request]));
        }));
        await assert.rejects(owner, hasCode('TX_PENDING_WORK'));
        const [outcome] = await detached.promise;
        assert.equal(invoked, false, 'detached nested callback executed after parent completion');
        assert.equal(outcome.status, 'rejected');
        assert.equal(code(outcome.reason), 'TX_SCOPE_CLOSED');
        assert.deepEqual(statements, [begin, 'ROLLBACK']);
      });
    }
    await service.transaction(() => write('independent after scope closure'));
    assert.deepEqual(await labels(), ['independent after scope closure']);
  };

cases['TX-10 rejected async callbacks preserve the first cause and block detached dispatch'] =
  async ({ raw, service, write, labels }, engine) => {
    const begin = engine === 'postgres' ? 'BEGIN' : 'BEGIN TRANSACTION';
    for (const nestedOwner of [false, true]) {
      const first = new Error('async callback failure');
      const secondary = new Error('detached child must not become the rollback cause');
      const detached = Promise.withResolvers();
      let invoked = false;
      const fail = async () => {
        await write('provisional');
        queueMicrotask(() => {
          const child = service.transaction(() => { invoked = true; throw secondary; });
          detached.resolve(Promise.allSettled([
            child, raw.run(writeSql, ['late raw']), service.get(selectSql), raw.all(selectSql),
          ]));
        });
        throw first;
      };
      await observeDriverStatements(raw, engine, async statements => {
        const owner = service.transaction(nestedOwner ? async () => service.transaction(fail) : fail);
        const [result] = await Promise.allSettled([owner]);
        const outcomes = await detached.promise;
        assert.equal(result.status, 'rejected');
        assert.ok(hasCause(first)(result.reason), 'detached work displaced the original failure');
        assert.equal(invoked, false);
        for (const outcome of outcomes) {
          assert.equal(outcome.status, 'rejected');
          assert.equal(code(outcome.reason), 'TX_SCOPE_CLOSED');
        }
        assert.equal(statements.length, 3);
        assert.equal(statements[0], begin);
        assert.match(statements[1], /^INSERT INTO a1_tx_markers /);
        assert.equal(statements[2], 'ROLLBACK');
      });
      assert.deepEqual(await labels(), []);
    }
    await service.transaction(() => write('independent after asynchronous failure'));
    assert.deepEqual(await labels(), ['independent after asynchronous failure']);
  };

async function verifyDetachedSql({ raw, service, write, labels }, engine, startOwner, rejects, expectedWrites = 0) {
  const detached = Promise.withResolvers();
  const marker = '/* A1_DETACHED_SQL */';
  const attempt = () => {
    // Invoke each adapter directly in the scheduled microtask. An extra promise
    // hop here would miss the native Promise and thenable adoption windows.
    detached.resolve(Promise.allSettled([
      raw.run(`${writeSql} ${marker}`, ['detached raw']), service.run(`${writeSql} ${marker}`, ['detached service']),
      raw.get(`${selectSql} ${marker}`), service.get(`${selectSql} ${marker}`),
      raw.all(`${selectSql} ${marker}`), service.all(`${selectSql} ${marker}`),
    ]));
  };
  const begin = engine === 'postgres' ? 'BEGIN' : 'BEGIN TRANSACTION';
  await observeDriverStatements(raw, engine, async statements => {
    const [owner] = await Promise.allSettled([startOwner(attempt)]);
    const outcomes = await detached.promise;
    assert.equal(statements.some(statement => statement.includes(marker)), false, 'detached SQL reached the driver');
    assert.equal(statements[0], begin);
    assert.equal(statements.at(-1), 'ROLLBACK');
    assert.equal(statements.length, expectedWrites + 2);
    for (const statement of statements.slice(1, -1)) assert.match(statement, /^INSERT INTO a1_tx_markers /);
    assert.equal(owner.status, 'rejected', 'owner reported success with pending detached SQL');
    assert.ok(rejects(owner.reason), 'owner rejection lost the first failure or pending-work classification');
    for (const [index, outcome] of outcomes.entries()) {
      assert.equal(outcome.status, 'rejected', `detached SQL operation ${index + 1} succeeded`);
      assert.equal(code(outcome.reason), 'TX_SCOPE_CLOSED');
    }
  });
  assert.deepEqual(await labels(), []);
  await service.transaction(() => write('independent after denied SQL', raw));
  assert.deepEqual(await labels(), ['independent after denied SQL']);
}

cases['TX-09 immediate async completion denies direct raw and service SQL'] = (context, engine) =>
  verifyDetachedSql(context, engine, (late) => context.service.transaction(async () => {
    queueMicrotask(late);
    return 'done';
  }), hasCode('TX_PENDING_WORK'));

cases['TX-09 async completion after an awaited write denies direct raw and service SQL'] = (context, engine) =>
  verifyDetachedSql(context, engine, (late) => context.service.transaction(async () => {
    await context.write('provisional before completion');
    queueMicrotask(late);
    return 'done';
  }), hasCode('TX_PENDING_WORK'), 1);

cases['TX-09 native async adoption of a fulfilled Promise denies direct raw and service SQL'] = (context, engine) => {
  const fulfilledOutside = Promise.resolve('done');
  return verifyDetachedSql(context, engine, (late) => context.service.transaction(async () => {
    queueMicrotask(late);
    return fulfilledOutside;
  }), hasCode('TX_PENDING_WORK'));
};

cases['TX-09 ordinary return of a fulfilled Promise denies direct raw and service SQL'] = (context, engine) => {
  const fulfilledOutside = Promise.resolve('done');
  return verifyDetachedSql(context, engine, (late) => context.service.transaction(() => {
    queueMicrotask(late);
    return fulfilledOutside;
  }), hasCode('TX_PENDING_WORK'));
};

cases['TX-09 synchronously resolving thenable denies detached SQL and retains ownership of awaited SQL'] =
  async (context, engine) => {
    const { raw, service, write, labels } = context;
    await verifyDetachedSql(context, engine, (late) => service.transaction(() => {
      queueMicrotask(late);
      return { then: (resolve) => resolve('done') };
    }), hasCode('TX_PENDING_WORK'));

    const first = new Error('thenable rejects after completing its owned write');
    let wrote = false;
    await assert.rejects(service.transaction(() => {
      const owner = raw.requireBusinessTransaction();
      return {
        then(resolve, reject) {
          const work = async () => {
            assert.equal(service.requireBusinessTransaction(owner), owner);
            assert.equal((await write('awaited thenable write', raw)).changes, 1);
            assert.deepEqual(await labels(), ['independent after denied SQL', 'awaited thenable write']);
            wrote = true;
            throw first;
          };
          work().then(resolve, reject);
        },
      };
    }), hasCause(first));
    assert.equal(wrote, true);
    assert.deepEqual(await labels(), ['independent after denied SQL']);
    await service.transaction(() => write('independent after owned thenable'));
    assert.deepEqual(await labels(), ['independent after denied SQL', 'independent after owned thenable']);
  };

function verifyRejectedOwnerSql(context, engine, wrapOwner) {
  const { service, write } = context;
  const first = new Error('original callback failure after its owned write');
  return verifyDetachedSql(context, engine, (late) => wrapOwner(service, async () => {
    await write('provisional before original failure');
    queueMicrotask(late);
    throw first;
  }), hasCause(first), 1);
}

cases['TX-10 rejected outer callback denies direct raw and service SQL and retains the original failure'] =
  (context, engine) => verifyRejectedOwnerSql(context, engine, (service, callback) => service.transaction(callback));

cases['TX-10 rejected nested callback denies direct raw and service SQL and retains the original failure'] =
  (context, engine) => verifyRejectedOwnerSql(context, engine,
    (service, callback) => service.transaction(async () => {
      // The caller may catch the failure, but the shared unit must still roll back.
      await service.transaction(callback).catch(() => {});
    }));

cases['TX-11 pending driver work blocks finalization and is rolled back'] = async ({ raw, service, labels }, engine) => {
  const entered = barrier();
  const resume = barrier();
  let rollbackDispatched = false;
  let pending;
  const observe = (statement, execute) => {
    if (/^ROLLBACK\b/i.test(statement)) rollbackDispatched = true;
    if (!statement.includes('A1_HOLD')) return execute();
    entered.open();
    return resume.reached.then(execute);
  };
  let reset;
  if (engine === 'postgres') {
    const connect = raw.db.connect;
    raw.db.connect = async function () {
      const client = await connect.call(this);
      const query = client.query;
      const release = client.release;
      client.query = (sql, ...args) => observe(typeof sql === 'string' ? sql : sql.text,
        () => query.call(client, sql, ...args));
      client.release = function (...args) {
        client.query = query;
        client.release = release;
        return release.apply(this, args);
      };
      return client;
    };
    reset = () => { raw.db.connect = connect; };
  } else {
    const run = raw.db.run;
    raw.db.run = function (sql, ...args) {
      observe(sql, () => run.call(this, sql, ...args));
      return this;
    };
    reset = () => { raw.db.run = run; };
  }

  try {
    const transaction = service.transaction(async () => {
      pending = raw.run(`${writeSql} /* A1_HOLD */`, ['unawaited']);
      pending.catch(() => {});
      await entered.reached;
    });
    const rejected = assert.rejects(transaction, hasCode('TX_PENDING_WORK'));
    await entered.reached;
    await nextTurn();
    assert.equal(rollbackDispatched, false);
    resume.open();
    await rejected;
    await pending.catch(() => {});
    assert.equal(rollbackDispatched, true);
  } finally {
    resume.open();
    reset();
  }
  assert.deepEqual(await labels(), []);
};

const requiredGate = process.env.npm_lifecycle_event === 'test:tenant-isolation' || process.env.GITHUB_ACTIONS === 'true';
const engines = !requiredGate && process.env.A1_TEST_ENGINE ? [process.env.A1_TEST_ENGINE] : ['postgres', 'sqlite'];
assert.ok(engines.every(engine => engine === 'postgres' || engine === 'sqlite'));
assert.equal(Object.keys(cases).length, 23);
for (const engine of engines) {
  for (const [name, probe] of Object.entries(cases)) {
    test(`A1 ${engine} ${name}`, { timeout: 10000 }, () => usingMarkers(engine, (context) => probe(context, engine)));
  }
}

if (engines.includes('sqlite')) {
  test('A1 sqlite TX-16 unrelated raw and service operations wait for rollback', { timeout: 10000 }, () =>
    usingMarkers('sqlite', async ({ raw, service, write, labels }) => {
      const outside = new AsyncResource('a1-unrelated-request');
      const ready = barrier();
      const finish = barrier();
      const failure = new Error('owner rollback');
      const settled = [];
      try {
        const owner = service.transaction(async () => {
          await write('temporary owner');
          ready.open();
          await finish.reached;
          throw failure;
        });
        const rejected = assert.rejects(owner, hasCause(failure));
        await ready.reached;
        const independent = outside.runInAsyncScope(() => Promise.all([
          raw.get(selectSql).then(row => { settled.push('raw-read'); return row; }),
          service.get(selectSql).then(row => { settled.push('service-read'); return row; }),
          write('independent raw', raw).then(result => { settled.push('raw-write'); return result; }),
          write('independent service').then(result => { settled.push('service-write'); return result; }),
        ]));
        await nextTurn();
        assert.deepEqual(settled, []);
        finish.open();
        await rejected;
        const [rawRow, serviceRow, rawWrite, serviceWrite] = await independent;
        assert.equal(rawRow, undefined);
        assert.equal(serviceRow, undefined);
        assert.equal(rawWrite.changes, 1);
        assert.equal(serviceWrite.changes, 1);
      } finally {
        finish.open();
        outside.emitDestroy();
      }
      assert.deepEqual(await labels(), ['independent raw', 'independent service']);
    }));

  test('A1 sqlite TX-17 native busy COMMIT rolls back and releases safely', { timeout: 10000 }, () =>
    usingMarkers('sqlite', async ({ raw, service, fixtureUrl, write, labels }) => {
      const { Database } = require('sqlite3');
      const reader = new Database(fixtureUrl);
      const readerSql = (sql) => new Promise((resolve, reject) => reader.all(sql, (error, rows) => {
        if (error) reject(error);
        else resolve(rows);
      }));
      raw.db.configure('busyTimeout', 0);
      try {
        await readerSql('BEGIN');
        await readerSql(selectSql);
        await assert.rejects(service.transaction(() => write('busy commit')), { code: 'SQLITE_BUSY' });
        assert.deepEqual(await readerSql(selectSql), []);
        await readerSql('ROLLBACK');
        await write('independent');
        assert.deepEqual(await labels(), ['independent']);
      } finally {
        await new Promise((resolve, reject) => reader.close(error => error ? reject(error) : resolve()));
      }
    }));

  test('A1 sqlite TX-17 rollback failure quarantines handle before queued work', { timeout: 10000 }, () =>
    usingMarkers('sqlite', async ({ raw, service, write }) => {
      const run = raw.db.run;
      const first = new Error('primary SQLite callback error');
      const cleanup = new Error('injected SQLite rollback failure');
      const ready = barrier();
      const finish = barrier();
      let independentDispatched = false;
      raw.db.run = function (sql, ...args) {
        if (/^ROLLBACK\b/i.test(sql)) {
          queueMicrotask(() => args.at(-1)(cleanup));
          return this;
        }
        if (args[0]?.[0] === 'must not dispatch') independentDispatched = true;
        return run.call(this, sql, ...args);
      };
      try {
        const owner = service.transaction(async () => {
          await write('ambiguous transaction');
          ready.open();
          await finish.reached;
          throw first;
        });
        const rejected = assert.rejects(owner, (error) => hasCause(first)(error) && error.cleanupError === cleanup);
        await ready.reached;
        const waiter = assert.rejects(write('must not dispatch', raw), hasCode('TX_CONNECTION_UNSAFE'));
        finish.open();
        await rejected;
        await waiter;
        assert.equal(independentDispatched, false);
      } finally {
        finish.open();
        raw.db.run = run;
      }
    }));
}
