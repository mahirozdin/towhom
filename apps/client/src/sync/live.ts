// SPDX-License-Identifier: AGPL-3.0-only
// Live channel client (P21.09a; docs/architecture/sync.md "Live channel"): one socket per session that says which
// mailbox changed, so new mail does not wait for the 30 s run. It carries no content: `changed` starts a run of that
// mailbox's runtime, which reads the change feed itself. Everything here is a hint: a frame may come twice, late or
// never, and without a socket (a proxy, an older server) the periodic runs go on and nothing is reported.
//   - Subscribe names the cursor of the last applied page, so what was committed while the channel was down is announced
//     at once. A mailbox whose first snapshot is not finished has none yet: it is subscribed after its next run (`ready`).
//   - `reset_required` / `cursor_expired` start one scoped resync, then one more subscribe. A server that refuses the
//     fresh cursor too is not asked again on this connection: never a snapshot in a loop.
//   - The access token is read for each connection and travels as a subprotocol, never in the URL or a log.
import type { ConnectivityEvents } from './runtime';
import { type BackendEndpoint, type WebSocketCtor, openBackendSocket } from './network';

/** The page's visibility (`document`): a page that is shown again checks its connection at once. */
export interface PageVisibility {
  readonly visibilityState: string;
  addEventListener(type: 'visibilitychange', fn: () => void): void;
  removeEventListener(type: 'visibilitychange', fn: () => void): void;
}

export interface LiveOptions {
  endpoint: BackendEndpoint;
  organizationId: string;
  /** The session's access token, refreshed when due; undefined = none now. */
  token(): Promise<string | undefined>;
  /** Default: the global one. */
  webSocket?: WebSocketCtor | undefined;
  /** Change-feed cursor of the last applied page; null while the mailbox needs a snapshot. */
  cursor(accountId: string): Promise<string | null>;
  /** The mailbox has changes after its cursor. */
  changed(accountId: string): void;
  /** Resyncs the mailbox; settles when that run ended. */
  reset(accountId: string): Promise<unknown>;
  connectivity?: ConnectivityEvents;
  page?: PageVisibility;
  random?: () => number;
}

const PROTOCOL = 'towhom.v1';
const BEARER = 'towhom.bearer.';
const FIRST_PAUSE_MS = 1000;
const LONGEST_PAUSE_MS = 60_000;
const PING_MS = 30_000;
/** How long a connection may take to open, and a ping to be answered. */
const ANSWER_MS = 15_000;

interface Watch {
  /** idle: to be subscribed · asking: its cursor is being read · dropped: not on this connection any more. */
  state: 'idle' | 'asking' | 'subscribed' | 'resetting' | 'dropped';
  /** A run ended while the cursor was being read: ask once more. */
  again: boolean;
  /** It was reset and the server has not taken a cursor since. */
  reset: boolean;
}

export class LiveChannel {
  private readonly accounts = new Map<string, Watch>();
  private socket: WebSocket | null = null;
  private open = false;
  /** Names one connection: whatever belongs to an earlier one is ignored. */
  private turn = 0;
  private connecting = false;
  private failures = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private pinger: ReturnType<typeof setInterval> | undefined;
  private deadline: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private readonly onOnline = () => this.wake();
  private readonly onVisible = () => {
    if (this.o.page?.visibilityState === 'visible') this.wake();
  };

  constructor(private readonly o: LiveOptions) {
    o.connectivity?.addEventListener('online', this.onOnline);
    o.page?.addEventListener('visibilitychange', this.onVisible);
  }

  /** The mailboxes to follow now. The first one opens the connection, the last one closes it. */
  watch(accountIds: readonly string[]): void {
    if (this.stopped) return;
    for (const id of [...this.accounts.keys()]) {
      if (accountIds.includes(id)) continue;
      this.accounts.delete(id);
      this.send({ type: 'unsubscribe', account_id: id });
    }
    for (const id of accountIds) {
      if (!this.accounts.has(id)) this.accounts.set(id, { state: 'idle', again: false, reset: false });
    }
    if (this.accounts.size === 0) {
      this.disconnect();
      this.failures = 0;
    } else if (this.open) this.subscribeAll();
    else if (!this.connecting && this.retry === undefined) void this.connect();
  }

  /** A run of the mailbox reached the end of its feed: it has a cursor now. */
  ready(accountId: string): void {
    const w = this.accounts.get(accountId);
    if (w?.state === 'asking') w.again = true;
    else if (w?.state === 'idle') void this.subscribe(accountId, w);
  }

  stop(): void {
    this.stopped = true;
    this.accounts.clear();
    this.disconnect();
    this.o.connectivity?.removeEventListener('online', this.onOnline);
    this.o.page?.removeEventListener('visibilitychange', this.onVisible);
  }

  /** The connection may be back, or dead without a word: connect now, or check it. */
  private wake(): void {
    if (this.stopped || this.accounts.size === 0) return;
    if (this.open) this.ping();
    else if (!this.connecting) void this.connect();
  }

