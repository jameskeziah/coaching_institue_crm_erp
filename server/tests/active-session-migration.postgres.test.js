const { test } = require('node:test');
const { verifyUpgradeAndRepeat, verifyRollbackAndRetry } = require('./active-session-migration-fixture');

test('PostgreSQL A3a migration invalidates legacy sessions and preserves new credentials on repeat', { timeout: 60_000 }, () =>
  verifyUpgradeAndRepeat('postgres'));
test('PostgreSQL A3a migration rolls back session revocation and schema after a late failure', { timeout: 60_000 }, () =>
  verifyRollbackAndRetry('postgres'));
