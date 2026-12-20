// SPDX-License-Identifier: AGPL-3.0-only
// Mail runtimes of the shipped app (P8.33, docs/architecture/sync.md "Offline commands"): once a product session
// exists the app opens that session's local store (the organization's profile on the verified server; a "public
// computer" session in memory only, ADR-0022) and starts one MailRuntime per mailbox account found there, with the
// browser's `online` event as the reconnect hint. So a Send pressed offline (a `pending_send` draft in the store) and
// pending outbox actions leave on the first run with a connection — the periodic tick, the `online` event — instead
// of waiting for a harness that only tests construct. The accounts are the store's active (not disabled) mailboxes;
// a local draft always belongs to one of the store's accounts. Every pass first seeds the store from the backend's
// account list (`GET /v1/accounts`, P8 review r1), so a fresh profile — a first sign-in on this device, any sign-in
// after the sign-out wipe — starts syncing the accounts connected elsewhere or just now in onboarding; without a
// connection (or on an older server) the pass goes on with what the store already holds.
// The organization comes from `GET /v1/me`; when that fails (no connection) the bootstrap retries on the next
// `online` event or tick, and every hint and tick also rescans the accounts. `stop()` (unmount, another session)
// stops every runtime, removes the listeners and closes the store; `stop('signOut')` (the session ended: sign-out,
// a device sign-out, a refused refresh) instead wipes it — rows purged, profile keys dropped, the file deleted — the
// ADR-0002 sign-out default (P8 review r1).
// P10.13: a push wake-up (the service worker forwards it, `wakeUps`) is one more hint: decoded, deduplicated by event
// ID, then a pass plus a delta run of every account's runtime (the change feed carries the truth, never the push).
// P10.14: `organizationId` names the organization the store was opened for, so the app's mail views act in it.
// P8.35: every persistent profile a session opens is recorded (`profiles`, src/store/knownProfiles.ts); a session that
// never learned its organization (offline after a reload) wipes on sign-out every profile recorded for its server, each
// opened by its stored key, so cached mail and keys never outlive the sign-out. A "public computer" session neither
// records nor wipes persistent profiles.
// P8.36: a profile opened before that record existed is named nowhere, and its file name is a hash, so it cannot be
// tied to a server; the same offline sign-out therefore also wipes every persistent profile on the device that no
// record names (keys dropped, file deleted, `wipeProfiles`) — a recorded profile of another server stays. The local
// store is a rebuildable cache (ADR-0002), so an unrecorded cache of another server is wiped rather than kept; a
// profile of another server still holding a draft, a queued send or an outbox action is kept (P8 review r1: that work
// exists only here). P8.38: every profile is stamped with its server, so an unrecorded profile stamped with this
// server is wiped even with such work; one from before the stamp cannot be tied to a server and is wiped too (KR45).
import type { AccountSummary, ApiClient } from '../generated/api';
import type { ServerIdentity } from '../session/handshake';
import { profileFor } from '../session/handshake';
import { openSessionStore, type LocalStoreClient } from '../store/client';
import { profileKey } from '../store/profile';
import type { KnownProfiles } from '../store/knownProfiles';
import type { MailboxAccount } from '../store/importance';
import type { DraftApi } from '../sync/drafts';
import type { EnvelopeApi } from '../sync/envelopes';
import type { SyncApi } from '../sync/engine';
import type { OutboxApi } from '../sync/outbox';
import { createWakeUpHandler, parseWakeUp, type WakeUpSource } from '../sync/push';
import { type ConnectivityEvents, MailRuntime, type MailRuntimeOptions, type RuntimeStoreCaller } from '../sync/runtime';

/** The store the app's runtimes use (the store Worker client, or a test double). */
export type MailRuntimeStore = Pick<LocalStoreClient, 'open' | 'close' | 'signOut'> & Partial<Pick<LocalStoreClient, 'wipeProfiles'>> & RuntimeStoreCaller & {
  call(method: 'listAccounts'): Promise<MailboxAccount[]>;
  call(method: 'upsertAccount', account: AccountSummary): Promise<void>;
};

export type MailRuntimeApi = SyncApi & OutboxApi & DraftApi & EnvelopeApi & Pick<ApiClient, 'getMe' | 'listAccounts'>;

export interface MailRuntimesOptions {
  api: MailRuntimeApi;
  store: MailRuntimeStore;
  server: ServerIdentity;
  publicComputer: boolean;
  /** Connectivity hints (`window` in the app). */
  connectivity?: ConnectivityEvents;
  /** Push wake-ups of this device (the platform adapter, P10.13). */
  wakeUps?: WakeUpSource;
  /** Run period of each runtime and of the bootstrap retry (default 30 s). */
  intervalMs?: number;
  timers?: MailRuntimeOptions['timers'];
  /** Called after a run changed what the user sees. */
  onChange?(): void;
  /** The device's record of persistent profiles (P8.35; the app: `localStorage`). Without it only an opened or known profile is wiped. */
  profiles?: KnownProfiles;
  /** The previous session's `closed` on the same store: this one opens the store only after it settled. */
  after?: Promise<unknown>;
}

export interface MailRuntimes {
  /** Settles after the first pass that opened the store and started the runtimes found (or on `stop()`). */
  readonly ready: Promise<readonly MailRuntime[]>;
  readonly runtimes: readonly MailRuntime[];
  /** The organization `GET /v1/me` named (the store's profile); null until the bootstrap learned it. */
  readonly organizationId: string | null;
  /** Settles once `stop()` was called and the store, if this session opened it, was closed (or wiped). */
  readonly closed: Promise<void>;
  /**
   * Stops every runtime. `close` (default: unmount, a session change) keeps the local cache; `signOut` (the session
   * ended) wipes it (ADR-0002: sign-out deletes the local cache by default), opening the session's profile first when
   * the organization is known but the store was not open yet, and every recorded profile of the server when it is not.
   */
  stop(mode?: 'close' | 'signOut'): void;
}

