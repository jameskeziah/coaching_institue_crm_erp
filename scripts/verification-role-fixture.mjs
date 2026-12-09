import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERIFICATION_ATTEMPT_FILE, VERIFICATION_LOCK_FILE, VERIFICATION_PROOF_FILE } from './verification-proof.mjs';

const requireFromServer = createRequire(new URL('../server/package.json', import.meta.url));
const verificationRoot = fileURLToPath(new URL('../storage/verification/', import.meta.url));

export async function verifySyntheticRoleUser({ id, email, role, tenantId }) {
  const databasePath = process.env.DATABASE_URL;
  if (process.env.NODE_ENV !== 'test' || !databasePath || !path.isAbsolute(databasePath) ||
      !/^verify-\d+\.sqlite$/.test(path.basename(databasePath)) ||
      path.relative(verificationRoot, path.dirname(databasePath)) !== '' ||
      !/^(?:smoke-rbac|ui)-[a-z]+-[\d-]+@example\.test$/.test(email)) {
    throw new Error('Role fixture setup requires the isolated verification SQLite database and a synthetic account.');
  }

  const [realRoot, realDatabase] = await Promise.all([realpath(verificationRoot), realpath(databasePath)]);
  if (path.relative(verificationRoot, realRoot) !== '' ||
      realDatabase !== path.join(realRoot, path.basename(databasePath))) {
    throw new Error('Role fixture database resolves outside the verification directory.');
  }

  const sqlite = requireFromServer('sqlite3');
  const db = await new Promise((resolve, reject) => {
    const handle = new sqlite.Database(realDatabase, sqlite.OPEN_READWRITE, error => error ? reject(error) : resolve(handle));
  });
  try {
    db.configure('busyTimeout', 5000);
    const changes = await new Promise((resolve, reject) => {
      db.run(`UPDATE users SET email_verified_at = CURRENT_TIMESTAMP
               WHERE id = ? AND tenant_id = ? AND role = ? AND email = ?
                 AND email_verified_at IS NULL AND deleted_at IS NULL AND is_active = 1`,
      [id, tenantId, role, email], function onUpdated(error) {
        if (error) return reject(error);
        resolve(this.changes);
      });
    });
    if (changes !== 1) throw new Error('Expected exactly one newly created synthetic role user.');
  } finally {
    await new Promise((resolve, reject) => db.close(error => error ? reject(error) : resolve()));
  }
}

const readinessRoot = fileURLToPath(new URL('../storage/readiness/', import.meta.url));
const runnerFilePattern = /^verify-([1-9]\d*)\.sqlite$/;
const attemptPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const verificationEmailPattern = /^ui-verification-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}@example\.test$/;
const tokenPattern = /^[0-9a-f]{64}$/;
const tokenIdPattern = /^evt_[0-9a-f]{32}$/;
const staffRoles = new Set(['admin', 'director', 'accountant', 'counsellor', 'teacher', 'user']);

// Domain-separated fingerprint of the synthetic setting in scripts/verify.mjs.
const verificationSecretFingerprint = '7cad7397c09666c72161c6ddb2665399a91f1bf0590da96c23d917588523cb5f';
const fixtureError = 'Synthetic browser verification requires the active isolated verification fixture.';
const tokenError = 'The expected synthetic email verification record could not be validated.';

function requireCondition(condition) {
  if (!condition) throw new Error('Verification fixture check failed.');
}

async function canonicalFile(directory, filename) {
  const location = path.join(directory, filename);
  const [canonical, info] = await Promise.all([realpath(location), lstat(location)]);
  requireCondition(info.isFile() && info.nlink === 1 && path.relative(location, canonical) === '');
  return { canonical, info };
}

