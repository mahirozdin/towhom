// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.07 — the right sender in the shipped app (docs/development/live-mvp/p21-wiring.md, docs/product/ux.md UX-04,
// UX-12). The real <App/> with two mailboxes against a fake server; expected values from the spec:
//   * a new message starts from the folder's mailbox, else the filter's, else the open message's, else the one that sent
//     last, else the first; an answer from the mailbox of its original;
//   * From is always visible, lists the usable addresses of every mailbox, and also names the address when the list
//     cannot be loaded;
//   * another mailbox moves the draft: the text stays, one draft in the new mailbox, the old one and its provider copy
//     go, the send leaves from the new one; a signature nobody edited is the new mailbox's; a forward that keeps files of
//     its original stays in its mailbox and says why;
//   * Settings sets and removes the name recipients see, and From shows it; a mailbox without one is asked for it (P22.36).
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateDraftRequest, SenderAddress } from '../src/generated/api';
import type { LocalDraft } from '../src/store/drafts';
import type { MailStoreCaller as Store } from '../src/store/mailbox';
import { ACC, ACC2, cleanUpApps, connectivity, mailbox, openApp, signedIn, unmount, type Mail, type MountedApp, type Net, type Seen } from './app-support';
import { folder } from './store-support';

cleanUpApps();