  private async connect(): Promise<void> {
    this.disconnect();
    this.connecting = true;
    const { turn } = this;
    const token = await this.o.token().catch(() => undefined);
    if (turn !== this.turn) return;
    if (!token) {
      this.lost();
      return;
    }
    try {
      const socket = openBackendSocket(this.o.endpoint, `/v1/live?organization_id=${encodeURIComponent(this.o.organizationId)}`,
        [PROTOCOL, BEARER + token], this.o.webSocket);
      this.socket = socket;
      const mine = (fn: () => void) => () => {
        if (turn === this.turn) fn();
      };
      socket.onopen = mine(() => {
        clearTimeout(this.deadline);
        this.deadline = undefined;
        this.connecting = false;
        this.open = true;
        this.pinger = setInterval(() => this.ping(), PING_MS);
        this.subscribeAll();
      });
      socket.onmessage = (e: { data: unknown }) => mine(() => this.receive(e.data))();
      socket.onclose = mine(() => this.lost());
      socket.onerror = mine(() => this.lost());
      this.deadline = setTimeout(() => this.lost(), ANSWER_MS);
    } catch {
      this.lost();
    }
  }

  /** Lets the connection go. A dead one reports its close late or never, so nothing waits for that. */
  private disconnect(): void {
    this.turn++;
    clearTimeout(this.retry);
    clearTimeout(this.deadline);
    clearInterval(this.pinger);
    this.retry = undefined;
    this.deadline = undefined;
    const { socket } = this;
    this.socket = null;
    this.open = false;
    this.connecting = false;
    for (const w of this.accounts.values()) if (w.state !== 'resetting') w.state = 'idle';
    try {
      socket?.close();
    } catch {
      // already gone
    }
  }

  private lost(): void {
    this.disconnect();
    if (this.stopped || this.accounts.size === 0) return;
    const pause = Math.min(FIRST_PAUSE_MS * 2 ** this.failures, LONGEST_PAUSE_MS);
    this.failures = Math.min(this.failures + 1, 10);
    // Half to all of it, so the clients of a server that restarted do not come back together.
    const jitter = 0.5 + (this.o.random ?? Math.random)() / 2;
    this.retry = setTimeout(() => void this.connect(), pause * jitter);
  }

  private send(frame: Record<string, string>): void {
    if (!this.open) return;
    try {
      this.socket?.send(JSON.stringify(frame));
    } catch {
      this.lost();
    }
  }

  private ping(): void {
    if (this.deadline !== undefined) return; // one is on its way
    this.deadline = setTimeout(() => this.lost(), ANSWER_MS);
    this.send({ type: 'ping' });
  }

  private subscribeAll(): void {
    for (const [id, w] of this.accounts) if (w.state === 'idle') void this.subscribe(id, w);
  }

  private async subscribe(id: string, w: Watch): Promise<void> {
    if (!this.open) return;
    const { turn } = this;
    w.state = 'asking';
    let cursor: string | null;
    do {
      w.again = false;
      cursor = await this.o.cursor(id).catch(() => null);
      if (turn !== this.turn || this.accounts.get(id) !== w || w.state !== 'asking') return;
    } while (cursor === null && w.again);
    w.state = cursor === null ? 'idle' : 'subscribed';
    if (cursor !== null) this.send({ type: 'subscribe', account_id: id, cursor });
  }

  private receive(data: unknown): void {
    let frame: { type?: unknown; account_id?: unknown; code?: unknown } | null;
    try {
      frame = JSON.parse(String(data)) as typeof frame;
    } catch {
      return;
    }
    if (typeof frame !== 'object' || frame === null) return;
    if (frame.type === 'pong') {
      clearTimeout(this.deadline);
      this.deadline = undefined;
      this.failures = 0;
      return;
    }
    const id = frame.account_id;
    const w = typeof id === 'string' ? this.accounts.get(id) : undefined;
    if (typeof id !== 'string' || !w) return;
    const code = frame.type === 'error' ? frame.code : frame.type;
    switch (code) {
      case 'changed':
        w.reset = false;
        this.o.changed(id);
        break;
      case 'subscribed':
        w.reset = false;
        break;
      case 'reset_required':
      case 'cursor_expired':
        this.reset(id, w);
        break;
      case 'not_found':
      case 'too_many_subscriptions':
        w.state = 'dropped'; // the periodic runs still ask for it
        break;
      case 'internal':
        if (w.state === 'subscribed') w.state = 'idle'; // the server ended it: once more after the next run
        break;
    }
  }

  private reset(id: string, w: Watch): void {
    if (w.state === 'resetting') return;
    if (w.reset) {
      w.state = 'dropped';
      return;
    }
    w.reset = true;
    w.state = 'resetting';
    void this.o.reset(id).catch(() => undefined).then(() => {
      if (this.accounts.get(id) !== w || w.state !== 'resetting') return;
      w.state = 'idle';
      void this.subscribe(id, w);
    });
  }
}
