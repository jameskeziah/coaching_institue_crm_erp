import { createHash } from 'node:crypto';

export const INTEGRATION_STAGES = Object.freeze([
  'build', 'check:env', 'check:legacy', 'check:tenant', 'check:security',
  'test:data-safety', 'test:postgres:migrations', 'test:tenant-isolation', 'test:mail',
  'test:authz', 'test:imports', 'test:smoke', 'test:ui',
]);
export const VERIFICATION_PROOF_FILE = 'latest-verification-proof.json';
export const VERIFICATION_ATTEMPT_FILE = 'latest-verification-attempt.json';
export const VERIFICATION_LOCK_FILE = '.verification.lock';

const requiredSuites = [
  'test:postgres:fixture-safety', 'product:test', 'test:postgres:migrations',
  'test:tenant-isolation', 'test:mail', 'test:authz', 'test:imports', 'test:ui',
];
const revisionPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const attemptPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const hour = 3_600_000;
const invalidFreshness = 'Verification freshness must be a non-negative finite number of hours.';

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const failure = (detail) => ({ passed: false, detail });

export function verificationDocumentSha256(bytes) {
  // Compare Git text documents across checkout line endings without altering other bytes.
  const canonical = Buffer.from(bytes).toString('latin1').replaceAll('\r\n', '\n');
  return createHash('sha256').update(canonical, 'latin1').digest('hex');
}

function timestamp(value) {
  if (!matches(timestampPattern, value)) return NaN;
  const millis = Date.parse(value);
  return Number.isFinite(millis) && new Date(millis).toISOString() === value ? millis : NaN;
}

function verificationAgeLimit(value = 24) {
  if (typeof value !== 'number' && (typeof value !== 'string'
    || !/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim()))) return NaN;
  const milliseconds = Number(value) * hour;
  return milliseconds < 0 ? NaN : milliseconds;
}

function hasExactStages(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length
    && expected.every((stage, index) => actual[index] === stage);
}

function hasExactCases(suite, ids) {
  const count = ids.length;
  const counts = suite.counts;
  if (!counts || counts.expected !== count || counts.executed !== count || counts.passed !== count
    || counts.failed !== 0 || counts.skipped !== 0 || counts.cancelled !== 0
    || !Array.isArray(suite.cases) || suite.cases.length !== count) return false;
  const actualIds = new Set(suite.cases.map((item) => item?.status === 'PASSED' ? item.id : null));
  return actualIds.size === count && ids.every((id) => actualIds.has(id));
}

