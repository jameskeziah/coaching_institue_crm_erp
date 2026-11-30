const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createPostgresFixture, validateCiService, parseCiSystemIdentifier } = require('./a1-transaction-fixture');

const containerId = 'a'.repeat(64);
const networkId = 'b'.repeat(64);
const networkName = 'synthetic_a1_network';
const systemIdentifier = '7633710412566376437';
const serverAddress = '172.19.0.3';
const localRunId = 'c'.repeat(16);
const localRole = `institute_a1_${localRunId}`;
const ciRole = 'institute_migration_test';
const serviceContext = { id: containerId, network: networkName, port: '5432' };
const ciDeclaration = { containerId, serverAddress, systemIdentifier, port: 5432 };
const ciAdminUrl = `postgresql://${ciRole}@127.0.0.1:5432/postgres`;
const localAdminUrl = `postgresql://${localRole}@127.0.0.1:52153/postgres`;

function ciEnv() {
  return {
    POSTGRES_TEST_ADMIN_URL: ciAdminUrl,
    GITHUB_ACTIONS: 'true',
    A1_PG_SERVICE_ID: containerId,
    A1_TEST_PG_CI_IDENTITY: JSON.stringify(ciDeclaration),
  };
}

function inspectedContainer() {
  return {
    Id: containerId,
    State: { Running: true, Health: { Status: 'healthy' } },
    NetworkSettings: {
      Networks: { [networkName]: { NetworkID: networkId, IPAddress: serverAddress } },
      Ports: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '5432' }] },
    },
  };
}

const ciLiveIdentity = {
  database: 'postgres', username: ciRole, port: 5432, host: serverAddress,
  version: '180003', isolation: 'read committed', directory: '/fixture-only/pgdata',
};

function fakePostgres(identity = ciLiveIdentity, liveSystemId = systemIdentifier) {
  const calls = [];
  const created = [];
  const dropped = [];

  class PgClient {
    constructor() { calls.push('construct'); }
    async connect() { calls.push('connect'); }
    async end() { calls.push('end'); }

    async query(sql, params) {
      if (/\bcurrent_database\(\)/i.test(sql)) {
        calls.push('identity');
        return { rows: [identity] };
      }
      if (/\bpg_control_system\(\)/i.test(sql)) {
        calls.push('system identity');
        return { rows: [{ systemIdentifier: liveSystemId }] };
      }
      const create = /^CREATE DATABASE "(institute_a1_test_[a-f0-9]{16})"$/i.exec(sql);
      if (create) {
        calls.push('create');
        created.push(create[1]);
        return { rows: [] };
      }
      if (/\bpg_stat_activity\b/i.test(sql)) {
        calls.push('confirm no sessions');
        assert.deepEqual(params, created);
        return { rowCount: 0, rows: [] };
      }
      const drop = /^DROP DATABASE "(institute_a1_test_[a-f0-9]{16})"$/i.exec(sql);
      if (drop) {
        calls.push('drop');
        dropped.push(drop[1]);
        return { rows: [] };
      }
      assert.fail('unexpected SQL reached the fixture substitute');
    }
  }

  return { PgClient, calls, created, dropped };
}

async function withLocalDirectory(exercise) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'a1-fixture-validation-'));
  const cluster = path.join(root, `institute-a1-disposable-${localRunId}`);
  const directory = path.join(cluster, 'pgdata');
  const other = path.join(cluster, 'other');
  try {
    await fs.mkdir(cluster);
    await fs.mkdir(directory);
    await fs.mkdir(other);
    await exercise(await fs.realpath(directory), await fs.realpath(other));
  } finally {
    for (const candidate of [other, directory, cluster, root]) {
      await fs.rmdir(candidate).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }
}

test('A1 fixture guard accepts a healthy CI service by named network and IPv4 loopback binding', () => {
  assert.equal(validateCiService(inspectedContainer(), serviceContext), serverAddress);
});

test('A1 fixture guard accepts the exact network ID and one IPv4 binding with an optional IPv6 wildcard', () => {
  const container = inspectedContainer();
  container.NetworkSettings.Ports['5432/tcp'] = [
    { HostIp: '0.0.0.0', HostPort: '5432' }, { HostIp: '::', HostPort: '5432' },
  ];
  assert.equal(validateCiService(container, { ...serviceContext, network: networkId }), serverAddress);
});

