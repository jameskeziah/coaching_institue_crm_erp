const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { Client } = require('pg');

async function createPostgresFixture() {
  const url = new URL(process.env.POSTGRES_TEST_ADMIN_URL || 'about:blank');
  const dedicatedLocalRoot = process.env.A1_TEST_PG_DATA_DIR;
  const dedicatedCi = process.env.GITHUB_ACTIONS === 'true'
    && url.username === 'institute_migration_test' && (url.port || '5432') === '5432';
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol)
    && url.hostname === '127.0.0.1' && url.pathname === '/postgres'
    && !url.search && !url.hash, 'A1 requires a disposable loopback PostgreSQL target.');
  assert.ok(dedicatedLocalRoot || dedicatedCi, 'A1 requires a verified local data directory or the dedicated CI service.');
  const expected = dedicatedLocalRoot ? await fs.realpath(dedicatedLocalRoot) : null;
  if (expected) {
    assert.equal(path.basename(expected), 'pgdata');
    assert.match(path.basename(path.dirname(expected)), /^institute-a1-disposable-[a-f0-9]{16}$/);
    assert.match(url.username, /^institute_a1_[a-f0-9]{16}$/);
  }

  const admin = new Client({ connectionString: url.toString(), connectionTimeoutMillis: 5000 });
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
    assert.equal(identity.host, '127.0.0.1');
    assert.equal(identity.port, Number(url.port || 5432));
    assert.match(identity.version, /^18\d{4}$/);
    assert.equal(identity.isolation, 'read committed');
    if (expected) assert.equal(await fs.realpath(identity.directory), expected);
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

module.exports = { withA1Fixture };
