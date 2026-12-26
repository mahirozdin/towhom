// SPDX-License-Identifier: AGPL-3.0-only
// Server selection on the sign-in screen (P6.06): parse the address, bind the network layer to it, run the
// capability handshake and only then remember the address on this device. A refused address is never cached.
// Checks can overlap (P6.13): only the latest remembering check of a store may save, so a stale handshake for
// server A that answers after the check for server B started never overwrites B (or saves A when B was refused).
// Tabs on the same origin have their own store objects but share the storage (P6.16): every remembering check
// also claims a shared token there, so a slow check in one tab never saves over a newer check from another tab.
// P16 review r1: the surface first admits the chosen origin (the desktop page CSP); 'reload' ends the check unsent.
// P16 review r2: a remembered address is reported to the surface (`remembered`), which keeps its origin admitted.
// P16.28: the surface keeps the origin before the address is saved; when it cannot (Electron: server-origin.json not
// replaced, e.g. a locked file on Windows) the check fails with ServerNotRemembered and nothing is saved, so a restart
// never finds an address the page CSP does not admit.
// P16 review r1: keeping the origin and saving the address is one commit, run one at a time per store. A commit
// that started (the latest check at that moment) always saves once the surface kept its origin, even when a newer
// check began meanwhile; a newer passing check commits after it. So the saved address is always the last one kept.
import type { BackendAdmission } from '../platform/adapter';
import { createBackendClient } from '../sync/network';
import { type ServerIdentity, handshake } from './handshake';
import { type ServerAddressStore, endpointFor, officialBackendAddress, parseServerAddress } from './serverAddress';

/**
 * The loaded page cannot reach the chosen server yet (P16 review r1): the surface admitted its origin for the next
 * load (Electron: the page CSP the shell serves). Nothing was sent and nothing remembered.
 */
export class PageReloadRequired extends Error {
  constructor() {
    super('the page must reload to reach this server');
    this.name = 'PageReloadRequired';
  }
}

/**
 * The handshake passed but the surface could not keep the server's origin (P16.28; Electron: the page CSP file could
 * not be written): the address was not saved and the previously saved server stays in use.
 */
export class ServerNotRemembered extends Error {
  constructor(options?: { cause?: unknown }) {
    super('the surface could not keep this server', options);
    this.name = 'ServerNotRemembered';
  }
}

/** This page never reaches the chosen server (P22.19): a browser page whose policy does not name it. Nothing was sent. */
export class ServerElsewhere extends Error {
  constructor() {
    super('this page cannot reach another server');
    this.name = 'ServerElsewhere';
  }
}

/** Tells the surface the server to keep (PlatformAdapter.rememberBackend); a failure is a ServerNotRemembered. */
export async function keepBackend(remembered: ((origin: string | null) => Promise<void>) | undefined, origin: string | null) {
  if (!remembered) return;
  try {
    await remembered(origin);
  } catch (cause) {
    throw new ServerNotRemembered({ cause });
  }
}

export type AdmitBackend = (origin: string | null) => Promise<BackendAdmission>;

export interface ConnectDeps {
  store: ServerAddressStore;
  pageOrigin: string;
  /** Build-time official backend (default VITE_TOWHOM_BACKEND or /api). */
  official?: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Remember the address on this device after the handshake (default true; false when only re-verifying). */
  remember?: boolean;
  /** Asks the surface to let the page reach the server first (PlatformAdapter.admitBackend); omitted = not asked. */
  admit?: AdmitBackend;
  /**
   * Told the origin (null = official) before the address is remembered (PlatformAdapter.rememberBackend, P16 review
   * r2); a failure fails the check with ServerNotRemembered and nothing is saved (P16.28).
   */
  remembered?: (origin: string | null) => Promise<void>;
}

/** Latest remembering check per address store; a check saves only while it is still the latest. */
const latestCheck = new WeakMap<ServerAddressStore, number>();
/** The pending keep-and-save commit per address store; commits run in order. */
const commits = new WeakMap<ServerAddressStore, Promise<unknown>>();

/** Runs `commit` after the store's earlier commits settle; its own outcome is returned. */
function serialCommit(store: ServerAddressStore, commit: () => Promise<void>): Promise<void> {
  const run = (commits.get(store) ?? Promise.resolve()).then(commit);
  commits.set(store, run.catch(() => undefined));
  return run;
}

/**
 * Verifies the typed address (empty = official) and remembers it. Throws ServerAddressError, HandshakeError,
 * PageReloadRequired, ServerElsewhere or ServerNotRemembered.
 */
export async function connectToServer(input: string, deps: ConnectDeps): Promise<ServerIdentity> {
  const remember = deps.remember ?? true;
  const check = remember ? (latestCheck.get(deps.store) ?? 0) + 1 : 0;
  if (remember) latestCheck.set(deps.store, check);
  const token = remember ? deps.store.beginCheck() : undefined;
  try {
    const address = parseServerAddress(input);
    const endpoint = endpointFor(address, deps.pageOrigin, deps.official ?? officialBackendAddress());
    const origin = address.kind === 'custom' ? endpoint.origin : null;
    const admission = await deps.admit?.(origin);
    if (admission === 'reload') throw new PageReloadRequired();
    if (admission === 'elsewhere') throw new ServerElsewhere();
    const client = createBackendClient(endpoint, deps.fetch ? { fetch: deps.fetch } : {});
    const server = await handshake(address, endpoint, client, deps.signal);
    const latest = () => latestCheck.get(deps.store) === check && deps.store.isLatestCheck(token);
    if (remember) {
      await serialCommit(deps.store, async () => {
        // a newer check began before this commit: it tells the surface its own server, or keeps the saved one
        if (!latest()) return;
        await keepBackend(deps.remembered, origin);
        // the surface keeps this origin now: save it even if a newer check began meanwhile (it commits after)
        deps.store.save(address);
      });
    }
    return server;
  } finally {
    deps.store.endCheck(token);
  }
}
