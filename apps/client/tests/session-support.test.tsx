// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.09: the test device on a busy machine. The delays are put in here, so each case is the same on an idle one:
//   * a step to the sign-in waits for the screen, however late it is;
//   * `settle` waits for work on another thread (crypto), however long that takes;
//   * a test that ran out of time does not take the next one down with it.
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { ServerAddressStore, parseServerAddress } from '../src/session/serverAddress';
import { Backend, Device, SERVER, SUBJECT, loadChunks } from './session-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let device: Device;

beforeAll(loadChunks);
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  new ServerAddressStore(localStorage).save(parseServerAddress(SERVER));
  device = new Device();
});
afterEach(async () => {
  await device.dispose();
  vi.restoreAllMocks();
});

/** Every crypto call takes `ms` longer, as on a machine whose other threads get no turn. */
function slowCrypto(ms: number) {
  const native = Object.getPrototypeOf(globalThis.crypto.subtle) as Record<string, (...a: unknown[]) => Promise<unknown>>;
  for (const name of ['digest', 'encrypt', 'decrypt', 'sign', 'generateKey'] as const) {
    const real = native[name] as (...a: unknown[]) => Promise<unknown>;
    vi.spyOn(native, name).mockImplementation(async (...a) => {
      await new Promise((r) => { setTimeout(r, ms); });
      return real.apply(globalThis.crypto.subtle, a);
    });
  }
}

it('leaves for the browser sign-in from a page whose sign-in screen is not there yet', async () => {
  device.install();
  const start = await device.open(new Backend(), { settle: false });
  expect(start.has('[data-action="signin-continue"]'), 'the screen comes later').toBe(false);
  expect(await device.leaveToSignIn(start)).not.toBe('');
});

it('settles only once slow crypto is done', async () => {
  slowCrypto(200);
  device.install();
  const start = await device.open(new Backend());
  expect(await device.leaveToSignIn(start), 'the address with its challenge').not.toBe('');
});

it('a test that ran out of time in the middle of a step leaves the next one a working app', async () => {
  device.install();
  // What the runner does at the time-out: the cleanup starts while the body of the test still runs.
  const start = await device.open(new Backend());
  const late = device.leaveToSignIn(start).then(() => 'went on', (e: Error) => e.message);
  await device.dispose();
  expect(await late).toBe('the test is over: its app is gone');

  device = new Device();
  device.install();
  await device.seedMail();
  expect((await device.signIn(new Backend())).text()).toContain(SUBJECT);
});
