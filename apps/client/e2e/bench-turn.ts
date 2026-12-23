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
// The time limit counts from the last step of the run (any new mark, also one that does not shorten this surface's own
// wait), not from the start of the wait: on a loaded host the surfaces before it may together take longer than any one of
// them, and only a run that stands still fails.
// Without BENCH_TURN_DIR (a bench run by hand, the release gate) it returns at once.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface BenchTurn { dir: string | undefined; id: string | undefined; timeoutMs?: number; pollMs?: number }

export async function benchTurn(o: BenchTurn = { dir: process.env['BENCH_TURN_DIR'], id: process.env['BENCH_TURN_ID'] }): Promise<void> {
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
  let steps = -1;
  let end = 0;
  for (let now = waiting(); now.length > 0; now = waiting()) {
    const made = marks.filter(has).length;
    if (made !== steps) {
      steps = made;
      end = Date.now() + timeoutMs;
    }
    if (Date.now() > end) throw new Error(`bench turn of ${String(id)} did not come: no step for ${timeoutMs} ms; still waiting for ${now.join(', ')}`);
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
