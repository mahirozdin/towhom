// SPDX-License-Identifier: AGPL-3.0-only
// One active tab per origin (P20.03b, ADR-0029): a refresh invalidates the previous access token and the local store
// admits one connection, so only the tab holding this exclusive Web Lock reads the session record and opens the store.
// It holds the lock for the life of the page. Another tab may ask for it over a BroadcastChannel; the active one then
// stops (its owner saves and closes the store) and lets go. One that does not answer loses the lock (`steal`).
// Messages carry no token and no mail: a random tab ID and, for a mailbox-connect redirect, its URL.

/** The slice of the Web Locks API used here. */
export interface LocksLike {
  request(name: string, options: { signal?: AbortSignal; steal?: boolean }, callback: () => Promise<void>): Promise<unknown>;
}
/** The slice of BroadcastChannel used here. */
export interface ChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', fn: (e: { data: unknown }) => void): void;
  close(): void;
}

export interface ActiveTabHandlers {
  /** Another tab takes over: stop using the session and the store; the lock is released once this settles. */
  onTakeOver(): Promise<void>;
  /** The lock was taken from this tab (it did not answer in time): stop at once. */
  onLost(): void;
  /** Another tab hands over what it received (`deliver`). */
  onDeliver(payload: unknown): void;
}

export const ACTIVE_TAB_NAME = 'towhom-active-tab';
/** How long a starting tab waits for the lock: a reloaded page's lock may be freed a moment after the new one starts. */
export const LOCK_GRACE_MS = 500;
/** How long the active tab has to answer a takeover before the lock is taken from it [PROPOSED]. */
export const ANSWER_MS = 3000;
/** How long it has, once it answered, to save and close [PROPOSED]. */
export const CLOSE_MS = 10_000;
/** How long `deliver` waits for the active tab's receipt. */
const RECEIPT_MS = 1000;

type Message = { t: 'take' | 'taking' | 'delivered'; id: string } | { t: 'deliver'; id: string; payload: unknown };

function isMessage(v: unknown): v is Message {
  const m = v as Partial<Message> | null;
  return typeof m === 'object' && m !== null && typeof m.t === 'string' && typeof m.id === 'string';
}

export class ActiveTab {
  private readonly id = crypto.randomUUID();
  private readonly channel: ChannelLike | null;
  private active = false;
  private stopped = false;
  private yielding = false;
  private release: () => void = () => undefined;
  private waiting: AbortController | null = null;
  private answered: () => void = () => undefined;
  private received: () => void = () => undefined;

  constructor(private readonly locks: LocksLike, openChannel: ((name: string) => ChannelLike) | null, private readonly handlers: ActiveTabHandlers) {
    let channel: ChannelLike | null = null;
    try {
      channel = openChannel?.(ACTIVE_TAB_NAME) ?? null;
    } catch {
      // No channel on this surface: a takeover then takes the lock after ANSWER_MS.
    }
    this.channel = channel;
    channel?.addEventListener('message', (e) => {
      if (!this.stopped && isMessage(e.data)) this.onMessage(e.data);
    });
  }

  private onMessage(m: Message): void {
    if (m.t === 'taking' && m.id === this.id) this.answered();
    else if (m.t === 'delivered' && m.id === this.id) this.received();
    else if (m.t === 'take' && this.active) {
      this.post({ t: 'taking', id: m.id });
      if (this.yielding) return;
      this.yielding = true;
      void this.handlers.onTakeOver().catch(() => undefined).then(() => {
        this.yielding = false;
        this.letGo();
      });
    } else if (m.t === 'deliver' && this.active) {
      this.handlers.onDeliver(m.payload);
      this.post({ t: 'delivered', id: m.id });
    }
  }

  private post(m: Message): void {
    try {
      this.channel?.postMessage(m);
    } catch {
      // A closed channel: nobody is told.
    }
  }

  private letGo(): void {
    this.active = false;
    this.release();
    this.release = () => undefined;
  }

  /**
   * Requests the lock. True once held, and also when the surface refuses Web Locks altogether (the app then runs as a
   * single window); false when `abort` came first or this tab was stopped.
   */
  private request(o: { abort?: AbortController; steal?: boolean }): Promise<boolean> {
    return new Promise((resolve) => {
      let granted = false;
      const mine = () => {
        granted = true;
        if (this.stopped) {
          resolve(false);
          return Promise.resolve();
        }
        return new Promise<void>((release) => {
          this.active = true;
          this.release = release;
          resolve(true);
        });
      };
      const failed = () => {
        if (granted) {
          if (!this.active) return;
          this.letGo();
          if (!this.stopped) this.handlers.onLost();
        } else if (this.stopped || o.abort?.signal.aborted) {
          resolve(false);
        } else {
          this.active = true;
          resolve(true);
        }
      };
      try {
        this.locks.request(ACTIVE_TAB_NAME, o.steal ? { steal: true } : o.abort ? { signal: o.abort.signal } : {}, mine)
          .then(() => undefined, failed);
      } catch {
        failed();
      }
    });
  }

  /** Waits for the lock at most `ms`; `extend` moves the end while waiting. */
  private async within(ms: number, waiting: (extend: (ms: number) => void) => void = () => undefined): Promise<boolean> {
    const abort = new AbortController();
    this.waiting = abort;
    let timer = setTimeout(() => abort.abort(), ms);
    waiting((more) => {
      clearTimeout(timer);
      if (!abort.signal.aborted) timer = setTimeout(() => abort.abort(), more);
    });
    const held = await this.request({ abort });
    clearTimeout(timer);
    this.waiting = null;
    return held;
  }

  /** Becomes the active tab when no other one is; false = another tab is active. */
  start(): Promise<boolean> {
    return this.within(LOCK_GRACE_MS);
  }

  /** "Use here": asks the active tab to stop, else takes the lock. False only when this tab was stopped meanwhile. */
  async takeOver(): Promise<boolean> {
    const held = await this.within(ANSWER_MS, (extend) => {
      this.answered = () => extend(CLOSE_MS);
      this.post({ t: 'take', id: this.id });
    });
    this.answered = () => undefined;
    return held || (!this.stopped && this.request({ steal: true }));
  }

  /** Hands `payload` to the active tab; false when none took it. */
  deliver(payload: unknown): Promise<boolean> {
    return new Promise((resolve) => {
      const end = (ok: boolean) => {
        clearTimeout(timer);
        this.received = () => undefined;
        resolve(ok);
      };
      const timer = setTimeout(() => end(false), RECEIPT_MS);
      this.received = () => end(true);
      this.post({ t: 'deliver', id: this.id, payload });
    });
  }

  /** The page goes away: gives up the lock (or the wait for it) and the channel. */
  stop(): void {
    this.stopped = true;
    this.waiting?.abort();
    this.letGo();
    this.channel?.close();
  }
}
