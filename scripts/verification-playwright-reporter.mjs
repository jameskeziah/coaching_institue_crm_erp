import { caseSourceFile, writeCaseReport } from './verification-case-events.mjs';

function describeCase(test) {
  return {
    file: test.parent.type === 'file' ? caseSourceFile(test.location.file) : null,
    title: test.title,
    project: test.parent.project()?.name,
  };
}

export default class VerificationPlaywrightReporter {
  discovered;
  records = [];
  hasError = false;
  finished = false;

  onBegin(_config, suite) {
    this.discovered = suite.allTests().map(describeCase);
  }

  onError() {
    this.hasError = true;
  }

  onTestEnd(test, result) {
    let status = 'FAILED';
    if (result.status === 'passed' && test.expectedStatus === 'passed') status = 'PASSED';
    else if (result.status === 'skipped') status = 'SKIPPED';
    else if (result.status === 'interrupted') status = 'CANCELLED';
    this.records.push({ ...describeCase(test), status });
  }

  onEnd(result) {
    this.finished = result.status === 'passed';
  }

  onExit() {
    writeCaseReport({
      runner: 'playwright:chromium',
      complete: !this.hasError && this.finished,
      discovered: this.discovered,
      records: this.records,
    });
  }
}