async function activeVerificationDatabase() {
  const { DATABASE_URL, JWT_SECRET, NODE_ENV, EMAIL_OUTBOX_WORKER_ENABLED, APP_URL, API_URL,
    SMTP_HOST, SMTP_USER, SMTP_PASS } = process.env;
  requireCondition(NODE_ENV === 'test' && EMAIL_OUTBOX_WORKER_ENABLED === 'false' &&
    SMTP_HOST === '' && SMTP_USER === '' && SMTP_PASS === '' &&
    APP_URL === 'http://localhost:5173' && API_URL === 'http://localhost:4000/api' &&
    typeof JWT_SECRET === 'string' &&
    createHash('sha256').update('a3b-browser-fixture:').update(JWT_SECRET).digest('hex') === verificationSecretFingerprint &&
    DATABASE_URL && path.isAbsolute(DATABASE_URL) &&
    path.relative(verificationRoot, path.dirname(DATABASE_URL)) === '');

  const filename = path.basename(DATABASE_URL);
  const ownerPid = Number(runnerFilePattern.exec(filename)?.[1]);
  requireCondition(Number.isSafeInteger(ownerPid) && ownerPid <= 0x7fffffff && ownerPid !== process.pid);
  process.kill(ownerPid, 0); // Check that the runner is alive without sending a signal.

  const [realDatabaseRoot, realReadinessRoot] = await Promise.all([realpath(verificationRoot), realpath(readinessRoot)]);
  requireCondition(path.relative(verificationRoot, realDatabaseRoot) === '' &&
    path.relative(readinessRoot, realReadinessRoot) === '');

  const [database, lock, attemptFile] = await Promise.all([
    canonicalFile(verificationRoot, filename),
    canonicalFile(readinessRoot, VERIFICATION_LOCK_FILE),
    canonicalFile(readinessRoot, VERIFICATION_ATTEMPT_FILE),
  ]);
  const [attemptId, attemptText] = await Promise.all([
    readFile(lock.canonical, 'utf8'),
    readFile(attemptFile.canonical, 'utf8'),
  ]);
  const attempt = JSON.parse(attemptText);
  const startedAt = Date.parse(attempt.startedAt);
  requireCondition(attemptPattern.test(attemptId) && attempt.formatVersion === 2 &&
    attempt.attemptId === attemptId && attempt.status === 'RUNNING' &&
    attempt.proofFile === VERIFICATION_PROOF_FILE && Number.isFinite(startedAt) &&
    startedAt <= Date.now() && database.info.birthtimeMs >= startedAt);
  return { databasePath: database.canonical, startedAt };
}

// Browser tests can fail closed before they generate requests or use synthetic credentials.
export async function assertSyntheticBrowserVerification() {
  try {
    await activeVerificationDatabase();
  } catch {
    throw new Error(fixtureError);
  }
}

async function withSyntheticAccountReadOnly(account, read) {
  const { id, tenantId, role, email } = account ?? {};
  try {
    requireCondition(Number.isSafeInteger(id) && id > 0 &&
      Number.isSafeInteger(tenantId) && tenantId > 0 &&
      staffRoles.has(role) && typeof email === 'string' && verificationEmailPattern.test(email));
    const { databasePath, startedAt } = await activeVerificationDatabase();
    const sqlite = requireFromServer('sqlite3');
    const db = await new Promise((resolve, reject) => {
      const handle = new sqlite.Database(databasePath, sqlite.OPEN_READONLY, error => error ? reject(error) : resolve(handle));
    });
    try {
      db.configure('busyTimeout', 5000);
      const select = (query, params) => new Promise((resolve, reject) => {
        db.all(query, params, (error, rows) => error ? reject(error) : resolve(rows));
      });
      // SQLite records CURRENT_TIMESTAMP at whole-second precision.
      return await read(select, [id, tenantId, role, email, Math.floor(startedAt / 1000)]);
    } finally {
      await new Promise((resolve, reject) => db.close(error => error ? reject(error) : resolve()));
    }
  } catch {
    // Suppress native SQLite/JSON/crypto errors so data and SQL cannot leak into diagnostics.
    throw new Error(tokenError);
  }
}

const syntheticAccountCondition = `u.id = ? AND u.tenant_id = ? AND u.role = ? AND u.email = ?
  AND u.is_active = 1 AND u.deleted_at IS NULL AND unixepoch(u.created_at) >= ?`;

