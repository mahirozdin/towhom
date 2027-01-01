// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.47 — small truths (docs/development/live-mvp/p22-walk-3.md). Expected values from the points of the walk:
//   * the question before a sign-out counts only what is nowhere else (edges-2);
//   * after the app lock the message and the text being written are on the screen again (edges-4);
//   * a control of Settings that saves keeps the focus and does nothing meanwhile; what goes away hands the focus on (edges-7);
//   * a wrong address is answered by the app, in its language, not by the browser (edges-11);
//   * J leads into the text without a frame around the pane (live4-4).
// The signature (edges-3): app-compose-sender.test.tsx; the encrypted message and the unread row: reader-thread-view.test.tsx;
// quote levels: composer-reply.test.ts; what only a browser can show: e2e/small-truths.spec.ts.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type MailRuntimeStore, onlyInThisPage, unsentWork } from '../src/app/mailRuntimes';
import { DeviceSecurity } from '../src/features/security/DeviceSecurity';
import { AppLockStore, type SessionsSource } from '../src/features/security/deviceSecurity';
import { AccountData } from '../src/features/settings/AccountData';
import { SenderAliases } from '../src/features/settings/SenderAliases';
import { ServerSettings } from '../src/features/settings/ServerSettings';
import { SwitchRow } from '../src/features/settings/parts';
import type { DeviceSession } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { ServerIdentity } from '../src/session/handshake';
import type { LocalDraft } from '../src/store/drafts';
import type { MessageBody } from '../src/store/mailbox';
import type { StoredMessage } from '../src/store/localStore';
import { ACC, cleanUpApps, mailbox, openApp, type Mail, type Net } from './app-support';
import { folder } from './store-support';

