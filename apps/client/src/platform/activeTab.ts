// SPDX-License-Identifier: AGPL-3.0-only
// One active tab per origin (P20.03b, ADR-0029): a refresh invalidates the previous access token and the local store
// admits one connection, so only the tab holding this exclusive Web Lock reads the session record and opens the store.
// It holds the lock for the life of the page. Another tab may ask for it over a BroadcastChannel; the active one then
// stops (its owner saves and closes the store) and lets go, or says that it cannot stop now (what is being written could
// not be saved) and keeps the lock. One that does not answer loses the lock (`steal`), and so does one that hangs after
// it said that everything is saved (`closing`); while it is still saving, the lock is never taken from it (P20 review r2).
// The asking tab then withdraws; when that crosses `closing`, the tab that closed for nobody goes on again (P20.16).
// Whoever gets the lock says `held`: until then the tab that let go may still need what only it has, and when nobody says
// so within UNCLAIMED_MS (the asking tab was closed or crashed) it asks for the lock again itself (P20.22).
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
  /**
   * Another tab takes over: save, call `closing` once nothing can be lost any more, then stop using the session and the
   * store; the lock is released once this settles. `closing` answers false when nobody waits any more (saving took too
   * long): then go on. Resolves to false = this tab goes on and keeps the lock.
   */
  onTakeOver(closing: () => boolean): Promise<boolean>;
  /**
   * Every tab that asked gave up or went away after `closing` had said yes, and this tab holds the lock (still, or again): start as
   * the active tab. Called once `onTakeOver` has settled.
   */
  onWithdrawn(): void;
  /** Another tab holds the lock now: what this tab kept in case it goes on again is no longer needed. */
  onTaken(): void;
  /** The lock was taken from this tab (it did not answer or did not close in time): stop at once. */
  onLost(): void;
  /** Another tab hands over what it received (`deliver`). */
  onDeliver(payload: unknown): void;
}

export const ACTIVE_TAB_NAME = 'towhom-active-tab';
/** How long a starting tab waits for the lock: a reloaded page's lock may be freed a moment after the new one starts. */
export const LOCK_GRACE_MS = 500;
/** How long the active tab has to answer a takeover before the lock is taken from it [PROPOSED]. */
export const ANSWER_MS = 3000;
/** How long it has, once it answered, to save, and then again to close [PROPOSED]. */
export const CLOSE_MS = 10_000;
/** How long a tab that let go waits for the word that another one holds the lock, before it asks for it again [PROPOSED]. */
export const UNCLAIMED_MS = 1000;
/** How long `deliver` waits for the active tab's receipt. */
const RECEIPT_MS = 1000;

/** `held`: this tab is the active one now; `kept`: the other tab could not save (in time); `stopped`: this tab went away. */
export type TakeOver = 'held' | 'kept' | 'stopped';

type Message = { t: 'take' | 'taking' | 'closing' | 'kept' | 'withdrawn' | 'held' | 'delivered'; id: string } | { t: 'deliver'; id: string; payload: unknown };

function isMessage(v: unknown): v is Message {
  const m = v as Partial<Message> | null;
  return typeof m === 'object' && m !== null && typeof m.t === 'string' && typeof m.id === 'string';
}

