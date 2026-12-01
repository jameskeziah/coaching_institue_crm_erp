import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  INTEGRATION_STAGES, VERIFICATION_ATTEMPT_FILE, VERIFICATION_PROOF_FILE,
  readCurrentVerificationProof, validateVerificationProof, verificationDocumentSha256,
} from './verification-proof.mjs';

const now = Date.parse('2026-12-01T12:00:00.000Z');
const hour = 3_600_000;
const suites = [
  'test:postgres:fixture-safety', 'product:test', 'test:postgres:migrations', 'test:tenant-isolation',
  'test:mail', 'test:authz', 'test:imports', 'test:ui',
];
const options = {
  expectedRevision: 'a'.repeat(40),
  expectedTree: 'b'.repeat(40),
  expectedRegistrySha256: 'c'.repeat(64),
  expectedCaseManifestSha256: 'd'.repeat(64),
  expectedCases: Object.fromEntries(suites.map((stage) => [stage, [`${stage}:case-1`, `${stage}:case-2`]])),
  now,
};

function proof() {
  const startedAt = new Date(now - hour).toISOString();
  const verifiedAt = new Date(now - 10_000).toISOString();
  return {
    formatVersion: 2,
    attemptId: '4cbf874e-275c-432e-b252-c81ca047a5d8',
    testedCommit: options.expectedRevision,
    testedTree: options.expectedTree,
    featureRegistrySha256: options.expectedRegistrySha256,
    caseManifestSha256: options.expectedCaseManifestSha256,
    status: 'PASSED',
    startedAt, verifiedAt, nodeVersion: 'v24.13.1',
    fixtureRuntime: { pgDriver: '8.22.0', postgresMajor: 18, targetKind: 'local-disposable' },
    stages: [...INTEGRATION_STAGES],
    stageResults: INTEGRATION_STAGES.map((stage) => ({ stage, status: 'PASSED', startedAt, finishedAt: startedAt })),
    suites: suites.map((stage) => ({
      stage,
      cases: options.expectedCases[stage].map((id) => ({ id, status: 'PASSED' })),
      counts: { expected: 2, executed: 2, passed: 2, failed: 0, skipped: 0, cancelled: 0 },
    })),
  };
}

const json = (value) => Buffer.from(JSON.stringify(value));

function currentFiles(candidate = proof(), overrides = {}) {
  const bytes = json(candidate);
  const attempt = json({
    formatVersion: 2,
    attemptId: candidate.attemptId,
    status: 'PASSED',
    startedAt: candidate.startedAt,
    finishedAt: candidate.verifiedAt,
    proofFile: VERIFICATION_PROOF_FILE,
    proofSha256: createHash('sha256').update(bytes).digest('hex'),
    ...overrides,
  });
  return new Map([[VERIFICATION_ATTEMPT_FILE, attempt], [VERIFICATION_PROOF_FILE, bytes]]);
}

const readCurrent = (files, lockExists = () => false) => readCurrentVerificationProof({
  readFile: (name) => files.get(name) ?? null,
  lockExists,
}, options);

test('Git text contract digests normalize checkout line endings and retain other bytes', () => {
  const lf = Buffer.from('{\n  "name": "Café"\n}\n');
  const crlf = Buffer.from(lf.toString('utf8').replaceAll('\n', '\r\n'));
  const expected = createHash('sha256').update(lf).digest('hex');
  assert.equal(verificationDocumentSha256(lf), expected);
  assert.equal(verificationDocumentSha256(crlf), expected);
  assert.notEqual(verificationDocumentSha256(Buffer.concat([lf, Buffer.from(' ')])), expected);
});

test('accepts exact verified revision, stage and case evidence including both supplemental suites', () => {
  const candidate = proof();
  candidate.suites[0].cases.reverse();
  assert.equal(validateVerificationProof(candidate, options).passed, true);
  assert.deepEqual(readCurrent(currentFiles(candidate)).proof, candidate);
});

test('requires an independent intended revision and rejects any wrong revision, tree or contract digest', () => {
  for (const expectedRevision of [undefined, '', 'abcdef']) {
    assert.match(validateVerificationProof(proof(), { ...options, expectedRevision }).detail, /intended verification commit/);
  }
  for (const field of ['testedCommit', 'testedTree', 'featureRegistrySha256', 'caseManifestSha256']) {
    const candidate = proof();
    candidate[field] = 'e'.repeat(candidate[field].length);
    assert.equal(validateVerificationProof(candidate, options).passed, false, field);
  }
  const incomplete = { ...options.expectedCases };
  delete incomplete['product:test'];
  assert.match(validateVerificationProof(proof(), { ...options, expectedCases: incomplete }).detail, /case contract/);
});

test('rejects absent, legacy, malformed and unsuccessful proofs', () => {
  for (const candidate of [null, { ...proof(), formatVersion: 1 }, { ...proof(), status: 'FAILED' },
    { ...proof(), attemptId: 'invalid' }, { ...proof(), nodeVersion: null }]) {
    assert.match(validateVerificationProof(candidate, options).detail, /version 2/);
  }
});

