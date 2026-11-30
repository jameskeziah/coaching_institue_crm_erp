const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const { isIPv4 } = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { Client } = require('pg');

const CI_POSTGRES_PORT = '5432';
const CONTAINER_ID = /^[a-f0-9]{64}$/;
const SYSTEM_IDENTIFIER = /^[1-9]\d{0,19}$/;

function isContainerAddress(address) {
  return typeof address === 'string' && isIPv4(address)
    && address !== '0.0.0.0' && !address.startsWith('127.');
}

function validateCiService(container, { id, network, port }) {
  assert.match(id || '', CONTAINER_ID, 'Missing or invalid CI PostgreSQL service container ID.');
  assert.equal(container.Id, id, 'Docker did not identify the configured CI PostgreSQL service.');
  assert.ok(container.State?.Running && container.State.Health?.Status === 'healthy',
    'The CI PostgreSQL service must be running and healthy.');
  assert.equal(port, CI_POSTGRES_PORT, 'Unexpected CI PostgreSQL published port.');

  const networks = Object.entries(container.NetworkSettings?.Networks || {});
  assert.equal(networks.length, 1, 'Expected exactly one CI PostgreSQL service network.');
  const [[name, attachment]] = networks;
  assert.ok(network && (name === network || attachment?.NetworkID === network),
    'Docker network does not match the CI job service network.');
  assert.ok(isContainerAddress(attachment?.IPAddress), 'Missing CI PostgreSQL service IPv4 address.');

  const bindings = container.NetworkSettings?.Ports?.['5432/tcp'];
  assert.ok(Array.isArray(bindings) && bindings.every(binding => binding.HostPort === port),
    'Docker port mapping does not match the CI service port.');
  const ipv4 = bindings.filter(binding => ['0.0.0.0', '127.0.0.1'].includes(binding.HostIp));
  const ipv6 = bindings.filter(binding => binding.HostIp === '::');
  assert.ok(ipv4.length === 1 && ipv6.length <= 1 && ipv4.length + ipv6.length === bindings.length,
    'Expected one runner IPv4 binding and at most one wildcard IPv6 binding for CI PostgreSQL.');
  return attachment.IPAddress;
}

function parseCiSystemIdentifier(output) {
  const matches = [...output.matchAll(/^Database system identifier:[ \t]+([1-9]\d{0,19})[ \t]*\r?$/gm)];
  assert.equal(matches.length, 1, 'Expected one PostgreSQL system identifier from the CI service.');
  return matches[0][1];
}

function docker(args) {
  try {
    return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 });
  } catch {
    throw new Error('Unable to read PostgreSQL identity from the configured CI service container.');
  }
}

async function recordCiIdentity(env) {
  const { A1_PG_SERVICE_ID: id, A1_PG_SERVICE_NETWORK: network, A1_PG_SERVICE_PORT: port } = env;
  assert.ok(env.GITHUB_ACTIONS === 'true' && env.GITHUB_ENV, 'CI PostgreSQL identity requires the GitHub Actions job environment.');
  assert.match(id || '', CONTAINER_ID, 'Missing or invalid CI PostgreSQL service container ID.');
  assert.ok(network && port === CI_POSTGRES_PORT, 'Missing or invalid CI PostgreSQL service network or published port.');
  const format = '{"Id":{{json .Id}},"State":{"Running":{{json .State.Running}},'
    + '"Health":{"Status":{{json .State.Health.Status}}}},"NetworkSettings":'
    + '{"Networks":{{json .NetworkSettings.Networks}},"Ports":{{json .NetworkSettings.Ports}}}}';
  const container = JSON.parse(docker(['container', 'inspect', '--format', format, id]));
  const serverAddress = validateCiService(container, { id, network, port });
  // Read the system identifier from the service filesystem, independently of the runner's TCP connection.
  const systemIdentifier = parseCiSystemIdentifier(docker(['exec', '--user', 'postgres', '--env', 'LC_ALL=C', id, 'pg_controldata']));
  const identity = JSON.stringify({ containerId: id, serverAddress, systemIdentifier, port: Number(port) });
  await fs.appendFile(env.GITHUB_ENV, `A1_TEST_PG_CI_IDENTITY=${identity}\n`);
}

function readCiIdentity(env, url) {
  assert.ok(env.GITHUB_ACTIONS === 'true' && url.username === 'institute_migration_test'
    && (url.port || CI_POSTGRES_PORT) === CI_POSTGRES_PORT, 'A1 requires the dedicated CI PostgreSQL service.');
  assert.match(env.A1_PG_SERVICE_ID || '', CONTAINER_ID, 'Missing or invalid CI PostgreSQL service container ID.');
  let identity;
  try {
    identity = JSON.parse(env.A1_TEST_PG_CI_IDENTITY || '');
  } catch {
    throw new Error('Missing or invalid CI PostgreSQL identity evidence.');
  }
  assert.ok(identity?.containerId === env.A1_PG_SERVICE_ID
    && isContainerAddress(identity.serverAddress)
    && typeof identity.systemIdentifier === 'string' && SYSTEM_IDENTIFIER.test(identity.systemIdentifier)
    && identity.port === Number(CI_POSTGRES_PORT), 'Missing or invalid CI PostgreSQL identity evidence.');
  return identity;
}

