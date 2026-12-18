// SPDX-License-Identifier: AGPL-3.0-only
// P6.08 acceptance (unit): the IPC allowlist (src/ipc.cjs) and the preload bridge (src/preload.cjs).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { INVOKE_CHANNELS, EVENT_CHANNELS, registerIpc, IpcRefusedError } = require('../src/ipc.cjs');

const PROFILE = 'p-' + '0123456789abcdef'.repeat(2);
const appFrame = { url: 'app://towhom/index.html', parent: null };

function fakeIpcMain() {
  const handlers = new Map();
  return { handlers, handle: (ch, fn) => handlers.set(ch, fn) };
}
function allHandlers(calls) {
  const out = {};
  for (const ch of Object.keys(INVOKE_CHANNELS)) out[ch] = (...a) => (calls.push([ch, ...a]), `ok:${ch}`);
  return out;
}

test('only the allowlisted channels get a handler', () => {
  const ipc = fakeIpcMain();
  registerIpc(ipc, allHandlers([]));
  assert.deepEqual([...ipc.handlers.keys()].sort(), Object.keys(INVOKE_CHANNELS).sort());
  assert.deepEqual(Object.keys(INVOKE_CHANNELS).sort(), [
    'auth:take-callback', 'server:admit', 'server:commit', 'shell:open-external', 'shell:open-system-browser', 'vault:create',
    'vault:drop', 'vault:load', 'vault:status',
  ]);
});

test('a missing or extra handler fails at start-up', () => {
  const h = allHandlers([]);
  delete h['vault:drop'];
  assert.throws(() => registerIpc(fakeIpcMain(), h), /allowlist exactly/);
  assert.throws(() => registerIpc(fakeIpcMain(), { ...allHandlers([]), 'fs:read': () => 1 }), /allowlist exactly/);
});

test('calls from a foreign origin or a subframe are refused before the handler runs', async () => {
  const ipc = fakeIpcMain();
  const calls = [];
  registerIpc(ipc, allHandlers(calls));
  const status = ipc.handlers.get('vault:status');
  assert.equal(await status({ senderFrame: appFrame }), 'ok:vault:status');
  for (const ev of [
    { senderFrame: { url: 'https://evil.test/', parent: null } },
    { senderFrame: { url: 'app://towhom/index.html', parent: appFrame } },
    { senderFrame: { url: 'app://evil/index.html', parent: null } },
    { senderFrame: null },
    {},
  ]) {
    await assert.rejects(status(ev), (e) => e instanceof IpcRefusedError && /untrusted sender/.test(e.message));
  }
  assert.equal(calls.length, 1);
});

test('arguments must match the channel shape', async () => {
  const ipc = fakeIpcMain();
  const calls = [];
  registerIpc(ipc, allHandlers(calls));
  const ev = { senderFrame: appFrame };
  assert.equal(await ipc.handlers.get('vault:load')(ev, PROFILE), 'ok:vault:load');
  for (const bad of [[], ['../../etc/passwd'], ['p-XYZ'], [PROFILE, 'extra'], [{ toString: () => PROFILE }], [PROFILE.toUpperCase()]]) {
    await assert.rejects(ipc.handlers.get('vault:create')(ev, ...bad), /bad arguments/, JSON.stringify(bad));
  }
  await assert.rejects(ipc.handlers.get('vault:status')(ev, 'x'), /bad arguments/);
  await assert.rejects(ipc.handlers.get('shell:open-external')(ev, 'x'.repeat(9000)), /bad arguments/);
  await assert.rejects(ipc.handlers.get('shell:open-external')(ev, 42), /bad arguments/);
  // server:admit takes one string ('' = the official backend); the origin itself is validated by its handler
  assert.equal(await ipc.handlers.get('server:admit')(ev, ''), 'ok:server:admit');
  for (const bad of [[], [42], ['x'.repeat(9000)], ['https://a.example', 'extra'], [null]]) {
    await assert.rejects(ipc.handlers.get('server:admit')(ev, ...bad), /bad arguments/, JSON.stringify(bad));
  }
  assert.equal(await ipc.handlers.get('server:commit')(ev, 'https://a.example'), 'ok:server:commit');
  for (const bad of [[], [42], ['x'.repeat(9000)], ['https://a.example', 'extra'], [null]]) {
    await assert.rejects(ipc.handlers.get('server:commit')(ev, ...bad), /bad arguments/, JSON.stringify(bad));
  }
  assert.deepEqual(calls, [['vault:load', PROFILE], ['server:admit', ''], ['server:commit', 'https://a.example']]);
});

test('the preload exposes exactly the allowlisted channels as named functions, no ipcRenderer or generic invoke', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload.cjs'), 'utf8');
  let exposed = null;
  const invoked = [];
  const listened = [];
  const electron = {
    contextBridge: { exposeInMainWorld: (name, api) => (exposed = { name, api }) },
    ipcRenderer: {
      invoke: (ch, ...a) => (invoked.push([ch, ...a]), Promise.resolve(null)),
      on: (ch) => listened.push(ch),
      removeListener: () => {},
    },
  };
  const sandboxRequire = (m) => {
    if (m !== 'electron') throw new Error(`sandboxed preload may not require ${m}`);
    return electron;
  };
  vm.runInNewContext(src, { require: sandboxRequire, process: { versions: { electron: '45', chrome: '1' } } });
  assert.equal(exposed.name, 'towhomShell');
  const api = exposed.api;
  assert.equal(api.kind, 'electron');
  // Walk the exposed object: every function, called once, must hit exactly one allowlisted channel.
  const fns = [];
  const walk = (o, prefix) => {
    for (const [k, v] of Object.entries(o)) {
      if (typeof v === 'function') fns.push([`${prefix}${k}`, v]);
      else if (v && typeof v === 'object') walk(v, `${prefix}${k}.`);
    }
  };
  walk(api, '');
  assert.ok(!fns.some(([n]) => /invoke|send|ipc|require/i.test(n)), fns.map(([n]) => n).join(','));
  for (const [name, fn] of fns) {
    if (name === 'onAuthCallback') continue;
    fn(PROFILE);
  }
  const unsub = api.onAuthCallback(() => {});
  assert.equal(typeof unsub, 'function');
  assert.deepEqual([...new Set(invoked.map(([ch]) => ch))].sort(), Object.keys(INVOKE_CHANNELS).sort());
  assert.deepEqual(listened, [...EVENT_CHANNELS]);
});
