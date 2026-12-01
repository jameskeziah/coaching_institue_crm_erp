import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { startVerificationAttempt } from './verification-attempt.mjs';
import {
  VERIFICATION_ATTEMPT_FILE,
  VERIFICATION_LOCK_FILE,
  VERIFICATION_PROOF_FILE,
} from './verification-proof.mjs';

function withEvidenceDirectory(exercise) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'institute-verification-attempt-'));
  try { exercise(directory); }
  finally {
    for (const file of fs.readdirSync(directory)) fs.unlinkSync(path.join(directory, file));
    fs.rmdirSync(directory);
  }
}

const readState = directory => JSON.parse(fs.readFileSync(path.join(directory, VERIFICATION_ATTEMPT_FILE)));
const proofFor = attempt => ({
  status: 'PASSED',
  attemptId: attempt.attemptId,
  startedAt: attempt.startedAt,
  verifiedAt: new Date().toISOString(),
});

test('the active attempt owns the lock and rejects concurrent writers', () => {
  withEvidenceDirectory(directory => {
    const attempt = startVerificationAttempt(directory);
    assert.equal(readState(directory).status, 'RUNNING');
    assert.throws(() => startVerificationAttempt(directory), /locked by another or interrupted/i);
    assert.equal(readState(directory).attemptId, attempt.attemptId);
    assert.throws(() => attempt.succeed({ ...proofFor(attempt), attemptId: 'another-attempt' }), /does not belong/);
    attempt.succeed(proofFor(attempt));
    const stored = fs.readFileSync(path.join(directory, VERIFICATION_PROOF_FILE));
    assert.equal(readState(directory).proofSha256, createHash('sha256').update(stored).digest('hex'));
    assert.equal(fs.existsSync(path.join(directory, VERIFICATION_LOCK_FILE)), false);
  });
});

test('a new attempt immediately invalidates the earlier success and a failed attempt leaves it ineligible', () => {
  withEvidenceDirectory(directory => {
    const previous = startVerificationAttempt(directory);
    previous.succeed(proofFor(previous));
    const attempt = startVerificationAttempt(directory);
    assert.notEqual(attempt.attemptId, previous.attemptId);
    assert.equal(readState(directory).status, 'RUNNING');
    assert.ok(fs.existsSync(path.join(directory, VERIFICATION_LOCK_FILE)));
    attempt.fail();
    assert.equal(readState(directory).status, 'FAILED');
    assert.equal(readState(directory).proofSha256, undefined);
    assert.equal(fs.existsSync(path.join(directory, VERIFICATION_LOCK_FILE)), false);
  });
});

test('an interrupted child leaves a lock and invalidates previous success', () => {
  withEvidenceDirectory(directory => {
    const previous = startVerificationAttempt(directory);
    previous.succeed(proofFor(previous));
    const script = 'import {startVerificationAttempt} from '
      + JSON.stringify(new URL('./verification-attempt.mjs', import.meta.url).href)
      + '; startVerificationAttempt(process.argv[1]); process.exit(23);';
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, directory]);
    assert.equal(child.status, 23, child.stderr.toString());
    assert.equal(readState(directory).status, 'RUNNING');
    assert.notEqual(readState(directory).attemptId, previous.attemptId);
    assert.throws(() => startVerificationAttempt(directory), /locked by another or interrupted/i);
  });
});
