// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.10 acceptance — the command palette and Gmail's keys in the shipped app (docs/product/ux.md UX-06, docs/development/
// live-mvp/p21-wiring.md). The real <App/> signed in against a fake mailbox (app-support.tsx); what a key did is read
// from the requests that leave and from what is on screen. Expected:
//   * a Gmail user triages with the usual keys, also on a Turkish Q keyboard (/ = Shift+7, # = AltGr+3, ? = Shift+*);
//   * U closes the message and asks nothing of the server; the next key goes on from that row;
//   * Z undoes the last action once, also after its notice closed, and never an older one;
//     pressed before the action is saved it takes that action back once it is saved (P22.12);
//     a save and an undo of the same message happen in the order the user asked for them (P22.13),
//     also when a bulk action waits between them (P22.14);
//   * a key typed in a field is text; Reply puts the focus where the user writes, so the next letter is text too;
//     also while the original is still being read: nothing typed is lost, and Send waits for the rest (P22.15);
//   * Enter in the subject goes on to the text and never sends (P22.15);
//   * Mod+Enter is the Send button: the review of a Reply all still asks;
//   * a browser on a Mac uses Cmd.
// P22.02c: V moves to a folder found by typing, Ctrl+, opens Settings, the palette goes to Drafts and searches the mail for
// a text that is no command. P26.12: "New folder" in the palette does what "+" beside "Folders" does.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MailRuntimeStore } from '../src/app/mailRuntimes';
import type { FolderMeta } from '../src/generated/api';
import { ACC, ACC2, cleanUpApps, mailbox, openApp, type Mail, type Net, type SignInOptions } from './app-support';
import { FakeFolderServer, folderRoutes } from './folder-support';
import { folder } from './store-support';

cleanUpApps();
afterEach(() => vi.restoreAllMocks());

