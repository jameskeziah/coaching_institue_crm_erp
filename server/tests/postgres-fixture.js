const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const { isIPv4 } = require('node:net');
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
    && (url.port || CI_POSTGRES_PORT) === CI_POSTGRES_PORT, 'PostgreSQL fixtures require the dedicated CI PostgreSQL service.');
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

const databasePrefixes = new Map([
  ['a1', 'institute_a1_test_'],
  ['migration', 'institute_migration_test_'],
  ['academic', 'institute_academic_test_'],
  ['payment', 'institute_payment_test_'],
  ['receipt', 'institute_receipt_test_'],
]);
const drainTimeoutMs = 10000;

function readAdminUrl(env) {
  let url;
  try {
    url = new URL(env.POSTGRES_TEST_ADMIN_URL || '');
  } catch {
    throw new Error('POSTGRES_TEST_ADMIN_URL must specify a disposable loopback PostgreSQL target.');
  }
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol)
    && url.hostname === '127.0.0.1' && url.pathname === '/postgres'
    && !url.search && !url.hash, 'PostgreSQL fixtures require a disposable loopback PostgreSQL target.');
  return url;
}

function requireFixtureUrl(value, suite, env = process.env) {
  let target;
  try {
    target = new URL(value);
  } catch {
    throw new Error('Missing or invalid PostgreSQL fixture URL.');
  }
  const prefix = databasePrefixes.get(suite);
  assert.ok(prefix && target.pathname.startsWith('/' + prefix)
    && /^[a-f0-9]{16}$/.test(target.pathname.slice(prefix.length + 1)),
  'Expected a generated database name for this PostgreSQL fixture suite.');
  const targetServer = new URL(target);
  targetServer.pathname = '/postgres';
  assert.ok(targetServer.href === readAdminUrl(env).href,
    'PostgreSQL fixture URL does not match its administrator target.');
  return target;
}

async function cleanupDatabase(admin, name) {
  const deadline = performance.now() + drainTimeoutMs;
  for (;;) {
    const timeLeft = Math.ceil(deadline - performance.now());
    assert.ok(timeLeft > 0, 'Fixture connections did not close.');
    const { rowCount } = await admin.query({
      text: 'SELECT 1 FROM pg_stat_activity WHERE datname = $1',
      values: [name],
      query_timeout: timeLeft,
    });
    if (rowCount === 0) break;
    await delay(Math.min(timeLeft, 25));
  }
  // PostgreSQL rejects a concurrent reconnection. Never force-disconnect sessions
  // or retry an uncertain DROP DATABASE.
  await admin.query(`DROP DATABASE "${name}"`);
}

async function finishWithCleanup(work, cleanup) {
  let value;
  try {
    value = await work();
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'PostgreSQL fixture work and cleanup both failed.');
    }
    throw error;
  }
  await cleanup();
  return value;
}

async function createPostgresFixture(suite, env = process.env, PgClient = Client) {
  const prefix = databasePrefixes.get(suite);
  assert.ok(prefix, 'Unknown PostgreSQL fixture suite.');
  const url = readAdminUrl(env);
  const dedicatedLocalRoot = env.A1_TEST_PG_DATA_DIR;
  assert.ok(!dedicatedLocalRoot || (env.GITHUB_ACTIONS !== 'true'
    && !env.A1_PG_SERVICE_ID && !env.A1_PG_SERVICE_NETWORK && !env.A1_PG_SERVICE_PORT
    && !env.A1_TEST_PG_CI_IDENTITY), 'Local and CI PostgreSQL fixture identities must be separate.');
  const expected = dedicatedLocalRoot ? await fs.realpath(dedicatedLocalRoot) : null;
  if (expected) {
    assert.equal(path.basename(expected), 'pgdata');
    const cluster = /^institute-a1-disposable-([a-f0-9]{16})$/.exec(path.basename(path.dirname(expected)));
    assert.ok(cluster && url.username === `institute_a1_${cluster[1]}`,
      'Local PostgreSQL fixture role and directory must identify the same disposable cluster.');
  }
  const ci = expected ? null : readCiIdentity(env, url);

  const admin = new PgClient({
    connectionString: url.toString(),
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
    query_timeout: 12000,
  });
  const name = prefix + randomBytes(8).toString('hex');
  try {
    await admin.connect();
    const { rows: [identity] } = await admin.query(`SELECT current_database() AS database,
      current_user AS username, inet_server_port() AS port, host(inet_server_addr()) AS host,
      current_setting('server_version_num') AS version,
      current_setting('default_transaction_isolation') AS isolation,
      current_setting('data_directory') AS directory`);
    assert.equal(identity?.database, 'postgres');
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
    // A failed or uncertain CREATE never grants permission to drop the name.
    try {
      await admin.end();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'PostgreSQL fixture setup and connection cleanup both failed.');
    }
    throw error;
  }

  url.pathname = `/${name}`;
  let cleanupPromise;
  return {
    name,
    url: url.toString(),
    cleanup() {
      cleanupPromise ??= finishWithCleanup(() => cleanupDatabase(admin, name), () => admin.end());
      return cleanupPromise;
    },
  };
}

async function withPostgresFixture(suite, exercise, env, PgClient) {
  const fixture = await createPostgresFixture(suite, env, PgClient);
  return finishWithCleanup(() => exercise(fixture), fixture.cleanup);
}

module.exports = {
  createPostgresFixture,
  withPostgresFixture,
  requireFixtureUrl,
  recordCiIdentity,
  validateCiService,
  parseCiSystemIdentifier,
};
