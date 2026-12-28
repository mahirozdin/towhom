// SPDX-License-Identifier: AGPL-3.0-only
// The reporter of a live run (P23.01c): surface, step number, pass or fail. An error text can quote the page, which may show
// somebody's mail, so it goes to infra/compose/live/.state/walk.log and never to the terminal.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Reporter, TestCase, TestError, TestResult } from '@playwright/test/reporter';

export default class LiveReporter implements Reporter {
  constructor(private readonly options: { state?: string } = {}) {}

  private keep(errors: readonly TestError[]): void {
    const { state } = this.options;
    if (state && errors.length > 0) appendFileSync(join(state, 'walk.log'), `${errors.map((e) => e.stack ?? e.message ?? e.value ?? '').join('\n')}\n`, { mode: 0o600 });
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    this.keep(result.errors);
    const step = /^\d+/.exec(test.title)?.[0] ?? '?';
    console.log(`${test.parent.project()?.name ?? ''} step ${step} ${result.status === 'passed' ? 'PASS' : result.status === 'skipped' ? 'NOT RUN' : 'FAIL'}`);
  }

  /** What a step says is dropped, except two forms, which no mail can take: what the peer is to send or to confirm now (live-run.ts). */
  onStdOut(chunk: string | Buffer): void {
    const ask = /^(the peer sends now: [A-Za-z]{1,20}(?: [a-z0-9]{1,10}){0,2}|the peer confirms now: (?:web|desktop) \d{1,2} [0-9a-f]{4})\n$/.exec(chunk.toString())?.[1];
    if (ask) console.log(ask);
  }

  onError(error: TestError): void {
    this.keep([error]);
    console.log('the run itself FAILED');
  }

  /** Else Playwright adds a reporter of its own, which prints error texts. */
  printsToStdio(): boolean {
    return true;
  }
}
