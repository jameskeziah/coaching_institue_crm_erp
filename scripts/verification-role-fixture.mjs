import { realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
