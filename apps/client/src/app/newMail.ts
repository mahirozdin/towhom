// SPDX-License-Identifier: AGPL-3.0-only
// New mail is announced while the app is open (P21.09b; ADR-0030, docs/architecture/client.md "Notifications"). On a
// server that does not sort mail, every message a change brought, unread, into an inbox is shown as a local notification,
// once; which messages those are is decided with the page that stored them (store/syncApply.ts). On a server that sorts
// mail this path is off: there only Important is announced.
//   - Only with the device switch on (Settings, onboarding). It never asks for the permission: that is the switch's click.
//   - Where the message is decides (P26.02, docs/product/folders.md "Notifications"): in Primary it is announced, only in the user's
//     folders when the switch of one of them is on. The filters need the headers, which come after the message: they are waited for
//     a moment, and what is not known then, or cannot be read, counts as Primary. A message is never dropped for a question.
//   - None while the window has the focus and the list on screen holds it. More than MAX_SINGLE of one run become one.
//   - Sender and subject only when the member allowed it and no policy refuses; an answer that does not come counts as no.
//     The headers arrive after the message, so they are waited for a moment; without them the text stays opaque.
import type { ApiClient } from '../generated/api';
import type { NotifyOptions } from '../platform/adapter';
import type { ListOnScreen } from '../features/mail/MailWorkspace';
import { parseMailbox } from '../reader/sender';
import type { MailPlace } from '../store/folderMembers';
import type { StoredMessage } from '../store/localStore';

/** Most messages of one run that get a notification of their own. */
const MAX_SINGLE = 3;
/** How long the place, the choice about previews and the headers may take together. */
const PREVIEW_MS = 5000;
/** As in the backend's push payload (docs/architecture/client.md). */
const MAX_SENDER = 100;
const MAX_SUBJECT = 200;

/** The app's side: what is on screen, how a notification is shown and what its click does. */
export interface NewMailHost {
  /** P22.02: new messages came, on any server and whatever was chosen: the shell may ask about notifications. */
  ask?(): void;
  /** The server does not sort mail (its latest handshake). */
  active(): boolean;
  /** The list the user looks at now; null = none, or one that new mail does not come into. */
  watching(): ListOnScreen | null;
  /** Shows it without ever asking for the permission. */
  notify(options: NotifyOptions): Promise<boolean>;
  text(key: 'notify.newMail' | 'notify.newMailCount' | 'mail.message.noSubject', params?: { count: number }): string;
  /** The click: opens the message; null = Primary (several messages). */
  open(messageId: string | null): void;
}

export interface NewMailStore {
  call(method: 'getSetting', key: string): Promise<unknown>;
  call(method: 'getMessage', messageId: string): Promise<StoredMessage | null>;
  call(method: 'mailPlace', messageId: string): Promise<MailPlace | null>;
}

export interface NewMailOptions {
  host: NewMailHost;
  store: NewMailStore;
  /** Without `getNotificationPreviews` every text is opaque. */
  api: Partial<Pick<ApiClient, 'getNotificationPreviews'>>;
  organizationId: string;
  /** The device switch (`NEW_MAIL_SETTING`). */
  setting: string;
}

/** One line without control characters, cut to `max` characters (never inside one). */
const line = (text: string, max: number): string => [...text.replace(/\p{Cc}+/gu, ' ').replace(/ {2,}/g, ' ').trim()].slice(0, max).join('');

/** The place of a message whose own cannot be read. */
const IN_PRIMARY: MailPlace = { primary: true, folders: [], settled: true };

/** The list on screen has the message; All Inbox has every one that came into an inbox. */
function holds(on: ListOnScreen | null, accountId: string, place: MailPlace | null): boolean {
  if (on === null || (on.accountId !== null && on.accountId !== accountId)) return false;
  if (on.list === 'all') return true;
  if (on.list === 'primary') return place?.primary === true;
  const { folderId } = on.list;
  return place?.folders.some((f) => f.folderId === folderId) === true;
}

/** It is only in folders of the user, and none of them announces. */
const silent = (place: MailPlace): boolean => !place.primary && place.folders.length > 0 && !place.folders.some((f) => f.notify);

export class NewMailNotifier {
  private waiting = new Set<() => void>();
  private stopped = false;

  constructor(private readonly o: NewMailOptions) {}