const DEFAULT_INTERVAL_MS = 30_000;

/**
 * Opens the session's store and keeps one runtime per account running. The bootstrap (`GET /v1/me`, store open) and
 * the account scan repeat on every `online` hint and tick until `stop()`: a failed bootstrap (no connection) is retried,
 * and an account the backend lists later (connected in onboarding or on another device) gets its runtime.
 */
export function startMailRuntimes(o: MailRuntimesOptions): MailRuntimes {
  const timers = o.timers ?? globalThis;
  const interval = o.intervalMs ?? DEFAULT_INTERVAL_MS;
  const runtimes: MailRuntime[] = [];
  const started = new Set<string>();
  let organizationId: string | null = null;
  let stopped = false;
  let opened = false;
  let pass: Promise<boolean> | null = null;
  let again = false;
  let settle: (r: readonly MailRuntime[]) => void = () => undefined;
  const ready = new Promise<readonly MailRuntime[]>((res) => { settle = res; });
  let markClosed: () => void = () => undefined;
  const closed = new Promise<void>((res) => { markClosed = res; });

  /** One bootstrap + scan; true when the store is open and every account found has its runtime. */
  const once = async (): Promise<boolean> => {
    await o.after?.catch(() => undefined);
    if (stopped) return true;
    if (organizationId === null) {
      const me = await o.api.getMe();
      if (stopped) return true;
      organizationId = me.organization_id;
    }
    if (!opened) {
      const profile = profileFor(o.server, organizationId);
      await openSessionStore(o.store, profile, { publicComputer: o.publicComputer });
      opened = true;
      if (!o.publicComputer) o.profiles?.remember(profile);
    }
    if (stopped) return true;
    const listed = await o.api.listAccounts({ organizationId }).catch(() => null);
    if (stopped) return true;
    // Revision-guarded upsert: a summary older than what the change feed already stored changes nothing.
    for (const a of listed?.accounts ?? []) await o.store.call('upsertAccount', a);
    if (stopped) return true;
    const accounts = await o.store.call('listAccounts');
    if (stopped) return true;
    for (const { accountId } of accounts) {
      if (started.has(accountId)) continue;
      started.add(accountId);
      const rt = new MailRuntime({
        api: o.api,
        store: o.store,
        accountId,
        organizationId,
        intervalMs: interval,
        ...(o.connectivity ? { connectivity: o.connectivity } : {}),
        ...(o.timers ? { timers: o.timers } : {}),
        ...(o.onChange ? { onChange: o.onChange } : {}),
      });
      runtimes.push(rt);
      void rt.start();
    }
    return true;
  };

  /** Single-flight: a hint during a pass runs one more pass after it. */
  const run = (): Promise<boolean> => {
    if (pass) {
      again = true;
      return pass;
    }
    pass = (async () => {
      for (;;) {
        again = false;
        const ok = await once().catch(() => false);
        if (!again || stopped) return ok;
      }
    })().then((ok) => {
      pass = null;
      if (ok || stopped) settle(runtimes);
      return ok;
    });
    return pass;
  };

  const onHint = (): void => {
    if (!stopped) void run();
  };
  const timer = timers.setInterval(onHint, interval);
  o.connectivity?.addEventListener('online', onHint);
  const onWake = createWakeUpHandler(() => {
    if (stopped) return;
    void run();
    for (const rt of runtimes) void rt.kick();
  });
  const stopWakeUps = o.wakeUps?.onPushWakeUp((payload) => {
    const w = parseWakeUp(payload);
    if (w) onWake(w);
  });
  void run();

  return {
    ready,
    runtimes,
    get organizationId() {
      return organizationId;
    },
    closed,
    stop(mode = 'close') {
      if (stopped) return;
      stopped = true;
      timers.clearInterval(timer as never);
      o.connectivity?.removeEventListener('online', onHint);
      stopWakeUps?.();
      for (const rt of runtimes) rt.stop();
      settle(runtimes);
      const end = async (): Promise<void> => {
        await (pass ?? Promise.resolve(true));
        if (mode === 'signOut') {
          if (organizationId !== null) {
            const profile = profileFor(o.server, organizationId);
            if (!opened) {
              await openSessionStore(o.store, profile, { publicComputer: o.publicComputer });
              opened = true;
            }
            await o.store.signOut('delete');
            if (!o.publicComputer) o.profiles?.forget(profile);
          } else if (!o.publicComputer && o.profiles) {
            // The organization was never learned: wipe every persistent profile recorded for this server.
            for (const org of o.profiles.organizations(o.server.instanceId)) {
              const profile = profileFor(o.server, org);
              try {
                await openSessionStore(o.store, profile, { publicComputer: false });
                await o.store.signOut('delete');
                o.profiles.forget(profile);
              } catch {
                // This one stays recorded; the others are still wiped.
              }
            }
            // P8.36: profiles opened before the record existed (no record names them) are wiped by their file.
            if (o.store.wipeProfiles) {
              const keep = await Promise.all(o.profiles.all().map((p) => profileKey(p)));
              await o.store.wipeProfiles(keep, o.server.instanceId).catch(() => undefined);
            }
          }
        } else if (opened) {
          await o.store.close();
        }
      };
      void end().catch(() => undefined).then(() => markClosed());
    },
  };
}
