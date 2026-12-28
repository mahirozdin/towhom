// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.36 — the composer says the right thing (docs/development/live-mvp/p22-walk-2.md, docs/product/ux.md "Compose"). The
// composer, the outgoing card and the Scheduled list over the real local store; expected values from the points:
//   * live-8: a mailbox without a name asks for it once, under From, and nothing waits for the answer;
//   * recheck-3: the review of a scheduled message names the time, and its button schedules;
//   * recheck-5: Send in an untouched message saves nothing; an unfinished address the user typed is still kept;
//   * recheck-8: Ctrl or Cmd with B, I and U format a plain text as the buttons do;
//   * recheck-9: small files have their real size;
//   * offline-13, offline-14: what is said offline is about scheduled messages, not about reminders or a button that is not there;
//   * live-3: a message that was sent has one row, also while the store still lists it.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenDrafts, OpenDraftsContext } from '../src/composer/openDrafts';
import { Composer, type ComposerProps } from '../src/features/mail/Composer';
import { OutgoingBar } from '../src/features/mail/OutgoingBar';
import { ReminderList, type ReminderListProps } from '../src/features/reminders/ReminderLists';
import type { SenderChoices } from '../src/features/settings/senderAliases';
import { ApiError, type SenderAddress } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import type { LocalDraft } from '../src/store/drafts';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { MailStoreCaller } from '../src/store/mailbox';
import { account, memDb, wrapDb } from './store-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom draws nothing: the rich editor asks where its cursor is
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const D1 = '01900000-0000-7000-8000-0000000000d1';
const ME = 'deniz@kuzeyatolye.example';
const ALIAS = 'atolye@kuzeyatolye.example';

async function openStore() {
  const real = await memDb();
  const fix = (bind: unknown) => (Array.isArray(bind)
    ? bind.map((v) => (ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : v)) : bind);
  const db = wrapDb(real, {
    exec: ((sql: string, opts?: { bind?: unknown }) => (opts ? real.exec(sql, { ...opts, bind: fix(opts.bind) } as never) : real.exec(sql))) as never,
  });
  const store = await LocalStore.open({ db, profile: { instanceId: 'https://mail.example.org', organizationId: 'org-1' }, keyStore: new MemoryKeyStore() });
  await store.upsertAccount(account('acc-1'));
  await store.upsertAccount(account('acc-2'));
  return store;
}
const caller = (store: LocalStore) => ({
  call: (m: string, ...a: unknown[]) => (store as unknown as Record<string, (...x: unknown[]) => Promise<unknown>>)[m]?.(...a),
}) as unknown as MailStoreCaller;

let host: HTMLDivElement | null = null;
afterEach(() => {
  host?.remove();
  host = null;
  vi.restoreAllMocks();
});
const settle = () => act(async () => {
  let last = '';
  let quiet = 0;
  for (let i = 0; i < 400 && quiet < 6; i++) {
    await new Promise((r) => setTimeout(r, 3));
    const now = host?.innerHTML ?? '';
    quiet = now === last ? quiet + 1 : 0;
    last = now;
  }
});

