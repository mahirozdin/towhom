// SPDX-License-Identifier: AGPL-3.0-only
// P17.26 — turn-taking of the benches in verify:smoke. Seeding a store takes one to three minutes per surface and is not
// measured, so infra/smoke/run.sh starts every bench surface at once, beside the functional e2e. A surface calls
// `benchTurn` when it has seeded and measures only after it returns: the functional e2e and the self-host image builds
// are over, no surface is seeding any more and every surface before it has ended. Only the self-host e2e, which mostly
// waits for mail, may still run beside a measurement.
// The run's directory (BENCH_TURN_DIR), whose marks are empty files:
//   order       the surface ids, one per line, in measuring order (run.sh)
//   quiet       the functional lanes, the image build and all seeding are over; the timed UX scenarios run next (run.sh)
//   open        those are over too: the first bench may measure (run.sh)
//   ready-<id>  this surface has seeded (benchTurn)
//   done-<id>   this surface's process has ended, however it ended (run.sh)
// and one kind of file that grows:
//   progress-<lane>  the log of a functional lane (a link, run.sh), one line per test: the lane still moves
// The time limit counts from the last step of the run (any new mark, also one that does not shorten this surface's own
// wait, and any growth of a lane's log), not from the start of the wait: on a loaded host the surfaces before it may
// together take longer than any one of them, one functional lane alone may take longer than the limit, and only a run that
// stands still fails. `extend` is told at every step how long the whole wait may now last, counted from its start, so that
// the time limit of the calling test covers its own work only.
// Without BENCH_TURN_DIR (a bench run by hand, the release gate) it returns at once.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface BenchTurn { dir: string | undefined; id: string | undefined; timeoutMs?: number; pollMs?: number }

export async function benchTurn(
  o: BenchTurn = { dir: process.env['BENCH_TURN_DIR'], id: process.env['BENCH_TURN_ID'] },
  extend: (ms: number) => void = () => undefined,
): Promise<void> {
  const { dir, id, timeoutMs = 1_000_000, pollMs = 100 } = o;
  if (!dir) return;
  const order = readFileSync(join(dir, 'order'), 'utf8').split('\n').filter((l) => l !== '');
  const mine = id === undefined ? -1 : order.indexOf(id);
  if (mine < 0) throw new Error(`bench turn: ${String(id)} is not in ${join(dir, 'order')}`);
  const has = (name: string) => existsSync(join(dir, name));
  writeFileSync(join(dir, `ready-${String(id)}`), '');
  const waiting = () => [
    ...(has('open') ? [] : ['the functional e2e']),
    ...order.filter((s, i) => !has(`done-${s}`) && (i < mine || !has(`ready-${s}`))),
  ];
  const marks = ['quiet', 'open', ...order.flatMap((s) => [`ready-${s}`, `done-${s}`])];
  // a link to a log that its lane has not started yet counts as an empty one
  const reported = () => readdirSync(dir).filter((f) => f.startsWith('progress-'))
    .map((f) => `${f}=${statSync(join(dir, f), { throwIfNoEntry: false })?.size ?? 0}`).sort().join(' ');
  const start = Date.now();
  let steps = '';
  let end = 0;
  for (let now = waiting(); now.length > 0; now = waiting()) {
    const made = `${marks.filter(has).length} ${reported()}`;
    if (made !== steps) {
      steps = made;
      end = Date.now() + timeoutMs;
      extend(end - start);
    }
    if (Date.now() > end) throw new Error(`bench turn of ${String(id)} did not come: no step for ${timeoutMs} ms; still waiting for ${now.join(', ')}`);
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