function decodeEnvelopeField(value, length) {
  requireCondition(typeof value === 'string' && value.length <= 256);
  const bytes = Buffer.from(value, 'base64');
  requireCondition(bytes.length === length && bytes.toString('base64') === value);
  return bytes;
}

function decryptSyntheticVerificationToken(payload, tokenHash) {
  requireCondition(typeof payload === 'string' && payload.length <= 512 &&
    typeof tokenHash === 'string' && tokenPattern.test(tokenHash));
  const envelope = JSON.parse(payload);
  requireCondition(envelope && Object.keys(envelope).sort().join(',') === 'alg,data,iv,tag,v' &&
    envelope.v === 1 && envelope.alg === 'aes-256-gcm');

  const iv = decodeEnvelopeField(envelope.iv, 12);
  const tag = decodeEnvelopeField(envelope.tag, 16);
  // The server writes only {"token":"<64 hex characters>"} for user verification.
  const encrypted = decodeEnvelopeField(envelope.data, 76);
  const key = createHash('sha256').update(process.env.JWT_SECRET).digest();
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    decipher.setAuthTag(tag);
    const pending = decipher.update(encrypted);
    try {
      const tail = decipher.final();
      const plaintext = Buffer.concat([pending, tail]);
      try {
        const decoded = JSON.parse(plaintext.toString('utf8'));
        requireCondition(decoded && Object.keys(decoded).join(',') === 'token' &&
          typeof decoded.token === 'string' && tokenPattern.test(decoded.token));
        const actualHash = createHash('sha256').update(decoded.token).digest();
        requireCondition(timingSafeEqual(actualHash, Buffer.from(tokenHash, 'hex')));
        return decoded.token;
      } finally {
        plaintext.fill(0);
        tail.fill(0);
      }
    } finally {
      pending.fill(0);
    }
  } finally {
    key.fill(0);
  }
}

export function readSyntheticVerificationToken(account) {
  return withSyntheticAccountReadOnly(account, async (select, accountParams) => {
    const rows = await select(`SELECT t.id AS token_id, t.token_hash, o.payload
      FROM users u
      JOIN email_verification_tokens t ON t.user_id = u.id AND t.tenant_id = u.tenant_id
      JOIN email_outbox o ON o.token_id = t.id AND o.user_id = u.id AND o.tenant_id = u.tenant_id
      WHERE ${syntheticAccountCondition} AND u.email_verified_at IS NULL
        AND o.type = 'user_email_verification' AND o.recipient = u.email
        AND o.status = 'pending' AND o.attempt_count = 0 AND o.locked_at IS NULL
        AND o.invite_id IS NULL AND o.owner_recovery_request_id IS NULL
        AND t.delivery_status = 'pending' AND t.used_at IS NULL AND t.superseded_at IS NULL
        AND t.superseded_by_token_id IS NULL AND t.revoked_at IS NULL
        AND julianday(t.expires_at) > julianday('now')
      LIMIT 2`, accountParams);
    requireCondition(rows.length === 1 && tokenIdPattern.test(rows[0].token_id));
    const { token_id: tokenId, token_hash: tokenHash, payload } = rows[0];
    return { token: decryptSyntheticVerificationToken(payload, tokenHash), tokenId };
  });
}

export function assertSyntheticVerificationConsumed(account) {
  return withSyntheticAccountReadOnly(account, async (select, accountParams) => {
    const tokenId = account.tokenId;
    requireCondition(typeof tokenId === 'string' && tokenIdPattern.test(tokenId));
    const rows = await select(`SELECT t.id FROM users u
      JOIN email_verification_tokens t ON t.user_id = u.id AND t.tenant_id = u.tenant_id
      WHERE ${syntheticAccountCondition} AND t.id = ?
        AND unixepoch(u.email_verified_at) >= unixepoch(u.created_at)
        AND unixepoch(t.used_at) >= unixepoch(t.created_at)
        AND t.revoked_at IS NULL AND t.superseded_at IS NULL
      LIMIT 2`, [...accountParams, tokenId]);
    requireCondition(rows.length === 1);
  });
}
