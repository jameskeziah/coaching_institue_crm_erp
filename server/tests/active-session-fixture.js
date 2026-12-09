const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const express = require('express');
const { withA1Fixture } = require('./a1-transaction-fixture');

async function startActiveSessionFixture(engine, { mount } = {}) {
  const ready = Promise.withResolvers();
  const released = Promise.withResolvers();
  const running = withA1Fixture(engine, async ({ raw }) => {
    await raw.migrate();
    const { hashPassword } = require('../services/password.service');
    const { generateId, generateRawToken, hashToken, getFutureDate } = require('../services/token.service');
    const app = express();
    app.use(express.json());
    app.use('/api/auth', require('../routes/auth.routes'));
    app.use('/api/users', require('../routes/users.routes'));
    app.use('/api/platform-auth', require('../routes/platform-auth.routes'));
    app.use('/api/super-admin', require('../routes/super-admin.routes'));
    if (mount) mount(app);
    app.use(require('../routes/legacy.routes'));
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');

      async function request(path, { method, token, body, headers = {} } = {}) {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
          method: method || (body ? 'POST' : 'GET'),
          headers: { ...(body && { 'Content-Type': 'application/json' }),
            ...(token && { Authorization: `Bearer ${token}` }), ...headers },
          body: body && JSON.stringify(body),
          signal: AbortSignal.timeout(10_000),
        });
        return { status: response.status, body: await response.json() };
      }

      async function tenant(slug) {
        const result = await raw.run(
          "INSERT INTO tenants (name, slug, status, subscriptionPlan, subscriptionStatus) VALUES (?, ?, 'active', 'local', 'active')",
          [slug, slug]
        );
        await raw.run(
          `INSERT INTO tenant_subscriptions (id, tenant_id, plan, status, monthly_amount, currency)
           VALUES (?, ?, 'local', 'active', 0, 'INR')`,
          [generateId('sub'), result.lastID]
        );
        return result.lastID;
      }

      async function user(tenantId, { role = 'owner', verified = true, password = `A3a!${randomBytes(20).toString('hex')}` } = {}) {
        const email = `a3a-${randomBytes(8).toString('hex')}@example.test`;
        const passwordHash = await hashPassword(password);
        const result = await raw.run(
          `INSERT INTO users
            (username, name, email, password, password_hash, role, tenant_id, is_active, email_verified_at)
           VALUES (?, 'A3a synthetic staff', ?, ?, ?, ?, ?, 1, ?)`,
          [email, email, passwordHash, passwordHash, role, tenantId, verified ? new Date().toISOString() : null]
        );
        return { id: result.lastID, tenantId, role, email, password };
      }

      async function login(user, password = user.password) {
        const result = await request('/auth/login', { body: { email: user.email, password } });
        assert.equal(result.status, 200, 'synthetic tenant login should succeed');
        assert.ok(result.body.token && result.body.refreshToken, 'login response should contain both credentials');
        return result.body;
      }

      async function resetToken(user) {
        const id = generateId('prt');
        const token = generateRawToken();
        await raw.run(
          'INSERT INTO password_reset_tokens (id, user_id, tenant_id, token_hash, expires_at) VALUES (?, ?, ?, ?, ?)',
          [id, user.id, user.tenantId, hashToken(token), getFutureDate({ minutes: 20 })]
        );
        return { id, token };
      }

      ready.resolve({ raw, request, tenant, user, login, resetToken });
      await released.promise;
    } finally {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
  running.catch(ready.reject);
  return {
    ...await ready.promise,
    async close() {
      released.resolve();
      await running;
    },
  };
}

module.exports = { startActiveSessionFixture };