async function createPostgresFixture(env = process.env, PgClient = Client) {
  const url = new URL(env.POSTGRES_TEST_ADMIN_URL || 'about:blank');
  const dedicatedLocalRoot = env.A1_TEST_PG_DATA_DIR;
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol)
    && url.hostname === '127.0.0.1' && url.pathname === '/postgres'
    && !url.search && !url.hash, 'A1 requires a disposable loopback PostgreSQL target.');
  assert.ok(!dedicatedLocalRoot || (env.GITHUB_ACTIONS !== 'true'
    && !env.A1_PG_SERVICE_ID && !env.A1_TEST_PG_CI_IDENTITY), 'A1 local and CI PostgreSQL identities must be separate.');
  const expected = dedicatedLocalRoot ? await fs.realpath(dedicatedLocalRoot) : null;
  if (expected) {
    assert.equal(path.basename(expected), 'pgdata');
    assert.match(path.basename(path.dirname(expected)), /^institute-a1-disposable-[a-f0-9]{16}$/);
    assert.match(url.username, /^institute_a1_[a-f0-9]{16}$/);
  }
  const ci = expected ? null : readCiIdentity(env, url);

  const admin = new PgClient({ connectionString: url.toString(), connectionTimeoutMillis: 5000 });
  const name = `institute_a1_test_${randomBytes(8).toString('hex')}`;
  try {
    await admin.connect();
    const { rows: [identity] } = await admin.query(`SELECT current_database() AS database,
      current_user AS username, inet_server_port() AS port, host(inet_server_addr()) AS host,
      current_setting('server_version_num') AS version,
      current_setting('default_transaction_isolation') AS isolation,
      current_setting('data_directory') AS directory`);
    assert.equal(identity.database, 'postgres');
    assert.equal(identity.username, url.username);
    assert.equal(identity.host, ci?.serverAddress ?? '127.0.0.1', 'Unexpected PostgreSQL server address.');
    assert.equal(identity.port, ci?.port ?? Number(url.port || 5432));
    assert.match(identity.version, /^18\d{4}$/);
    assert.equal(identity.isolation, 'read committed');
    if (expected) assert.equal(await fs.realpath(identity.directory), expected);
    if (ci) {
      const { rows: [control] } = await admin.query('SELECT system_identifier::text AS "systemIdentifier" FROM pg_catalog.pg_control_system()');
      assert.equal(control?.systemIdentifier, ci.systemIdentifier, 'Unexpected CI PostgreSQL cluster system identifier.');
    }
    await admin.query(`CREATE DATABASE "${name}"`);
  } catch (error) {
    await admin.end();
    throw error;
  }

  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    async cleanup() {
      try {
        assert.match(name, /^institute_a1_test_[a-f0-9]{16}$/);
        const deadline = Date.now() + 5000;
        for (;;) {
          const { rowCount } = await admin.query('SELECT 1 FROM pg_stat_activity WHERE datname = $1', [name]);
          if (rowCount === 0) break;
          assert.ok(Date.now() < deadline, 'Fixture connections did not close.');
          await delay(25);
        }
        await admin.query(`DROP DATABASE "${name}"`);
      } finally {
        await admin.end();
      }
    },
  };
}

async function createSqliteFixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'institute-a1-sqlite-'));
  const file = path.join(directory, 'fixture.sqlite');
  return {
    url: file,
    async cleanup() {
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        try { await fs.unlink(file + suffix); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      await fs.rmdir(directory);
    },
  };
}

async function withA1Fixture(engine, callback) {
  assert.ok(engine === 'postgres' || engine === 'sqlite');
  const fixture = engine === 'postgres' ? await createPostgresFixture() : await createSqliteFixture();
  const dotenv = require('dotenv');
  const loadEnvFile = dotenv.config;
  const settings = {
    NODE_ENV: 'test', DATABASE_URL: fixture.url, DATABASE_SSL: 'false',
    JWT_SECRET: randomBytes(32).toString('hex'), PORT: '4000',
    APP_URL: 'http://localhost:5173', API_URL: 'http://localhost:4000/api',
    CORS_ORIGINS: 'http://localhost:5173', EMAIL_OUTBOX_WORKER_ENABLED: 'false',
    ALLOW_REGISTRATION: 'false', ADMIN_USERNAME: 'a1-fixture-admin',
    ADMIN_PASSWORD: randomBytes(20).toString('hex'), TENANT_BOOTSTRAP_SECRET: randomBytes(32).toString('hex'),
    SMTP_HOST: '', SMTP_USER: '', SMTP_PASS: '', RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '',
    WHATSAPP_ACCESS_TOKEN: '',
  };
  const saved = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  const modules = ['../config/env', '../db', '../services/db.service'].map(id => require.resolve(id));
  let raw;
  try {
    dotenv.config = () => ({ parsed: {} });
    Object.assign(process.env, settings);
    for (const id of modules) delete require.cache[id];
    raw = require('../db');
    const service = require('../services/db.service');
    return await callback({ raw, service, fixtureUrl: fixture.url });
  } finally {
    try {
      if (raw) await raw.close();
    } finally {
      for (const id of modules) delete require.cache[id];
      dotenv.config = loadEnvFile;
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fixture.cleanup();
    }
  }
}

if (require.main === module) {
  recordCiIdentity(process.env).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { withA1Fixture, createPostgresFixture, validateCiService, parseCiSystemIdentifier };