async function mount(node: React.ReactElement, locale: Locale = 'en') {
  host = document.createElement('div');
  document.body.append(host);
  const el = host;
  const root = createRoot(el);
  await act(async () => root.render(<I18nProvider locale={locale}>{node}</I18nProvider>));
  await settle();
  const find = <T extends HTMLElement>(sel: string) => {
    const x = el.querySelector<T>(sel);
    if (!x) throw new Error(`missing ${sel}`);
    return x;
  };
  const type = (sel: string, v: string) => act(async () => {
    const i = find<HTMLInputElement | HTMLTextAreaElement>(sel);
    Object.getOwnPropertyDescriptor(i instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value')?.set?.call(i, v);
    i.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const click = async (sel: string) => {
    await act(async () => find(sel).click());
    await settle();
  };
  /** Presses a key in a field; whether the browser still does its own thing with it. */
  const key = async (sel: string, k: string, more: KeyboardEventInit = {}) => {
    const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...more });
    await act(async () => find(sel).dispatchEvent(e));
    await settle();
    return !e.defaultPrevented;
  };
  return {
    el, find, type, click, key, has: (sel: string) => el.querySelector(sel) !== null, text: (sel: string) => el.querySelector(sel)?.textContent ?? null, unmount: () => act(() => root.unmount()),
  };
}
const write = (props: Partial<ComposerProps> & { store: MailStoreCaller }, locale: Locale = 'en') => mount(
  <Composer accountId="acc-1" newId={() => crypto.randomUUID()} draftId={D1} own={[ME]} signature="" undoSendSeconds={5} richEditor={{ options: { changeDelayMs: 5 } }} {...props} />, locale);
const send = '.composer button[type="submit"]';

describe('the name recipients see is asked for once (live-8)', () => {
  const ROW = '[data-field="sender-name"]';
  const NAME = '#composer-sender-name';
  /** A server that keeps one name per mailbox. */
  function server(names: Record<string, string> = {}) {
    const set = vi.fn<NonNullable<SenderChoices['setName']>>(async (id, name) => {
      names[id] = name;
      return own(id);
    });
    const own = (id: string): SenderAddress => ({ address: id === 'acc-1' ? ME : 'ikinci@example.org', source: 'account', status: 'verified', usable: true, ...(names[id] ? { name: names[id] } : {}) });
    const senders: SenderChoices = {
      list: async (id) => ({ declarable: true, addresses: [own(id), { address: ALIAS, source: 'declared', status: 'verified', usable: true, ...(names[id] ? { name: names[id] } : {}) }] }),
      setName: set,
    };
    return { senders, set, names };
  }
  const from = () => host?.querySelector<HTMLSelectElement>('#composer-from')?.selectedOptions[0]?.textContent;

  it('under From, without taking the focus; saved it is in From, and nobody asks again', async () => {
    const store = await openStore();
    const s = server();
    const ui = await write({ store: caller(store), senders: s.senders });
    expect(ui.text(`${ROW} label`)).toBe('Name shown to recipients');
    expect(ui.find(ROW).previousElementSibling?.getAttribute('data-field')).toBe('from');
    expect(document.activeElement?.id).not.toBe('composer-sender-name');
    await ui.type(NAME, '  Deniz Aksoy ');
    ui.find(NAME).focus();
    expect(await ui.key(NAME, 'Enter')).toBe(false);
    expect(s.set.mock.calls).toEqual([['acc-1', 'Deniz Aksoy']]);
    expect(from()).toBe(`Deniz Aksoy <${ME}>`);
    expect(ui.has(ROW)).toBe(false);
    expect(document.activeElement?.id).toBe('composer-from');
    // the name is a setting of the mailbox: this message is still untouched
    await ui.unmount();
    expect(await store.listDrafts()).toEqual([]);
    delete s.names['acc-1']; // removed in Settings later: on purpose
    const again = await write({ store: caller(store), senders: s.senders });
    expect(again.has(ROW)).toBe(false);
    await again.unmount();
  });

  it('"Not now" is an answer for this mailbox only', async () => {
    const store = await openStore();
    const s = server();
    const ui = await write({ store: caller(store), senders: s.senders }, 'tr');
    expect(ui.text(`${ROW} label`)).toBe('Alıcılara gösterilen ad');
    await ui.click(`${ROW} [data-action="sender-name-later"]`);
    expect(ui.has(ROW)).toBe(false);
    await ui.unmount();
    const same = await write({ store: caller(store), senders: s.senders });
    expect(same.has(ROW)).toBe(false);
    await same.unmount();
    const other = await write({ store: caller(store), senders: s.senders, accountId: 'acc-2' });
    expect(other.has(ROW)).toBe(true);
    expect(s.set).not.toHaveBeenCalled();
    await other.unmount();
  });

  it('a sent message is an answer too: Send neither waits nor asks', async () => {
    const store = await openStore();
    const s = server();
    const ui = await write({ store: caller(store), senders: s.senders });
    await ui.type('#composer-to', ME);
    await ui.click(send);
    expect((await store.getDraft(D1))?.status).toBe('pending_send');
    await ui.unmount();
    const next = await write({ store: caller(store), senders: s.senders, draftId: '01900000-0000-7000-8000-0000000000d2' });
    expect(next.has(ROW)).toBe(false);
    await next.unmount();
  });

  it('a name that is typed but not saved goes with Send', async () => {
    const store = await openStore();
    const s = server();
    const ui = await write({ store: caller(store), senders: s.senders });
    await ui.type('#composer-to', ME);
    await ui.type(NAME, 'Deniz Aksoy');
    await ui.click(send);
    expect(s.set.mock.calls).toEqual([['acc-1', 'Deniz Aksoy']]);
    expect((await store.getDraft(D1))?.status).toBe('pending_send');
    await ui.unmount();
  });

  it('a refused name says why, keeps the text and does not hold the message back', async () => {
    const store = await openStore();
    const s = server();
    s.set.mockRejectedValue(new ApiError({ status: 403, code: 'scope_required', message: 'x', retryable: false, requestId: undefined, retryAfterSeconds: undefined }));
    const ui = await write({ store: caller(store), senders: s.senders });
    await ui.type(NAME, 'Deniz');
    await ui.click(`${ROW} [data-action="sender-name"]`);
    expect(ui.text(`${ROW} [role="alert"]`)).toBe('You need permission to manage this mailbox.');
    expect(ui.find<HTMLInputElement>(NAME).value).toBe('Deniz');
    await ui.type('#composer-to', ME);
    await ui.click(send);
    expect((await store.getDraft(D1))?.status).toBe('pending_send');
    await ui.unmount();
  });

  // P22.42: From changes the mailbox the row asks for.
  const TWO = [{ accountId: 'acc-1', label: 'Atölye' }, { accountId: 'acc-2', label: 'İkinci' }];
  const chooseFrom = async (ui: Awaited<ReturnType<typeof write>>, accountId: string) => {
    await act(async () => {
      const f = ui.find<HTMLSelectElement>('#composer-from');
      f.value = `${accountId} `;
      f.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();
  };
  const typed = (ui: Awaited<ReturnType<typeof write>>) => ui.find<HTMLInputElement>(NAME).value;

  it('a name typed for one mailbox is not the name of another: it waits there and Send leaves it alone', async () => {
    const store = await openStore();
    const s = server();
    const ui = await write({ store: caller(store), senders: s.senders, mailboxes: TWO });
    await ui.type(NAME, 'Deniz Aksoy');
    await chooseFrom(ui, 'acc-2');
    expect(typed(ui)).toBe('');
    await chooseFrom(ui, 'acc-1');
    expect(typed(ui)).toBe('Deniz Aksoy');
    await chooseFrom(ui, 'acc-2');
    await ui.type('#composer-to', ME);
    await ui.click(send);
    expect((await store.listDrafts()).map((d) => [d.accountId, d.status])).toEqual([['acc-2', 'pending_send']]);
    expect(s.set).not.toHaveBeenCalled();
    await ui.unmount();
  });

  it('a name whose save is still running when From changes stays with its mailbox', async () => {
    const store = await openStore();
    const s = server();
    let answer = () => {};
    s.set.mockImplementationOnce(async (id, name) => {
      await new Promise<void>((r) => { answer = r; });
      s.names[id] = name;
      return { address: ME, source: 'account', status: 'verified', usable: true, name };
    });
    const ui = await write({ store: caller(store), senders: s.senders, mailboxes: TWO });
    await ui.type(NAME, 'Deniz Aksoy');
    await ui.click(`${ROW} [data-action="sender-name"]`);
    await chooseFrom(ui, 'acc-2');
    expect(ui.find<HTMLInputElement>(NAME).readOnly).toBe(false);
    await ui.type(NAME, 'Kuzey');
    ui.find(NAME).focus();
    await act(async () => answer());
    await settle();
    expect(typed(ui)).toBe('Kuzey');
    expect(document.activeElement?.id).toBe('composer-sender-name');
    await ui.click(`${ROW} [data-action="sender-name"]`);
    expect(s.set.mock.calls).toEqual([['acc-1', 'Deniz Aksoy'], ['acc-2', 'Kuzey']]);
    await chooseFrom(ui, 'acc-1');
    expect(ui.has(ROW)).toBe(false);
    expect(from()).toBe(`Deniz Aksoy <${ME}>`);
    await ui.unmount();
  });

  it('a refusal is said for its own mailbox only', async () => {
    const store = await openStore();
    const s = server();
    s.set.mockRejectedValueOnce(new ApiError({ status: 403, code: 'scope_required', message: 'x', retryable: false, requestId: undefined, retryAfterSeconds: undefined }));
    const ui = await write({ store: caller(store), senders: s.senders, mailboxes: TWO });
    await ui.type(NAME, 'Deniz');
    await ui.click(`${ROW} [data-action="sender-name"]`);
    await chooseFrom(ui, 'acc-2');
    expect(ui.has(`${ROW} [role="alert"]`)).toBe(false);
    await chooseFrom(ui, 'acc-1');
    expect(ui.has(`${ROW} [role="alert"]`)).toBe(true);
    await ui.unmount();
  });

  it('not for a mailbox with a name, not offline, and not before the server named its addresses', async () => {
    const store = await openStore();
    const named = await write({ store: caller(store), senders: server({ 'acc-1': 'Deniz' }).senders });
    expect(named.has(ROW)).toBe(false);
    await named.unmount();
    const unread = await write({ store: caller(store), senders: { ...server().senders, list: () => Promise.reject(new Error('down')) } });
    expect(unread.has(ROW)).toBe(false);
    await unread.unmount();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const offline = await write({ store: caller(store), senders: server().senders });
    expect(offline.has(ROW)).toBe(false);
    await offline.unmount();
  });
});

describe('a scheduled message (recheck-3, offline-14)', () => {
  const now = () => new Date('2026-12-17T08:00:00Z');
  const hours = { enabled: true, timeZone: 'Europe/Istanbul', days: [1, 2, 3, 4, 5], startMinute: 540, endMinute: 1020, insideNow: true };
  const at = new Date('2026-12-21T06:00:00Z');
  const time = (locale: Locale) => new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeStyle: 'short' }).format(at);

  it.each([
    ['en', 'Schedule', (t: string) => `Not scheduled yet. Press Schedule to send it on ${t}.`],
    ['tr', 'Zamanla', (t: string) => `Henüz zamanlanmadı. ${t} tarihinde göndermek için Zamanla düğmesine basın.`],
  ] as const)('the review names the time and its button schedules (%s)', async (locale, button, sentence) => {
    const store = await openStore();
    const ui = await write({ store: caller(store), sendAt: at, schedule: { hours, now } }, locale);
    await ui.type('#composer-to', 'marcus.hale@halelegal.example');
    await ui.click(send);
    expect(ui.text('.composer-review [data-action="confirm-send"]')).toBe(button);
    expect(ui.text('.composer-review [data-review="send-time"]')).toBe(sentence(time(locale)));
    await ui.click('[data-action="confirm-send"]');
    expect((await store.getDraft(D1))?.sendAt).toBe(at.toISOString());
    await ui.unmount();
  });

  it('without a time the review sends', async () => {
    const store = await openStore();
    const ui = await write({ store: caller(store), schedule: { hours, now } });
    await ui.type('#composer-to', 'marcus.hale@halelegal.example');
    await ui.click(send);
    expect(ui.text('.composer-review [data-action="confirm-send"]')).toBe('Send');
    expect(ui.has('[data-review="send-time"]')).toBe(false);
    await ui.unmount();
  });

  it('offline the notice is about the button that is there', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const store = await openStore();
    const ui = await write({ store: caller(store), sendAt: at, schedule: { hours, now } }, 'tr');
    expect(ui.text('.composer [data-part="offline"]')).toBe('Çevrimdışısınız. Zamanladığınız ileti bağlantı gelince sunucuya iletilir.');
    await ui.click('[data-action="send-now-instead"]');
    expect(ui.text('.composer [data-part="offline"]')).toContain("Gönder'e basarsanız");
    await ui.unmount();
  });
});