export function validateVerificationProof(proof, {
  expectedRevision, expectedTree, expectedRegistrySha256, expectedCaseManifestSha256,
  expectedCases, maxAgeHours = 24, now = Date.now(),
} = {}) {
  if (!matches(revisionPattern, expectedRevision)) return failure('Specify the full intended verification commit.');
  if (!matches(revisionPattern, expectedTree) || !matches(digestPattern, expectedRegistrySha256)
    || !matches(digestPattern, expectedCaseManifestSha256) || !expectedCases
    || Object.keys(expectedCases).length !== requiredSuites.length
    || requiredSuites.some((stage) => {
      const ids = expectedCases[stage];
      return !Array.isArray(ids) || ids.length === 0 || new Set(ids).size !== ids.length
        || ids.some((id) => typeof id !== 'string' || id.length === 0);
    })) return failure('The trusted revision and required case contract are incomplete.');

  const maxAgeMs = verificationAgeLimit(maxAgeHours);
  if (!Number.isFinite(maxAgeMs) || !Number.isFinite(now)) return failure(invalidFreshness);
  if (proof?.formatVersion !== 2 || proof.status !== 'PASSED' || !matches(attemptPattern, proof.attemptId)
    || !matches(/^v\d+\.\d+\.\d+$/, proof.nodeVersion)) return failure('Missing or malformed successful version 2 verification proof.');
  const runtime = proof.fixtureRuntime;
  if (!matches(/^\d+\.\d+\.\d+$/, runtime?.pgDriver) || runtime.postgresMajor !== 18
    || !['local-disposable', 'github-actions-service'].includes(runtime.targetKind)) {
    return failure('Verification proof does not identify a supported disposable PostgreSQL fixture runtime.');
  }
  if (proof.testedCommit !== expectedRevision || proof.testedTree !== expectedTree) return failure('Verification proof is for a different commit or tree.');
  if (proof.featureRegistrySha256 !== expectedRegistrySha256 || proof.caseManifestSha256 !== expectedCaseManifestSha256) {
    return failure('Verification proof does not match the trusted registry or case manifest.');
  }

  const startedAt = timestamp(proof.startedAt);
  const verifiedAt = timestamp(proof.verifiedAt);
  if (!Number.isFinite(startedAt) || !Number.isFinite(verifiedAt) || startedAt > verifiedAt || verifiedAt > now) {
    return failure('Verification proof contains invalid or future dates.');
  }
  if (now - verifiedAt > maxAgeMs) return failure('Verification proof is older than the configured freshness limit.');

  if (!hasExactStages(proof.stages, INTEGRATION_STAGES)
    || !Array.isArray(proof.stageResults) || proof.stageResults.length !== INTEGRATION_STAGES.length) {
    return failure('Verification proof must contain all required stages exactly once.');
  }
  let previousFinish = startedAt;
  for (const [index, stage] of INTEGRATION_STAGES.entries()) {
    const entry = proof.stageResults[index];
    const start = timestamp(entry?.startedAt);
    const finish = timestamp(entry?.finishedAt);
    if (entry?.stage !== stage || entry.status !== 'PASSED' || !Number.isFinite(start) || !Number.isFinite(finish)
      || start < previousFinish || finish < start || finish > verifiedAt) {
      return failure(`Verification stage ${stage} has a missing, invalid or unsuccessful result.`);
    }
    previousFinish = finish;
  }

  if (!Array.isArray(proof.suites) || proof.suites.length !== requiredSuites.length) {
    return failure('Verification proof must contain every required case suite exactly once.');
  }
  for (const [index, stage] of requiredSuites.entries()) {
    const suite = proof.suites[index];
    if (suite?.stage !== stage || !hasExactCases(suite, expectedCases[stage])) {
      return failure(`Verification suite ${stage} has missing, unexpected or unsuccessful cases.`);
    }
  }

  return { passed: true, detail: `Verified revision ${expectedRevision} ${((now - verifiedAt) / hour).toFixed(1)} hours ago.` };
}

export function readCurrentVerificationProof({ readFile, lockExists }, options) {
  if (!Number.isFinite(verificationAgeLimit(options?.maxAgeHours))) return failure(invalidFreshness);
  try {
    if (lockExists()) return failure('A verification attempt is still active.');
    const before = readFile(VERIFICATION_ATTEMPT_FILE);
    if (!before) return failure('No current verification attempt record exists.');
    const attempt = JSON.parse(before.toString('utf8'));
    if (attempt?.formatVersion !== 2 || attempt.status !== 'PASSED' || !matches(attemptPattern, attempt.attemptId)
      || attempt.proofFile !== VERIFICATION_PROOF_FILE || !matches(digestPattern, attempt.proofSha256)) {
      return failure('The latest verification attempt did not publish a successful proof.');
    }

    const bytes = readFile(VERIFICATION_PROOF_FILE);
    const after = readFile(VERIFICATION_ATTEMPT_FILE);
    if (lockExists() || !after || !before.equals(after)) return failure('Latest verification evidence changed during the readiness check.');
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== attempt.proofSha256) {
      return failure('Verification proof is missing or does not match the latest attempt digest.');
    }
    const proof = JSON.parse(bytes.toString('utf8'));
    if (proof?.attemptId !== attempt.attemptId || proof.startedAt !== attempt.startedAt || proof.verifiedAt !== attempt.finishedAt) {
      return failure('Verification proof does not belong to the latest successful attempt.');
    }
    const result = validateVerificationProof(proof, options);
    return result.passed ? { ...result, proof } : result;
  } catch {
    return failure('Latest verification evidence is unreadable or malformed.');
  }
}
