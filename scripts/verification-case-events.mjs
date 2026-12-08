import { writeFileSync } from 'node:fs';
import path from 'node:path';

export const CASE_REPORT_ENV = 'A2A_CASE_REPORT_PATH';

export function caseSourceFile(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return null;
  const relative = path.relative(process.cwd(), file).split(path.sep).join('/');
  return relative && !relative.startsWith('../') && relative !== '..' && !path.isAbsolute(relative)
    ? relative
    : null;
}

export function writeCaseReport(report) {
  const destination = process.env[CASE_REPORT_ENV];
  if (!destination || !path.isAbsolute(destination)) throw new Error('Verification case report destination is missing');
  writeFileSync(destination, JSON.stringify(report), { flag: 'wx', mode: 0o600 });
}
