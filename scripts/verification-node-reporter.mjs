import { caseSourceFile, writeCaseReport } from './verification-case-events.mjs';

export default async function* reportCases(events) {
  const records = [];
  let summary;
  let valid = true;

  for await (const { type, data } of events) {
    if (type === 'test:summary' && !data.file) {
      if (summary) valid = false;
      summary = data;
    }
    if (type !== 'test:pass' && type !== 'test:fail') continue;

    if (summary || data.nesting !== 0 || data.details?.type !== 'test') valid = false;
    let status = type === 'test:pass' ? 'PASSED' : 'FAILED';
    if (data.todo) status = 'TODO';
    else if (data.skip) status = 'SKIPPED';
    else if (data.details?.error?.failureType === 'cancelledByParent') status = 'CANCELLED';
    records.push({ file: caseSourceFile(data.file), title: data.name, status });
  }

  const counts = summary?.counts;
  const complete = valid && summary?.success === true && counts?.tests === records.length &&
    counts.topLevel === records.length && counts.passed === records.length && counts.suites === 0 &&
    counts.failed === 0 && counts.cancelled === 0 && counts.skipped === 0 && counts.todo === 0;
  writeCaseReport({ runner: 'node:test', complete, records });
}