test('requires the supported PostgreSQL version, driver and disposable target kind', () => {
  const candidate = proof();
  candidate.fixtureRuntime.targetKind = 'github-actions-service';
  assert.equal(validateVerificationProof(candidate, options).passed, true);
  for (const fixtureRuntime of [null, { ...candidate.fixtureRuntime, postgresMajor: 17 },
    { ...candidate.fixtureRuntime, pgDriver: 'pg' }, { ...candidate.fixtureRuntime, targetKind: 'configured-database' }]) {
    assert.match(validateVerificationProof({ ...candidate, fixtureRuntime }, options).detail, /disposable PostgreSQL fixture runtime/);
  }
});

test('rejects stale, future and nonsensical timestamps or freshness settings', () => {
  assert.match(validateVerificationProof(proof(), { ...options, now: now + 25 * hour }).detail, /older/);
  assert.equal(validateVerificationProof(proof(), { ...options, now: now + 23 * hour, maxAgeHours: '24' }).passed, true);
  assert.match(validateVerificationProof(proof(), { ...options, now: now - hour }).detail, /future/);
  for (const verifiedAt of ['2026-11-31T10:00:00.000Z', '2026-12-01', 'invalid']) {
    assert.match(validateVerificationProof({ ...proof(), verifiedAt }, options).detail, /invalid or future/);
  }
  for (const maxAgeHours of ['', '  ', -1, Infinity, 'Infinity', 'soon', '0x10', null, NaN, '1e308']) {
    assert.match(validateVerificationProof(proof(), { ...options, maxAgeHours }).detail, /freshness must/);
  }
  assert.match(readCurrentVerificationProof({ lockExists: () => true, readFile: () => null },
    { ...options, maxAgeHours: '' }).detail, /freshness must/);
});

test('rejects missing, duplicated, unsuccessful or out-of-order integration stages', () => {
  const candidate = proof();
  candidate.stages[1] = candidate.stages[0];
  assert.match(validateVerificationProof(candidate, options).detail, /stages exactly once/);
  assert.match(validateVerificationProof({ ...proof(), stageResults: [] }, options).detail, /stages exactly once/);
  for (const update of [{ stage: 'test:ui' }, { status: 'FAILED' }, { startedAt: '2026-11-30T12:00:00.000Z' },
    { finishedAt: '2026-12-01T13:00:00.000Z' }]) {
    const invalid = proof();
    Object.assign(invalid.stageResults[1], update);
    assert.match(validateVerificationProof(invalid, options).detail, /stage check:env/);
  }
});

test('rejects omitted or substituted suites, duplicated case IDs and incorrect case counters', () => {
  const missing = proof();
  missing.suites.shift();
  assert.match(validateVerificationProof(missing, options).detail, /case suite exactly once/);
  for (const change of [
    (entry) => { entry.stage = 'test:other'; },
    (entry) => { entry.cases[1].id = 'unregistered'; },
    (entry) => { entry.cases[1].id = entry.cases[0].id; },
    (entry) => { entry.cases.pop(); },
    (entry) => { entry.cases[0].status = 'FAILED'; },
    (entry) => { entry.counts.executed = 1; },
    (entry) => { entry.counts.passed = '2'; },
    (entry) => { entry.counts.failed = 1; },
    (entry) => { entry.counts.skipped = 1; },
    (entry) => { entry.counts.cancelled = 1; },
  ]) {
    const candidate = proof();
    change(candidate.suites[1]);
    assert.match(validateVerificationProof(candidate, options).detail, /suite product:test/);
  }
});

test('requires the latest successful attempt rather than an available prior proof', () => {
  const candidate = proof();
  const previous = currentFiles(candidate);
  previous.delete(VERIFICATION_ATTEMPT_FILE);
  assert.match(readCurrent(previous).detail, /No current verification attempt/);
  for (const status of ['RUNNING', 'FAILED']) {
    assert.match(readCurrent(currentFiles(candidate, { status })).detail, /did not publish/);
  }
  for (const field of [{ attemptId: '88d1b4a5-429b-48d8-a6aa-22dd26da67de' },
    { startedAt: candidate.verifiedAt }, { finishedAt: candidate.startedAt }]) {
    assert.match(readCurrent(currentFiles(candidate, field)).detail, /does not belong/);
  }
  assert.match(readCurrent(currentFiles(candidate, { proofFile: '../another-proof.json' })).detail, /did not publish/);
  assert.match(readCurrent(currentFiles(candidate, { proofSha256: 'f'.repeat(64) })).detail, /attempt digest/);
  const missing = currentFiles(candidate);
  missing.delete(VERIFICATION_PROOF_FILE);
  assert.match(readCurrent(missing).detail, /missing or does not match/);
});

test('rejects malformed, unreadable or changing file evidence and running verification locks', () => {
  assert.match(readCurrent(currentFiles(), () => true).detail, /still active/);
  let lockChecks = 0;
  assert.match(readCurrent(currentFiles(), () => ++lockChecks === 2).detail, /changed during/);
  const invalid = currentFiles();
  invalid.set(VERIFICATION_ATTEMPT_FILE, Buffer.from('{'));
  assert.match(readCurrent(invalid).detail, /malformed/);
  assert.match(readCurrentVerificationProof({ lockExists: () => false, readFile() { throw new Error(); } }, options).detail, /unreadable/);
  const first = currentFiles();
  const later = currentFiles(proof(), { status: 'FAILED' });
  let reads = 0;
  const changed = readCurrentVerificationProof({
    lockExists: () => false,
    readFile: (name) => (name === VERIFICATION_ATTEMPT_FILE && ++reads === 2 ? later : first).get(name),
  }, options);
  assert.match(changed.detail, /changed during/);
});