  /** The messages one run brought into the inbox of a mailbox. Never rejects. */
  async arrived(accountId: string, messageIds: readonly string[]): Promise<void> {
    const { host, store } = this.o;
    if (messageIds.length === 0) return;
    host.ask?.();
    if (!host.active()) return;
    if (await store.call('getSetting', this.o.setting).catch(() => null) !== true) return;
    const on = host.watching(); // the list they came into; the user may leave it while the headers are waited for
    if (holds(on, accountId, null)) return;
    const fresh: string[] = [];
    for (const id of messageIds) if (await this.unread(id)) fresh.push(id);
    if (fresh.length === 0) return;
    const until = Date.now() + PREVIEW_MS;
    let wanted = fresh.map((id) => ({ id, place: this.wanted(accountId, id, on, until) }));
    if (wanted.length > MAX_SINGLE) {
      // only what is announced counts, so all of them are waited for
      const places = await Promise.all(wanted.map((w) => w.place));
      const now = host.watching(); // the user may have come to the list that holds them while the last one was waited for
      wanted = wanted.filter((_, i) => {
        const place = places[i] ?? null;
        return place !== null && !holds(now, accountId, place);
      });
      const [first] = wanted;
      if (first === undefined) return;
      if (wanted.length > MAX_SINGLE) {
        await this.show({ title: host.text('notify.newMailCount', { count: wanted.length }), tag: first.id }, null);
        return;
      }
    }
    const preview = this.previewsAllowed(until);
    await Promise.all(wanted.map(async ({ id, place }) => {
      const where = await place;
      if (where !== null) await this.announce(accountId, id, where, preview, until);
    }));
  }

  /** The store changed: headers that were waited for may be there. */
  changed(): void {
    for (const go of [...this.waiting]) go();
  }

  stop(): void {
    this.stopped = true;
    this.changed();
  }

  private unread(id: string): Promise<StoredMessage | null> {
    return this.o.store.call('getMessage', id).then((m) => (m && !m.flags.seen ? m : null), () => null);
  }

  /** Where the message is once that is known, or when the time is over; null: nobody has to be told of it. */
  private async wanted(accountId: string, id: string, on: ListOnScreen | null, until: number): Promise<MailPlace | null> {
    for (;;) {
      const next = this.nextChange(until);
      const place = await this.o.store.call('mailPlace', id).catch(() => IN_PRIMARY);
      if (place === null || this.stopped) return null;
      if (!place.settled && await next) continue;
      if (silent(place) || holds(on, accountId, place) || holds(this.o.host.watching(), accountId, place)) return null;
      return (await this.unread(id)) ? place : null; // read or gone meanwhile
    }
  }

  private async announce(accountId: string, id: string, place: MailPlace, preview: Promise<boolean>, until: number): Promise<void> {
    const { host } = this.o;
    const tell = async (options: NotifyOptions) => {
      if (!holds(host.watching(), accountId, place)) await this.show(options, id);
    };
    const opaque: NotifyOptions = { title: host.text('notify.newMail'), tag: id };
    if (!(await preview)) {
      await tell(opaque);
      return;
    }
    for (;;) {
      const next = this.nextChange(until);
      const m = await this.unread(id);
      if (!m || this.stopped) return; // read or gone meanwhile
      if (m.envelope) {
        const { name, address } = parseMailbox(m.envelope.sender);
        const sender = line(name || address, MAX_SENDER);
        const body = line(m.envelope.subject, MAX_SUBJECT) || host.text('mail.message.noSubject');
        await tell({ title: sender || opaque.title, body, tag: id });
        return;
      }
      if (!(await next)) {
        await tell(opaque);
        return;
      }
    }
  }

  private async show(options: NotifyOptions, messageId: string | null): Promise<void> {
    const { host } = this.o;
    if (this.stopped) return;
    await host.notify({ ...options, onClick: () => host.open(messageId) }).catch(() => false);
  }

  /** True once the store changed, false when the time is over. */
  private nextChange(until: number): Promise<boolean> {
    return new Promise((res) => {
      const end = (changed: boolean) => {
        clearTimeout(timer);
        this.waiting.delete(go);
        res(changed);
      };
      const go = () => end(true);
      const timer = setTimeout(() => end(false), Math.max(until - Date.now(), 0));
      this.waiting.add(go);
    });
  }

  /** The member's current choice, asked for each time: it may have been changed on another device. */
  private previewsAllowed(until: number): Promise<boolean> {
    const ask = this.o.api.getNotificationPreviews?.bind(this.o.api);
    if (!ask) return Promise.resolve(false);
    return new Promise((res) => {
      const ctrl = new AbortController();
      const end = (allowed: boolean) => {
        clearTimeout(timer);
        res(allowed);
      };
      const timer = setTimeout(() => {
        ctrl.abort();
        end(false);
      }, Math.max(until - Date.now(), 0));
      ask({ organizationId: this.o.organizationId, signal: ctrl.signal })
        .then((p) => end(p.granted && p.allowed_by_policy), () => end(false));
    });
  }
}
