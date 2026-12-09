import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadVerificationCaseManifest, verifyCaseReport } from './verification-cases.mjs';

const workspaceRoot = fileURLToPath(new URL('../', import.meta.url));

test('reviewed manifest retains every required baseline suite with unique case identities', () => {
  const manifest = JSON.parse(readFileSync(new URL('./verification-case-manifest.json', import.meta.url), 'utf8'));
  const original = manifest.suites.slice(0, 16).flatMap(({ stage, file, engine, runner, cases }) =>
    cases.map(title => [stage, file, engine, runner, title]));
  assert.equal(original.length, 158);
  assert.equal(createHash('sha256').update(JSON.stringify(original)).digest('hex'),
    '93ffdce14acacc8998b05972e644cab08c5d5c05e1e7d021d1622b8c00e3350b');

  const reviewedA3a = manifest.suites.slice(0, 20).flatMap(({ stage, file, engine, runner, cases }) =>
    cases.map(title => [stage, file, engine, runner, title]));
  assert.equal(reviewedA3a.length, 182);
  assert.equal(createHash('sha256').update(JSON.stringify(reviewedA3a)).digest('hex'),
    'd509aeb05cf442d32f15bfc7417a82475b96ddff3b72496d8bfae19e7363d000');

  // Pin the accepted A2b baseline at c3a651c7e4cb4c9b4dcd22b874ab4e19475ea932.
  const acceptedBaseline = manifest.suites.slice(0, 24).flatMap(({ stage, file, engine, runner, cases }) =>
    cases.map(title => [stage, file, engine, runner, title]));
  assert.equal(acceptedBaseline.length, 188);
  assert.equal(createHash('sha256').update(JSON.stringify(acceptedBaseline)).digest('hex'),
    'a1666effd90f455ca19dd586b6292b5f4aa2049c254ec23616a23ae13df10b76');

  // Pin the accepted A3b baseline at a9b40b684c6b19a9dd025b46bdf6db8ca13455cc.
  const acceptedA3bBaseline = manifest.suites.slice(0, 25).flatMap(({ stage, file, engine, runner, cases }) =>
    cases.map(title => [stage, file, engine, runner, title]));
  assert.equal(acceptedA3bBaseline.length, 191);
  assert.equal(createHash('sha256').update(JSON.stringify(acceptedA3bBaseline)).digest('hex'),
    '3ef4534046a3528b505be099af508e7ceed93f39793ff1a5f5c1f8d8bf460e93');
  assert.equal(manifest.suites.length, 26);

  const { sha256, expectedCases } = loadVerificationCaseManifest(workspaceRoot);
  assert.match(sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(Object.fromEntries(Object.entries(expectedCases).map(([stage, cases]) => [stage, cases.length])), {
    'test:postgres:fixture-safety': 13, 'product:test': 7, 'test:postgres:migrations': 9, 'test:tenant-isolation': 87,
    'test:mail': 26, 'test:authz': 40, 'test:imports': 6, 'test:ui': 11,
  });
  const allCases = Object.values(expectedCases).flat();
  assert.equal(new Set(allCases).size, 199);
  assert.equal(expectedCases['test:imports'].filter(id => id.includes('::postgres::')).length, 3);
  assert.equal(expectedCases['test:imports'].filter(id => id.includes('::sqlite::')).length, 3);
  assert.equal(expectedCases['test:tenant-isolation'].filter(id => id.includes('::postgres::')).length, 55);
  assert.equal(expectedCases['test:tenant-isolation'].filter(id => id.includes('::sqlite::')).length, 32);
});

const nodeStage = 'test:tenant-isolation';
const first = { file: 'server/tests/synthetic.test.js', title: 'postgres commits', status: 'PASSED' };
const second = { ...first, title: 'sqlite commits' };
const firstId = `${first.file}::postgres::${first.title}`;
const secondId = `${second.file}::sqlite::${second.title}`;
const expected = new Map([
  [JSON.stringify([first.file, first.title]), firstId],
  [JSON.stringify([second.file, second.title]), secondId],
]);
const nodeReport = { runner: 'node:test', complete: true, records: [second, first] };

test('outcomes are emitted in manifest order and contain only reviewed identities', () => {
  assert.deepEqual(verifyCaseReport(nodeStage, expected, nodeReport), {
    stage: nodeStage,
    counts: { expected: 2, executed: 2, passed: 2, failed: 0, skipped: 0, cancelled: 0 },
    cases: [{ id: firstId, status: 'PASSED' }, { id: secondId, status: 'PASSED' }],
  });
});

test('missing, extra, substituted, duplicate, and wrong-file reports cannot satisfy the manifest', () => {
  for (const records of [[first], [first, second, first], [first, { ...second, title: 'substituted' }],
    [first, first], [first, { ...second, file: 'server/tests/other.test.js' }]]) {
    assert.throws(() => verifyCaseReport(nodeStage, expected, { ...nodeReport, records }), /required case count|unexpected or duplicate/);
  }
});

test('incomplete runs and every nonpassing outcome are refused', () => {
  for (const report of [null, { ...nodeReport, complete: false }, { ...nodeReport, runner: 'unknown' }]) {
    assert.throws(() => verifyCaseReport(nodeStage, expected, report), /report is incomplete/);
  }
  for (const status of ['FAILED', 'SKIPPED', 'TODO', 'CANCELLED', undefined]) {
    const records = [first, { ...second, status }];
    assert.throws(() => verifyCaseReport(nodeStage, expected, { ...nodeReport, records }), /without a passing outcome/);
  }
});

test('browser proof requires Chromium discovery and one successful result per discovered test', () => {
  const stage = 'test:ui';
  const browser = { file: 'tests/ui/synthetic.spec.js', title: 'synthetic browser case', project: 'chromium' };
  const id = `${browser.file}::sqlite-backed-app/chromium::${browser.title}`;
  const cases = new Map([[JSON.stringify([browser.file, browser.title]), id]]);
  const records = [{ ...browser, status: 'PASSED' }];
  const report = { runner: 'playwright:chromium', complete: true, discovered: [browser], records };
  assert.deepEqual(verifyCaseReport(stage, cases, report).cases, [{ id, status: 'PASSED' }]);
  assert.throws(() => verifyCaseReport(stage, cases, { ...report, discovered: [] }), /required case count/);
  assert.throws(() => verifyCaseReport(stage, cases, { ...report, records: [...records, ...records] }), /required case count/);
  assert.throws(() => verifyCaseReport(stage, cases, { ...report, records: [{ ...records[0], project: 'firefox' }] }), /unexpected or duplicate/);
});
