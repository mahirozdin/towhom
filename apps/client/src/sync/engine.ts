// SPDX-License-Identifier: AGPL-3.0-only
// Sync engine (P6.04, blueprint §8.2/§8.3, ADR-0006): brings one mailbox account of the local store up to the
// backend's change feed. It reads pages through the generated client (network.ts, I-03) and hands each page to the
// store Worker, which applies it in one SQLite transaction together with the cursor (store/syncApply.ts). Rules:
//   - no cursor yet, or the account marked for resync → snapshot: the first page's cursor is the watermark, later
//     pages follow next_page_token, an interrupted snapshot resumes from its stored token;
//   - then /changes from the stored cursor, page after page, following next_cursor (never assuming seq + 1) until
//     has_more is false;
//   - cursor_expired (410) or a live-channel reset_required → resync (scoped to the account; local pending actions
//     are kept); a change page the store could not fully apply → resync;
//   - one run per account at a time; hints arriving during a run coalesce into one follow-up run (live frames are
//     hints: duplicate, late and lost ones are normal).
import { ApiError, type ApiClient } from '../generated/api';
import type { ChangePageResult, SnapshotPageResult, SyncState } from '../store/syncApply';
import type { ChangePage, Snapshot } from '../generated/api';

/** The store side the engine needs: the LocalStore itself, or the Worker client (storeClientSyncStore). */
export interface SyncStore {
  getSyncState(accountId: string): Promise<SyncState | null>;
  requestResync(accountId: string): Promise<void>;
  applySnapshotPage(accountId: string, page: Snapshot, first: boolean): Promise<SnapshotPageResult>;
  applyChangePage(accountId: string, page: ChangePage): Promise<ChangePageResult>;
}

export type SyncApi = Pick<ApiClient, 'getAccountSnapshot' | 'getAccountChanges'>;

export interface SyncEngineOptions {
  api: SyncApi;
  store: SyncStore;
  /** Organization the requests act in (the profile's organization). */
  organizationId?: string;
  /** Snapshot page size (backend default 100). */
  snapshotLimit?: number;
  /** Change page size (backend default 500). */
  changesLimit?: number;
  /** Upper bound of snapshots in one run, so a backend that keeps answering reset cannot loop forever. */
  maxSnapshotsPerRun?: number;
  /** New mail of a page that was just applied (P21.09); a run that stops later has told it already. */
  onArrived?(messageIds: readonly string[]): void;
  /** P25.05: the user's own folders may have changed: the feed said so, or a snapshot took the place of what it would have said. */
  onFolders?(): void;
}

export interface SyncReport {
  snapshotPages: number;
  changePages: number;
  /** Snapshots started in this run (bootstrap, reset, resync). */
  snapshots: number;
  applied: number;
  skipped: number;
}

export class SyncLoopError extends Error {
  constructor(accountId: string, snapshots: number) {
    super(`sync of account ${accountId} needed more than ${snapshots} snapshots in one run`);
    this.name = 'SyncLoopError';
  }
}

const isCursorExpired = (e: unknown) => e instanceof ApiError && e.code === 'cursor_expired';
/** A snapshot page token the backend no longer accepts: restart the snapshot from its first page. */
const isBadPageToken = (e: unknown) => e instanceof ApiError && (e.code === 'cursor_expired' || e.code === 'bad_request');

const emptyReport = (): SyncReport => ({ snapshotPages: 0, changePages: 0, snapshots: 0, applied: 0, skipped: 0 });

export class SyncEngine {
  private readonly running = new Map<string, Promise<SyncReport>>();
  private readonly again = new Set<string>();

  constructor(private readonly opts: SyncEngineOptions) {}

  /**
   * Syncs one account until it is current. While a run is in progress, further calls (hints) return the same
   * promise and schedule exactly one follow-up run after it.
   */
  sync(accountId: string): Promise<SyncReport> {
    const cur = this.running.get(accountId);
    if (cur) {
      this.again.add(accountId);
      return cur;
    }
    const run = (async () => {
      const total = emptyReport();
      try {
        do {
          this.again.delete(accountId);
          add(total, await this.runOnce(accountId));
        } while (this.again.has(accountId));
      } finally {
        this.running.delete(accountId);
        this.again.delete(accountId);
      }
      return total;
    })();
    this.running.set(accountId, run);
    return run;
  }

