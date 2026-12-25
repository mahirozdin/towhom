// SPDX-License-Identifier: AGPL-3.0-only
// Test support for the live channel (P21.09): a fake `WS /v1/live` server with the frames of docs/architecture/
// sync.md "Live channel". A subscribe answers like the backend: `changed` when the feed is ahead of the cursor, else
// `subscribed`; a test can answer it itself, refuse connections, or push frames.
import type { WebSocketCtor } from '../src/sync/network';

export interface Frame { type: string; account_id?: string; cursor?: string; code?: string }

export class FakeSocket {
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: Frame[] = [];
  state: 'connecting' | 'open' | 'closed' = 'connecting';
  constructor(readonly url: string, readonly protocols: readonly string[], private readonly server: FakeLive) {
    server.sockets.push(this);
    if (server.accept) queueMicrotask(() => this.open());
  }

  open(): void {
    if (this.state !== 'connecting') return;
    this.state = 'open';
    this.onopen?.();
  }

  send(text: string): void {
    if (this.state !== 'open') throw new Error('socket is not open');
    const frame = JSON.parse(text) as Frame;
    this.sent.push(frame);
    const answer = this.server.answer(frame, this);
    if (answer) queueMicrotask(() => this.push(answer));
  }

  /** The client closes: a dead connection reports that late or never, so no event follows. */
  close(): void {
    this.state = 'closed';
  }

  /** The server sends a frame (or raw text). */
  push(frame: Frame | string): void {
    if (this.state === 'open') this.onmessage?.({ data: typeof frame === 'string' ? frame : JSON.stringify(frame) });
  }

  /** The connection breaks. */
  drop(): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.onclose?.();
  }

  subscribed(accountId: string): (string | undefined)[] {
    return this.sent.filter((f) => f.type === 'subscribe' && f.account_id === accountId).map((f) => f.cursor);
  }
}

export class FakeLive {
  readonly sockets: FakeSocket[] = [];
  /** New connections open; false = they stay on their way until the test decides. */
  accept = true;
  /** Position of an account's change feed (null: nothing is ahead). */
  head: (accountId: string) => number | null = () => null;
  onSubscribe: ((f: Frame, s: FakeSocket) => Frame | null) | null = null;
  pongs = true;
  readonly ctor: WebSocketCtor;

  constructor() {
    const socket = (url: string, protocols: string | string[] | undefined) =>
      new FakeSocket(url, typeof protocols === 'string' ? [protocols] : protocols ?? [], this);
    this.ctor = function Socket(url: string, protocols?: string | string[]) { return socket(url, protocols); } as unknown as WebSocketCtor;
  }

  answer(f: Frame, s: FakeSocket): Frame | null {
    if (f.type === 'ping') return this.pongs ? { type: 'pong' } : null;
    if (f.type !== 'subscribe' || f.account_id === undefined) return null;
    if (this.onSubscribe) return this.onSubscribe(f, s);
    const head = this.head(f.account_id);
    const at = Number(/^cur\.(\d+)\.sig$/.exec(f.cursor ?? '')?.[1]);
    return { type: head !== null && head > at ? 'changed' : 'subscribed', account_id: f.account_id };
  }

  /** The newest connection. */
  get last(): FakeSocket {
    const s = this.sockets.at(-1);
    if (!s) throw new Error('no live connection');
    return s;
  }
}