describe('Send in a message nobody wrote (recheck-5)', () => {
  it('says what is missing and leaves no draft', async () => {
    const store = await openStore();
    const ui = await write({ store: caller(store), autosave: {}, autosaveDelayMs: 10 });
    await ui.click(send);
    expect(ui.text('.composer-notices [role="alert"]')).toBe('Add at least one recipient.');
    await act(() => new Promise((r) => setTimeout(r, 40)));
    await ui.unmount();
    expect(await store.listDrafts()).toEqual([]);
  });

  it('an unfinished address that was typed is still kept', async () => {
    const store = await openStore();
    const ui = await write({ store: caller(store) });
    await ui.type('#composer-to', 'selin@');
    await ui.click(send);
    expect(ui.has('.composer-notices [role="alert"]')).toBe(true);
    expect(await store.listDrafts()).toMatchObject([{ status: 'draft', raw: { to: 'selin@' } }]);
    await ui.unmount();
  });
});

describe('the format keys in a plain text (recheck-8)', () => {
  it.each([['b', 'ctrlKey', 'STRONG'], ['i', 'metaKey', 'EM'], ['U', 'ctrlKey', 'U']] as const)('%s with %s formats what is selected', async (k, modifier, tag) => {
    const store = await openStore();
    const ui = await write({ store: caller(store) });
    await ui.type('#composer-body', 'Kuzey duvarı');
    ui.find<HTMLTextAreaElement>('#composer-body').setSelectionRange(0, 5);
    expect(await ui.key('#composer-body', k, { [modifier]: true })).toBe(false);
    await vi.waitFor(() => expect(ui.has('[data-editor="ready"]')).toBe(true), 10_000);
    await settle();
    await ui.unmount(); // saves what the editor holds
    const html = (await store.getDraft(D1))?.html ?? '';
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const styled = [...doc.querySelectorAll<HTMLElement>('*')].filter((e) => e.children.length === 0 && e.textContent === 'Kuzey');
    expect(styled.some((e) => e.closest(tag.toLowerCase()) !== null || (tag === 'STRONG' && e.closest('b') !== null) || (tag === 'EM' && e.closest('i') !== null)), html).toBe(true);
  }, 30_000); // the editor is its own chunk

  it('other keys, and the same ones with Alt or Shift, stay the browser’s', async () => {
    const store = await openStore();
    const ui = await write({ store: caller(store) });
    expect(await ui.key('#composer-body', 'b')).toBe(true);
    expect(await ui.key('#composer-body', 'b', { ctrlKey: true, shiftKey: true })).toBe(true);
    expect(await ui.key('#composer-body', 'b', { ctrlKey: true, altKey: true })).toBe(true);
    expect(await ui.key('#composer-body', 'z', { ctrlKey: true })).toBe(true);
    expect(ui.has('#composer-body')).toBe(true);
    await ui.unmount();
  });
});