  /** The live channel said reset_required (or the cursor is known to be stale): resync the account. */
  async reset(accountId: string): Promise<SyncReport> {
    const pending = this.running.get(accountId);
    if (pending) await pending.catch(() => undefined);
    await this.opts.store.requestResync(accountId);
    return this.sync(accountId);
  }

  private async runOnce(accountId: string): Promise<SyncReport> {
    const { api, store } = this.opts;
    const org = this.opts.organizationId === undefined ? {} : { organizationId: this.opts.organizationId };
    const maxSnapshots = this.opts.maxSnapshotsPerRun ?? 4;
    const report = emptyReport();
    for (;;) {
      let state = await store.getSyncState(accountId);
      if (!state || state.phase !== 'live') {
        if (report.snapshots >= maxSnapshots) throw new SyncLoopError(accountId, maxSnapshots);
        await this.snapshot(accountId, state, report, org);
        state = await store.getSyncState(accountId);
        if (!state || state.phase !== 'live') continue;
      }
      let cursor = state.cursor;
      let resync = false;
      for (;;) {
        let page: ChangePage;
        try {
          page = await api.getAccountChanges({
            accountId, cursor, ...org, ...(this.opts.changesLimit ? { limit: this.opts.changesLimit } : {}),
          });
        } catch (e) {
          if (!isCursorExpired(e)) throw e;
          await store.requestResync(accountId);
          resync = true;
          break;
        }
        const res = await store.applyChangePage(accountId, page);
        report.changePages++;
        if (res.arrived) this.opts.onArrived?.(res.arrived);
        if (res.folders) this.opts.onFolders?.();
        report.applied += res.applied;
        report.skipped += res.skipped;
        cursor = page.next_cursor;
        if (res.resync) { resync = true; break; }
        if (!page.has_more) break;
      }
      if (!resync) return report;
    }
  }

  private async snapshot(
    accountId: string, state: SyncState | null, report: SyncReport, org: { organizationId?: string },
  ): Promise<void> {
    const { api, store } = this.opts;
    const limit = this.opts.snapshotLimit ? { limit: this.opts.snapshotLimit } : {};
    report.snapshots++;
    let token: string | undefined = state?.phase === 'snapshot' && state.snapshotToken ? state.snapshotToken : undefined;
    let restarted = false;
    for (;;) {
      let page: Snapshot;
      try {
        page = await api.getAccountSnapshot({ accountId, ...org, ...limit, ...(token === undefined ? {} : { pageToken: token }) });
      } catch (e) {
        if (token !== undefined && !restarted && isBadPageToken(e)) {
          restarted = true;
          token = undefined;
          continue;
        }
        throw e;
      }
      const res = await store.applySnapshotPage(accountId, page, token === undefined);
      report.snapshotPages++;
      if (res.done) {
        this.opts.onFolders?.();
        return;
      }
      token = page.next_page_token;
      if (token === undefined) return;
    }
  }
}

function add(into: SyncReport, r: SyncReport): void {
  into.snapshotPages += r.snapshotPages;
  into.changePages += r.changePages;
  into.snapshots += r.snapshots;
  into.applied += r.applied;
  into.skipped += r.skipped;
}

/** Minimal shape of the Worker client (store/client.ts LocalStoreClient.call). */
export interface StoreCaller {
  call(method: 'getSyncState', accountId: string): Promise<SyncState | null>;
  call(method: 'requestResync', accountId: string): Promise<void>;
  call(method: 'applySnapshotPage', accountId: string, page: Snapshot, first: boolean): Promise<SnapshotPageResult>;
  call(method: 'applyChangePage', accountId: string, page: ChangePage): Promise<ChangePageResult>;
}

/** The engine's store over the store Worker protocol: every page is applied inside the Worker. */
export function storeClientSyncStore(client: StoreCaller): SyncStore {
  return {
    getSyncState: (a) => client.call('getSyncState', a),
    requestResync: (a) => client.call('requestResync', a),
    applySnapshotPage: (a, p, f) => client.call('applySnapshotPage', a, p, f),
    applyChangePage: (a, p) => client.call('applyChangePage', a, p),
  };
}
