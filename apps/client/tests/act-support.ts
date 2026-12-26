// SPDX-License-Identifier: AGPL-3.0-only
// How a test over the whole app waits (P22.09), the same on an idle and on a busy machine:
//   * work on other threads (crypto, WebAssembly) is counted and waited for; only turns of the event loop are guessed;
//   * `step` is `act` for such a test: once the test is over it fails, so a test that ran out of time cannot open an
//     `act` over the next test's. React would render nothing for the rest of the file.
import { act } from 'react';
import { vi } from 'vitest';

// A test here is a whole visit to the app (sign in, mail, sign in again): one to two seconds of work, several times that
// on a machine that shares its processors. The limit is for a test that hangs; nothing waits for it to pass.
vi.setConfig({ testTimeout: 30_000 });

let elsewhere = 0;
let ended = 0;
/** Whether something runs on another thread now. */
export const busyElsewhere = () => elsewhere > 0;
/** How much work on other threads has ended so far. */
export const endedElsewhere = () => ended;
/** Work on another thread: it takes as long as the machine is busy. */
export async function counted<T>(work: Promise<T>): Promise<T> {
  elsewhere++;
  try {
    return await work;
  } finally {
    elsewhere--;
    ended++;
  }
}

const subtle = globalThis.crypto.subtle as unknown as Record<string, unknown>;
const native = Object.getPrototypeOf(subtle) as Record<string, (...a: unknown[]) => Promise<unknown>>;
for (const name of ['digest', 'encrypt', 'decrypt', 'sign', 'generateKey', 'importKey', 'deriveBits']) {
  Object.defineProperty(subtle, name, {
    configurable: true, writable: true,
    value: (...a: unknown[]) => counted((native[name] as (...x: unknown[]) => Promise<unknown>).apply(subtle, a)),
  });
}

/** `n` turns of the event loop in which nothing runs on another thread. */
export async function idleTurns(n: number): Promise<void> {
  for (let i = 0; i < n;) {
    await new Promise((res) => setTimeout(res, 0));
    if (!busyElsewhere()) i++;
  }
}

/** The `act` that runs now, and whether the test is over. */
let running: Promise<void> = Promise.resolve();
let over = false;
export type Step = (work: () => unknown) => Promise<void>;
/** `act` for the cleanup, which runs when the test is over. */
export const cleanUpStep: Step = (work) => {
  const done = (async () => { await act(async () => { await work(); }); })();
  running = done.catch(() => undefined);
  return done;
};
export const step: Step = async (work) => {
  if (over) throw new Error('the test is over: its app is gone');
  await cleanUpStep(work);
};

export function startSteps(): void {
  over = false;
}
/** Before the cleanup: a test that ran out of time is still in a step of its own. Lets that end, and the test with it. */
export async function endSteps(): Promise<void> {
  over = true;
  await running;
  await new Promise((res) => setImmediate(res));
}