describe('attachments (recheck-9)', () => {
  it.each([['en', ['0 byte', '2 kB', '90 kB', '1.5 MB']], ['tr', ['0 bayt', '2 kB', '90 kB', '1,5 MB']]] as const)('have their real size (%s)', async (locale, sizes) => {
    const store = await openStore();
    const files = [0, 2_000, 90_000, 1_500_000].map((size, i) => ({ key: `f-${i}`, name: `dosya-${i}.txt`, type: 'text/plain', size, data: new Uint8Array(0) }));
    await store.saveDraft({ draftId: D1, accountId: 'acc-1', to: [], cc: [], subject: 'Ekler', body: '' });
    const draft = { ...(await store.getDraft(D1)), attachments: files } as unknown as LocalDraft;
    const ui = await write({ store: caller(store), draft }, locale);
    expect([...ui.el.querySelectorAll('.attachment-meta')].map((x) => x.textContent)).toEqual(sizes);
    await ui.unmount();
  });
});

describe('Scheduled, when the server cannot be asked (offline-13)', () => {
  const list = (over: Partial<ReminderListProps>): ReminderListProps => ({
    name: 'scheduled', load: 'failed', reminders: [], sends: [], waiting: [], pushAvailable: false, now: new Date('2026-12-17T08:00:00Z'), store: { call: async () => null } as unknown as MailStoreCaller,
    currentId: null, onOpen: () => undefined, onCancel: () => undefined, onCancelSend: () => undefined, onCancelWaiting: () => undefined, onRetry: () => undefined, ...over,
  });
  const waiting = [{ draftId: D1, accountId: 'acc-1', sendAt: '2026-12-18T06:00:00Z' }];

  it.each([
    ['en', 'Messages scheduled on the server could not be loaded. Those waiting on this device are shown.'],
    ['tr', 'Sunucudaki zamanlanmış iletiler yüklenemedi. Bu cihazda bekleyenler gösteriliyor.'],
  ] as const)('the messages of this device stand under a text about scheduled messages (%s)', async (locale, text) => {
    const ui = await mount(<ReminderList {...list({ waiting })} />, locale);
    expect(ui.text('[role="alert"]')).toBe(text);
    expect(ui.has(`[data-draft-id="${D1}"]`)).toBe(true);
    await ui.unmount();
  });

  it('with none on this device it does not say that some are shown', async () => {
    const ui = await mount(<ReminderList {...list({})} />);
    expect(ui.text('.inbox-error')).toContain('Messages scheduled on the server could not be loaded.');
    expect(ui.text('.inbox-error')).not.toContain('are shown');
    await ui.unmount();
  });

  it('the other lists still speak of reminders', async () => {
    const ui = await mount(<ReminderList {...list({ name: 'snoozed' })} />);
    expect(ui.text('.inbox-error')).toContain('Reminders could not be loaded.');
    await ui.unmount();
  });
});

