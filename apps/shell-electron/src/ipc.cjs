// SPDX-License-Identifier: AGPL-3.0-only
// Strict IPC allowlist (ADR-0001, .claude/rules/shells.md). The renderer reaches the main process only through these
// invoke channels, each with a fixed argument shape; nothing else is registered, so any other channel has no
// handler. Every call is checked: the sender must be the app's own top frame on app://towhom (never a subframe or a
// foreign page), and the arguments must match the channel's validator, otherwise the call is refused before the
// handler runs. preload.cjs exposes exactly these channels as named functions (no generic invoke reaches the page);
// tests/ipc.test.cjs proves both lists stay equal.
'use strict';
const { isAppUrl } = require('./policy.cjs');

const PROFILE_RE = /^p-[0-9a-f]{32}$/;
const MAX_URL = 8192;

const isProfile = (v) => typeof v === 'string' && PROFILE_RE.test(v);
const isUrl = (v) => typeof v === 'string' && v.length > 0 && v.length <= MAX_URL;
const none = (args) => args.length === 0;
const one = (check) => (args) => args.length === 1 && check(args[0]);

/** invoke channel → argument validator. The only main-process entry points the renderer has. */
const INVOKE_CHANNELS = Object.freeze({
  'vault:status': none,
  'vault:load': one(isProfile),
  'vault:create': one(isProfile),
  'vault:drop': one(isProfile),
  'shell:open-external': one(isUrl),
  'shell:open-system-browser': one(isUrl),
  'auth:take-callback': none,
  // the server origin the user chose ('' = the official backend); serverOrigin.cjs validates the origin itself
  'server:admit': one((v) => typeof v === 'string' && v.length <= MAX_URL),
  // the server address the client remembered after its handshake passed (P16 review r2; same shape as server:admit)
  'server:commit': one((v) => typeof v === 'string' && v.length <= MAX_URL),
});

/** main → renderer events (webContents.send). */
const EVENT_CHANNELS = Object.freeze(['auth:callback']);

class IpcRefusedError extends Error {
  constructor(channel, why) {
    super(`ipc ${channel}: refused (${why})`);
    this.name = 'IpcRefusedError';
  }
}

/** The sender is the app's own top-level frame (not a subframe, not another origin). */
function trustedSender(event) {
  const frame = event && event.senderFrame;
  if (!frame || typeof frame.url !== 'string') return false;
  if (frame.parent) return false;
  return isAppUrl(frame.url);
}

/**
 * Registers one handler per allowlisted channel on `ipcMain`. `handlers` must cover the allowlist exactly: a missing
 * or extra handler is a programming error and throws here, at start-up.
 */
function registerIpc(ipcMain, handlers) {
  const names = Object.keys(handlers).sort();
  const allowed = Object.keys(INVOKE_CHANNELS).sort();
  if (names.join('|') !== allowed.join('|')) {
    throw new Error(`ipc: handlers must match the allowlist exactly (got ${names.join(', ')})`);
  }
  for (const channel of allowed) {
    const validate = INVOKE_CHANNELS[channel];
    const handler = handlers[channel];
    ipcMain.handle(channel, async (event, ...args) => {
      if (!trustedSender(event)) throw new IpcRefusedError(channel, 'untrusted sender');
      if (!validate(args)) throw new IpcRefusedError(channel, 'bad arguments');
      return handler(...args);
    });
  }
  return allowed;
}

module.exports = { INVOKE_CHANNELS, EVENT_CHANNELS, PROFILE_RE, IpcRefusedError, trustedSender, registerIpc };
