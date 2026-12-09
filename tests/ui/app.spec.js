import { expect, test } from '@playwright/test';
import { randomInt, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import {
  assertSyntheticBrowserVerification,
  assertSyntheticVerificationConsumed,
  readSyntheticVerificationToken,
  verifySyntheticRoleUser,
} from '../../scripts/verification-role-fixture.mjs';

const apiBase = (process.env.API_URL || 'http://localhost:4000/api').replace(/\/+$/, '');
const adminUsername = process.env.ADMIN_USERNAME;
const adminPassword = process.env.ADMIN_PASSWORD;

if (!adminUsername || !adminPassword) {
  throw new Error('UI tests require ADMIN_USERNAME and ADMIN_PASSWORD.');
}

async function loginThroughUi(page, username = adminUsername, password = adminPassword) {
  await page.goto('/dashboard');
  await page.getByPlaceholder('Username').fill(username);
  await page.getByPlaceholder('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText(`Signed in: ${username}`)).toBeVisible();

  const retry = page.getByRole('button', { name: 'Retry' });
  if (await retry.isVisible().catch(() => false)) {
    await retry.click();
  }

  await expect(page.getByRole('heading', { name: /Today's Institute Dashboard/i })).toBeVisible();
}

async function createRoleUser(request, role) {
  const suffix = `${Date.now()}-${Math.round(Math.random() * 100000)}`;
  const username = `ui-${role}-${suffix}`;
  const email = `${username}@example.test`;
  const password = `UiRole${suffix}!`;

  const login = await request.post(`${apiBase}/auth/login`, {
    data: { username: adminUsername, password: adminPassword },
  });
  expect(login.ok()).toBeTruthy();
  const { token } = await login.json();

  const created = await request.post(`${apiBase}/users`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { username, email, password, role },
  });
  expect(created.ok()).toBeTruthy();
  const user = await created.json();
  await verifySyntheticRoleUser({ id: user.id, email, role, tenantId: user.tenant_id });

  return { username, password };
}

test('admin can login, view dashboard, toggle theme, and logout', async ({ page, request }) => {
  await loginThroughUi(page);

  await page.getByRole('link', { name: 'Students', exact: true }).click();
  await page.getByRole('link', { name: 'Import CSV' }).click();
  await expect(page.getByRole('heading', { name: 'Student & Guardian Import Center' })).toBeVisible();
  await expect(page.getByText('No records are written until a validated batch is explicitly committed.')).toBeVisible();
  await expect(page.getByRole('option', { name: 'Guardians' })).toHaveCount(1);
  await expect(page.getByRole('option', { name: 'Fee opening balances' })).toHaveCount(1);

  await page.getByRole('button', { name: 'Toggle theme' }).click();
  await page.getByRole('menuitem', { name: /Dark/ }).click();
  await expect(page.locator('html')).toHaveClass(/dark/);

  await page.getByRole('button', { name: 'Toggle theme' }).click();
  await page.getByRole('menuitem', { name: /Light/ }).click();
  await expect(page.locator('html')).toHaveClass(/light/);

  const accessToken = await page.evaluate(() => localStorage.getItem('tps_token'));
  const confirmedLogout = page.waitForResponse(response =>
    response.url() === `${apiBase}/auth/logout` && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Sign out' }).click();
  expect((await confirmedLogout).ok()).toBeTruthy();
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  const stale = await request.get(`${apiBase}/tenant/current`, { headers: { Authorization: `Bearer ${accessToken}` } });
  expect(stale.status()).toBe(401);
});

test('teacher role only sees teacher-allowed modules in the sidebar', async ({ page, request }) => {
  const teacher = await createRoleUser(request, 'teacher');
  await loginThroughUi(page, teacher.username, teacher.password);

  await expect(page.getByRole('link', { name: 'Dashboard' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Attendance', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Academic' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Tests' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'TeacherScore', exact: true })).toBeVisible();

  await expect(page.getByRole('link', { name: 'Fees' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Expenses' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Reports' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Admissions' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Ontology' })).toHaveCount(0);
});

test('email verification link submits its token and shows success', async ({ page }) => {
  let submittedBody;
  await page.route('**/api/auth/verify-email', async (route) => {
    submittedBody = route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ message: 'Email verified successfully' }),
    });
  });

  await page.goto('/verify-email?token=ui-verification-token');

  await expect(page.getByRole('heading', { name: 'Verify your email' })).toBeVisible();
  await expect(page.getByText('Email verified successfully')).toBeVisible();
  expect(submittedBody).toEqual({ token: 'ui-verification-token' });
  await expect(page.getByRole('link', { name: 'Continue to sign in' })).toBeVisible();
});

const authTest = test.extend({
  trace: 'off',
  screenshot: 'off',
  video: 'off',
  syntheticAuth: [async ({}, use) => {
    if (['DEBUG', 'NODE_DEBUG', 'NODE_DEBUG_NATIVE', 'PWDEBUG'].some(key => process.env[key])) {
      throw new Error('Disable debug logging for the synthetic authentication cases.');
    }
    // Suppress Playwright's error-context snapshots for the credential-bearing
    // cases even when the runner captures snapshots separately from traces.
    const previous = process.env.PLAYWRIGHT_NO_COPY_PROMPT;
    process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1';
    try {
      await assertSyntheticBrowserVerification();
      await use();
    } finally {
      if (previous === undefined) delete process.env.PLAYWRIGHT_NO_COPY_PROMPT;
      else process.env.PLAYWRIGHT_NO_COPY_PROMPT = previous;
    }
  }, { scope: 'worker', auto: true }],
});

const waitMs = 8_000;
const loginPath = '/auth/login';
const logoutPath = '/auth/logout';
const refreshPath = '/auth/refresh';
const tenantPath = '/tenant/current';
const verifyPath = '/auth/verify-email';
const retryMessage = 'Could not sign out. Please try again.';
const logoutMessage = 'Logged out successfully';
const syntheticAdmin = { username: adminUsername, password: adminPassword };

async function safeCall(callback, message) {
  try {
    return await callback();
  } catch {
    throw new Error(message);
  }
}

async function directApi(path, { method = 'GET', token, body } = {}) {
  return safeCall(async () => {
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (token) headers.set('Authorization', `Bearer ${token}`);
    const response = await fetch(apiBase + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(waitMs),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, 'A request to the isolated verification API failed.');
}

function apiResponseAfter(page, path, method, action) {
  const observed = page.waitForResponse(response =>
    response.url() === apiBase + path && response.request().method() === method, { timeout: waitMs });
  observed.catch(() => {});
  return safeCall(async () => {
    await action();
    const response = await observed;
    return { status: response.status(), body: await response.json().catch(() => null) };
  }, `The browser did not complete ${method} ${path}.`);
}

function signInButton(page) {
  return page.getByRole('button', { name: 'Sign in', exact: true });
}

function signOutButton(page) {
  return page.getByRole('button', { name: 'Sign out', exact: true });
}

function authStorage(page) {
  return safeCall(() => page.evaluate(() => ({
    token: localStorage.getItem('tps_token'),
    user: localStorage.getItem('tps_user'),
  })), 'Could not inspect the synthetic authentication storage.');
}

async function expectSignedIn(page, credentials) {
  await expect(signOutButton(page)).toBeEnabled();
  const stored = await authStorage(page);
  expect(stored.token === credentials.accessToken, 'the current access credential is retained').toBe(true);
  const user = await safeCall(() => stored.user && JSON.parse(stored.user),
    'Could not parse the synthetic stored user.');
  expect(user?.id === credentials.user.id && user?.username === credentials.user.username &&
    user?.role === credentials.user.role, 'the expected synthetic user is retained').toBe(true);
}

async function expectSignedOut(page) {
  await expect(signInButton(page)).toBeVisible();
  const stored = await authStorage(page);
  expect(stored.token === null && stored.user === null, 'tenant credentials are cleared').toBe(true);
}

async function expectNoRefreshStorage(page, refreshToken) {
  const hasRefresh = await safeCall(() => page.evaluate(value =>
    [localStorage, sessionStorage].some(storage =>
      Object.entries(storage).some(([key, entry]) => /refresh/i.test(key) || entry.includes(value))),
  refreshToken), 'Could not inspect browser refresh-token storage.');
  expect(hasRefresh, 'a refresh credential must stay out of browser storage').toBe(false);
}

async function browserLogin(page, account = syntheticAdmin, openDashboard = true) {
  if (openDashboard) await page.goto('/dashboard');
  await expect(signInButton(page)).toBeEnabled();
  // Set the real React inputs without putting the credential values in
  // Playwright locator call descriptions or assertion diagnostics.
  await safeCall(() => page.evaluate(({ username, password }) => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    for (const [label, value] of [['Username', username], ['Password', password]]) {
      const input = document.querySelector(`input[placeholder="${label}"]`);
      if (!input) throw new Error('Sign-in field is missing.');
      setValue.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }, { username: account.username, password: account.password }), 'Could not populate the synthetic sign-in fields.');
  const result = await apiResponseAfter(page, loginPath, 'POST', () => signInButton(page).click());
  expect(result.status).toBe(200);
  const credentials = result.body;
  expect(typeof credentials?.accessToken === 'string' && credentials.token === credentials.accessToken &&
    typeof credentials?.refreshToken === 'string' && credentials?.user?.username === account.username,
  'the actual login response contains the expected synthetic user and credentials').toBe(true);
  await expectSignedIn(page, credentials);
  return credentials;
}

async function createSyntheticStaff(role, verified = true) {
  const username = verified
    ? `ui-${role}-${Date.now()}-${randomInt(1_000_000_000)}`
    : `ui-verification-${randomUUID()}`;
  const email = `${username}@example.test`;
  const password = `A3b!${randomUUID()}`;
  const admin = await directApi(loginPath, { method: 'POST', body: syntheticAdmin });
  expect(admin.status).toBe(200);
  expect(typeof admin.body?.accessToken === 'string').toBe(true);
  const created = await directApi('/users', {
    method: 'POST', token: admin.body.accessToken, body: { username, email, password, role },
  });
  expect(created.status).toBe(200);
  expect(created.body?.email === email && created.body?.username === username && created.body?.role === role &&
    created.body?.emailVerifiedAt === null && Number.isSafeInteger(created.body?.id) &&
    Number.isSafeInteger(created.body?.tenantId), 'the mounted API creates the intended unverified staff account').toBe(true);
  const account = { id: created.body.id, tenantId: created.body.tenantId, role, email, username, password };
  if (verified) await verifySyntheticRoleUser(account);
  return account;
}

function browserLogout(page) {
  return apiResponseAfter(page, logoutPath, 'POST', () => signOutButton(page).click());
}

async function expectLogoutSuccess(page, token) {
  const result = await browserLogout(page);
  expect(result.status).toBe(200);
  expect(result.body?.message === logoutMessage, 'the server acknowledged logout').toBe(true);
  await expectSignedOut(page);
  const denied = await directApi(tenantPath, { token });
  expect(denied.status).toBe(401);
  expect(denied.body?.code).toBe('SESSION_EXPIRED');
}

async function expectLogoutFailure(page, credentials) {
  await expect(page.getByText(retryMessage, { exact: true })).toBeVisible();
  await expectSignedIn(page, credentials);
  await expect(signInButton(page)).toHaveCount(0);
}

async function injectLogoutFailure(page, credentials, respond) {
  const url = apiBase + logoutPath;
  const observed = Promise.withResolvers();
  const handler = async route => {
    try {
      if (route.request().method() !== 'POST') throw new Error('Unexpected logout method.');
      await respond(route);
      observed.resolve();
    } catch {
      await route.abort('failed').catch(() => {});
      observed.reject(new Error('The browser transport fault could not be applied.'));
    }
  };
  observed.promise.catch(() => {});
  await page.route(url, handler, { times: 1 });
  try {
    await signOutButton(page).click();
    await Promise.race([
      observed.promise,
      delay(waitMs, null, { ref: false }).then(() => { throw new Error('The browser did not send its logout request.'); }),
    ]);
    await expectLogoutFailure(page, credentials);
  } finally {
    await page.unroute(url, handler);
  }
}

function refreshWith(refreshToken) {
  return directApi(refreshPath, { method: 'POST', body: { refreshToken } });
}

function browserTenantRequest(page) {
  return safeCall(() => page.evaluate(async () => {
    const { fetchCurrentTenant } = await import('/src/api.js');
    try {
      await fetchCurrentTenant();
      return { accepted: true };
    } catch (error) {
      return { accepted: false, code: error?.code ?? null };
    }
  }), 'Could not complete the browser tenant request.');
}

async function revokeThroughApi(token) {
  const revoked = await directApi(logoutPath, { method: 'POST', token });
  expect(revoked.status).toBe(200);
  expect(revoked.body?.message === logoutMessage, 'the server acknowledged logout').toBe(true);
}

async function expectBrowserCredentialRejection(page, code) {
  const result = await apiResponseAfter(page, tenantPath, 'GET', () => browserTenantRequest(page));
  expect(result.status).toBe(401);
  expect(result.body?.code).toBe(code);
  await expectSignedOut(page);
}

authTest('staff login reload and logout revoke access and refresh credentials', async ({ page }) => {
  let browserRefreshes = 0;
  page.on('request', request => {
    if (request.url() === apiBase + refreshPath) browserRefreshes += 1;
  });
  const staff = await createSyntheticStaff('teacher');
  const credentials = await browserLogin(page, staff);
  expect((await browserTenantRequest(page)).accepted).toBe(true);
  await expectNoRefreshStorage(page, credentials.refreshToken);

  await page.reload();
  await expectSignedIn(page, credentials);
  expect((await browserTenantRequest(page)).accepted).toBe(true);
  const renewed = await refreshWith(credentials.refreshToken);
  expect(renewed.status).toBe(200);
  expect(typeof renewed.body?.accessToken === 'string').toBe(true);
  expect((await directApi(tenantPath, { token: renewed.body.accessToken })).status).toBe(200);
  await expectNoRefreshStorage(page, credentials.refreshToken);

  await expectLogoutSuccess(page, credentials.accessToken);
  expect((await directApi(tenantPath, { token: renewed.body.accessToken })).status).toBe(401);
  const oldRefresh = await refreshWith(credentials.refreshToken);
  expect(oldRefresh.status).toBe(401);
  expect(oldRefresh.body?.code).toBe('SESSION_EXPIRED');
  await expectNoRefreshStorage(page, credentials.refreshToken);
  expect(browserRefreshes, 'the browser does not attempt automatic renewal').toBe(0);
});

authTest('counsellor browser navigation respects existing role permissions', async ({ page }) => {
  const counsellor = await createSyntheticStaff('counsellor');
  const { accessToken } = await browserLogin(page, counsellor);
  const navigation = page.locator('aside nav');
  for (const name of ['Dashboard', 'Students', 'Admissions', 'Fees', 'Follow-ups', 'Batches', 'Parent Portal']) {
    await expect(navigation.getByRole('link', { name, exact: true })).toBeVisible();
  }
  for (const name of ['Expenses', 'Reports', 'Academic', 'Attendance', 'TeacherScore', 'Ontology']) {
    await expect(navigation.getByRole('link', { name, exact: true })).toHaveCount(0);
  }
  await page.goto('/expenses');
  await expect(page).toHaveURL(/\/dashboard$/);
  expect((await directApi('/admissions', { token: accessToken })).status).toBe(200);
  expect((await directApi('/users', { token: accessToken })).status).toBe(403);
});

authTest('logout network and server failures preserve the session and permit retry', async ({ page }) => {
  const credentials = await browserLogin(page);
  await injectLogoutFailure(page, credentials, route => route.abort('failed'));
  expect((await directApi(tenantPath, { token: credentials.accessToken })).status).toBe(200);

  await injectLogoutFailure(page, credentials, route => route.fulfill({
    status: 500, json: { code: 'LOGOUT_FAILED', message: 'Synthetic server error' },
  }));
  expect((await directApi(tenantPath, { token: credentials.accessToken })).status).toBe(200);
  await expectLogoutSuccess(page, credentials.accessToken);
});

authTest('lost logout acknowledgement recovers through an already revoked session', async ({ page }) => {
  const credentials = await browserLogin(page);
  let serverAcknowledged = false;
  await injectLogoutFailure(page, credentials, async route => {
    const response = await route.fetch({ timeout: waitMs, maxRedirects: 0 });
    const body = await response.json();
    serverAcknowledged = response.status() === 200 && body?.message === logoutMessage;
    await route.abort('failed');
  });
  expect(serverAcknowledged, 'the server revoked the session before the browser lost the reply').toBe(true);
  const revoked = await directApi(tenantPath, { token: credentials.accessToken });
  expect(revoked.status).toBe(401);
  expect(revoked.body?.code).toBe('SESSION_EXPIRED');
  expect((await refreshWith(credentials.refreshToken)).status).toBe(401);

  const retry = await browserLogout(page);
  expect(retry.status).toBe(401);
  expect(retry.body?.code).toBe('SESSION_EXPIRED');
  await expectSignedOut(page);
  await expect(page.getByText(retryMessage, { exact: true })).toHaveCount(0);
});

authTest('revoked and expired credentials recover to browser sign in', async ({ page }) => {
  const original = await browserLogin(page);
  await revokeThroughApi(original.accessToken);
  await expectBrowserCredentialRejection(page, 'SESSION_EXPIRED');

  const active = await browserLogin(page, syntheticAdmin, false);
  // This key is available only after the worker fixture validates the
  // verification-only secret. Preserve a real session binding and vary exp.
  const serverRequire = createRequire(new URL('../../server/package.json', import.meta.url));
  const jwt = serverRequire('jsonwebtoken');
  const expired = await safeCall(() => Promise.resolve(jwt.sign(
    { ...jwt.decode(active.accessToken), iat: 1, exp: 2 }, process.env.JWT_SECRET, { algorithm: 'HS256' }
  )), 'Could not create the synthetic expired access credential.');
  await safeCall(() => page.evaluate(token => localStorage.setItem('tps_token', token), expired),
    'Could not install the synthetic expired access credential.');
  await expectBrowserCredentialRejection(page, 'TOKEN_EXPIRED');
  expect((await directApi(tenantPath, { token: active.accessToken })).status).toBe(200);

  const fresh = await browserLogin(page, syntheticAdmin, false);
  expect(fresh.accessToken !== active.accessToken, 'fresh login issued a different session').toBe(true);
  expect((await browserTenantRequest(page)).accepted).toBe(true);
});

authTest('delayed old session rejection cannot invalidate a newer browser session', async ({ page }) => {
  const old = await browserLogin(page);
  await revokeThroughApi(old.accessToken);

  const observed = Promise.withResolvers();
  const release = Promise.withResolvers();
  const url = apiBase + tenantPath;
  const handler = async route => {
    try {
      const response = await route.fetch({ timeout: waitMs, maxRedirects: 0 });
      const body = await response.json();
      observed.resolve({ status: response.status(), code: body?.code });
      await release.promise;
      await route.fulfill({ response });
    } catch {
      observed.resolve(null);
      await route.abort('failed').catch(() => {});
    }
  };
  await page.route(url, handler, { times: 1 });
  const oldRequest = browserTenantRequest(page);
  oldRequest.catch(() => {});
  try {
    const held = await Promise.race([observed.promise, delay(waitMs, null, { ref: false })]);
    expect(held).toEqual({ status: 401, code: 'SESSION_EXPIRED' });

    // Stay on this document so the old request can finish after a real login.
    const signOut = await browserLogout(page);
    expect(signOut.status).toBe(401);
    expect(signOut.body?.code).toBe('SESSION_EXPIRED');
    await expectSignedOut(page);
    const fresh = await browserLogin(page, syntheticAdmin, false);
    expect(fresh.accessToken !== old.accessToken, 'the new login has a different credential').toBe(true);
    const before = await authStorage(page);
    release.resolve();
    expect(await oldRequest).toEqual({ accepted: false, code: 'SESSION_EXPIRED' });
    const after = await authStorage(page);
    expect(after.token === before.token && after.user === before.user,
      'the old response must leave both newer storage entries intact').toBe(true);
    await expectSignedIn(page, fresh);
    expect((await browserTenantRequest(page)).accepted).toBe(true);
  } finally {
    release.resolve();
    await Promise.allSettled([oldRequest]);
    await page.unroute(url, handler);
  }
});

authTest('invalid logout acknowledgements do not falsely confirm sign out', async ({ page }) => {
  const credentials = await browserLogin(page);
  for (const response of [
    { status: 200, contentType: 'application/json', body: '{invalid-json' },
    { status: 200, contentType: 'application/json', body: '' },
    { status: 200, json: { message: 'Unrelated acknowledgement' } },
    { status: 201, json: { message: logoutMessage } },
  ]) {
    await injectLogoutFailure(page, credentials, route => route.fulfill(response));
    expect((await directApi(tenantPath, { token: credentials.accessToken })).status).toBe(200);
  }
  await expectLogoutSuccess(page, credentials.accessToken);
});

authTest('real synthetic email verification rejects invalid links and verifies the intended account', async ({ page }) => {
  const staff = await createSyntheticStaff('admin', false);
  const unverified = await browserLogin(page, staff);
  expect(unverified.user?.emailVerifiedAt === null, 'the signed-in staff user starts unverified').toBe(true);
  const denied = await directApi('/users', { token: unverified.accessToken });
  expect(denied.status).toBe(403);
  expect(denied.body?.code).toBe('EMAIL_NOT_VERIFIED');

  const queued = await apiResponseAfter(page, '/auth/resend-verification', 'POST', () =>
    page.getByRole('button', { name: 'Resend verification email' }).click());
  expect(queued.status).toBe(200);
  await expect(page.getByText('Verification email queued', { exact: true })).toBeVisible();

  // StrictMode may submit the initial invalid link twice. Keep the verification
  // component mounted for the valid link so only its token effect runs again.
  const invalid = await apiResponseAfter(page, verifyPath, 'POST', () =>
    page.goto('/verify-email?token=invalid-synthetic-verification-link'));
  expect(invalid.status).toBe(400);
  await expect(page.getByText('Invalid or expired verification token', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Return to sign in' })).toBeVisible();

  const { id, tenantId, role, email } = staff;
  const identity = { id, tenantId, role, email };
  const { token, tokenId } = await readSyntheticVerificationToken(identity);
  try {
    const result = await apiResponseAfter(page, verifyPath, 'POST', () =>
      page.evaluate(value => {
        const url = new URL('/verify-email', window.location.origin);
        url.searchParams.set('token', value);
        window.history.replaceState(window.history.state, '', url);
        window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
      }, token));
    expect(result.status).toBe(200);
    expect(result.body?.message === 'Email verified successfully', 'the server verified the email').toBe(true);
  } finally {
    await safeCall(() => page.evaluate(() => {
      history.replaceState(history.state, '', location.pathname);
    }), 'Could not clear the synthetic verification URL.');
  }
  await expect(page.getByText('Email verified successfully', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Continue to sign in' })).toBeVisible();
  await assertSyntheticVerificationConsumed({ ...identity, tokenId });

  await page.goto('/dashboard');
  await expectLogoutSuccess(page, unverified.accessToken);
  const verified = await browserLogin(page, staff, false);
  expect(verified.accessToken !== unverified.accessToken && verified.user?.id === staff.id &&
    typeof verified.user?.emailVerifiedAt === 'string' && Number.isFinite(Date.parse(verified.user.emailVerifiedAt)),
  'fresh login belongs to the same verified staff account').toBe(true);
  expect((await directApi('/users', { token: verified.accessToken })).status).toBe(200);
});