const TIMEOUT = 30_000;
const mail = (id: string, minute: number, over: Partial<Mail> = {}): Mail => ({
  id, receivedAt: `2026-12-20T09:${String(minute).padStart(2, '0')}:00Z`, folders: ['f-inbox'],
  from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Konu ${id}`, snippet: 'Merhaba', seen: true, ...over,
});
const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;
const reading = (id: string) => `.reader-message[data-message-id="${id}"]`;
const PALETTE = '.command-palette';

async function start(o: { mails?: Mail[]; folders?: FolderMeta[]; second?: boolean; prepare?(net: Net): void } & SignInOptions = {}) {
  const net: Net = { online: true };
  o.prepare?.(net);
  const mails = o.mails ?? [mail('m-a', 30), mail('m-b', 20), mail('m-c', 10)];
  const box = mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-archive', 'Arşiv', 'archive'), folder('f-trash', 'Çöp', 'trash'), ...(o.folders ?? [])], mails });
  if (o.second) {
    net.accounts = [ACC, ACC2];
    mailbox(net, ACC2, { folders: [folder('g-inbox', 'INBOX', 'inbox'), folder('g-work', 'İş')], mails: [mail('n-a', 5, { folders: ['g-inbox'] })] });
  }
  net.routes?.push(
    { method: 'GET', path: /\/stream-grant\?/, answer: () => ({ grant: 'g', url: '/unused', expires_at: '2099-01-01T00:00:00Z' }) },
    { method: 'GET', path: /\/body\?/, answer: () => ({ kind: 'html', content: '<p>Merhaba</p>', simplified: false, remote_images: 0, inline: [] }) },
  );
  const app = await openApp(net, o);
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const shown = async (selector: string, there = true) => {
    await app.until(() => has(selector) === there);
    expect(has(selector), selector).toBe(there);
  };
  await shown(row(mails[0]?.id ?? ''));
  await app.settle();
  /** Presses a key where the focus is; says whether the app took it. */
  const key = async (k: string, over: KeyboardEventInit = {}) => {
    const e = new KeyboardEvent('keydown', { key: k, code: /^[a-z]$/i.test(k) ? `Key${k.toUpperCase()}` : '', bubbles: true, cancelable: true, ...over });
    await act(async () => void (document.activeElement ?? document.body).dispatchEvent(e));
    await app.settle();
    return e.defaultPrevented;
  };
  const asked = () => app.seen.filter((s) => s.method === 'POST' && s.path === '/v1/actions')
    .map((s) => Object.fromEntries(Object.entries(s.body as object).filter(([k]) => k !== 'account_id')));
  const requests = async (n: number) => {
    await app.until(() => asked().length >= n);
    await app.settle();
    expect(asked()).toHaveLength(n);
    return asked();
  };
  const focus = (selector: string) => act(async () => app.el.querySelector<HTMLElement>(selector)?.focus());
  const field = () => document.activeElement?.id;
  const options = () => [...app.el.querySelectorAll<HTMLElement>(`${PALETTE} [role="option"]`)];
  return Object.assign(app, { box, has, shown, key, asked, requests, focus, field, options });
}
const SHIFT = { shiftKey: true };

/**
 * A device that saves mail actions only when told to: each waits while `on`, until `release`; `fail` refuses it then.
 * Any other store call named in `hold` waits until `letGo` names it (P22.13).
 */
function slowSave() {
  const held: (() => void)[] = [];
  const others: { method: string; go: () => void }[] = [];
  const gate = {
    on: false,
    fail: false,
    /** Runs between a save and its answer. */
    saved: undefined as (() => Promise<void>) | undefined,
    waiting: () => held.length,
    hold: new Set<string>(),
    holding: (method: string) => others.filter((o) => o.method === method).length,
    letGo: (method: string) => act(async () => {
      gate.hold.delete(method);
      for (const o of others.splice(0)) {
        if (o.method === method) o.go();
        else others.push(o);
      }
    }),
    release: () => act(async () => {
      gate.on = false;
      for (const go of held.splice(0)) go();
    }),
    store: (store: MailRuntimeStore): MailRuntimeStore => {
      const call = store.call.bind(store) as (...a: unknown[]) => Promise<unknown>;
      return new Proxy(store, {
        get(target, key) {
          if (key === 'call') {
            return async (method: string, ...args: unknown[]) => {
              if (method === 'enqueueAction' && gate.on) {
                await new Promise<void>((go) => held.push(go));
                if (gate.fail) throw new Error('disk full');
                const answer = await call(method, ...args);
                await gate.saved?.();
                return answer;
              }
              if (gate.hold.has(method)) await new Promise<void>((go) => others.push({ method, go }));
              return call(method, ...args);
            };
          }
          const v = Reflect.get(target, key) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
    },
  };
  return gate;
}

describe('Gmail keys in the shipped app (P21.10)', () => {
  it('J, O, U: opens, goes back to the list on that row, asks the server for nothing, and J goes on from there', async () => {
    const app = await start();
    await app.key('j');
    await app.shown(reading('m-a'));
    await app.key('j');
    await app.shown(reading('m-b'));
    const actions = app.asked().length;
    await app.key('u');
    await app.shown('.reader-message', false);
    expect(document.activeElement).toBe(app.el.querySelector(row('m-b')));
    expect(app.asked()).toHaveLength(actions);
    await app.key('o');
    await app.shown(reading('m-b'));
    await app.key('u');
    await app.key('j');
    await app.shown(reading('m-c'));
  }, TIMEOUT);

  it('E archives, # and Delete delete, S stars, Shift+U and Shift+I set the read state', async () => {
    const app = await start({ mails: [mail('m-a', 40), mail('m-b', 30), mail('m-c', 20), mail('m-d', 10)] });
    await app.key('j');
    await app.key('e');
    await app.requests(1);
    await app.shown(reading('m-b'));
    await app.key('#', { code: 'Digit3', ...SHIFT });
    await app.requests(2);
    await app.shown(reading('m-c'));
    await app.key('Delete', { code: 'Delete' });
    await app.requests(3);
    await app.shown(reading('m-d'));
    await app.key('s');
    await app.key('U', SHIFT);
    await app.key('I', SHIFT);
    expect(await app.requests(6)).toEqual([
      { action: 'archive', message_ids: ['m-a'] },
      { action: 'trash', message_ids: ['m-b'] },
      { action: 'trash', message_ids: ['m-c'] },
      { action: 'set_flagged', message_ids: ['m-d'], value: true },
      { action: 'set_read', message_ids: ['m-d'], value: false },
      { action: 'set_read', message_ids: ['m-d'], value: true },
    ]);
  }, TIMEOUT);

  it('on a Turkish Q keyboard / searches, # deletes and ? shows the shortcuts', async () => {
    const app = await start({ language: 'tr-TR' });
    await app.key('/', { code: 'Digit7', ...SHIFT });
    expect(app.field()).toBe('mail-search-text');
    await act(async () => (document.activeElement as HTMLElement).blur());
    await app.key('j');
    await app.key('#', { code: 'Digit3', ctrlKey: true, altKey: true });
    expect(await app.requests(1)).toEqual([{ action: 'trash', message_ids: ['m-a'] }]);
    await app.key('?', { code: 'Minus', ...SHIFT });
    await app.shown('.shortcut-settings');
    expect(app.el.querySelector('[data-shortcut="mail.trash"]')?.textContent).toMatch(/Sil.*#.*Del/);
    for (const b of app.el.querySelectorAll<HTMLElement>('[data-shortcut]')) expect(b.querySelector('th')?.textContent).toBeTruthy();
  }, TIMEOUT);

  it('X selects the current row and the next key acts on the selection', async () => {
    const app = await start();
    await app.focus(row('m-b'));
    await app.key('x');
    expect(app.el.querySelector<HTMLInputElement>('[data-select="m-b"]')?.checked).toBe(true);
    await app.focus(row('m-c'));
    await app.key('x');
    await app.key('e');
    expect(await app.requests(1)).toEqual([{ action: 'archive', message_ids: ['m-b', 'm-c'] }]);
  }, TIMEOUT);

  it('Z undoes the last action after its notice closed, once', async () => {
    const app = await start();
    await app.key('j');
    await app.key('e');
    await app.requests(1);
    await app.shown('[data-action="undo"]');
    await app.press('[data-action="dismiss-notice"]');
    expect(app.has('.mail-notice')).toBe(false);
    await app.key('z');
    expect((await app.requests(2))[1]).toEqual({ action: 'move', message_ids: ['m-a'], target_folder_id: 'f-inbox' });
    await app.shown(row('m-a'));
    await app.shown('.mail-notice[data-notice="undone"]');
    expect(await app.key('z')).toBe(false);
    await app.requests(2);
  }, TIMEOUT);

  it('after the Undo button Z has nothing left, and it never undoes the action before the last one', async () => {
    const app = await start();
    await app.key('j');
    await app.key('e');
    await app.requests(1);
    await app.key('s'); // the next message, open now
    await app.requests(2);
    await app.shown('.mail-notice[data-notice="done"]');
    await app.press('[data-action="undo"]');
    await app.shown('.mail-notice[data-notice="undone"]');
    await app.requests(3);
    expect(await app.key('z')).toBe(false);
    await app.requests(3);
    expect(app.has(row('m-a'))).toBe(false);
  }, TIMEOUT);

  it('Z before the action is saved takes it back once it is saved, once, and not the action before it (P22.12)', async () => {
    const save = slowSave();
    const app = await start({ store: save.store });
    await app.key('j');
    await app.key('e');
    await app.requests(1);
    await app.shown('.mail-notice[data-notice="done"]');
    await app.shown(reading('m-b'));
    save.on = true;
    await app.key('e');
    expect(save.waiting()).toBe(1);
    expect(await app.key('z')).toBe(true);
    expect(app.el.querySelector('.mail-notice')?.getAttribute('data-notice')).toBe('undoing');
    expect(await app.key('z')).toBe(false);
    await save.release();
    await app.shown('.mail-notice[data-notice="undone"]');
    await app.shown(row('m-b'));
    await app.until(() => app.box.feed.messages.get('m-b')?.folder_ids[0] === 'f-inbox');
    await app.settle();
    expect(app.box.feed.messages.get('m-b')?.folder_ids).toEqual(['f-inbox']);
    expect(app.box.feed.messages.get('m-a')?.folder_ids).toEqual(['f-archive']);
    expect(app.has(row('m-a'))).toBe(false);
    expect(await app.key('z')).toBe(false);
  }, TIMEOUT);

  it('Undo on the notice before the action is saved still holds when another action follows at once (P22.12)', async () => {
    const save = slowSave();
    const app = await start({ store: save.store });
    await app.key('j');
    save.on = true;
    await app.key('e');
    await app.press('.mail-notice[data-notice="saving"] [data-action="undo"]');
    await app.shown(reading('m-b'));
    await app.key('s');
    expect(save.waiting()).toBe(2);
    await save.release();
    await app.shown('.mail-notice[data-notice="done"]');
    await app.shown(row('m-a'));
    await app.until(() => app.box.feed.messages.get('m-a')?.folder_ids[0] === 'f-inbox' && app.box.feed.messages.get('m-b')?.flags.flagged === true);
    await app.settle();
    expect(app.box.feed.messages.get('m-a')?.folder_ids).toEqual(['f-inbox']);
    expect(app.box.feed.messages.get('m-b')?.flags.flagged).toBe(true);
    // the star is the last action now, and Z still takes it back
    expect(await app.key('z')).toBe(true);
    await app.until(() => app.box.feed.messages.get('m-b')?.flags.flagged === false);
    expect(app.box.feed.messages.get('m-b')?.flags.flagged).toBe(false);
  }, TIMEOUT);

  it('Z before an action that then cannot be saved: the notice says so and nothing older is undone (P22.12)', async () => {
    const save = slowSave();
    const app = await start({ store: save.store });
    await app.key('j');
    await app.key('e');
    await app.requests(1);
    await app.shown('.mail-notice[data-notice="done"]');
    await app.shown(reading('m-b'));
    save.on = true;
    save.fail = true;
    await app.key('e');
    await app.key('z');
    await save.release();
    await app.shown('.mail-notice[data-notice="done"][data-partial="true"]');
    await app.shown(row('m-b'));
    expect(app.has('[data-action="undo"]')).toBe(false);
    expect(await app.key('z')).toBe(false);
    await app.requests(1);
    expect(app.box.feed.messages.get('m-a')?.folder_ids).toEqual(['f-archive']);
  }, TIMEOUT);

  it('Undo on a notice takes back what that notice says, also while the notice of a newer action is on its way (P22-R0-1)', async () => {
    const app = await start();
    await app.key('j');
    await app.key('e');
    await app.requests(1);
    await app.shown('.mail-notice[data-notice="done"]');
    await app.shown(reading('m-b'));
    await act(async () => {
      (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', bubbles: true, cancelable: true }));
      app.el.querySelector<HTMLElement>('.mail-notice[data-notice="done"] [data-action="undo"]')?.click();
    });
    await app.until(() => app.box.feed.messages.get('m-a')?.folder_ids[0] === 'f-inbox' && app.box.feed.messages.get('m-b')?.flags.flagged === true);
    await app.settle();
    expect(app.box.feed.messages.get('m-a')?.folder_ids).toEqual(['f-inbox']);
    expect(app.box.feed.messages.get('m-b')?.flags.flagged).toBe(true);
    await app.shown(row('m-a'));
    // the star is still the last action: Z takes it back, once
    expect(await app.key('z')).toBe(true);
    await app.until(() => app.box.feed.messages.get('m-b')?.flags.flagged === false);
    expect(app.box.feed.messages.get('m-b')?.flags.flagged).toBe(false);
    expect(app.box.feed.messages.get('m-a')?.folder_ids).toEqual(['f-inbox']);
    expect(await app.key('z')).toBe(false);
  }, TIMEOUT);

  it('an action after an early Z on the same message is the last word, also when the first one was sent meanwhile (P22-R0-2)', async () => {
    const save = slowSave();
    const app = await start({ store: save.store });
    await app.key('j');
    await app.shown(reading('m-a'));
    save.on = true;
    // the first save reaches the server before the page hears that it is saved
    save.saved = async () => {
      save.saved = undefined;
      app.c.online();
      for (let i = 0; i < 100 && app.box.feed.messages.get('m-a')?.flags.seen !== false; i++) await new Promise((res) => setTimeout(res, 20));
    };
    await app.key('U', SHIFT);
    expect(await app.key('z')).toBe(true);
    await app.key('U', SHIFT);
    await save.release();
    await app.requests(3);
    expect(app.asked().map((a) => [a.action, a.value])).toEqual([['set_read', false], ['set_read', true], ['set_read', false]]);
    expect(app.box.feed.messages.get('m-a')?.flags.seen).toBe(false);
    await app.shown('.mail-notice[data-notice="done"]');
  }, TIMEOUT);

  it('an early Z of an action that has not left yet drops it: nothing is sent and reversed (P22-R0-2)', async () => {
    const save = slowSave();
    const app = await start({ store: save.store });
    await app.key('j');
    await app.shown(reading('m-a'));
    save.on = true;
    await app.key('U', SHIFT);
    await app.key('z');
    await app.key('U', SHIFT);
    await save.release();
    expect(await app.requests(1)).toEqual([{ action: 'set_read', message_ids: ['m-a'], value: false }]);
    expect(app.box.feed.messages.get('m-a')?.flags.seen).toBe(false);
  }, TIMEOUT);

  it('an action during an undo that began while the notice still said it was saving is the last word (P22.13)', async () => {
    const save = slowSave();
    const app = await start({ store: save.store });
    await app.key('j');
    await app.shown(reading('m-a'));
    const LISTS = ['listInbox', 'listMessages'];
    for (const method of LISTS) save.hold.add(method);
    save.hold.add('undoAction');
    await app.key('U', SHIFT);
    await app.requests(1);
    await app.press('.mail-notice[data-notice="saving"] [data-action="undo"]');
    expect(save.holding('undoAction')).toBe(1);
    await app.key('U', SHIFT);
    await save.letGo('undoAction');
    for (const method of LISTS) await save.letGo(method);
    await app.requests(3);
    expect(app.asked().map((a) => [a.action, a.value])).toEqual([['set_read', false], ['set_read', true], ['set_read', false]]);
    expect(app.box.feed.messages.get('m-a')?.flags.seen).toBe(false);
    await app.shown('.mail-notice[data-notice="done"]');
  }, TIMEOUT);

  it.each([['saved', false], ['not saved yet', true]])('an undo of an action that is %s waits for a later one on the same message that is not saved (P22.13)', async (_, early) => {
    const save = slowSave();
    const app = await start({ store: save.store });
    await app.key('j');
    await app.shown(reading('m-a'));
    save.on = early;
    // the first save reaches the server before the page hears that it is saved: its undo has to be sent too
    save.saved = async () => {
      save.saved = undefined;
      app.c.online();
      for (let i = 0; i < 100 && app.box.feed.messages.get('m-a')?.flags.seen !== false; i++) await new Promise((res) => setTimeout(res, 20));
    };
    await app.key('U', SHIFT);
    await app.shown(`.mail-notice[data-notice="${early ? 'saving' : 'done'}"]`);
    if (!early) await app.requests(1);
    save.on = true;
    // Undo on the older notice, while that of the second action is on its way
    await act(async () => {
      (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'U', code: 'KeyU', bubbles: true, cancelable: true, ...SHIFT }));
      app.el.querySelector<HTMLElement>('.mail-notice [data-action="undo"]')?.click();
    });
    await app.settle();
    await save.release();
    await app.shown('.mail-notice[data-notice="undone"]');
    await app.until(() => app.asked().at(-1)?.value === true);
    await app.settle();
    expect(app.asked().at(-1)).toEqual({ action: 'set_read', message_ids: ['m-a'], value: true });
    expect(app.box.feed.messages.get('m-a')?.flags.seen).toBe(true);
  }, TIMEOUT);

  it('an action on one of the messages of a bulk action that still waits for an early Z is the last word (P22.14)', async () => {
    const save = slowSave();
    const app = await start({ store: save.store });
    await app.key('j');
    await app.shown(reading('m-a'));
    save.on = true;
    await app.key('U', SHIFT);
    expect(await app.key('z')).toBe(true);
    await app.press('[data-select="m-a"]');
    await app.press('[data-select="m-b"]');
    await app.key('U', SHIFT);
    await app.press('[data-select="m-b"]');
    await app.key('I', SHIFT);
    await save.release();
    // the first action never left, so its Z sends nothing
    expect(await app.requests(2)).toEqual([
      { action: 'set_read', message_ids: ['m-a', 'm-b'], value: false },
      { action: 'set_read', message_ids: ['m-b'], value: true },
    ]);
    expect(app.box.feed.messages.get('m-a')?.flags.seen).toBe(false);
    expect(app.box.feed.messages.get('m-b')?.flags.seen).toBe(true);
    await app.shown(`${row('m-a')}[data-unread="true"]`);
    await app.shown(`${row('m-b')}[data-unread="true"]`, false);
  }, TIMEOUT);

  it('Z after a deleted draft brings the draft back, not the mail archived before it', async () => {
    const app = await start();
    await app.key('j');
    await app.key('e');
    await app.requests(1);
    await app.key('c');
    await app.type('#composer-body', 'Yarım kalan');
    await app.press('[data-section="views"] [data-library="drafts"]');
    await app.shown('[data-action="delete-draft"]');
    await app.press('[data-action="delete-draft"]');
    await app.shown('.mail-notice[data-notice="draft"]');
    await app.key('z');
    await app.shown('[data-action="delete-draft"]');
    expect(await app.key('z')).toBe(false);
    await app.requests(1);
  }, TIMEOUT);

  it('R answers the sender with the focus in the text, so the next letters are text', async () => {
    const app = await start();
    await app.key('j');
    await app.key('r');
    await app.shown('.composer');
    await app.until(() => app.field() === 'composer-body');
    expect(app.field()).toBe('composer-body');
    expect(app.el.querySelector('[data-field="to"]')?.getAttribute('data-value')).toContain('ayse@example.com');
    expect(await app.key('e')).toBe(false);
    expect(app.asked()).toEqual([]);
    expect(app.has('.composer[data-frame="reply"]')).toBe(true);
  }, TIMEOUT);

  it('outside a field no key acts on the message behind a composer that covers it', async () => {
    const app = await start();
    await app.key('j');
    await app.key('c');
    await app.shown('.composer');
    await app.focus('.composer [data-action="send"]');
    await app.key('e');
    await app.key('#', { code: 'Digit3', ...SHIFT });
    expect(app.asked()).toEqual([]);
    expect(app.has('.composer')).toBe(true);
  }, TIMEOUT);

  it('F and C start in the To field', async () => {
    const app = await start();
    await app.key('j');
    await app.key('f');
    await app.until(() => app.field() === 'composer-to');
    expect(app.el.querySelector<HTMLInputElement>('#composer-subject')?.value).toContain('Konu m-a');
    await app.focus('.composer [data-action="send"]');
    await app.key('c');
    expect(app.field()).toBe('composer-to');
    expect(app.el.querySelector<HTMLInputElement>('#composer-subject')?.value).toBe('');
  }, TIMEOUT);

  it('a letter typed in the search field is text', async () => {
    const app = await start();
    await app.key('j');
    await app.key('/', { code: 'Slash' });
    expect(app.field()).toBe('mail-search-text');
    for (const k of ['e', 'j', 'u']) expect(await app.key(k)).toBe(false);
    expect(await app.key('#', { code: 'Digit3', ctrlKey: true, altKey: true })).toBe(false);
    expect(app.asked()).toEqual([]);
    expect(app.has(reading('m-a'))).toBe(true);
  }, TIMEOUT);

  it('keys work while the focus is in the message text', async () => {
    const app = await start();
    await app.key('j');
    await app.shown('iframe.reader-frame');
    const frame = app.el.querySelector<HTMLIFrameElement>('iframe.reader-frame');
    // jsdom does not load `srcdoc`; the browser's own load is in e2e/a11y.spec.ts
    await act(async () => void frame?.dispatchEvent(new Event('load')));
    const e = new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', bubbles: true, cancelable: true });
    await act(async () => void frame?.contentDocument?.body.dispatchEvent(e));
    expect(e.defaultPrevented).toBe(true);
    expect(await app.requests(1)).toEqual([{ action: 'archive', message_ids: ['m-a'] }]);
  }, TIMEOUT);
});

describe('typing right after an answer was asked for (P22.15)', () => {
  const ID = '01900000-0000-7000-8000-0000000000a1'; // an answer names its original by UUID
  const TO = '[data-field="to"]';
  const SEND = '.composer button[type="submit"]';
  /** The message is open and read; what an answer reads of it now waits. */
  async function reader(over: Partial<Mail> = {}) {
    const device = slowSave();
    const app = await start({ mails: [mail(ID, 30, over), mail('m-b', 20)], store: device.store });
    await app.key('j');
    await app.shown(`${reading(ID)}[data-reader="ready"]`);
    for (const method of ['getParticipants', 'getBody']) device.hold.add(method);
    const arrive = async () => {
      await device.letGo('getParticipants');
      await app.settle();
      await device.letGo('getBody');
      await app.settle();
    };
    const drafts = () => app.store.call('listDrafts');
    return Object.assign(app, { device, arrive, drafts });
  }

  it.each(['key', 'button'])('Reply by %s: the letters are text at once, and the rest of the original joins them', async (way) => {
    const app = await reader();
    if (way === 'key') await app.key('r');
    else await app.press('.reply-actions [data-action="reply"]');
    expect(app.field()).toBe('composer-body');
    for (const k of ['e', 's', '#', 'u']) expect(await app.key(k)).toBe(false);
    expect(app.asked()).toEqual([]);
    await app.type('#composer-body', 'Everything is fine');
    // Send pressed now waits for the people and the text it answers (P22.44); here the press is taken back
    await app.key('Enter', { code: 'Enter', ctrlKey: true });
    expect(app.el.querySelector('.composer')?.getAttribute('data-composer')).toBe('waiting');
    expect(await app.drafts()).not.toContainEqual(expect.objectContaining({ status: 'pending_send' }));
    await app.shown('.composer [data-action="send-stop"]');
    await app.press('.composer [data-action="send-stop"]');
    await app.arrive();
    expect(app.el.querySelector('.composer')?.getAttribute('data-composer')).toBe('editing');
    expect(app.has('.composer [data-part="waiting"]')).toBe(false);
    expect(app.el.querySelector(TO)?.getAttribute('data-value')).toBe('ayse@example.com');
    expect(app.el.querySelector('[data-part="quote"] pre')?.textContent).toContain('> Merhaba');
    expect(app.el.querySelector<HTMLTextAreaElement>('#composer-body')?.value).toBe('Everything is fine');
    expect(app.field()).toBe('composer-body');
    await app.press(SEND);
    await app.shown('.outgoing [data-send="held"]');
    const [sent] = await app.drafts();
    expect(sent).toMatchObject({ status: 'pending_send', to: ['ayse@example.com'], originalMessageId: ID });
    expect(sent?.body).toMatch(/^Everything is fine\n\n[^]*Ayşe Yılmaz[^]*\n> Merhaba$/);
  }, TIMEOUT);

  it('a recipient typed before the original was there stays beside its sender', async () => {
    const app = await reader();
    await app.key('r');
    await app.type('#composer-to', 'can@acme.com.tr, ');
    await app.arrive();
    expect(app.el.querySelector(TO)?.getAttribute('data-value')?.split(',').map((x) => x.trim()).filter(Boolean)).toEqual(['ayse@example.com', 'can@acme.com.tr']);
  }, TIMEOUT);

  it('closed before the original was there, the draft still gets it; without a letter there is no draft', async () => {
    const app = await reader();
    await app.key('r');
    await app.type('#composer-body', 'Yarım kalan');
    await app.press('[data-action="composer-close"]');
    await app.settle();
    expect(await app.drafts()).toMatchObject([{ status: 'draft', body: expect.stringMatching(/^Yarım kalan/) as string }]);
    await app.arrive();
    expect(await app.drafts()).toMatchObject([{ status: 'draft', to: ['ayse@example.com'], body: expect.stringMatching(/^Yarım kalan[^]*> Merhaba$/) as string }]);
    for (const method of ['getParticipants', 'getBody']) app.device.hold.add(method);
    await app.key('r');
    await app.press('[data-action="composer-close"]');
    await app.arrive();
    expect(await app.drafts()).toHaveLength(1);
  }, TIMEOUT);

  // P22.22: the draft of such an answer, opened again before the original was there
  const COMPOSER = '.composer';
  type Reader = Awaited<ReturnType<typeof reader>>;
  const closeComposer = async (app: Reader) => {
    await app.press('[data-action="composer-close"]');
    await app.shown(COMPOSER, false);
    await app.settle();
  };
  const openAgain = async (app: Reader) => {
    if (!app.has('.draft-row')) await app.press('[data-library="drafts"]');
    await app.shown('.draft-row');
    await app.press('.draft-row');
    await app.shown(COMPOSER);
    await app.settle();
  };
  const times = (text: string | undefined, part: string) => (text ?? '').split(part).length - 1;

  it('opened again from Drafts before the original was there: Send waits, and the draft gets all of it', async () => {
    const app = await reader();
    await app.key('r');
    await app.type('#composer-body', 'Yarım kalan');
    await closeComposer(app);
    await openAgain(app);
    await app.shown('.composer [data-part="waiting"]');
    await app.type('#composer-body', 'Yarım kalan, sonra bitti');
    await app.arrive();
    await app.shown('.composer [data-part="waiting"]', false);
    expect(app.el.querySelector(TO)?.getAttribute('data-value')).toBe('ayse@example.com');
    expect(app.el.querySelector<HTMLTextAreaElement>('#composer-body')?.value).toBe('Yarım kalan, sonra bitti');
    await app.press(SEND);
    await app.shown('.outgoing [data-send="held"]');
    const [sent] = await app.drafts();
    expect(sent).toMatchObject({ status: 'pending_send', to: ['ayse@example.com'], subject: `Re: Konu ${ID}`, originalMessageId: ID });
    expect(sent?.body).toMatch(/^Yarım kalan, sonra bitti\n\n[^]*Ayşe Yılmaz[^]*\n> Merhaba$/);
    expect(times(sent?.body, '> Merhaba')).toBe(1);
  }, TIMEOUT);

  it('opened and closed again, as often as the user likes, the draft gets the original once', async () => {
    const app = await reader();
    await app.key('r');
    await app.type('#composer-body', 'Yarım kalan');
    await closeComposer(app);
    await openAgain(app);
    await closeComposer(app); // nothing typed
    await openAgain(app);
    await app.type('#composer-body', 'Yarım kaldı');
    await closeComposer(app);
    await app.arrive();
    const [draft] = await app.drafts();
    expect(draft).toMatchObject({ status: 'draft', to: ['ayse@example.com'] });
    expect(draft?.body).toMatch(/^Yarım kaldı\n\n[^]*> Merhaba$/);
    expect(times(draft?.body, '> Merhaba')).toBe(1);
    // whole now: opened once more it waits for nothing and gets nothing twice
    await openAgain(app);
    expect(app.has('.composer [data-part="waiting"]')).toBe(false);
    expect(app.el.querySelector(TO)?.getAttribute('data-value')).toBe('ayse@example.com');
    expect(times(app.el.querySelector<HTMLTextAreaElement>('#composer-body')?.value, '> Merhaba')).toBe(1);
  }, TIMEOUT);

  it('back from Settings before the original was there, a forward still gets its files', async () => {
    const app = await reader({ attachments: [{ part_id: '2', filename: 'rapor.pdf', content_type: 'application/pdf', size: 2048, inline: false }] });
    await app.key('f');
    await app.type('#composer-to', 'can@acme.com.tr, ');
    await app.type('#composer-body', 'Bilgine');
    await app.openSettings();
    await app.backToMail();
    await app.shown(COMPOSER);
    await app.settle();
    await app.shown('.composer [data-part="waiting"]');
    await app.arrive();
    await app.shown('.composer [data-part="waiting"]', false);
    await app.press(SEND);
    await app.shown('.outgoing [data-send="held"]');
    const [sent] = await app.drafts();
    expect(sent).toMatchObject({ to: ['can@acme.com.tr'], subject: `Fwd: Konu ${ID}`, attachments: [{ name: 'rapor.pdf', original: '2' }] });
    expect(sent?.attachments).toHaveLength(1);
    expect(sent?.body).toMatch(/^Bilgine\n\n[^]*Merhaba$/);
  }, TIMEOUT);
});

describe('Enter in the fields of the composer (P22.15)', () => {
  it('in the subject goes on to the text; an input method keeps the focus; nothing is sent', async () => {
    const app = await start();
    await app.key('c');
    await app.type('#composer-to', 'can@acme.com.tr');
    await app.type('#composer-subject', 'Toplantı');
    await app.focus('#composer-subject');
    expect(await app.key('Enter', { code: 'Enter', isComposing: true })).toBe(false);
    expect(await app.key('Enter', { code: 'Enter', keyCode: 229 })).toBe(true);
    expect(app.field()).toBe('composer-subject');
    expect(await app.key('Enter', { code: 'Enter' })).toBe(true);
    expect(app.field()).toBe('composer-body');
    expect(app.el.querySelector('.composer')?.getAttribute('data-composer')).toBe('editing');
    expect(await app.key('Enter', { code: 'Enter' })).toBe(false); // a new line
  }, TIMEOUT);
});

describe('Mod+Enter in the composer (P21.10)', () => {
  it('is the Send button: a Reply all is reviewed, then the send notice shows', async () => {
    const app = await start({ mails: [mail('01900000-0000-7000-8000-0000000000a1', 30)] }); // an answer names its original by UUID
    await app.key('Enter', { code: 'Enter', ctrlKey: true });
    expect(app.has('.composer')).toBe(false);
    await app.key('j');
    await app.key('a');
    await app.until(() => app.field() === 'composer-body');
    await app.type('#composer-body', 'Toplantı 15:00');
    expect(await app.key('Enter', { code: 'Enter', ctrlKey: true })).toBe(true);
    await app.shown('[data-action="confirm-send"]');
    // pressed again it does not answer the review
    await app.focus('[data-action="confirm-send"]');
    expect(await app.key('Enter', { code: 'Enter', ctrlKey: true })).toBe(true);
    expect(app.has('[data-action="confirm-send"]')).toBe(true);
    expect(app.has('.outgoing [data-send]')).toBe(false);
    await app.press('[data-action="confirm-send"]');
    await app.shown('.outgoing [data-send="held"]');
    await app.shown('.composer', false);
  }, TIMEOUT);

  it('does nothing outside the composer', async () => {
    const app = await start();
    await app.key('c');
    await app.type('#composer-to', 'can@acme.com.tr');
    await app.focus(row('m-a'));
    expect(await app.key('Enter', { code: 'Enter', ctrlKey: true })).toBe(false);
    expect(app.el.querySelector('.composer')?.getAttribute('data-composer')).toBe('editing');
  }, TIMEOUT);
});

describe('the command palette in the shipped app (P21.10)', () => {
  it('opens with Ctrl+K; in Turkish "arsiv" finds "Arşivle" and runs it', async () => {
    const app = await start({ language: 'tr-TR' });
    await app.key('j');
    await app.key('k', { ctrlKey: true });
    await app.shown(PALETTE);
    await app.type(`${PALETTE} input`, 'arsiv');
    expect(app.options().map((o) => o.querySelector('.command-palette-label')?.textContent)).toEqual(['Arşivle']);
    await app.key('Enter', { code: 'Enter' });
    expect(app.has(PALETTE)).toBe(false);
    expect(await app.requests(1)).toEqual([{ action: 'archive', message_ids: ['m-a'] }]);
  }, TIMEOUT);

  it('in a browser on a Mac Cmd is the modifier, and the keys are written so', async () => {
    const app = await start({ adapter: { appleBrowser: () => true } });
    await app.key('k', { ctrlKey: true });
    expect(app.has(PALETTE)).toBe(false);
    await app.key('k', { metaKey: true });
    await app.shown(PALETTE);
    await app.key('Escape', { code: 'Escape' });
    await app.key('?', { code: 'Slash', ...SHIFT });
    expect(app.el.querySelector('[data-shortcut="palette.open"] kbd')?.textContent).toBe('⌘K');
    // a key the browser keeps is refused with the reason
    await app.press('[data-shortcut="mail.archive"] [data-action="record"]');
    await app.focus('[data-shortcut="mail.archive"] [data-action="record"]');
    await app.key('t', { metaKey: true });
    expect(app.el.querySelector('.shortcut-settings-status')?.textContent).toContain('⌘T is kept by your browser');
  }, TIMEOUT);

  it('the open message has a button for U', async () => {
    const app = await start();
    expect(app.has('.reader-bar')).toBe(false);
    await app.key('j');
    await app.shown(reading('m-a'));
    await app.onOpen('close-reader');
    await app.shown('.reader-message', false);
    expect(document.activeElement).toBe(app.el.querySelector(row('m-a')));
  }, TIMEOUT);
});

describe('Move to a folder (P22.02c)', () => {
  const OWN = [folder('f-offers', 'Teklifler'), folder('f-bills', 'Faturalar'), folder('f-istanbul', 'İstanbul')];
  const MENU = '.menu-search';
  const names = (app: { el: HTMLElement }) => [...app.el.querySelectorAll<HTMLElement>(`${MENU} [data-folder-target]`)].map((x) => x.dataset['folderTarget']);

  it('V, "te", Enter moves the open message; the current folder is not offered, the others stand by role and name', async () => {
    const app = await start({ folders: OWN });
    await app.key('j');
    await app.shown(reading('m-a'));
    expect(app.has('select[data-action="move"]')).toBe(false);
    await app.key('v');
    await app.shown(MENU);
    expect(names(app)).toEqual(['f-archive', 'f-trash', 'f-bills', 'f-istanbul', 'f-offers']);
    expect(document.activeElement?.closest(MENU)).not.toBeNull();
    // while it is open its field has the keys
    await app.key('e');
    expect(app.asked()).toEqual([]);
    await app.type(`${MENU} input`, 'ISTAN');
    expect(names(app)).toEqual(['f-istanbul']);
    await app.type(`${MENU} input`, 'zzz');
    expect(app.el.querySelector('.menu-empty')?.textContent).toBe('No folder with this name.');
    await app.type(`${MENU} input`, 'te');
    await app.key('Enter', { code: 'Enter' });
    expect(app.has(MENU)).toBe(false);
    expect(await app.requests(1)).toEqual([{ action: 'move', message_ids: ['m-a'], target_folder_id: 'f-offers' }]);
    expect(document.activeElement).not.toBe(document.body);
  }, TIMEOUT);

  it('Escape closes the menu, the focus is back on its button', async () => {
    const app = await start({ folders: OWN });
    await app.key('j');
    await app.press('.workspace-reader [data-action="move"]');
    await app.shown(MENU);
    await app.key('Escape', { code: 'Escape' });
    expect(app.has(MENU)).toBe(false);
    expect((document.activeElement as HTMLElement).dataset['action']).toBe('move');
    expect(app.asked()).toEqual([]);
  }, TIMEOUT);

  it('moves two ticked messages, by key and from the palette', async () => {
    const app = await start({ folders: OWN, mails: [mail('m-a', 40), mail('m-b', 30), mail('m-c', 20), mail('m-d', 10)] });
    const tick = async (...ids: string[]) => {
      for (const id of ids) await app.press(`[data-select="${id}"]`);
    };
    await tick('m-a', 'm-b');
    await app.key('v');
    await app.shown(`.mail-list ${MENU}`);
    await app.type(`${MENU} input`, 'fatura');
    await app.key('Enter', { code: 'Enter' });
    await app.requests(1);
    await tick('m-c', 'm-d');
    await app.key('k', { ctrlKey: true });
    await app.press(`${PALETTE} [data-command="mail.move"]`);
    await app.shown(`.mail-list ${MENU}`);
    expect(document.activeElement?.closest(MENU)).not.toBeNull();
    await app.press('[data-folder-target="f-offers"]');
    expect(await app.requests(2)).toEqual([
      { action: 'move', message_ids: ['m-a', 'm-b'], target_folder_id: 'f-bills' },
      { action: 'move', message_ids: ['m-c', 'm-d'], target_folder_id: 'f-offers' },
    ]);
  }, TIMEOUT);

  it('messages of two mailboxes: V and the palette open the menu; what one of them does not have is off (P24.04)', async () => {
    const app = await start({ folders: OWN, second: true });
    await app.shown(row('n-a'));
    await app.press('[data-select="m-a"]');
    await app.press('[data-select="n-a"]');
    await app.key('k', { ctrlKey: true });
    await app.shown(`${PALETTE} [data-command="mail.move"]`);
    await app.key('Escape', { code: 'Escape' });
    expect(await app.key('v')).toBe(true);
    await app.shown(`.mail-list ${MENU}`);
    const off = [...app.el.querySelectorAll(`${MENU} [role="option"]`)].map((x) => [x.querySelector('.menu-text')?.firstChild?.textContent, x.getAttribute('aria-disabled')]);
    expect(off.slice(0, 2)).toEqual([['Archive', 'true'], ['Trash', 'true']]); // the roles come first
    expect(new Map(off.slice(2) as [string, string][])).toEqual(new Map(['Faturalar', 'İstanbul', 'İş', 'Teklifler'].map((name) => [name, 'true'])));
    await app.key('Enter', { code: 'Enter' });
    await app.settle();
    expect(app.asked()).toEqual([]);
  }, TIMEOUT);
});

describe('"New folder" in the palette (P26.12)', () => {
  const withFolders = (net: Net) => {
    net.features = ['user_folders'];
    folderRoutes(net, new FakeFolderServer());
  };
  it.each([['tr-TR', 'yeni kl', 'Yeni klasör'], ['en-US', 'new f', 'New folder']])('8: %s, "%s", Enter, a name; Escape gives the focus back', async (language, typed, title) => {
    const app = await start({ language, prepare: withFolders });
    await app.shown('[data-action="folder-new"]');
    await app.focus(row('m-b'));
    await app.key('k', { ctrlKey: true });
    await app.type(`${PALETTE} input`, typed);
    expect(app.options()[0]?.textContent).toContain(title);
    await app.key('Enter', { code: 'Enter' });
    await app.shown('.folder-editor');
    expect([app.has(PALETTE), app.el.querySelector('.folder-editor h2')?.textContent, app.field()]).toEqual([false, title, 'folder-name']);
    await app.key('Escape', { code: 'Escape' });
    await app.shown('.folder-editor', false);
    expect(document.activeElement).toBe(app.el.querySelector(row('m-b')));
    await app.key('?', { code: 'Slash', ...SHIFT });
    expect(app.el.querySelector('[data-shortcut="folders.new"]')?.getAttribute('data-keys')).toBe('');
    expect(app.el.querySelector('[data-shortcut="folders.new"] th')?.textContent).toBe(title);
  }, TIMEOUT);

  it('9: a server without folders has no such command, in the palette and in the list of shortcuts', async () => {
    const app = await start();
    await app.key('k', { ctrlKey: true });
    await app.shown(`${PALETTE} [data-command="nav.primary"]`);
    expect(app.has(`${PALETTE} [data-command="folders.new"]`)).toBe(false);
    await app.key('Escape', { code: 'Escape' });
    await app.key('?', { code: 'Slash', ...SHIFT });
    await app.shown('.shortcut-settings');
    expect(app.has('[data-shortcut="folders.new"]')).toBe(false);
  }, TIMEOUT);
});

describe('the palette of the shell (P22.02c)', () => {
  it('groups what it offers, and goes to Drafts and to Settings; Ctrl+, does too, out of a field', async () => {
    const app = await start();
    await app.key('j');
    await app.key('k', { ctrlKey: true });
    await app.shown(PALETTE);
    const groups = [...app.el.querySelectorAll(`${PALETTE} [role="listbox"] [role="group"]`)];
    expect(groups.map((g) => document.getElementById(g.getAttribute('aria-labelledby') ?? '')?.textContent)).toEqual(['On the open message', 'Go to', 'Other']);
    expect(groups[0]?.querySelector('[data-command="mail.archive"]')).not.toBeNull();
    expect(groups[1]?.querySelector('[data-command="settings.open"]')).not.toBeNull();
    await app.press(`${PALETTE} [data-command="nav.drafts"]`);
    expect(app.el.querySelector('#workspace-list-title')?.textContent).toBe('Drafts');
    await app.focus('[data-action="compose"]');
    await app.press('[data-action="compose"]');
    await app.until(() => app.field() === 'composer-to');
    expect(await app.key(',', { code: 'Comma', ctrlKey: true })).toBe(true);
    await app.shown('[data-screen="settings"]');
  }, TIMEOUT);

  it('a text that is no command is searched in the mail', async () => {
    const app = await start({ mails: [mail('m-a', 30, { subject: 'Kuzey duvarı' }), mail('m-b', 20)] });
    await app.key('k', { ctrlKey: true });
    await app.type(`${PALETTE} input`, 'kuzey');
    expect(app.el.querySelector(`${PALETTE} [role="status"]`)?.textContent).toBe('No matching command.');
    expect(app.options().map((o) => o.textContent)).toEqual([expect.stringContaining('Search mail for "kuzey"')]);
    await app.key('Enter', { code: 'Enter' });
    await app.shown('.workspace[data-search="active"]');
    await app.shown(row('m-b'), false);
    expect(app.has(row('m-a'))).toBe(true);
    expect(app.el.querySelector<HTMLInputElement>('#mail-search-text')?.value).toBe('kuzey');
    await app.key('k', { ctrlKey: true });
    await app.type(`${PALETTE} input`, '***');
    expect(app.options()).toEqual([]);
  }, TIMEOUT);

  it('the shortcuts stand in three groups', async () => {
    const app = await start();
    await app.key('?', { code: 'Slash', ...SHIFT });
    await app.shown('.shortcut-settings');
    expect([...app.el.querySelectorAll('.shortcut-settings th[scope="rowgroup"]')].map((x) => x.textContent)).toEqual(['Navigation', 'Writing', 'Message']);
    expect(app.el.querySelector('[data-shortcut="mail.move"]')?.getAttribute('data-keys')).toBe('V');
    expect(app.el.querySelector('[data-shortcut="settings.open"]')?.getAttribute('data-keys')).toBe('Mod+,');
    await app.key('Escape', { code: 'Escape' });
    await app.shown('.shortcut-settings', false);
  }, TIMEOUT);
});
