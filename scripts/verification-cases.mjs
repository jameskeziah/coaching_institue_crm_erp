import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CASE_REPORT_ENV } from './verification-case-events.mjs';
import { verificationDocumentSha256 } from './verification-proof.mjs';

export const VERIFICATION_CASE_MANIFEST_PATH = 'scripts/verification-case-manifest.json';
export const CASE_STAGES = new Set([
  'test:postgres:fixture-safety', 'product:test', 'test:postgres:migrations', 'test:tenant-isolation',
  'test:mail', 'test:authz', 'test:imports', 'test:ui',
]);

function caseKey(file, title) {
  return JSON.stringify([file, title]);
}

function readCaseManifest(cwd) {
  const bytes = readFileSync(path.join(cwd, VERIFICATION_CASE_MANIFEST_PATH));
  const manifest = JSON.parse(bytes);
  const commitOrTree = /^[a-f0-9]{40}$/;
  if (manifest?.formatVersion !== 1 || typeof manifest.baselineCommit !== 'string' ||
      !commitOrTree.test(manifest.baselineCommit) || typeof manifest.baselineTree !== 'string' ||
      !commitOrTree.test(manifest.baselineTree) || !Array.isArray(manifest.suites)) {
    throw new Error('Verification case manifest metadata is invalid');
  }

  const stages = new Map([...CASE_STAGES].map(stage => [stage, new Map()]));
  for (const suite of manifest.suites) {
    const { stage, file, engine, runner, cases } = suite ?? {};
    const expectedRunner = stage === 'test:ui' ? 'playwright:chromium' : 'node:test';
    const definitions = stages.get(stage);
    if (!definitions || runner !== expectedRunner || typeof engine !== 'string' || !/^[A-Za-z0-9/-]+$/.test(engine) ||
        typeof file !== 'string' || !/^(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(file) ||
        file.split('/').some(part => part === '.' || part === '..') || !Array.isArray(cases) || !cases.length) {
      throw new Error('Verification case manifest suite is invalid');
    }

    for (const title of cases) {
      const key = caseKey(file, title);
      if (typeof title !== 'string' || !title.trim() || definitions.has(key)) {
        throw new Error('Verification case manifest has an invalid or ambiguous case');
      }
      definitions.set(key, `${file}::${engine}::${title}`);
    }
  }
  if ([...stages.values()].some(cases => !cases.size)) throw new Error('Verification case manifest omits a required suite');

  return { sha256: verificationDocumentSha256(bytes), stages };
}

export function loadVerificationCaseManifest(cwd) {
  const { sha256, stages } = readCaseManifest(cwd);
  const expectedCases = Object.fromEntries([...stages].map(([stage, cases]) => [stage, [...cases.values()]]));
  return { sha256, expectedCases };
}

function validateCaseRecords(stage, records, cases, { browser, terminal }) {
  if (!Array.isArray(records) || records.length !== cases.size) {
    throw new Error(`${stage} did not report the required case count`);
  }

  const seen = new Set();
  for (const record of records) {
    const id = cases.get(caseKey(record?.file, record?.title));
    const validProject = browser ? record?.project === 'chromium' : record?.project === undefined;
    if (!id || seen.has(id) || !validProject) throw new Error(`${stage} reported an unexpected or duplicate case`);
    if (terminal && record.status !== 'PASSED') throw new Error(`${stage} has a case without a passing outcome`);
    seen.add(id);
  }
}

export function verifyCaseReport(stage, cases, report) {
  const browser = stage === 'test:ui';
  const runner = browser ? 'playwright:chromium' : 'node:test';
  if (report?.runner !== runner || report.complete !== true) throw new Error(`${stage} case report is incomplete`);
  if (browser) validateCaseRecords(stage, report.discovered, cases, { browser, terminal: false });
  validateCaseRecords(stage, report.records, cases, { browser, terminal: true });

  const count = cases.size;
  return {
    stage,
    cases: [...cases.values()].map(id => ({ id, status: 'PASSED' })),
    counts: { expected: count, executed: count, passed: count, failed: 0, skipped: 0, cancelled: 0 },
  };
}

export function runVerificationCases(stage, { cwd, env }) {
  if (!CASE_STAGES.has(stage)) throw new Error('Unsupported verification case stage');
  const { stages } = readCaseManifest(cwd);
  const reporterDirectory = mkdtempSync(path.join(os.tmpdir(), 'institute-verification-cases-'));
  const reportPath = path.join(reporterDirectory, 'outcomes.json');
  try {
    const childEnv = { ...env, [CASE_REPORT_ENV]: reportPath };
    const args = ['run', stage];
    if (stage === 'test:ui') {
      args.push('--', '--forbid-only', '--reporter=list,./scripts/verification-playwright-reporter.mjs');
    } else {
      // A Node reporter set through NODE_OPTIONS is active even when npm supplies test files.
      childEnv.NODE_OPTIONS = [childEnv.NODE_OPTIONS, '--test-reporter=spec', '--test-reporter-destination=stdout',
        '--test-reporter=./scripts/verification-node-reporter.mjs', '--test-reporter-destination=stdout'].filter(Boolean).join(' ');
    }
    const windows = process.platform === 'win32';
    const result = spawnSync(windows ? process.env.ComSpec || 'cmd.exe' : 'npm',
      windows ? ['/d', '/s', '/c', `npm.cmd ${args.join(' ')}`] : args,
      { cwd, env: childEnv, stdio: 'inherit', windowsHide: true });
    if (result.error || result.status !== 0) {
      throw Object.assign(new Error(`${stage} test runner failed`), { exitCode: result.status || 1 });
    }

    let report;
    try {
      report = JSON.parse(readFileSync(reportPath, 'utf8'));
    } catch {
      throw new Error(`${stage} did not produce a readable case report for this execution`);
    }
    return verifyCaseReport(stage, stages.get(stage), report);
  } finally {
    rmSync(reportPath, { force: true });
    rmdirSync(reporterDirectory);
  }
}
