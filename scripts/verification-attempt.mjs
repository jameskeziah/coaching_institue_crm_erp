import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  VERIFICATION_ATTEMPT_FILE,
  VERIFICATION_LOCK_FILE,
  VERIFICATION_PROOF_FILE,
  verificationDocumentSha256,
} from './verification-proof.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');

function writeAtomically(directory, file, content, attemptId) {
  const temporary = path.join(directory, file + '.' + attemptId + '.tmp');
  fs.writeFileSync(temporary, content, { flag: 'wx', mode: 0o600, flush: true });
  fs.renameSync(temporary, path.join(directory, file));
}

export function startVerificationAttempt(directory) {
  fs.mkdirSync(directory, { recursive: true });
  const lock = path.join(directory, VERIFICATION_LOCK_FILE);
  const attemptId = randomUUID();
  const startedAt = new Date().toISOString();
  try {
    fs.writeFileSync(lock, attemptId, { flag: 'wx', mode: 0o600, flush: true });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('Verification is locked by another or interrupted attempt. Confirm that its processes are stopped before removing the lock.');
  }
  const state = {
    formatVersion: 2,
    attemptId,
    startedAt,
    proofFile: VERIFICATION_PROOF_FILE,
  };
  // A reader rejects the lock even if the process dies before invalidating the prior attempt.
  writeAtomically(directory, VERIFICATION_ATTEMPT_FILE, encode({ ...state, status: 'RUNNING' }), attemptId);

  function assertOwnership() {
    if (fs.readFileSync(lock, 'utf8') !== attemptId) throw new Error('Verification attempt lost ownership of its evidence lock.');
  }

  return {
    attemptId,
    startedAt,
    succeed(proof) {
      assertOwnership();
      if (proof.attemptId !== attemptId || proof.startedAt !== startedAt || proof.status !== 'PASSED') {
        throw new Error('Verification proof does not belong to the active attempt.');
      }
      const bytes = encode(proof);
      writeAtomically(directory, VERIFICATION_PROOF_FILE, bytes, attemptId);
      writeAtomically(directory, VERIFICATION_ATTEMPT_FILE, encode({
        ...state, status: 'PASSED', finishedAt: proof.verifiedAt, proofSha256: sha256(bytes),
      }), attemptId);
      assertOwnership();
      fs.unlinkSync(lock);
    },
    fail() {
      assertOwnership();
      writeAtomically(directory, VERIFICATION_ATTEMPT_FILE, encode({
        ...state, status: 'FAILED', finishedAt: new Date().toISOString(),
      }), attemptId);
      assertOwnership();
      fs.unlinkSync(lock);
    },
  };
}

export function readVerificationSource(cwd, expectedRevision = undefined) {
  // Use the checkout's own worktree and index, regardless of inherited Git overrides.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_')));
  const gitBytes = (...args) => execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', cwd, ...args], {
    env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
  });
  const git = (...args) => gitBytes(...args).toString('utf8').trim();
  const hidden = git('ls-files', '-v', '-z').split('\0').some(entry => /^[a-zS] /.test(entry));
  if (hidden || git('status', '--porcelain=v1', '--untracked-files=all')) {
    throw new Error('Qualifying verification requires a clean checkout with no hidden index entries.');
  }
  const testedCommit = git('rev-parse', 'HEAD');
  if (expectedRevision !== undefined && expectedRevision !== testedCommit) {
    throw new Error('The verification checkout differs from the independently selected revision.');
  }
  const testedTree = git('rev-parse', testedCommit + '^{tree}');
  const registry = 'docs/product/feature-registry.json';
  const manifest = 'scripts/verification-case-manifest.json';
  function checkedDigest(file) {
    const expected = sha256(gitBytes('show', testedCommit + ':' + file));
    const working = verificationDocumentSha256(fs.readFileSync(path.join(cwd, file)));
    if (working !== expected) throw new Error('The verification document differs from its committed bytes: ' + file);
    return expected;
  }
  return { testedCommit, testedTree, featureRegistrySha256: checkedDigest(registry), caseManifestSha256: checkedDigest(manifest) };
}