export class ActiveTab {
  private readonly id = crypto.randomUUID();
  private readonly channel: ChannelLike | null;
  private active = false;
  private stopped = false;
  /** The tabs waiting for this one to stop. */
  private readonly takers = new Set<string>();
  /** How far this tab is in stopping for them: not asked, saving (it may still go on), or saved and closing. */
  private leaving: 'no' | 'saving' | 'closing' = 'no';
  /** The tabs this one let go for; one that gave up before it heard so still says `withdrawn`. */
  private leftFor = new Set<string>();
  /** Runs from letting go until another tab says `held`: a closed or crashed one never says anything. */
  private unclaimed: ReturnType<typeof setTimeout> | undefined;
  /** "Use here" was pressed here and is not settled yet. */
  private asking = false;
  /** The request for the lock after all of them withdrew or went away; null once settled or claimed by `takeOver`. */
  private resuming: Promise<boolean> | null = null;
  private release: () => void = () => undefined;
  private waiting: AbortController | null = null;
  private answered: () => void = () => undefined;
  private saved: () => void = () => undefined;
  private refused: () => void = () => undefined;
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
    else if (m.t === 'closing' && m.id === this.id) this.saved();
    else if (m.t === 'kept' && m.id === this.id) this.refused();
    else if (m.t === 'withdrawn') {
      this.takers.delete(m.id);
      if (this.leftFor.delete(m.id) && this.leftFor.size === 0) void this.resume();
    } else if (m.t === 'held') {
      clearTimeout(this.unclaimed);
      if (!this.active) this.handlers.onTaken();
    } else if (m.t === 'delivered' && m.id === this.id) this.received();
    else if (m.t === 'take' && this.active) {
      this.post({ t: 'taking', id: m.id });
      this.takers.add(m.id);
      if (this.leaving === 'closing') this.post({ t: 'closing', id: m.id });
      if (this.leaving !== 'no') return;
      this.leaving = 'saving';
      const closing = (): boolean => {
        if (this.takers.size === 0) return false;
        this.leaving = 'closing';
        for (const id of this.takers) this.post({ t: 'closing', id });
        return true;
      };
      void this.handlers.onTakeOver(closing).catch(() => this.leaving === 'closing').then((left) => {
        const takers = [...this.takers];
        this.takers.clear();
        this.leaving = 'no';
        if (left && takers.length === 0) {
          // They withdrew while this tab was closing.
          if (this.active) this.handlers.onWithdrawn();
        } else if (left) {
          this.leftFor = new Set(takers);
          // Not when the lock was taken from this tab meanwhile, or its page is gone.
          if (this.active) this.unclaimed = setTimeout(() => void this.resume(), UNCLAIMED_MS);
          this.letGo();
        } else for (const id of takers) this.post({ t: 'kept', id });
      });
    } else if (m.t === 'deliver' && this.active) {
      this.handlers.onDeliver(m.payload);
      this.post({ t: 'delivered', id: m.id });
    }
  }

  /** Nobody took the lock this tab let go: takes it back, unless another tab holds it or "Use here" was pressed here. */
  private async resume(): Promise<void> {
    clearTimeout(this.unclaimed);
    if (this.stopped || this.active || this.waiting) return;
    const request = this.start();
    this.resuming = request;
    const held = await request;
    if (this.resuming !== request) return;
    this.resuming = null;
    if (held) this.handlers.onWithdrawn();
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
          this.post({ t: 'held', id: this.id });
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

  /**
   * "Use here": asks the active tab to stop. Takes the lock when that tab does not answer, or does not close after it
   * saved; never when it says that it cannot stop, or has not said within CLOSE_MS that its text is saved.
   */
  async takeOver(): Promise<TakeOver> {
    this.asking = true;
    try {
      return await this.ask();
    } finally {
      this.asking = false;
    }
  }

  private async ask(): Promise<TakeOver> {
    clearTimeout(this.unclaimed);
    this.leftFor.clear();
    const resuming = this.resuming;
    this.resuming = null;
    if (await resuming) return 'held';
    let kept = false;
    let saving = false;
    const held = await this.within(ANSWER_MS, (extend) => {
      this.answered = () => {
        saving = true;
        extend(CLOSE_MS);
      };
      this.saved = () => {
        saving = false;
        extend(CLOSE_MS);
      };
      this.refused = () => {
        kept = true;
        this.waiting?.abort();
      };
      this.post({ t: 'take', id: this.id });
    });
    this.answered = () => undefined;
    this.saved = () => undefined;
    this.refused = () => undefined;
    if (held) return 'held';
    if (this.stopped) return 'stopped';
    if (kept) return 'kept';
    if (saving) {
      this.post({ t: 'withdrawn', id: this.id });
      return 'kept';
    }
    return (await this.request({ steal: true })) ? 'held' : 'stopped';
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

  /** The app unmounts in a living page (a closed tab never gets here, UNCLAIMED_MS covers it): gives up the lock (or the wait for it) and the channel. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.unclaimed);
    // The active tab may still be saving for this one: it need not close.
    if (this.asking) this.post({ t: 'withdrawn', id: this.id });
    this.waiting?.abort();
    this.letGo();
    this.channel?.close();
  }
}