cleanUpApps();
const TIMEOUT = 60_000;
let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => {
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const wait = () => act(async () => { await new Promise((res) => setTimeout(res, 20)); });
async function mount(node: React.ReactElement, locale: 'en' | 'tr' = 'tr') {
  const el = document.body.appendChild(document.createElement('div'));
  host = el;
  root = createRoot(el);
  await act(async () => root?.render(<I18nProvider locale={locale}>{node}</I18nProvider>));
  await wait();
  const get = (selector: string) => {
    const x = el.querySelector<HTMLElement>(selector);
    if (!x) throw new Error(`no ${selector}`);
    return x;
  };
  /** As a keyboard does it: the focus is on it. */
  const press = async (x: HTMLElement) => {
    x.focus();
    await act(async () => x.click());
  };
  const type = (selector: string, value: string) => act(async () => {
    const x = get(selector) as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(x, value);
    x.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const button = (text: string) => {
    const x = [...el.querySelectorAll('button')].find((b) => b.textContent === text);
    if (!x) throw new Error(`no button ${text}`);
    return x;
  };
  const enter = (selector: string) => act(async () => (get(selector) as HTMLInputElement).form?.requestSubmit());
  return { el, get, press, type, button, enter };
}
const focused = () => document.activeElement as HTMLElement;

describe('what a sign-out would lose (edges-2)', () => {
  const LATER = new Date(Date.now() + 3_600_000).toISOString();
  const draft = (over: Partial<LocalDraft>): LocalDraft => ({
    draftId: 'd', accountId: ACC, to: ['can@example.com'], cc: [], subject: 'Konu', body: 'x', status: 'draft', edit: 2, sendKey: null, queuedAt: null, updatedAt: LATER, ...over,
  });
  const at = (saved: number) => ({ provider: { revision: 1, saved } });
  /** A message in the provider's Drafts, as this device has it. */
  const copy = (snippet: string, over: { id?: string; subject?: string; to?: string; known?: boolean } = {}) => ({
    messageId: over.id ?? 'c', accountId: ACC, receivedAt: LATER, folderIds: ['f-drafts'], recipients: [over.to ?? 'Can <can@example.com>'],
    envelope: { sender: 'me@example.com', subject: over.subject ?? 'Konu', snippet, ...(over.known === false ? {} : { attachments: [] }) },
  }) as unknown as StoredMessage;
  /** The provider's Drafts have `copies`. */
  const stored = (copies: StoredMessage[], ...drafts: LocalDraft[]) => ({
    call: async (m: string, a: { folderId?: string; limit: number; before?: { messageId: string } }) => {
      if (m === 'listDrafts') return drafts;
      if (m === 'listFolders') return [{ folderId: 'f-inbox', role: 'inbox' }, { folderId: 'f-drafts', role: 'drafts' }];
      if (m !== 'listMessages' || a.folderId !== 'f-drafts') return [];
      const from = a.before ? copies.findIndex((c) => c.messageId === a.before?.messageId) + 1 : 0;
      return copies.slice(from, from + a.limit);
    },
  }) as unknown as MailRuntimeStore;
  const store = (...drafts: LocalDraft[]) => stored([copy('x')], ...drafts);

  it.each<[string, Partial<LocalDraft>, { drafts: number; sends: number }]>([
    ['a draft the provider has as it is', at(2), { drafts: 0, sends: 0 }],
    ['one the provider never got', {}, { drafts: 1, sends: 0 }],
    ['one that was changed since', at(1), { drafts: 1, sends: 0 }],
    ['one that was changed elsewhere too', { provider: { revision: 1, saved: 2, conflict: true } }, { drafts: 1, sends: 0 }],
    ['one with an unfinished address', { ...at(2), raw: { to: 'can@', cc: '', bcc: '' } }, { drafts: 1, sends: 0 }],
    ['a scheduled mail the server took', { status: 'sending', operationId: 'op', sendAt: LATER }, { drafts: 0, sends: 0 }],
    ['a scheduled mail that has not left yet', { status: 'pending_send', sendAt: LATER }, { drafts: 0, sends: 1 }],
    ['one whose request got no answer yet', { status: 'sending', sendAt: LATER }, { drafts: 0, sends: 1 }],
    ['one whose time has come', { status: 'sending', operationId: 'op', sendAt: '2026-01-01T00:00:00Z' }, { drafts: 0, sends: 1 }],
    ['one that failed', { status: 'failed', operationId: 'op', sendAt: LATER }, { drafts: 0, sends: 1 }],
  ])('%s', async (_name, over, lost) => {
    const s = store(draft(over));
    const work = await unsentWork(s);
    expect(work).toMatchObject({ ...lost, actions: 0, waiting: lost.sends ? ['Konu'] : [] });
    expect(await onlyInThisPage(s)).toBe(lost.drafts + lost.sends > 0);
  });

  // P22 review r1: the last save says nothing about a copy that another mail program deleted or changed since
  const LONG = `${'a'.repeat(99)} ${'ş'.repeat(98)}`; // 198 characters: the next word does not fit into the 200 of a snippet
  it.each<[string, StoredMessage[], string[], number]>([
    ['the copy was deleted elsewhere', [], ['x'], 1],
    ['the copy has another text now', [copy('Başka metin')], ['x'], 1],
    ['the copy is an older, shorter text', [copy('Merhaba')], ['Merhaba Can'], 1],
    ['what is there has another subject', [copy('x', { subject: 'Başka' })], ['x'], 1],
    ['what is there goes to somebody else', [copy('x', { to: 'ece@example.com' })], ['x'], 1],
    ['the text of the copy is not known yet', [copy('', { known: false })], [''], 1],
    ['two alike and one copy left', [copy('x')], ['x', 'x'], 1],
    ['two alike and both copies', [copy('x'), copy('x', { id: 'c2' })], ['x', 'x'], 0],
    ['the copy is on a later page', Array.from({ length: 500 }, (_, i) => copy('y', { id: `y${i}` })).concat(copy('x')), ['x'], 0],
    ['the copy of an empty text', [copy('')], [''], 0],
  ])('a saved draft: %s', async (_name, copies, bodies, lost) => {
    const drafts = bodies.map((body, i) => draft({ ...at(2), draftId: `d${i}`, body }));
    expect(await unsentWork(stored(copies, ...drafts))).toMatchObject({ drafts: lost, sends: 0 });
  });

  // P22 review r2: the snippet is only the beginning of the copy, without its signature and quote: the rest is read before it counts
  const text = (content: string): MessageBody => ({ kind: 'text', content });
  const REST = `${LONG} ek yarın gelir`;
  const SIGNED = 'Merhaba\n\n-- \nMahir\nToWhom\n\nOn 20 Dec Ayşe wrote:\n> Selam';
  const html = `<p>${LONG} <b>ek &amp; plan</b> yarın</p>`;
  it.each<[string, StoredMessage[], Partial<LocalDraft>[], Record<string, MessageBody>, number]>([
    ['a long text as it is', [copy(LONG)], [{ body: REST }], { c: text(`${REST}\r\n`) }, 0],
    ['the end of a long text changed elsewhere', [copy(LONG)], [{ body: REST }], { c: text(`${LONG} ek bugün gelir`) }, 1],
    ['the end of a long text deleted elsewhere', [copy(LONG)], [{ body: REST }], { c: text(LONG) }, 1],
    ['a copy that cannot be read', [copy(LONG)], [{ body: REST }], {}, 1],
    ['a signature and a quote as they are', [copy('Merhaba')], [{ body: SIGNED }], { c: text(SIGNED) }, 0],
    ['the quote changed elsewhere', [copy('Merhaba')], [{ body: SIGNED }], { c: text(SIGNED.replace('Selam', 'Selam\nCevabım')) }, 1],
    ['an answer to a message without a text', [copy('Merhaba')], [{ body: 'Merhaba\n\nOn 20 Dec Ayşe wrote:' }], { c: text('Merhaba\n\nOn 20 Dec Ayşe wrote:') }, 0],
    ['only a signature', [copy('')], [{ body: '-- \nMahir' }], { c: text('-- \nMahir') }, 0],
    ['a rich text as it is', [copy(LONG)], [{ body: `${LONG} ek & plan yarın`, html }], { c: { kind: 'html', content: `<div>${html}</div>` } }, 0],
    ['the end of a rich text changed elsewhere', [copy(LONG)], [{ body: `${LONG} ek & plan yarın`, html }], { c: { kind: 'html', content: html.replace('yarın', 'bugün') } }, 1],
    ['two long texts, the copy of one changed', [copy(LONG), copy(LONG, { id: 'c2' })], [{ body: REST }, { body: `${REST} mi` }], { c: text(`${REST} mi`), c2: text(`${LONG} başka`) }, 1],
    ['two long texts and both copies, the other way round', [copy(LONG), copy(LONG, { id: 'c2' })], [{ body: REST }, { body: `${REST} mi` }], { c: text(`${REST} mi`), c2: text(REST) }, 0],
    ['with and without a signature, only the signed copy left', [copy('Merhaba')], [{ body: 'Merhaba' }, { body: SIGNED }], { c: text(SIGNED) }, 1],
  ])('a saved draft whose beginning is there: %s', async (_name, copies, own, bodies, lost) => {
    const drafts = own.map((d, i) => draft({ ...at(2), draftId: `d${i}`, ...d }));
    const read = (_account: string, id: string) => (bodies[id] ? Promise.resolve(bodies[id]) : Promise.reject(new Error('offline')));
    expect(await unsentWork(stored(copies, ...drafts), read)).toMatchObject({ drafts: lost, sends: 0 });
  });

  it('a copy that does not answer counts as lost instead of holding the question up', async () => {
    vi.useFakeTimers();
    try {
      const work = unsentWork(stored([copy(LONG)], draft({ ...at(2), body: REST })), () => new Promise<never>(() => undefined));
      await vi.advanceTimersByTimeAsync(2500); // the app gives up counting after 3 s
      expect(await work).toMatchObject({ drafts: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a deletion that has not reached the provider still counts as an action', async () => {
    const s = store(draft({ ...at(2), status: 'deleted' }));
    expect(await unsentWork(s)).toMatchObject({ drafts: 0, sends: 0, actions: 1 });
    expect(await onlyInThisPage(s)).toBe(true);
  });
});

const [ONE, TWO] = ['01900000-0000-7000-8000-000000000001', '01900000-0000-7000-8000-000000000002'];
const mail = (id: string, minute: number): Mail => ({
  id, receivedAt: `2026-12-20T09:${minute}:00Z`, folders: ['f-inbox'], seen: true, from: { name: 'Ayşe', address: 'ayse@example.com' }, subject: `Konu ${id.slice(-1)}`, snippet: 'Merhaba',
});
const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;
const reading = (id: string) => `.reader-message[data-message-id="${id}"]`;

async function start() {
  vi.stubGlobal('innerWidth', 1440);
  const real = Date.now.bind(Date);
  const clock = { ahead: 0 };
  vi.spyOn(Date, 'now').mockImplementation(() => real() + clock.ahead);
  const net: Net = { online: true };
  mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-drafts', 'Taslaklar', 'drafts')], mails: [mail(ONE, 40), mail(TWO, 30)] });
  net.routes?.push(
    { method: 'GET', path: /\/stream-grant\?/, answer: () => ({ grant: 'g', url: '/unused', expires_at: '2099-01-01T00:00:00Z' }) },
    { method: 'GET', path: /\/body\?/, answer: () => ({ kind: 'text', content: 'Merhaba', simplified: false, remote_images: 0, inline: [] }) },
  );
  const app = await openApp(net);
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const shown = async (selector: string, there = true) => {
    for (let i = 0; i < 3 && has(selector) !== there; i++) await app.until(() => has(selector) === there);
    expect(has(selector), selector).toBe(there);
  };
  const tap = async (selector: string) => {
    await shown(selector);
    await app.press(selector);
    await app.settle();
  };
  const turnOnLock = async () => {
    await app.openSettings('devices');
    await shown('[data-security="app-lock"][data-lock="off"] button');
    await app.press('[data-security="app-lock"] .settings-row-control > button');
    const [code, again] = [...app.el.querySelectorAll('[data-security="app-lock"] input[type="password"]')].map((x) => `#${CSS.escape(x.id)}`);
    await app.type(code ?? '', '2468');
    await app.type(again ?? '', '2468');
    await app.submit(code ?? '');
    await shown('[data-security="app-lock"][data-lock="on"]');
    await app.backToMail();
    await app.settle();
  };
  const lock = async () => {
    clock.ahead += 3_600_000;
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    await shown('[data-app-lock="locked"]');
    expect(has('.workspace')).toBe(false);
  };
  const unlock = async () => {
    await app.type('.app-lock input', '2468');
    await app.submit('.app-lock input');
    await shown('[data-app-lock="locked"]', false);
    await app.settle();
  };
  const text = () => app.el.querySelector<HTMLTextAreaElement>('#composer-body')?.value;
  await shown(row(ONE));
  return Object.assign(app, { has, shown, tap, turnOnLock, lock, unlock, text });
}

describe('after the app lock (edges-4)', () => {
  it.each([1440, 390])('the open message and the reply being written are there again, with the focus in the text (%i px)', async (width) => {
    const app = await start();
    await app.turnOnLock();
    vi.stubGlobal('innerWidth', width);
    await act(async () => void globalThis.dispatchEvent(new Event('resize')));
    await app.shown(`.workspace[data-layout="${width === 390 ? 'one' : 'three'}"]`);
    await app.tap(row(TWO));
    await app.shown(reading(TWO));
    await app.tap('.reply-actions [data-action="reply"]');
    await app.type('#composer-body', 'Yarım kalan');
    act(() => app.el.querySelector<HTMLElement>('#composer-body')?.focus());
    await app.lock();
    await app.unlock();
    await app.shown('form.composer');
    expect(app.text()).toMatch(/^Yarım kalan\n/);
    expect(focused().id).toBe('composer-body');
    await app.shown(reading(TWO));
    if (width === 1440) expect(app.el.querySelector('form.composer')?.getAttribute('data-frame')).toBe('reply');
    expect((await app.store.call('listDrafts') as LocalDraft[]).filter((d) => d.status === 'draft')).toHaveLength(1);
  }, TIMEOUT);

  it('a message that was only read is open again', async () => {
    const app = await start();
    await app.turnOnLock();
    await app.tap(row(TWO));
    await app.shown(reading(TWO));
    await app.lock();
    await app.unlock();
    await app.shown(reading(TWO));
    expect(app.has('form.composer')).toBe(false);
    expect(focused()).not.toBe(document.body);
  }, TIMEOUT);

  it('Trash of all mailboxes is open again (P24.06)', async () => {
    const app = await start();
    await app.turnOnLock();
    await app.tap('.tree-item[data-view="trash"]');
    await app.lock();
    await app.unlock();
    await app.shown('.workspace[data-selection="view:trash"]');
    expect(app.el.querySelector('.mail-list .pane-empty h2')?.textContent).toBe('Trash is empty.');
  }, TIMEOUT);

  it('a row of provider folders is open again under its title (P24.07)', async () => {
    const app = await start();
    await app.turnOnLock();
    await app.tap('.tree-item[data-kind="group"][data-role="drafts"]');
    await app.lock();
    await app.unlock();
    await app.shown('.workspace[data-selection="group:role:drafts"]');
    expect(app.el.querySelector('#workspace-list-title')?.textContent).toBe('Drafts in your accounts');
  }, TIMEOUT);

  it('locked in Settings: the reply is there on the way back to the mail', async () => {
    const app = await start();
    await app.turnOnLock();
    await app.tap(row(TWO));
    await app.tap('.reply-actions [data-action="reply"]');
    await app.type('#composer-body', 'Ayarlardayken');
    await app.openSettings();
    await app.lock();
    await app.unlock();
    await app.shown('.settings');
    await app.backToMail();
    await app.shown('form.composer');
    expect(app.text()).toMatch(/^Ayarlardayken\n/);
    await app.shown(reading(TWO));
  }, TIMEOUT);
});

describe('reading with J (live4-4)', () => {
  it('leads into the text without a frame; reached another way the pane has its frame', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux');
    const app = await start();
    const pane = () => app.el.querySelector<HTMLElement>('.reader-scroll');
    await app.tap('.tree-item[data-view="all"]');
    act(() => app.el.querySelector<HTMLElement>('.pane-title')?.focus());
    await act(async () => void focused().dispatchEvent(new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', bubbles: true, cancelable: true })));
    await app.settle();
    expect(focused()).toBe(pane());
    expect(pane()?.dataset['quiet']).toBe('');
    act(() => app.el.querySelector<HTMLElement>('.pane-title')?.focus());
    act(() => pane()?.focus());
    expect(pane()?.dataset['quiet']).toBeUndefined();
  }, TIMEOUT);
});

describe('the focus in Settings (edges-7)', () => {
  it('a switch that saves keeps the focus and takes no second press', async () => {
    const onChange = vi.fn();
    const v = await mount(<SwitchRow id="s" label="Bildirim" on busy onChange={onChange} />);
    const box = v.get('#s') as HTMLInputElement;
    expect([box.disabled, box.getAttribute('aria-disabled')]).toEqual([false, 'true']);
    await v.press(box);
    expect(onChange).not.toHaveBeenCalled();
    expect(box.checked).toBe(true);
    expect(focused()).toBe(box);
  });

  it('the download of the data runs once and its button stays', async () => {
    let done: (doc: never) => void = () => undefined;
    const exportData = vi.fn(() => new Promise<never>((res) => { done = res; }));
    const v = await mount(<AccountData source={{ exportData, requestDeletion: vi.fn() }} save={vi.fn()} />);
    const button = v.get('[data-action="data-export"]') as HTMLButtonElement;
    await v.press(button);
    expect([button.disabled, button.getAttribute('aria-disabled')]).toEqual([false, 'true']);
    await v.press(button);
    expect(exportData).toHaveBeenCalledTimes(1);
    await act(async () => done({ generated_at: '2026-12-28T00:00:00Z' } as never));
    expect(button.hasAttribute('aria-disabled')).toBe(false);
    expect(focused()).toBe(button);
  });

  it('the app lock hands the focus to the button of its row after Save, Cancel and Turn off', async () => {
    const sessions: SessionsSource = { list: async () => [], revoke: vi.fn() };
    const v = await mount(<DeviceSecurity sessions={sessions} appLock={new AppLockStore(localStorage, 'srv', 1000)} onSignedOut={vi.fn()} />, 'en');
    await v.press(v.button('Turn on app lock'));
    await v.press(v.button('Cancel'));
    expect(focused().textContent).toBe('Turn on app lock');
    await v.press(v.button('Turn on app lock'));
    const [code, again] = [...v.el.querySelectorAll('input[type="password"]')].map((x) => `#${CSS.escape(x.id)}`);
    await v.type(code ?? '', '2468');
    await v.type(again ?? '', '2468');
    await v.press(v.el.querySelector('form button[type="submit"]') as HTMLElement);
    await wait();
    expect(v.get('[data-security="app-lock"]').dataset['lock']).toBe('on');
    expect(focused()).toBe(v.get('[data-security="app-lock"] .settings-row-control > button'));
    await v.press(v.el.querySelectorAll<HTMLElement>('[data-security="app-lock"] .settings-row-control > button')[1] as HTMLElement);
    expect(focused().textContent).toBe('Turn on app lock');
  });

  it('another device signed out: the focus goes to the heading, never to the button of the next device', async () => {
    const device = (id: string, current = false): DeviceSession => ({ session_id: id, device_id: id, platform: 'web', authenticated_at: '2026-12-01T09:00:00Z', expires_at: '2027-01-01T09:00:00Z', current });
    const revoke = vi.fn(async (id: string) => ({ session_id: id, revoked: true }));
    const v = await mount(<DeviceSecurity sessions={{ list: async () => [device('here', true), device('b'), device('c')], revoke } as unknown as SessionsSource} onSignedOut={vi.fn()} />);
    await v.press(v.get('[data-session-id="b"] button'));
    await wait();
    expect(v.el.querySelector('[data-session-id="b"]')).toBeNull();
    expect(focused().tagName).toBe('H2');
    expect(revoke).toHaveBeenCalledTimes(1);
  });
});

describe('a wrong address (edges-11)', () => {
  const server = { instanceId: 'https://a.example/', name: 'A', official: true, address: { kind: 'official' }, features: [] } as unknown as ServerIdentity;

  it('of a server is answered by the app', async () => {
    const checkServer = vi.fn(async () => { throw Object.assign(new Error('x'), { problem: 'invalid' }); });
    const v = await mount(<ServerSettings server={server} checkServer={checkServer} onSwitchServer={vi.fn()} />);
    await v.type('#settings-server-address', 'bozuk adres');
    await v.enter('#settings-server-address');
    await wait();
    expect(checkServer).toHaveBeenCalledWith('bozuk adres');
    expect(v.el.querySelector('[role="alert"]')?.textContent).toBeTruthy();
  });

  it.each(['yanlış adres', 'satis', 'satis@'])('of an alias too, without asking the server (%s)', async (typed) => {
    const add = vi.fn();
    const source = { list: async () => ({ declarable: true, addresses: [{ address: 'me@example.org', source: 'account', status: 'verified', usable: true }] }), add };
    const v = await mount(<SenderAliases source={source as never} accounts={[{ accountId: ACC, label: 'me@example.org' }]} />);
    await v.type('[name="sender-alias"]', typed);
    await v.enter('[name="sender-alias"]');
    expect(add).not.toHaveBeenCalled();
    expect(v.get('[data-sender-problem]').dataset['senderProblem']).toBe('invalid');
  });
});