const TIMEOUT = 30_000;
const OWN: Record<string, string> = { [ACC]: 'birinci@example.org', [ACC2]: 'ikinci@example.org' };
const mail = (id: string, minute: number, box: string, over: Partial<Mail> = {}): Mail => ({
  id, receivedAt: `2026-12-20T09:${String(minute).padStart(2, '0')}:00Z`, folders: [box], seen: true,
  from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Konu ${id}`, snippet: 'Merhaba', ...over,
});
const refused = (status: number, code: string) =>
  new Response(JSON.stringify({ error: { code, message: code, retryable: status >= 500, request_id: 'req_1' } }), { status });

/** Two mailboxes, the draft endpoints, and the sender addresses with the names set for them. */
function world() {
  const net: Net = { online: true, accounts: [ACC, ACC2] };
  mailbox(net, ACC, { folders: [folder('f-1', 'INBOX', 'inbox')], mails: [
    mail('m-1', 30, 'f-1'),
    mail('m-file', 10, 'f-1', { attachments: [{ part_id: '2', filename: 'rapor.pdf', content_type: 'application/pdf', size: 3, inline: false }] }),
  ] });
  mailbox(net, ACC2, { folders: [folder('f-2', 'INBOX', 'inbox'), folder('g-user', 'Projeler')], mails: [mail('m-2', 20, 'f-2')] });
  const copies = new Map<string, string>();
  const names = new Map<string, string>();
  const senders = { down: false };
  /** Holds the answers of new drafts back until it is released. */
  const gate = { wait: Promise.resolve() as Promise<unknown> };
  const id = (s: Seen) => s.path.split('?')[0]?.split('/')[3] ?? '';
  const view = (draftId: string, accountId: string) => ({ draft_id: draftId, account_id: accountId, revision: 1, held: false });
  const own = (accountId: string): SenderAddress => ({
    address: OWN[accountId] ?? '', source: 'account', status: 'verified', usable: true, ...(names.has(accountId) ? { name: names.get(accountId) as string } : {}),
  });
  net.routes?.push(
    { method: 'GET', path: /^\/v1\/accounts\/[^/]+\/sender-addresses/, answer: (s) => {
      if (senders.down) return refused(503, 'provider_unavailable');
      const alias: SenderAddress = { address: 'satis@example.org', source: 'declared', status: 'verified', usable: true };
      return { declarable: true, addresses: [own(id(s)), ...(id(s) === ACC2 ? [alias] : [])] };
    } },
    { method: 'PUT', path: /^\/v1\/accounts\/[^/]+\/sender-name$/, answer: (s) => {
      const { name } = s.body as { name: string };
      if (name) names.set(id(s), name);
      else names.delete(id(s));
      return own(id(s));
    } },
    { method: 'POST', path: '/v1/drafts', answer: async (s) => {
      const b = s.body as CreateDraftRequest;
      await gate.wait;
      if (copies.has(b.draft_id)) return refused(409, 'conflict');
      copies.set(b.draft_id, b.account_id);
      return view(b.draft_id, b.account_id);
    } },
    { method: 'GET', path: /^\/v1\/drafts\/[^/]+$/, answer: (s) => (copies.has(id(s)) ? view(id(s), copies.get(id(s)) ?? '') : refused(404, 'not_found')) },
    { method: 'PATCH', path: /^\/v1\/drafts\/[^/]+$/, answer: (s) => ({ ...view(id(s), copies.get(id(s)) ?? ''), revision: 2 }) },
    { method: 'DELETE', path: /^\/v1\/drafts\/[^/]+$/, answer: (s) => (copies.delete(id(s)) ? { draft_id: id(s) } : refused(404, 'not_found')) },
  );
  return { net, copies, senders, names, gate };
}

function hands(app: MountedApp, w: ReturnType<typeof world>) {
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const shown = async (selector: string, there = true) => {
    await app.until(() => has(selector) === there);
    expect(has(selector), selector).toBe(there);
  };
  const tap = async (selector: string) => {
    await shown(selector);
    await app.press(selector);
  };
  const select = () => app.el.querySelector<HTMLSelectElement>('#composer-from');
  /** What From shows. */
  const from = async () => {
    await shown('#composer-from');
    await app.settle();
    return select()?.selectedOptions[0]?.textContent;
  };
  const choose = async (text: string) => {
    const wanted = () => [...(select()?.options ?? [])].find((o) => o.textContent === text);
    await app.until(() => wanted() !== undefined);
    await act(async () => {
      const s = select();
      const o = wanted();
      if (!s || !o) throw new Error(`no From choice ${text}`);
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(s, o.value);
      s.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await app.settle();
  };
  const filter = (accountId: string) => act(async () => {
    const s = [...app.el.querySelectorAll<HTMLSelectElement>('.unified-filter select')].find((x) => [...x.options].some((o) => o.value === accountId));
    if (!s) throw new Error('no account filter');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(s, accountId);
    s.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const drafts = () => app.store.call('listDrafts') as Promise<LocalDraft[]>;
  const asked = (method: string, path: RegExp) => app.seen.filter((s) => s.method === method && path.test(s.path));
  const created = () => asked('POST', /^\/v1\/drafts$/).map((s) => s.body as CreateDraftRequest);
  const run = async () => {
    await act(async () => app.c.online());
    await app.settle();
  };
  const all = async () => {
    await tap('.tree-item[data-view="all"]');
    await shown('.inbox-row[data-message-id="m-1"]');
    await shown('.inbox-row[data-message-id="m-2"]');
  };
  const value = (selector: string) => app.el.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)?.value;
  return Object.assign(app, { world: w, has, shown, tap, select, from, choose, filter, drafts, asked, created, run, all, value });
}

async function start(prepare?: (store: Store) => Promise<unknown>) {
  const w = world();
  const app = hands(await openApp(w.net), w);
  await prepare?.(app.store as unknown as Store);
  await app.all();
  return app;
}
type App = Awaited<ReturnType<typeof start>>;

/** Mounts the app again on the same device (a reload). */
async function again(app: App) {
  await unmount();
  const c = connectivity();
  const b = await signedIn(app.store, app.seen, app.net, c);
  await b.until(() => b.el.querySelector('[data-screen="mail"] .workspace') !== null);
  const next = hands(Object.assign(b, { store: app.store, seen: app.seen, net: app.net, c, tree: () => [] }) as MountedApp, app.world);
  await next.all();
  return next;
}
const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;
const signature = (accountId: string) => `compose.signature.${accountId}`;

beforeEach(() => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
});
afterEach(() => vi.restoreAllMocks());

describe('the mailbox a new message starts from (P21.07a)', () => {
  it('the mailbox of the folder: From shows its address and the draft carries its account', async () => {
    const app = await start();
    await app.tap('[data-kind="group"][data-folder-id="g-user"]');
    await app.tap('[data-action="compose"]');
    expect(await app.from()).toBe('ikinci@example.org');
    await app.type('#composer-body', 'Merhaba');
    await app.until(() => app.created().length > 0);
    expect(app.created()).toMatchObject([{ account_id: ACC2, content: { body_text: 'Merhaba' } }]);
    expect(app.created()[0]?.content.from).toBeUndefined();
  }, TIMEOUT);

  it('else the account filter, else the open message, else the first mailbox', async () => {
    const app = await start();
    await app.tap('[data-action="compose"]');
    expect(await app.from()).toBe('birinci@example.org');
    await app.tap(row('m-2'));
    await app.tap('[data-action="compose"]');
    expect(await app.from()).toBe('ikinci@example.org');
    await app.all();
    await app.filter(ACC2);
    await app.tap('[data-action="compose"]');
    expect(await app.from()).toBe('ikinci@example.org');
    await app.filter(ACC);
    await app.tap('[data-action="compose"]');
    expect(await app.from()).toBe('birinci@example.org');
  }, TIMEOUT);

  it('else the mailbox that sent last, also after a reload; a reply stays with its original', async () => {
    const app = await start();
    await app.tap('[data-action="compose"]');
    await app.choose('ikinci@example.org');
    await app.type('#composer-to', 'can@acme.com.tr');
    await app.press('.composer button[type="submit"]');
    await app.settle();
    if (app.has('[data-action="confirm-send"]')) await app.press('[data-action="confirm-send"]');
    await app.shown('.composer', false);
    const next = await again(app);
    await next.tap('[data-action="compose"]');
    expect(await next.from()).toBe('ikinci@example.org');
    await next.tap(row('m-1'));
    await next.tap('[data-action="reply"]');
    expect(await next.from()).toBe('birinci@example.org');
  }, TIMEOUT);
});

describe('From in the composer (P21.07a)', () => {
  it('lists the usable addresses of every mailbox, grouped, and reads each list once', async () => {
    const app = await start();
    await app.tap('[data-action="compose"]');
    await app.from();
    await app.until(() => (app.select()?.options.length ?? 0) === 3);
    const groups = [...(app.select()?.querySelectorAll('optgroup') ?? [])];
    expect(groups.map((g) => [...g.querySelectorAll('option')].map((o) => o.textContent))).toEqual([
      ['birinci@example.org'], ['ikinci@example.org', 'satis@example.org'],
    ]);
    expect(new Set(groups.map((g) => g.label)).size).toBe(2);
    await app.tap(row('m-1'));
    await app.tap('[data-action="compose"]');
    await app.from();
    expect(app.asked('GET', /sender-addresses$/)).toHaveLength(2);
  }, TIMEOUT);

  it('one mailbox: From is still there', async () => {
    const w = world();
    w.net.accounts = [ACC];
    const app = hands(await openApp(w.net), w);
    await app.tap('[data-action="compose"]');
    expect(await app.from()).toBe('birinci@example.org');
    expect(app.select()?.options).toHaveLength(1);
  }, TIMEOUT);

  it('a list that cannot be loaded: the address known from the last time is shown, and Send works', async () => {
    const app = await start();
    await app.tap('[data-action="compose"]');
    expect(await app.from()).toBe('birinci@example.org');
    app.world.senders.down = true;
    const next = await again(app);
    await next.tap('[data-action="compose"]');
    expect(await next.from()).toBe('birinci@example.org');
    await next.type('#composer-to', 'can@acme.com.tr');
    await next.press('.composer button[type="submit"]');
    await next.settle();
    if (next.has('[data-action="confirm-send"]')) await next.press('[data-action="confirm-send"]');
    await next.shown('.composer', false);
    expect((await next.drafts()).map((d) => [d.accountId, d.status])).toEqual([[ACC, 'pending_send']]);
  }, TIMEOUT);
});

describe('changing the mailbox moves the draft (P21.07a)', () => {
  it('keeps the text, leaves one draft in the new mailbox, removes the old copy and sends from the new one', async () => {
    const app = await start();
    await app.tap('[data-action="compose"]');
    await app.from();
    await app.type('#composer-to', 'can@acme.com.tr');
    await app.type('#composer-subject', 'Çğış 東京');
    await app.type('#composer-body', 'Yazdıklarım durmalı');
    await app.until(() => app.has('[data-autosave="saved"]'));
    const old = app.created()[0]?.draft_id ?? '';
    expect(app.world.copies.get(old)).toBe(ACC);

    await app.choose('satis@example.org');
    expect([app.el.querySelector('[data-field="to"]')?.getAttribute('data-value'), app.value('#composer-subject'), app.value('#composer-body')])
      .toEqual(['can@acme.com.tr', 'Çğış 東京', 'Yazdıklarım durmalı']);
    expect(await app.from()).toBe('satis@example.org');
    await app.until(() => app.created().length > 1 && !app.world.copies.has(old));
    await app.run();
    expect([...app.world.copies.values()]).toEqual([ACC2]);
    expect(app.created()[1]).toMatchObject({ account_id: ACC2, content: { from: 'satis@example.org', to: ['can@acme.com.tr'], body_text: 'Yazdıklarım durmalı' } });
    expect((await app.drafts()).map((d) => [d.accountId, d.status, d.body])).toEqual([[ACC2, 'draft', 'Yazdıklarım durmalı']]);

    await app.press('.composer button[type="submit"]');
    await app.settle();
    if (app.has('[data-action="confirm-send"]')) await app.press('[data-action="confirm-send"]');
    await app.shown('.composer', false);
    expect((await app.drafts()).map((d) => [d.accountId, d.status, d.from])).toEqual([[ACC2, 'pending_send', 'satis@example.org']]);
  }, TIMEOUT);

  it('text typed right after the change is in the new draft, also when the composer closes at once', async () => {
    const app = await start();
    await app.tap('[data-action="compose"]');
    await app.from();
    await app.type('#composer-body', 'Bir');
    await app.choose('ikinci@example.org');
    await app.type('#composer-body', 'Bir ve iki');
    await app.tap('[data-action="composer-close"]');
    await app.shown('.composer', false);
    await app.run();
    await app.run();
    expect((await app.drafts()).map((d) => [d.accountId, d.status, d.body])).toEqual([[ACC2, 'draft', 'Bir ve iki']]);
    expect([...app.world.copies.values()]).toEqual([ACC2]);
  }, TIMEOUT);

  it('a save of the old draft that is still on its way leaves no copy behind and does not touch the new draft', async () => {
    const app = await start();
    let release: () => void = () => undefined;
    app.world.gate.wait = new Promise<void>((res) => {
      release = res;
    });
    await app.tap('[data-action="compose"]');
    await app.from();
    await app.type('#composer-body', 'Yolda');
    await app.until(() => app.created().length === 1);
    await app.choose('ikinci@example.org');
    await act(async () => release());
    await app.until(() => app.created().length === 2);
    await app.settle();
    await app.run();
    await app.type('#composer-body', 'Yolda ve sonra');
    await app.until(() => app.asked('PATCH', /^\/v1\/drafts\//).length > 0);
    await app.settle();
    expect([...app.world.copies]).toEqual([[app.created()[1]?.draft_id, ACC2]]);
    expect(app.asked('PATCH', /^\/v1\/drafts\//).map((s) => [s.path.split('/')[3], s.body])).toMatchObject([
      [app.created()[1]?.draft_id, { base_revision: 1, content: { body_text: 'Yolda ve sonra' } }],
    ]);
    expect((await app.drafts()).map((d) => [d.accountId, d.status])).toEqual([[ACC2, 'draft']]);
  }, TIMEOUT);

  it('the signature of the mailbox that was just chosen is in the draft, also when the composer closes at once (edges-3)', async () => {
    const app = await start(async (store) => {
      await store.call('setSetting', signature(ACC2), 'İkinci imza');
    });
    await app.tap('[data-action="compose"]');
    await app.type('#composer-body', 'Metin');
    await app.choose('ikinci@example.org');
    expect(app.value('#composer-signature')).toBe('İkinci imza');
    await app.openSettings();
    await app.settle();
    expect((await app.drafts()).filter((d) => d.status === 'draft')).toMatchObject([{ accountId: ACC2, body: 'Metin\n\n-- \nİkinci imza' }]);
  }, TIMEOUT);

  it('a change of the mailbox alone, in a message nobody wrote, leaves no draft', async () => {
    const app = await start();
    await app.tap('[data-action="compose"]');
    await app.choose('ikinci@example.org');
    await app.tap('[data-action="composer-close"]');
    await app.shown('.composer', false);
    await app.settle();
    expect(await app.drafts()).toEqual([]);
  }, TIMEOUT);

  it('a signature nobody edited becomes the new mailbox\'s; an edited one stays and is not saved for the new one', async () => {
    const app = await start(async (store) => {
      await store.call('setSetting', signature(ACC), 'Birinci imza');
      await store.call('setSetting', signature(ACC2), 'İkinci imza');
    });
    await app.tap('[data-action="compose"]');
    await app.from();
    expect(app.value('#composer-signature')).toBe('Birinci imza');
    await app.choose('ikinci@example.org');
    expect(app.value('#composer-signature')).toBe('İkinci imza');
    await app.type('#composer-signature', 'Yalnız bu ileti');
    await app.choose('birinci@example.org');
    expect(app.value('#composer-signature')).toBe('Yalnız bu ileti');
    await app.type('#composer-body', 'Metin');
    await app.tap(row('m-1'));
    await app.settle();
    expect(await (app.store as unknown as Store).call('getSetting', signature(ACC))).toBe('Birinci imza');
    expect((await app.drafts())[0]).toMatchObject({ accountId: ACC, body: 'Metin\n\n-- \nYalnız bu ileti' });
  }, TIMEOUT);

  it('a forward that keeps a file of its original stays in its mailbox and says why; without the file it can move', async () => {
    const app = await start();
    await vi.waitFor(async () => {
      const m = await (app.store as unknown as Store).call('getMessage', 'm-file');
      expect(m?.envelope?.attachments).toHaveLength(1); // its preview arrived
    }, 5000);
    await app.tap(row('m-file'));
    await app.tap('[data-action="forward"]');
    await app.from();
    await app.until(() => (app.select()?.options.length ?? 0) === 3);
    const other = () => [...(app.select()?.options ?? [])].filter((o) => o.textContent !== 'birinci@example.org').map((o) => o.disabled);
    expect(other()).toEqual([true, true]);
    const hint = app.el.querySelector(`#${app.select()?.getAttribute('aria-describedby') ?? 'none'}`);
    expect(hint?.textContent).toBe('This message keeps files of the original, so it can only be sent from the mailbox of the original. Remove those files to change the mailbox.');
    await app.press('[data-original-part="2"]');
    expect(other()).toEqual([false, false]);
    await app.choose('ikinci@example.org');
    expect(app.el.querySelector<HTMLInputElement>('[data-original-part="2"]')?.disabled).toBe(true);
  }, TIMEOUT);
});