describe('a message that was sent (live-3)', () => {
  const draft = (draftId: string, status: LocalDraft['status']) => ({ draftId, accountId: 'acc-1', to: ['can@acme.example'], cc: [], subject: draftId, body: '', status, sendKey: 'k', queuedAt: null, updatedAt: '2026-12-17T08:00:00Z' }) as LocalDraft;

  it.each(['sending', 'unknown'] as const)('has one row, "Sent", also while the store still lists it as %s', async (status) => {
    const open = new OpenDrafts();
    const rows = [draft('d-1', status), draft('d-2', 'sending')];
    const store = { call: async (m: string) => (m === 'listDrafts' ? rows : []) } as unknown as MailStoreCaller;
    const ui = await mount(<OpenDraftsContext value={open}><OutgoingBar store={store} onOpen={() => undefined} onUnsent={() => undefined} /></OpenDraftsContext>);
    const shown = () => [...ui.el.querySelectorAll<HTMLElement>('.outgoing-list > li')].map((li) => [li.dataset['draftId'], li.dataset['send']]).sort();
    await act(async () => {
      open.sent(draft('d-1', status));
      open.changed(); // the list is read again, and has it still
    });
    await settle();
    expect(shown()).toEqual([['d-1', 'sent'], ['d-2', 'sending']]);
    expect(ui.has('[data-unsent-count]')).toBe(false);
    await ui.unmount();
  });
});