test('A1 fixture guard rejects unhealthy, mismatched or ambiguous Docker service metadata', () => {
  const invalid = [
    ['foreign container', value => { value.Id = 'd'.repeat(64); }],
    ['stopped', value => { value.State.Running = false; }],
    ['unhealthy', value => { value.State.Health.Status = 'unhealthy'; }],
    ['missing health', value => { delete value.State.Health; }],
    ['ambiguous networks', value => { value.NetworkSettings.Networks.other = { IPAddress: '172.20.0.4' }; }],
    ['different sole network', value => { value.NetworkSettings.Networks = { other: { NetworkID: networkId, IPAddress: serverAddress } }; }],
    ['missing network address', value => { delete value.NetworkSettings.Networks[networkName].IPAddress; }],
    ['ambiguous IPv4 bindings', value => { value.NetworkSettings.Ports['5432/tcp'].push({ HostIp: '0.0.0.0', HostPort: '5432' }); }],
    ['incorrect published port', value => { value.NetworkSettings.Ports['5432/tcp'][0].HostPort = '52153'; }],
    ['unexpected host binding', value => { value.NetworkSettings.Ports['5432/tcp'][0].HostIp = '192.0.2.5'; }],
    ['missing IPv4 binding', value => { value.NetworkSettings.Ports['5432/tcp'][0].HostIp = '::'; }],
    ['missing service port', value => { delete value.NetworkSettings.Ports['5432/tcp']; }],
  ];
  for (const [condition, mutate] of invalid) {
    const container = inspectedContainer();
    mutate(container);
    assert.throws(() => validateCiService(container, serviceContext), condition);
  }
  assert.throws(() => validateCiService(inspectedContainer(), { ...serviceContext, port: '52153' }));
});

test('A1 fixture guard parses the PostgreSQL system identifier as exact decimal text', () => {
  const output = `pg_control version number:            1800\r\nDatabase system identifier:           ${systemIdentifier}\r\n`;
  assert.equal(parseCiSystemIdentifier(output), systemIdentifier);
});

test('A1 fixture guard rejects missing, malformed or ambiguous system identifier output', () => {
  const line = value => `Database system identifier:           ${value}\n`;
  for (const value of ['', systemIdentifier, line('not numeric'), line('761.2'), line('1e6'), line('-12'),
    line('12') + line('34'), line('0'), line('1'.repeat(21))]) {
    assert.throws(() => parseCiSystemIdentifier(value), JSON.stringify(value));
  }
});

test('A1 fixture guard creates and drops only one owned CI database after exact live identity checks', async () => {
  const fake = fakePostgres();
  const fixture = await createPostgresFixture(ciEnv(), fake.PgClient);
  try {
    assert.deepEqual(fake.calls, ['construct', 'connect', 'identity', 'system identity', 'create']);
    const url = new URL(fixture.url);
    assert.equal(url.hostname, '127.0.0.1');
    assert.equal(url.pathname, `/${fake.created[0]}`);
    assert.equal(fake.created.length, 1);
  } finally {
    await fixture.cleanup();
  }
  assert.deepEqual(fake.dropped, fake.created);
  assert.deepEqual(fake.calls.slice(-3), ['confirm no sessions', 'drop', 'end']);
});

test('A1 fixture guard rejects invalid CI declarations before constructing any connection', async () => {
  const invalid = [
    ['missing GitHub Actions context', env => { delete env.GITHUB_ACTIONS; }],
    ['missing container ID', env => { delete env.A1_PG_SERVICE_ID; }],
    ['short container ID', env => { env.A1_PG_SERVICE_ID = 'abc'; }],
    ['uppercase container ID', env => { env.A1_PG_SERVICE_ID = containerId.toUpperCase(); }],
    ['missing service declaration', env => { delete env.A1_TEST_PG_CI_IDENTITY; }],
    ['invalid declaration JSON', env => { env.A1_TEST_PG_CI_IDENTITY = '{'; }],
    ['wrong declaration type', env => { env.A1_TEST_PG_CI_IDENTITY = '[]'; }],
    ['foreign declaration ID', env => { env.A1_TEST_PG_CI_IDENTITY = JSON.stringify({ ...ciDeclaration, containerId: 'd'.repeat(64) }); }],
    ['invalid declaration address', env => { env.A1_TEST_PG_CI_IDENTITY = JSON.stringify({ ...ciDeclaration, serverAddress: 'not-an-ip-address' }); }],
    ['malformed declaration system ID', env => { env.A1_TEST_PG_CI_IDENTITY = JSON.stringify({ ...ciDeclaration, systemIdentifier: '1e6' }); }],
    ['incorrect declaration port', env => { env.A1_TEST_PG_CI_IDENTITY = JSON.stringify({ ...ciDeclaration, port: 52153 }); }],
    ['foreign admin role', env => { env.POSTGRES_TEST_ADMIN_URL = ciAdminUrl.replace(ciRole, 'different_test_admin'); }],
    ['nonloopback admin transport', env => { env.POSTGRES_TEST_ADMIN_URL = ciAdminUrl.replace('127.0.0.1', serverAddress); }],
    ['incorrect admin port', env => { env.POSTGRES_TEST_ADMIN_URL = ciAdminUrl.replace('5432', '52153'); }],
    ['incorrect admin database', env => { env.POSTGRES_TEST_ADMIN_URL = ciAdminUrl.replace('/postgres', '/elsewhere'); }],
    ['extra URL settings', env => { env.POSTGRES_TEST_ADMIN_URL += '?application_name=unexpected'; }],
    ['URL fragment', env => { env.POSTGRES_TEST_ADMIN_URL += '#unexpected'; }],
  ];
  for (const [condition, mutate] of invalid) {
    const env = ciEnv();
    mutate(env);
    const fake = fakePostgres();
    await assert.rejects(createPostgresFixture(env, fake.PgClient), condition);
    assert.deepEqual(fake.calls, [], condition);
  }
});

