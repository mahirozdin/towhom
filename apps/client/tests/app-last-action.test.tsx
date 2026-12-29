// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.17 acceptance — Undo and the keys always mean the last action, in the shipped app (docs/development/live-mvp/p22-walk.md,
// docs/product/ux.md UX-06 and UX-09). Expected:
//   * a snooze and a follow-up are confirmed with their time; Undo on that notice and Z take that one back, never the action
//     before it, also when Z comes before the server answered; what was snoozed before gets its former time back;
//   * a snooze the server refused, or one ended in its list, leaves nothing older for Z; an Undo that failed says so;
//   * of several messages, only those the server took leave the list, and the rest is counted;
//   * Delete in Trash and Archive in Archive are off (P22.32: they keep their place), their keys do nothing, and nothing reports success;
//   * J and K work in Snoozed, Follow-ups, Drafts, Scheduled and Not sent, O where a row opens something, and the hint of the reader names only what works there;
//   * Shift with a second checkbox takes the rows between with it, over no message that is not on this device;
//   * the collapsed sidebar is still collapsed after a reload.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACC, cleanUpApps, connectivity, mailbox, openApp, settle, signedIn, unmount, type Mail, type Net, type Seen } from './app-support';
import { folder } from './store-support';

cleanUpApps();
// what the last step started ends before the page goes
afterEach(() => act(settle));
afterEach(() => vi.restoreAllMocks());
const width = window.innerWidth;
afterEach(() => { window.innerWidth = width; });

