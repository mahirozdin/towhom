// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.02b — what became of an action or a send is said in one place on every screen (docs/development/live-mvp/
// p22-design.md, docs/product/ux.md "Notices"). The real <App/> against a fake server; expected from the specification:
//   * the notice of an action and its Undo survive the way to Settings, and Undo works there;
//   * a settled notice leaves after 10 s, but not while the focus or the pointer is on it; a partial result stays;
//   * at most two cards: the newest action and the outgoing sends; "Sent" has no action and leaves by itself.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailRuntimeStore } from '../src/app/mailRuntimes';
import type { CreateDraftRequest } from '../src/generated/api';
import { ACC, cleanUpApps, leavingOnTime, mailbox, openApp, type Mail, type Net, type Seen } from './app-support';
import { folder } from './store-support';

cleanUpApps();
beforeEach(() => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
});
afterEach(() => vi.restoreAllMocks());

const TIMEOUT = 60_000;
const mail = (id: string, minute: number): Mail => ({
  id, receivedAt: `2026-12-20T09:${minute}:00Z`, folders: ['f-inbox'], seen: true,
  from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Konu ${id}`, snippet: 'Merhaba',
});
const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;
const NOTICE = '.shell-notices .mail-notice';

/** Drafts and sends that the provider accepts at once. */
function sending(net: Net) {
  const id = (s: Seen) => s.path.split('?')[0]?.split('/')[3] ?? '';
  const op = { operation_id: 'op-1', status: 'accepted', provider_confirmed: false, revision: 1, request_id: 'r', send_state: 'accepted' };
  net.routes?.push(
    { method: 'POST', path: '/v1/drafts', answer: (s) => ({ draft_id: (s.body as CreateDraftRequest).draft_id, account_id: ACC, revision: 1, held: false }) },
    { method: 'GET', path: /^\/v1\/drafts\/[^/]+$/, answer: (s) => ({ draft_id: id(s), account_id: ACC, revision: 1, held: false }) },
    { method: 'POST', path: /^\/v1\/drafts\/[^/]+\/send$/, answer: () => op },
    { method: 'GET', path: /^\/v1\/operations\/op-1$/, answer: () => op },
  );
}

async function start(store?: (s: MailRuntimeStore) => MailRuntimeStore) {
  const net: Net = { online: true };
  const box = mailbox(net, ACC, {
    folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-archive', 'Arşiv', 'archive'), folder('f-drafts', 'Taslaklar', 'drafts')],
    mails: [mail('m-a', 40), mail('m-b', 30), mail('m-c', 20), mail('m-d', 10)],
  });
  sending(net);
  const app = await openApp(net, store ? { store } : {});
  const has = (s: string) => app.el.querySelector(s) !== null;
  const shown = async (s: string, there = true) => {
    for (let i = 0; i < 4 && has(s) !== there; i++) await app.until(() => has(s) === there);
    expect(has(s), s).toBe(there);
  };
  const archive = async (id: string) => {
    await shown(row(id));
    await app.press(`.inbox-select[data-select="${id}"]`);
    await app.press('.mail-list .mail-actions [data-action="archive"]');
    await shown(`${NOTICE}[data-notice="done"]`);
  };
  const send = async () => {
    await app.press('[data-action="compose"]');
    await app.type('#composer-to', 'can@acme.com.tr');
    await app.type('#composer-body', 'Merhaba');
    await app.press('.composer button[type="submit"]');
    await shown('.shell-notices .outgoing [data-send="held"]');
  };
  const wait = (ms: number) => act(() => new Promise((res) => setTimeout(res, ms)));
  const cards = () => [...app.el.querySelector('.shell-notices')?.children ?? []].map((x) => x.className);
  await shown(row('m-a'));
  await app.settle();
  return Object.assign(app, { box, has, shown, archive, send, wait, cards });
}

describe('the notices of the shell (P22.02b)', () => {
  it('Undo of an archive is still there in Settings and works there', async () => {
    const app = await start();
    await app.archive('m-b');
    await app.until(() => app.box.feed.messages.get('m-b')?.folder_ids[0] === 'f-archive');
    await app.openSettings();
    expect(app.el.querySelector(`${NOTICE} [role="status"]`)?.textContent).toBe('Archived: 1 message');
    await app.press(`${NOTICE} [data-action="undo"]`);
    await app.shown(`${NOTICE}[data-notice="undone"]`);
    await app.until(() => app.box.feed.messages.get('m-b')?.folder_ids[0] === 'f-inbox');
    expect(app.box.feed.messages.get('m-b')?.folder_ids).toEqual(['f-inbox']);
    expect(app.has('.settings')).toBe(true);
    await app.backToMail();
    await app.shown(row('m-b'));
  }, TIMEOUT);

  it('stays while the focus is on it, leaves after the rest of its time, and never drops the focus', async () => {
    const app = await start();
    await app.archive('m-a');
    const undo = app.el.querySelector<HTMLElement>(`${NOTICE} [data-action="undo"]`);
    leavingOnTime();
    await act(async () => undo?.focus());
    await app.wait(15_000);
    expect(app.has(NOTICE)).toBe(true);
    expect(document.activeElement).toBe(undo);
    await act(async () => app.el.querySelector<HTMLElement>('#workspace-list-title')?.focus());
    await app.wait(10_100);
    expect(app.has(NOTICE)).toBe(false);
    await app.archive('m-b');
    await act(async () => app.el.querySelector<HTMLElement>(`${NOTICE} [data-action="dismiss-notice"]`)?.focus());
    await app.press(`${NOTICE} [data-action="dismiss-notice"]`);
    expect(document.activeElement?.id).toBe('workspace-list-title');
  }, TIMEOUT);

  it('the pointer on it stops the time too; the bar that shows the time is not read out', async () => {
    const app = await start();
    await app.archive('m-a');
    const card = app.el.querySelector(NOTICE) as HTMLElement;
    expect(card.querySelector('.mail-notice-time')?.getAttribute('aria-hidden')).toBe('true');
    expect(card.querySelector('[role="status"]')?.textContent).toBe('Archived: 1 message');
    leavingOnTime();
    await act(async () => void card.dispatchEvent(new MouseEvent('pointerenter')));
    await app.wait(10_500);
    expect(app.has(NOTICE)).toBe(true);
    await act(async () => void card.dispatchEvent(new MouseEvent('pointerleave')));
    await app.wait(10_100);
    expect(app.has(NOTICE)).toBe(false);
  }, TIMEOUT);

  it('a partial result stays until the user closes it', async () => {
    const app = await start((store) => {
      const call = store.call.bind(store) as (...a: unknown[]) => Promise<unknown>;
      return new Proxy(store, { get(target, key) {
        if (key === 'call') {
          return (method: string, ...args: unknown[]) => (method === 'enqueueAction' && (args[0] as { messageIds: string[] }).messageIds.includes('m-c')
            ? Promise.reject(new Error('unknown message m-c')) : call(method, ...args));
        }
        const v = Reflect.get(target, key) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      } });
    });
    await app.press('.inbox-select[data-select="m-b"]');
    await app.archive('m-c');
    expect(app.has(`${NOTICE}[data-partial="true"]`)).toBe(true);
    expect(app.has('.mail-notice-time')).toBe(false);
    await app.wait(11_000);
    expect(app.has(`${NOTICE}[data-partial="true"]`)).toBe(true);
    await app.press(`${NOTICE} [data-action="dismiss-notice"]`);
    expect(app.has(NOTICE)).toBe(false);
  }, TIMEOUT);

  it('a send and an archive are two cards, and a third event makes no third card', async () => {
    const app = await start();
    await app.send();
    await app.archive('m-a');
    expect(app.cards()).toHaveLength(2);
    await app.archive('m-b');
    expect(app.cards()).toHaveLength(2);
    expect(app.el.querySelector('.outgoing')?.textContent).toContain('Will be sent in a moment.');
    expect(app.has('.outgoing [data-action="undo-send"]')).toBe(true);
    leavingOnTime();
    // the send goes on while Settings shows, and says so there
    await app.openSettings();
    await app.until(() => app.has('.outgoing [data-send="sent"]'));
    await app.shown('.outgoing [data-send="sent"]');
    expect(app.has('.outgoing [data-send="sent"] button')).toBe(false);
    await app.wait(10_500);
    expect(app.has('.outgoing')).toBe(false);
  }, TIMEOUT);

  it('a deleted draft comes back from Settings', async () => {
    const app = await start();
    await app.press('[data-action="compose"]');
    await app.type('#composer-body', 'Yarım');
    await app.press('[data-library="drafts"]');
    await app.shown('.draft-row');
    await app.press('[data-action="delete-draft"]');
    await app.shown(`${NOTICE}[data-notice="draft"]`);
    await app.openSettings();
    await app.press(`${NOTICE} [data-action="undo"]`);
    await app.shown(NOTICE, false);
    expect((await app.store.call('listDrafts')).map((d) => d.status)).toEqual(['draft']);
  }, TIMEOUT);
});