describe('the name recipients see (P21.07b)', () => {
  it('Settings sets it with a preview, From shows it, and an empty name removes it', async () => {
    const app = await start();
    await app.tap('[data-action="compose"]');
    expect(await app.from()).toBe('birinci@example.org');
    await app.tap(row('m-1'));
    await app.manageAccount(ACC);
    const box = `.settings-senders-account[data-account="${ACC}"]`;
    const field = `${box} input[name="sender-name"]`;
    await app.shown(field);
    expect(app.value(field)).toBe('');
    expect(app.el.querySelector(`${box} [data-part="sender-preview"]`)?.textContent).toContain('birinci@example.org');
    await app.type(field, 'Ayşe Yılmaz');
    expect(app.el.querySelector(`${box} [data-part="sender-preview"]`)?.textContent).toContain('Ayşe Yılmaz <birinci@example.org>');
    await app.submit(field);
    await app.settle();
    expect(app.asked('PUT', new RegExp(`^/v1/accounts/${ACC}/sender-name$`)).map((s) => s.body)).toEqual([{ name: 'Ayşe Yılmaz' }]);
    await app.backToMail();
    await app.tap('[data-action="compose"]');
    expect(await app.from()).toBe('Ayşe Yılmaz <birinci@example.org>');

    await app.manageAccount(ACC);
    await app.shown(field);
    expect(app.value(field)).toBe('Ayşe Yılmaz');
    await app.type(field, '');
    await app.submit(field);
    await app.settle();
    expect(app.world.names.size).toBe(0);
    await app.backToMail();
    await app.tap('[data-action="compose"]');
    expect(await app.from()).toBe('birinci@example.org');
  }, TIMEOUT);

  it('the first message of a mailbox without a name asks for it, an answer too; the next one does not (P22.36)', async () => {
    const app = await start();
    const field = '#composer-sender-name';
    await app.tap(row('m-1'));
    await app.tap('[data-action="reply"]');
    await app.shown(field);
    expect(document.activeElement?.id).toBe('composer-body');
    await app.type(field, 'Ayşe Yılmaz');
    await app.press('[data-field="sender-name"] [data-action="sender-name"]');
    await app.settle();
    expect(await app.from()).toBe('Ayşe Yılmaz <birinci@example.org>');
    await app.shown(field, false);
    await app.tap('[data-action="compose"]');
    expect(await app.from()).toBe('Ayşe Yılmaz <birinci@example.org>');
    expect(app.has(field)).toBe(false);
    // the other mailbox has none yet
    await app.choose('ikinci@example.org');
    await app.shown(field);
  }, TIMEOUT);

  it('a name given on the last step of onboarding is in From, and the composer does not ask (P22.36)', async () => {
    const w = world();
    w.net.accounts = [ACC];
    w.names.set(ACC, 'Ayşe Yılmaz');
    const app = hands(await openApp(w.net), w);
    await app.shown(row('m-1'));
    await app.openSettings();
    await app.tap('[data-action="add-account"]');
    await app.tap('[data-preset="icloud"]');
    await app.type('#password-email', 'ikinci@example.org');
    await app.type('#password-secret', 'abcd-efgh');
    await app.submit('#password-secret');
    // the mail behind it reads the addresses of the new mailbox before it has a name
    await app.until(() => app.asked('GET', new RegExp(`^/v1/accounts/${ACC2}/sender-addresses`)).length > 1);
    await app.settle();
    await app.type('input[name="sender-name"]', 'Ayşe Y.');
    await app.tap('[data-action="open-inbox"]');
    await app.shown('[data-screen="mail"]');
    expect(w.names.get(ACC2)).toBe('Ayşe Y.');
    await app.tap(row('m-2'));
    await app.tap('[data-action="compose"]');
    expect(await app.from()).toBe('Ayşe Y. <ikinci@example.org>');
    expect(app.has('#composer-sender-name')).toBe(false);
  }, TIMEOUT);
});
