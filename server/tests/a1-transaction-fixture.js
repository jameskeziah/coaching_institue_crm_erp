const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  createPostgresFixture: createFixture, recordCiIdentity, validateCiService, parseCiSystemIdentifier,
} = require('./postgres-fixture');

function createPostgresFixture(env, PgClient) {
  return createFixture('a1', env, PgClient);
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