test('A1 fixture guard rejects a different CI server address even on the same private subnet', async () => {
  const fake = fakePostgres({ ...ciLiveIdentity, host: '172.19.0.4' });
  await assert.rejects(createPostgresFixture(ciEnv(), fake.PgClient));
  assert.deepEqual(fake.calls, ['construct', 'connect', 'identity', 'end']);
});

test('A1 fixture guard rejects a mismatched live PostgreSQL system identifier before create or drop', async () => {
  const fake = fakePostgres(ciLiveIdentity, '7633710412566376438');
  await assert.rejects(createPostgresFixture(ciEnv(), fake.PgClient));
  assert.deepEqual(fake.calls, ['construct', 'connect', 'identity', 'system identity', 'end']);
});

test('A1 fixture guard rejects independently mismatched live database, role, port, version and isolation', async () => {
  for (const drift of [
    { database: 'elsewhere' }, { username: 'different_test_admin' }, { port: 52153 },
    { version: '170009' }, { isolation: 'serializable' },
  ]) {
    const fake = fakePostgres({ ...ciLiveIdentity, ...drift });
    await assert.rejects(createPostgresFixture(ciEnv(), fake.PgClient));
    assert.deepEqual(fake.calls, ['construct', 'connect', 'identity', 'end']);
  }
});

test('A1 fixture guard retains verified local loopback and data-directory identity without a CI query', async () => {
  await withLocalDirectory(async directory => {
    const env = { POSTGRES_TEST_ADMIN_URL: localAdminUrl, A1_TEST_PG_DATA_DIR: directory };
    const fake = fakePostgres({ ...ciLiveIdentity, username: localRole, port: 52153, host: '127.0.0.1', directory });
    const fixture = await createPostgresFixture(env, fake.PgClient);
    try {
      assert.deepEqual(fake.calls, ['construct', 'connect', 'identity', 'create']);
      assert.equal(new URL(fixture.url).pathname, `/${fake.created[0]}`);
    } finally {
      await fixture.cleanup();
    }
    assert.deepEqual(fake.dropped, fake.created);
    assert.deepEqual(fake.calls.slice(-3), ['confirm no sessions', 'drop', 'end']);
  });
});

test('A1 fixture guard rejects a foreign local realpath or nonloopback server address', async () => {
  await withLocalDirectory(async (directory, other) => {
    const env = { POSTGRES_TEST_ADMIN_URL: localAdminUrl, A1_TEST_PG_DATA_DIR: directory };
    const identity = { ...ciLiveIdentity, username: localRole, port: 52153, host: '127.0.0.1', directory };
    for (const drift of [{ directory: other }, { host: serverAddress }]) {
      const fake = fakePostgres({ ...identity, ...drift });
      await assert.rejects(createPostgresFixture(env, fake.PgClient));
      assert.deepEqual(fake.calls, ['construct', 'connect', 'identity', 'end']);
    }
  });
});

test('A1 fixture guard rejects mixed local and CI authority before constructing any connection', async () => {
  await withLocalDirectory(async directory => {
    const env = { ...ciEnv(), POSTGRES_TEST_ADMIN_URL: localAdminUrl, A1_TEST_PG_DATA_DIR: directory };
    const fake = fakePostgres();
    await assert.rejects(createPostgresFixture(env, fake.PgClient));
    assert.deepEqual(fake.calls, []);
  });
});