const TIMEOUT = 30_000;
const mail = (id: string, minute: number, folders = ['f-inbox']): Mail => ({
  id, receivedAt: `2026-12-20T09:${minute}:00Z`, folders, from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Konu ${id}`, snippet: 'Merhaba', seen: true,
});
const MAILS = [mail('m-a', 50), mail('m-b', 40), mail('m-c', 30), mail('m-d', 20), mail('t-a', 15, ['f-trash']), mail('r-a', 14, ['f-archive'])];
const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;
const reading = (id: string) => `.reader-message[data-message-id="${id}"]`;
const NOTICE = '.mail-notice .mail-notice-text';
const reminder = (id: string, kind: string, messageId: string | null, dueAt = '2030-01-07T09:00:00Z') => ({
  reminder_id: id, kind, account_id: ACC, message_id: messageId, due_at: dueAt, state: 'pending', ...(kind === 'followup' ? { reply: 'none' } : {}), notified: false,
});

async function start(o: { reminders?: ReturnType<typeof reminder>[]; sends?: Record<string, unknown>[]; mails?: Mail[]; language?: string } = {}) {
  const net: Net = { online: true };
  mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-archive', 'Arşiv', 'archive'), folder('f-trash', 'Çöp', 'trash')], mails: o.mails ?? MAILS });
  const server = {
    reminders: [...(o.reminders ?? [])] as Record<string, unknown>[],
    /** Message IDs whose reminder is refused; `cancel`: no reminder can be ended. */
    refuse: new Set<string>(),
    /** The next new reminder waits for it. */
    gate: null as Promise<undefined> | null,
  };
  let n = 0;
  const id = (s: Seen) => s.path.split('/')[3] ?? '';
  net.routes?.push(
    { method: 'GET', path: '/v1/reminders', answer: () => ({ reminders: server.reminders }) },
    { method: 'POST', path: '/v1/reminders', answer: async (s) => {
      const body = s.body as Record<string, unknown>;
      await server.gate;
      if (server.refuse.has(String(body['message_id']))) return new Response('{}', { status: 503 });
      const made = { ...body, reminder_id: `r-new-${++n}`, state: 'pending', notified: false };
      // a new one of the same kind on the same message replaces the live one (openapi createReminder)
      server.reminders = [...server.reminders.filter((r) => r['kind'] !== body['kind'] || r['message_id'] !== body['message_id']), made];
      return made;
    } },
    { method: 'POST', path: /^\/v1\/reminders\/[^/]+\/cancel$/, answer: (s) => {
      if (server.refuse.has('cancel')) return new Response('{}', { status: 503 });
      const gone = { ...server.reminders.find((r) => r['reminder_id'] === id(s)), state: 'cancelled' };
      server.reminders = server.reminders.filter((r) => r['reminder_id'] !== id(s));
      return gone;
    } },
    { method: 'GET', path: '/v1/sends/scheduled', answer: () => ({ sends: o.sends ?? [] }) },
    { method: 'GET', path: /\/body\?/, answer: () => ({ kind: 'html', content: '<p>Merhaba</p>', simplified: false, remote_images: 0, inline: [] }) },
  );
  const app = await openApp(net, o.language === undefined ? {} : { language: o.language });
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const shown = async (selector: string, there = true) => {
    await app.until(() => has(selector) === there);
    expect(has(selector), selector).toBe(there);
  };
  const text = (selector: string) => app.el.querySelector(selector)?.textContent ?? '';
  const says = async (what: RegExp) => {
    await app.until(() => what.test(text(NOTICE)));
    expect(text(NOTICE)).toMatch(what);
  };
  await shown('.inbox-row');
  await app.settle();
  /** Presses a key where the focus is; says whether the app took it. */
  const key = async (k: string, over: KeyboardEventInit = {}) => {
    const e = new KeyboardEvent('keydown', { key: k, code: /^[a-z]$/i.test(k) ? `Key${k.toUpperCase()}` : '', bubbles: true, cancelable: true, ...over });
    await act(async () => void (document.activeElement ?? document.body).dispatchEvent(e));
    await app.settle();
    return e.defaultPrevented;
  };
  const posts = (path: RegExp) => app.seen.filter((s) => s.method === 'POST' && path.test(s.path));
  const actions = () => posts(/^\/v1\/actions$/).map((s) => (s.body as { action: string }).action);
  const live = () => server.reminders.map((r) => [r['kind'], r['message_id']]);
  const rows = () => [...app.el.querySelectorAll('.inbox .inbox-row')].map((x) => x.getAttribute('data-message-id'));
  const remind = async (kind: 'snooze' | 'followup') => {
    if (kind === 'snooze') await key('b');
    else await app.onOpen('follow-up');
    await app.press(`[data-reminder-picker="${kind}"] [data-preset="tomorrow"]`);
  };
  return Object.assign(app, { server, has, shown, text, says, key, posts, actions, live, rows, remind });
}

describe('Undo after a snooze or a follow-up (P22.17)', () => {
  it('a snooze says until when; Z takes it back and not the archive before it, once', async () => {
    const app = await start();
    await app.key('j');
    await app.key('e');
    await app.until(() => app.actions().length === 1);
    await app.shown(reading('m-b'));
    await app.remind('snooze');
    await app.says(/^Snoozed until .*\d/);
    await app.shown(row('m-b'), false);
    await app.key('z');
    await app.says(/^Undone$/);
    await app.shown(row('m-b'));
    expect(app.live()).toEqual([]);
    expect(await app.key('z')).toBe(false);
    expect(app.actions()).toEqual(['archive']);
    expect(app.has(row('m-a'))).toBe(false);
  }, TIMEOUT);

  it('a follow-up says until when it waits, and Undo on the notice ends it', async () => {
    const app = await start({ language: 'tr' });
    await app.key('j');
    await app.remind('followup');
    await app.says(/tarihine kadar yanıt bekleniyor$/);
    expect(app.live()).toEqual([['followup', 'm-a']]);
    await app.press('.mail-notice [data-action="undo"]');
    await app.says(/^Geri alındı$/);
    expect(app.live()).toEqual([]);
    expect(app.has(reading('m-a'))).toBe(true);
  }, TIMEOUT);

  it('Z before the server answered takes the snooze back once it is there; the message stays open', async () => {
    const app = await start();
    await app.key('j');
    await app.key('e');
    await app.until(() => app.actions().length === 1);
    const wait: { over?: (v: undefined) => void } = {};
    app.server.gate = new Promise<undefined>((res) => { wait.over = res; });
    await app.remind('snooze');
    await app.key('z');
    await app.says(/^Undoing…$/);
    wait.over?.(undefined);
    await app.says(/^Undone$/);
    expect(app.posts(/^\/v1\/reminders$/)).toHaveLength(1);
    expect(app.live()).toEqual([]);
    expect(app.has(reading('m-b'))).toBe(true);
    expect(app.has(row('m-b'))).toBe(true);
    expect(app.actions()).toEqual(['archive']);
  }, TIMEOUT);

  it('a refused snooze is no success, and Z takes nothing older back', async () => {
    const app = await start();
    await app.key('j');
    await app.key('e');
    await app.until(() => app.actions().length === 1);
    app.server.refuse.add('m-b');
    await app.remind('snooze');
    await app.says(/^Not snoozed\. The server did not accept it\. Try again\.$/);
    expect(app.has('.mail-notice [data-action="undo"]')).toBe(false);
    expect(await app.key('z')).toBe(false);
    expect(app.actions()).toEqual(['archive']);
  }, TIMEOUT);

  it('snoozed again: Undo brings the former time back', async () => {
    const app = await start({ reminders: [reminder('r-1', 'snooze', 'm-b')] });
    await app.shown(row('m-b'), false);
    await app.press('[data-library="snoozed"]');
    await app.shown('.reminder-item');
    await app.press('.reminder-item button.inbox-row');
    await app.shown(reading('m-b'));
    await app.remind('snooze');
    await app.says(/^Snoozed until /);
    expect(app.server.reminders.map((r) => r['due_at'])).not.toContain('2030-01-07T09:00:00Z');
    await app.key('z');
    await app.says(/^Undone$/);
    expect(app.server.reminders.map((r) => [r['message_id'], Date.parse(String(r['due_at']))])).toEqual([['m-b', Date.parse('2030-01-07T09:00:00Z')]]);
  }, TIMEOUT);

  it('an Undo that fails says so and stays; the message is still snoozed', async () => {
    const app = await start();
    await app.key('j');
    await app.remind('snooze');
    await app.says(/^Snoozed until /);
    app.server.refuse.add('cancel');
    await app.key('z');
    await app.says(/^Could not be undone\.$/);
    expect(app.has('.mail-notice [data-action="undo"]')).toBe(false);
    expect(app.live()).toEqual([['snooze', 'm-a']]);
    expect(app.has(row('m-a'))).toBe(false);
  }, TIMEOUT);

  it('a snooze ended in its list is over for Z and its notice', async () => {
    const app = await start();
    await app.key('j');
    await app.key('e');
    await app.until(() => app.actions().length === 1);
    await app.remind('snooze');
    await app.says(/^Snoozed until /);
    await app.press('[data-library="snoozed"]');
    await app.shown('.reminder-item');
    await app.press('.reminder-item [data-action="cancel-reminder"]');
    await app.shown('.reminder-item', false);
    expect(app.has('.mail-notice')).toBe(false);
    expect(await app.key('z')).toBe(false);
    expect(app.actions()).toEqual(['archive']);
  }, TIMEOUT);

  it('of three ticked messages the two that were snoozed leave, the third is counted; Undo is about the two', async () => {
    const app = await start();
    for (const m of ['m-a', 'm-b', 'm-c']) await app.press(`[data-select="${m}"]`);
    app.server.refuse.add('m-b');
    await app.remind('snooze');
    await app.says(/^Snoozed until /);
    await app.shown(row('m-a'), false);
    expect(app.rows()).toEqual(['m-b', 'm-d']);
    expect(app.text(NOTICE)).toMatch(/\. 1 of 3 messages could not be changed\. Try again\.$/);
    await app.key('z');
    await app.says(/^Undone$/);
    await app.shown(row('m-a'));
    expect(app.rows()).toEqual(['m-a', 'm-b', 'm-c', 'm-d']);
    expect(app.live()).toEqual([]);
  }, TIMEOUT);
});

describe('an action that would change nothing (P22.17)', () => {
  it.each([['trash', 't-a', 'trash', '#'], ['archive', 'r-a', 'archive', 'e']])('in %s it is off, and neither it nor its key does anything', async (box, id, action, k) => {
    const app = await start();
    await app.press(`[data-section="views"] [data-view="${box}"]`);
    await app.shown(row(id));
    await app.key('j');
    await app.shown(reading(id));
    const bar = (a: string) => `.reader-bar [data-action="${a}"]`;
    expect(app.has(`${bar(action)}[aria-disabled="true"]`)).toBe(true);
    expect(app.has(`${bar(action === 'trash' ? 'archive' : 'trash')}:not([aria-disabled])`)).toBe(true);
    await app.press(bar(action));
    expect(await app.key(k)).toBe(false);
    expect(app.has('.mail-notice')).toBe(false);
    expect(app.has(reading(id))).toBe(true);
    await app.press(`[data-select="${id}"]`);
    expect(app.has(`.mail-actions-bulk [data-action="${action}"][aria-disabled="true"]`)).toBe(true);
    await app.press(`.mail-actions-bulk [data-action="${action}"]`);
    expect(await app.key(k)).toBe(false);
    expect(app.actions()).toEqual([]);
  }, TIMEOUT);

  it('archived in Starred the message stays open and is not archived a second time; Undo offers it again', async () => {
    const app = await start();
    await app.key('j');
    await app.key('s');
    await app.until(() => app.actions().length === 1);
    await app.press('[data-section="views"] [data-view="starred"]');
    await app.shown(row('m-a'));
    await app.press(row('m-a'));
    await app.shown(reading('m-a'));
    await app.key('e');
    await app.until(() => app.actions().length === 2);
    await app.shown('.reader-bar [data-action="archive"][aria-disabled="true"]');
    expect(app.has(reading('m-a'))).toBe(true);
    expect(await app.key('e')).toBe(false);
    await app.key('z');
    await app.shown('.reader-bar [data-action="archive"]:not([aria-disabled])');
  }, TIMEOUT);
});

describe('J, K and O in the lists of entries (P22.17)', () => {
  const HINT = '.workspace-reader .pane-empty p';
  const at = (selector: string) => document.activeElement?.closest('li')?.matches(selector) ?? false;

  it('Snoozed: J and K open the messages in turn, O the current one, and the hint is true', async () => {
    const app = await start({ reminders: [reminder('r-1', 'snooze', 'm-a'), reminder('r-2', 'snooze', 'm-b')] });
    await app.press('[data-library="snoozed"]');
    await app.shown('.reminder-item');
    expect(app.text(HINT)).toBe('J / K to move, O to open');
    await app.key('j');
    await app.shown(reading('m-a'));
    await app.key('j');
    await app.shown(reading('m-b'));
    expect(at('[data-reminder-id="r-2"]')).toBe(true);
    await app.key('j'); // the last one
    expect(app.has(reading('m-b'))).toBe(true);
    await app.key('k');
    await app.shown(reading('m-a'));
    await app.key('u');
    expect(app.has(reading('m-a'))).toBe(false);
    await app.key('o');
    await app.shown(reading('m-a'));
    // a row that a click opened is where J goes on from
    await app.press('[data-reminder-id="r-2"] button.inbox-row');
    await app.key('k');
    await app.shown(reading('m-a'));
  }, TIMEOUT);

  it('Follow-ups: J and K open the messages in turn, O the current one, and nothing is ended', async () => {
    const app = await start({ reminders: [reminder('r-1', 'followup', 'm-a'), reminder('r-2', 'followup', 'm-b')] });
    await app.press('[data-library="followups"]');
    await app.shown('.reminder-item');
    expect(app.text(HINT)).toBe('J / K to move, O to open');
    await app.key('j');
    await app.shown(reading('m-a'));
    await app.key('j');
    await app.shown(reading('m-b'));
    expect(at('[data-reminder-id="r-2"]')).toBe(true);
    await app.key('k');
    await app.shown(reading('m-a'));
    await app.key('u');
    expect(app.has(reading('m-a'))).toBe(false);
    await app.key('o');
    await app.shown(reading('m-a'));
    expect(app.posts(/cancel/)).toEqual([]);
  }, TIMEOUT);

  it('Not sent: J and K go to a row, nothing is there to open, and the hint says no O', async () => {
    const app = await start();
    const call = (app.store as unknown as { call(m: string, ...a: unknown[]): Promise<{ sendKey?: string }> }).call.bind(app.store);
    for (const n of [1, 2]) {
      const draftId = `00000000-0000-4000-8000-0000000000d${n}`;
      await call('saveDraft', { draftId, accountId: ACC, to: ['can@example.org'], cc: [], subject: `Teklif ${n}`, body: 'Merhaba' });
      const { sendKey } = await call('queueSend', draftId);
      await call('failSend', draftId, sendKey, 'permission_denied', false);
    }
    app.net.feeds?.get(ACC)?.createMessage(Date.parse('2026-12-21T09:00:00Z'), ['f-inbox']); // the next run reads the lists again
    await act(async () => app.c.online());
    await app.shown('[data-library="unsent"]');
    await app.press('[data-library="unsent"]');
    const order = () => [...app.el.querySelectorAll<HTMLElement>('.entry-list > li')].map((li) => li.dataset['draftId']);
    await app.until(() => order().length === 2);
    const [first, second] = order();
    expect(app.text(HINT)).toBe('J / K to move');
    await app.key('j');
    expect(at(`[data-draft-id="${first}"]`)).toBe(true);
    await app.key('j');
    expect(at(`[data-draft-id="${second}"]`)).toBe(true);
    await app.key('k');
    expect(at(`[data-draft-id="${first}"]`)).toBe(true);
    expect(await app.key('o')).toBe(false);
    expect(app.has('form.composer')).toBe(false);
    expect(order()).toEqual([first, second]);
  }, TIMEOUT);

  it('Drafts: J and K go to a row, O opens it in the composer', async () => {
    const app = await start();
    for (const n of [1, 2]) {
      await app.press('.workspace-sidebar [data-action="compose"]');
      await app.type('#composer-subject', `Taslak ${n}`);
      await app.press('[data-section="views"] [data-library="drafts"]'); // saves it, minimized
      await app.settle();
    }
    await app.shown('form.composer');
    await app.press('[data-action="composer-close"]');
    await app.until(() => app.el.querySelectorAll('.draft-row').length === 2);
    const first = app.text('.draft-row .inbox-subject');
    const order = [...app.el.querySelectorAll<HTMLElement>('.draft-list > li')].map((li) => li.dataset['draftId']);
    await app.key('j');
    await app.key('j');
    expect(at(`[data-draft-id="${order[1]}"]`)).toBe(true);
    await app.key('k');
    expect(at(`[data-draft-id="${order[0]}"]`)).toBe(true);
    expect(app.has('form.composer')).toBe(false);
    await app.key('o');
    await app.shown('form.composer');
    expect(app.el.querySelector<HTMLInputElement>('#composer-subject')?.value).toBe(first);
  }, TIMEOUT);

  it('Scheduled: J goes to a row, nothing is there to open, and the hint says no O; an empty list takes no key', async () => {
    const send = (n: number) => ({ operation_id: `op-${n}`, account_id: ACC, draft_id: `00000000-0000-4000-8000-0000000000d${n}`, send_at: '2030-01-07T09:00:00Z', send_state: 'scheduled', can_cancel: true });
    const app = await start({ sends: [send(1), send(2)] });
    await app.press('[data-library="scheduled"]');
    await app.shown('[data-operation-id="op-1"]');
    expect(app.text(HINT)).toBe('J / K to move');
    await app.key('j');
    await app.key('j');
    expect(at('[data-operation-id="op-2"]')).toBe(true);
    expect(await app.key('o')).toBe(false);
    expect(app.posts(/cancel/)).toEqual([]);
    await app.press('[data-library="snoozed"]');
    await app.shown('.reminders .inbox-empty');
    expect(await app.key('j')).toBe(false);
  }, TIMEOUT);
});

describe('Shift and the checkboxes (P22.17)', () => {
  const tick = (el: HTMLElement, id: string, shiftKey = false) => act(async () => void el.querySelector(`[data-select="${id}"]`)?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey })));
  const ticked = (el: HTMLElement) => [...el.querySelectorAll<HTMLInputElement>('[data-select]')].filter((x) => x.checked).map((x) => x.dataset['select']);

  it('takes the rows between in both directions, to what the second one becomes', async () => {
    const app = await start();
    await tick(app.el, 'm-a');
    await tick(app.el, 'm-c', true);
    expect(ticked(app.el)).toEqual(['m-a', 'm-b', 'm-c']);
    await tick(app.el, 'm-b', true); // unticks from the last one to here
    expect(ticked(app.el)).toEqual(['m-a']);
    await app.press('[data-action="clear-selection"]');
    await tick(app.el, 'm-d', true); // nothing is ticked: a first one
    expect(ticked(app.el)).toEqual(['m-d']);
    await tick(app.el, 'm-b', true);
    expect(ticked(app.el)).toEqual(['m-b', 'm-c', 'm-d']);
  }, TIMEOUT);
});

describe('the sidebar (P22.17)', () => {
  it('collapsed, it is still collapsed after a reload; opened again too', async () => {
    window.innerWidth = 1100;
    const app = await start();
    const closed = (el: HTMLElement) => el.querySelector('.workspace')?.getAttribute('data-sidebar') === 'closed';
    await app.press('.workspace-sidebar [data-action="toggle-sidebar"]');
    expect(closed(app.el)).toBe(true);
    await app.settle();
    await unmount();
    const again = await signedIn(app.store, app.seen, app.net, connectivity());
    await again.until(() => closed(again.el));
    expect(closed(again.el)).toBe(true);
    await again.press('.mail-list [data-action="toggle-sidebar"]');
    await again.settle();
    await unmount();
    const third = await signedIn(app.store, app.seen, app.net, connectivity());
    await third.until(() => third.el.querySelector('.inbox-row') !== null);
    await third.settle();
    expect(closed(third.el)).toBe(false);
  }, TIMEOUT);
});
