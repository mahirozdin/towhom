// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P23.01c — the guards of a live acceptance run (e2e/live-support.ts) over the real <App/>, because shot() photographs the
// whole app and act() presses its real buttons: a design change that moves or renames what the guards read turns this test
// red instead of showing or changing somebody's mail. Expected values: docs/development/live-mvp/p23-live-acceptance.md,
// "First red tests" of P23.01c. All mail and addresses are synthetic.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FOLDER, type LivePage, MAILBOX, OutageWatch, TAG, act, attach, compose, discard, openDraft, openFolder, openMessage, openNotified, ownAddresses, pressFile, pressKey, providerRefused, recordNotifications, reply, requireManualMarkOnOpen, send, shot,
} from '../e2e/live-support';
import { replySubject } from '../src/composer/reply';
import { step } from './act-support';
import { ACC, ACC2, cleanUpApps, mailbox, openApp, unmount, type Mail, type MountedApp, type Net } from './app-support';
import { folder } from './store-support';

cleanUpApps();

const OWNER = 'live.owner@towhom.test';
const PEER = 'live.peer@towhom.test';
const OWN = [OWNER, PEER];
const TIMEOUT = 60_000;
let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'towhom-live-shots-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const mail = (id: string, minute: number, over: Partial<Mail> = {}): Mail => ({
  id, receivedAt: `2026-12-20T09:${String(minute).padStart(2, '0')}:00Z`, folders: ['f-inbox'],
  from: { name: 'Zeynep Gizli', address: 'zeynep@private.example' }, subject: `Fatura ${id}`, snippet: `Borcunuz ${id}`, ...over,
});
const ours = (id: string, minute: number, subject = `${TAG} Deneme ${id}`, over: Partial<Mail> = {}) =>
  mail(id, minute, { from: { name: 'Canlı Hesap', address: OWNER }, subject, snippet: `Bizim metnimiz ${id}`, ...over });
const FOLDERS = [folder('f-inbox', 'INBOX', 'inbox'), folder('f-archive', 'Arşiv', 'archive'), folder('f-trash', 'Çöp', 'trash'), folder('f-user', 'Özel klasör')];
const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;

/** Everything a picture of the page would show as text: what CSS leaves visible, with the values of its fields. */
function readable(): string {
  const seen: string[] = [];
  const visible = (el: Element) => getComputedStyle(el).visibility === 'visible';
  for (const el of document.querySelectorAll('body, body *')) {
    if (!visible(el)) continue;
    for (const n of el.childNodes) if (n.nodeType === Node.TEXT_NODE && n.textContent?.trim()) seen.push(n.textContent.trim());
    if ((el instanceof HTMLInputElement && el.type !== 'checkbox') || el instanceof HTMLTextAreaElement) seen.push(el.value);
    if (el instanceof HTMLIFrameElement) seen.push(el.srcdoc);
  }
  return seen.join('\n');
}

/** The page of the driver over jsdom. `pictures`: what can be read on each picture `take` kept. One that was thrown away, because something
 *  changed while it was taken, is none of them: how often that happens depends on the machine. */
function pageOf(app: MountedApp) {
  const pictures: string[] = [];
  const filled: string[] = [];
  const there = async (selector: string, wanted = true) => {
    await app.until(() => (app.el.querySelector(selector) !== null) === wanted);
    if ((app.el.querySelector(selector) !== null) !== wanted) throw new Error(`timeout: ${selector}`);
  };
  const page = {
    evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => {
      let answer: unknown;
      await step(async () => { answer = await fn(arg); });
      return answer;
    },
    click: async (selector: string) => {
      await there(selector);
      await app.press(selector);
    },
    fill: async (selector: string, value: string) => {
      await there(selector);
      filled.push(selector);
      await app.type(selector, value);
    },
    selectOption: async (selector: string, value: string) => step(() => {
      const el = app.el.querySelector(selector) as HTMLSelectElement;
      el.value = value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }),
    waitForSelector: (selector: string, o?: { state?: string }) => there(selector, o?.state !== 'detached'),
    waitForTimeout: (ms: number) => step(() => new Promise((res) => setTimeout(res, ms))),
    frames: () => [null, ...document.querySelectorAll('iframe')].map((f) => ({ evaluate: async () => f?.srcdoc ?? '' })),
    screenshot: vi.fn(async () => Buffer.from(readable())),
  };
  return { page: page as unknown as LivePage, pictures, filled, screenshot: page.screenshot };
}

/** `conversation`: these messages are one. */
async function start(mails: Mail[], over: Partial<Net> = {}, conversation: string[] = [], folders = FOLDERS, second = false) {
  const net: Net = { online: true, accounts: [ACC], ...over };
  const box = mailbox(net, ACC, { folders, mails });
  if (second) mailbox(net, ACC2, { folders: [folder('g-inbox', 'INBOX', 'inbox'), folder('g-user', 'Özel klasör')], mails: [] });
  for (const id of conversation) {
    const meta = box.feed.messages.get(id);
    if (meta) meta.thread_id = 't-conversation';
  }
  const app = await openApp(net);
  const driver = pageOf(app);
  const shown = async (selector: string) => {
    await app.until(() => app.el.querySelector(selector) !== null);
    expect(app.el.querySelector(selector), selector).not.toBeNull();
  };
  await shown('.tree-item[data-view="all"]');
  await app.press('.tree-item[data-view="all"]');
  const first = mails[0];
  if (first) await shown(row(first.id));
  await app.settle();
  const actions = () => app.seen.filter((s) => s.method === 'POST' && s.path === '/v1/actions').map((s) => s.body as Record<string, unknown>);
  return { ...app, ...driver, box, shown, actions };
}
const take = async (a: { page: LivePage; pictures: string[] }, name = 'picture') => {
  const path = await shot(a.page, name, dir, OWN);
  a.pictures.push(readFileSync(path, 'utf8'));
  return path;
};
const PRIVATE = ['Zeynep', 'zeynep@', 'Fatura', 'Borcunuz', 'Özel klasör', OWNER, PEER];
const nothingPrivate = (text: string | undefined) => {
  expect(text).toBeTruthy();
  for (const p of PRIVATE) expect(text).not.toContain(p);
};

describe('shot', () => {
  it('shows the tagged row and the app itself, and no other row', async () => {
    const a = await start([ours('m-1', 30), mail('m-2', 20), mail('m-3', 10, { snippet: `about ${TAG}` })]);
    const path = await take(a);
    expect(path).toBe(join(dir, 'picture.png'));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const text = a.pictures[0];
    nothingPrivate(text);
    expect(text).toContain(`${TAG} Deneme m-1`);
    expect(text).toContain('Bizim metnimiz m-1');
    expect(text).toContain('New message');
    expect(text).toContain('All Inbox');
    // m-3 has the tag in its snippet only
    expect(text).not.toContain('about');
    // the app looks as before
    expect(document.querySelector('[data-live-shown], [data-live-cover]')).toBeNull();
    expect(readable()).toContain('Fatura m-2');
  }, TIMEOUT);

  it('hides an open message that is not ours, and shows one that is', async () => {
    const a = await start([mail('m-1', 30), ours('m-2', 20)]);
    await a.press(row('m-1'));
    await a.shown('article.reader');
    await a.settle();
    await take(a, 'other');
    nothingPrivate(a.pictures[0]);
    expect(a.pictures[0]).not.toContain('<html');
    await a.press(row('m-2'));
    await a.until(() => a.el.querySelector('#reader-subject')?.textContent === `${TAG} Deneme m-2`);
    await a.settle();
    await take(a, 'ours');
    nothingPrivate(a.pictures[1]);
    expect(a.pictures[1]?.split(`${TAG} Deneme m-2`)).toHaveLength(3); // the row and the reader
    const mailboxName = a.el.querySelector('.reader-account')?.textContent;
    expect(mailboxName).toBeTruthy();
    expect(a.pictures[1]?.split('\n')).not.toContain(mailboxName);
  }, TIMEOUT);

  it('does not believe the tag of a message from somebody else', async () => {
    const a = await start([ours('m-1', 30), mail('m-2', 20, { subject: `${TAG} from a stranger` })]);
    await a.press(row('m-2'));
    await a.shown('article.reader');
    await take(a);
    nothingPrivate(a.pictures[0]);
    expect(a.pictures[0]?.split('from a stranger').length).toBeLessThan(3);
  }, TIMEOUT);

  it('shows no other message of a conversation unless its own row proves the tag', async () => {
    const texts: Record<string, string> = { 'm-1': 'Bizim gövde', 'm-2': 'Etiketsiz gizli gövde', 'm-3': 'Bizim ikinci gövde' };
    const a = await start([
      ours('m-1', 30), mail('m-2', 20, { from: { name: 'Karşı Taraf', address: PEER } }), ours('m-3', 10),
    ], { routes: [{ method: 'GET', path: /\/stream-grant\?/, answer: () => ({ grant: 'g', url: '/unused', expires_at: '2099-01-01T00:00:00Z' }) },
      { method: 'GET', path: /\/body\?/, answer: (s) => ({
      kind: 'text', content: texts[/messages\/([^/]+)\/body/.exec(s.path)?.[1] ?? ''] ?? '', simplified: false, remote_images: 0, inline: [],
    }) }] }, ['m-1', 'm-2', 'm-3']);
    await a.press(row('m-1'));
    await a.shown('.reader-thread');
    for (const id of ['m-2', 'm-3']) {
      await a.press(`.reader-collapsed[data-message-id="${id}"]`);
      await a.shown(`.reader-message[data-message-id="${id}"]`);
    }
    await a.until(() => Object.values(texts).every((t) => readable().includes(t)));
    for (const t of Object.values(texts)) expect(readable()).toContain(t);
    await take(a);
    expect(a.pictures[0]).toContain('Bizim gövde');
    expect(a.pictures[0]).toContain('Bizim ikinci gövde');
    expect(a.pictures[0]).not.toContain('Etiketsiz');
    nothingPrivate(a.pictures[0]);
  }, TIMEOUT);

  it('refuses a page it does not know: no file', async () => {
    const a = await start([ours('m-1', 30), mail('m-2', 20)]);
    a.el.querySelector(`${row('m-2')} .inbox-subject`)?.setAttribute('class', 'renamed');
    await expect(take(a)).rejects.toThrow(/no \.inbox-subject/);
    a.el.querySelector(`${row('m-2')} .renamed`)?.setAttribute('class', 'inbox-subject');
    const item = a.el.querySelector(row('m-2'))?.closest('li');
    item?.setAttribute('class', 'renamed');
    await expect(take(a)).rejects.toThrow(/where none is expected/);
    expect(readdirSync(dir)).toEqual([]);
    expect(a.screenshot).not.toHaveBeenCalled();
  }, TIMEOUT);

  it('hides what is not mail: the notice of a send, addresses in Settings, an approval', async () => {
    const approval = {
      approval_id: 'ap-1', requester_name: 'Zeynep Agent', status: 'pending', payload_hash: 'h', expires_at: '2030-01-01T00:00:00Z', created_at: '2026-12-20T00:00:00Z',
    };
    const a = await start([ours('m-1', 30)], { routes: [
      { method: 'GET', path: '/v1/approvals', answer: () => ({ approvals: [approval] }) },
    ] });
    // an outgoing message of the user, not of the run
    await a.press('[data-action="compose"]');
    await a.shown('#composer-to');
    await a.type('#composer-to', 'zeynep@private.example');
    await a.type('#composer-subject', 'Fatura cevabı');
    await a.type('#composer-body', 'Borcunuz yok');
    await take(a, 'composer');
    nothingPrivate(a.pictures[0]);
    await a.press('form.composer [data-action="send"]');
    await a.shown('[data-send]');
    await take(a, 'notice');
    nothingPrivate(a.pictures[1]);

    await a.openSettings('accounts');
    await a.settle();
    const secret = document.createElement('p');
    secret.textContent = OWNER.toUpperCase();
    a.el.querySelector('.settings')?.append(secret);
    await take(a, 'accounts');
    nothingPrivate(a.pictures[2]);
    expect(a.pictures[2]?.toLowerCase()).not.toContain(OWNER);
    await a.press('[data-settings-page="agents"]');
    await a.shown('[data-approval-id="ap-1"]');
    await take(a, 'approval');
    nothingPrivate(a.pictures[3]);
    expect(a.pictures[3]).toContain('Review');
  }, TIMEOUT);

  it('shows a tagged draft, but never an address, also one that a mark cuts into pieces', async () => {
    const a = await start([ours('m-1', 30)]);
    await compose(a.page, { subject: `${TAG} Merhaba`, to: PEER, body: 'Bizim gövde' }, OWN);
    const subject = a.el.querySelector(`${row('m-1')} .inbox-snippet`) as HTMLElement;
    subject.innerHTML = '<span>write to <mark>live.owner</mark>@towhom.test now</span>';
    await take(a);
    nothingPrivate(a.pictures[0]);
    expect(a.pictures[0]).toContain('Bizim gövde');
    expect(a.pictures[0]).not.toContain('live.owner');
    expect(a.pictures[0]).not.toContain('live.peer');
  }, TIMEOUT);

  it('counts only the picture it kept: a sync that ends while one is taken makes it take another', async () => {
    const a = await start([ours('m-1', 30)]);
    let end = (): void => undefined;
    const held = new Promise<void>((res) => { end = res; });
    a.net.routes?.unshift({ method: 'GET', path: `/v1/accounts/${ACC}/changes`, answer: async () => {
      await held;
      return a.box.feed.getAccountChanges({ accountId: ACC, cursor: 'cur.0.sig' });
    } });
    await step(() => a.c.online());
    const foot = () => a.el.querySelector('.sync-foot')?.textContent;
    await a.until(() => foot() === 'Syncing…');
    const real = a.screenshot.getMockImplementation() as () => Promise<Buffer<ArrayBuffer>>;
    a.screenshot.mockImplementationOnce(async () => {
      const picture = await real();
      end();
      await a.until(() => foot() !== 'Syncing…');
      return picture;
    });
    await take(a, 'first');
    expect(a.screenshot).toHaveBeenCalledTimes(2);
    await a.openSettings('accounts');
    await a.settle();
    await take(a, 'second');
    expect(a.pictures).toHaveLength(2);
    expect(a.pictures[0]).not.toContain('Syncing');
    expect(a.pictures[1]).toContain('Mailboxes');
  }, TIMEOUT);

  it('keeps no picture of something that changed while it was taken', async () => {
    const a = await start([ours('m-1', 30)]);
    const title = a.el.querySelector('#workspace-list-title') as HTMLElement;
    let turn = 0;
    a.screenshot.mockImplementation(async () => {
      (title.firstChild as Text).data = `Zeynep ${++turn}`; // a shown element now says something else
      return Buffer.from('picture');
    });
    await take(a).catch(() => undefined);
    // the first picture is thrown away; the next one is taken with the element hidden
    expect(a.screenshot.mock.calls.length).toBeGreaterThan(1);
    a.screenshot.mockImplementation(async () => {
      const late = document.createElement('p');
      late.className = 'late';
      late.textContent = 'Zeynep yazdı';
      a.el.append(late);
      return Buffer.from(readable());
    });
    await take(a, 'late'); // what appears later was never shown
    nothingPrivate(a.pictures.at(-1));
  }, TIMEOUT);

  it('refuses a name that is a path', async () => {
    const a = await start([ours('m-1', 30)]);
    await expect(take(a, '../x')).rejects.toThrow(/named/);
    expect(existsSync(join(dir, '..', 'x.png'))).toBe(false);
  }, TIMEOUT);
});

describe('opening and changing mail', () => {
  it('opens nothing before "When I open a message" is manual, and marks nothing after it', async () => {
    const a = await start([ours('m-1', 30), mail('m-2', 20)]);
    await expect(openMessage(a.page, 'Deneme m-1', OWN)).rejects.toThrow(/manual/);
    await expect(act(a.page, 'archive', undefined, OWN)).rejects.toThrow(/manual/);
    expect(a.el.querySelector('article.reader')).toBeNull();
    await requireManualMarkOnOpen(a.page);
    expect(await a.store.call('getSetting', 'mail.markRead')).toBe('manual');
    await openMessage(a.page, 'Deneme m-1', OWN);
    await a.shown('article.reader');
    await a.settle();
    await a.page.waitForTimeout(300);
    expect(a.actions()).toEqual([]);
    // only our own messages are opened
    await expect(openMessage(a.page, 'Fatura m-2', OWN)).rejects.toThrow(/absent/);
  }, TIMEOUT);

  it('refuses when the setting was not kept', async () => {
    const a = await start([ours('m-1', 30)]);
    const call = a.store.call.bind(a.store) as (...x: unknown[]) => Promise<unknown>;
    vi.spyOn(a.store, 'call').mockImplementation(((...x: unknown[]) => (x[0] === 'setSetting' && x[1] === 'mail.markRead' ? Promise.resolve() : call(...x))) as never);
    await expect(requireManualMarkOnOpen(a.page)).rejects.toThrow(/not kept/);
    await expect(openMessage(a.page, 'Deneme', OWN)).rejects.toThrow(/manual/);
  }, TIMEOUT);

  it('archives once: the message that opens next is somebody\'s mail', async () => {
    const a = await start([ours('m-1', 30), mail('m-2', 20)]);
    await requireManualMarkOnOpen(a.page);
    await openMessage(a.page, 'Deneme m-1', OWN);
    await a.shown('article.reader');
    await act(a.page, 'archive', undefined, OWN);
    await a.until(() => a.el.querySelector('#reader-subject')?.textContent === 'Fatura m-2');
    expect(a.el.querySelector('#reader-subject')?.textContent).toBe('Fatura m-2');
    for (const action of ['archive', 'trash', 'star', 'read'] as const) {
      await expect(act(a.page, action, undefined, OWN)).rejects.toThrow(/not a tagged one/);
    }
    await a.until(() => a.actions().length > 0);
    await a.settle();
    expect(a.actions()).toHaveLength(1);
    expect(JSON.stringify(a.actions()[0])).toContain('m-1');
  }, TIMEOUT);

  it('stars, marks and moves the open tagged message, also from the More menu', async () => {
    const a = await start([ours('m-1', 30), mail('m-2', 20)]);
    await requireManualMarkOnOpen(a.page);
    await openMessage(a.page, 'Deneme m-1', OWN);
    await a.shown('article.reader');
    await act(a.page, 'star', undefined, OWN);
    await act(a.page, 'read', undefined, OWN);
    await act(a.page, 'move', 'f-user', OWN);
    await a.until(() => a.actions().length >= 3);
    await a.settle();
    expect(a.actions()).toHaveLength(3);
    for (const x of a.actions()) expect(JSON.stringify(x)).not.toContain('m-2');
    await expect(act(a.page, 'move', undefined, OWN)).rejects.toThrow(/no such action/);
  }, TIMEOUT);

  it('presses the archive and delete keys for the open tagged message only', async () => {
    const a = await start([ours('m-1', 30), mail('m-2', 20)]);
    await expect(pressKey(a.page, 'E', OWN)).rejects.toThrow(/manual/);
    await requireManualMarkOnOpen(a.page);
    await openMessage(a.page, 'Deneme m-1', OWN);
    await a.shown('article.reader');
    await pressKey(a.page, 'E', OWN);
    await a.until(() => a.el.querySelector('#reader-subject')?.textContent === 'Fatura m-2');
    for (const key of ['E', '#'] as const) await expect(pressKey(a.page, key, OWN)).rejects.toThrow(/not a tagged one/);
    await a.until(() => a.actions().length > 0);
    await a.settle();
    expect(a.actions()).toHaveLength(1);
    expect(JSON.stringify(a.actions()[0])).toContain('m-1');
  }, TIMEOUT);

  it('answers and saves the files of a tagged message of the run only', async () => {
    const attachments = [{ part_id: '2', filename: 'Çizelge.txt', content_type: 'text/plain', size: 12, inline: false }];
    const a = await start([ours('m-1', 30, `${TAG} Deneme m-1`, { attachments }), mail('m-2', 20, { attachments }), mail('m-3', 10, { subject: `${TAG} from a stranger` })]);
    await requireManualMarkOnOpen(a.page);
    for (const [id, why] of [['m-2', /not a tagged one/], ['m-3', /not from the live account/]] as const) {
      await a.press(row(id));
      await a.shown('article.reader');
      await a.until(() => a.el.querySelector(row(id))?.getAttribute('aria-current') === 'true');
      await expect(reply(a.page, OWN)).rejects.toThrow(why);
      await expect(pressFile(a.page, 'Çizelge.txt', 'preview', OWN)).rejects.toThrow(why);
    }
    expect(a.el.querySelector('form.composer, .file-preview')).toBeNull();
    await openMessage(a.page, 'Deneme m-1', OWN);
    await a.until(() => a.el.querySelector('#reader-subject')?.textContent?.includes('m-1') === true);
    await expect(pressFile(a.page, 'Başka.txt', 'preview', OWN)).rejects.toThrow(/absent/);
    await pressFile(a.page, 'Çizelge.txt', 'preview', OWN);
    await a.shown('.file-preview');
    await a.press('[data-action="file-close"]');
    await reply(a.page, OWN);
    await a.shown('form.composer[data-mode="reply"]');
  }, TIMEOUT);

  it('clicks the notification of the tagged message, also when somebody\'s mail was announced after it', async () => {
    vi.stubGlobal('Notification', undefined);
    const a = await start([ours('m-1', 30), mail('m-2', 40), ours('m-3', 20, `${TAG} Yabancı`, { from: { name: '', address: 'x@stranger.example' } }), ours('m-4', 10)]);
    await recordNotifications(Object.assign(a.page, { addInitScript: async () => undefined }) as never);
    const clicked: string[] = [];
    const announce = (tag: string) => Object.assign(new Notification('New mail', { tag }), { onclick: () => clicked.push(tag) });
    announce('m-1');
    announce('m-2');
    announce('m-3');
    await expect(openNotified(a.page, 'Deneme m-1', OWN)).rejects.toThrow(/manual/);
    await requireManualMarkOnOpen(a.page);
    await openNotified(a.page, 'Deneme m-1', OWN);
    expect(clicked).toEqual(['m-1']);
    await expect(openNotified(a.page, 'Fatura m-2', OWN)).rejects.toThrow(/absent/);
    await expect(openNotified(a.page, 'Yabancı', OWN)).rejects.toThrow(/absent/);
    await expect(openNotified(a.page, 'Deneme m-4', OWN)).rejects.toThrow(/absent/); // it was not announced
    announce('m-1');
    await expect(openNotified(a.page, 'Deneme m-1', OWN)).rejects.toThrow(/more than one/);
    expect(clicked).toEqual(['m-1']);
    vi.unstubAllGlobals();
  }, TIMEOUT);

  it('refuses a tagged message of a stranger, and ticked rows', async () => {
    const a = await start([mail('m-1', 30, { subject: `${TAG} from a stranger` }), ours('m-2', 20)]);
    await requireManualMarkOnOpen(a.page);
    await a.press(row('m-1'));
    await a.shown('article.reader');
    await expect(act(a.page, 'archive', undefined, OWN)).rejects.toThrow(/not from the live account/);
    await openMessage(a.page, 'Deneme m-2', OWN);
    await a.until(() => a.el.querySelector('#reader-subject')?.textContent?.includes('m-2') === true);
    await a.press('[data-select="m-1"]');
    await expect(act(a.page, 'archive', undefined, OWN)).rejects.toThrow(/ticked/);
    expect(a.actions()).toEqual([]);
  }, TIMEOUT);
});

// P24.08: the sidebar has one row per box and per folder name, and an account is a row with its state only
describe('finding the boxes, the folders and the mailbox', () => {
  const PLACES = [folder('f-inbox', 'INBOX', 'inbox'), folder('f-archive', 'Arşiv', 'archive'), folder('f-junk', 'İstenmeyen', 'junk'), folder('f-trash', 'Çöp', 'trash'), folder('f-user', 'Özel klasör')];
  const at = (id: string, minute: number, where: string) => ours(id, minute, undefined, { folders: [where] });
  const ALL = [at('m-1', 50, 'f-inbox'), at('m-ar', 40, 'f-archive'), at('m-ju', 30, 'f-junk'), at('m-tr', 20, 'f-trash'), at('m-us', 10, 'f-user')];
  const rows = (a: MountedApp) => [...a.el.querySelectorAll<HTMLElement>('.inbox-row')].map((x) => x.dataset['messageId']);
  const lists = async (a: MountedApp, ...ids: string[]) => {
    await a.until(() => rows(a).join() === ids.join());
    expect(rows(a)).toEqual(ids);
  };

  it('opens Archive, Spam, Trash and the inbox by their role, and a folder by its row; one row says how the mailbox is connected', async () => {
    const a = await start(ALL, {}, [], PLACES);
    for (const [role, id] of [['archive', 'm-ar'], ['junk', 'm-ju'], ['trash', 'm-tr'], ['inbox', 'm-1']] as const) {
      await openFolder(a.page, role);
      await lists(a, id);
    }
    const own = a.el.querySelectorAll<HTMLElement>(FOLDER);
    expect([...own].map((x) => [x.dataset['folderId'], x.querySelector('.tree-name')?.textContent])).toEqual([['f-user', 'Özel klasör']]);
    await a.press(FOLDER);
    await lists(a, 'm-us');
    const mailboxes = [...a.el.querySelectorAll<HTMLElement>(MAILBOX)];
    expect(mailboxes.map((x) => [x.dataset['account'], x.dataset['state'], x.querySelector('.tree-mailbox-name') !== null])).toEqual([[ACC, 'connected', true]]);
  }, TIMEOUT);

  it('moves a tagged message from Archive to the inbox, which has no folder row, and nobody else\'s', async () => {
    const a = await start([...ALL, mail('m-x', 5, { folders: ['f-archive'] })], {}, [], PLACES);
    await requireManualMarkOnOpen(a.page);
    await openFolder(a.page, 'archive');
    await lists(a, 'm-ar', 'm-x');
    await openMessage(a.page, 'm-ar', OWN);
    await a.shown('article.reader');
    await expect(act(a.page, 'move', 'role:"], *', OWN)).rejects.toThrow(/no such action/);
    await act(a.page, 'move', 'role:inbox', OWN);
    await a.until(() => a.actions().length > 0);
    await a.settle();
    expect(a.box.feed.messages.get('m-ar')?.folder_ids).toEqual(['f-inbox']);
    expect(a.box.feed.messages.get('m-x')?.folder_ids).toEqual(['f-archive']);
    expect(a.actions()).toHaveLength(1);
  }, TIMEOUT);

  it('shows no folder name and no address of the sidebar, also not in the text that says where a folder is', async () => {
    const net: Partial<Net> = { accounts: [ACC, ACC2] };
    const a = await start(ALL, net, [], PLACES, true);
    await a.until(() => a.el.querySelectorAll(MAILBOX).length === 2 && a.el.querySelector(FOLDER) !== null);
    expect(readable()).toContain('Özel klasör');
    await take(a, 'sidebar');
    nothingPrivate(a.pictures[0]);
    expect(a.pictures[0]).toContain('Folders in your accounts');
    expect(a.pictures[0]).not.toMatch(/towhom\.test|In generic/);
  }, TIMEOUT);
});

describe('writing', () => {
  const drafts = (a: MountedApp) => a.seen.filter((s) => s.path.startsWith('/v1/drafts') && s.method !== 'GET');

  it('writes the subject first and sends to the peer', async () => {
    const a = await start([ours('m-1', 30)]);
    await compose(a.page, { subject: `${TAG} Merhaba`, to: PEER, body: 'Bizim gövde' }, OWN);
    expect(a.filled).toEqual(['#composer-subject', '#composer-to', '#composer-body']);
    await send(a.page, OWN);
    const held = (await a.store.call('listDrafts')).map((d) => [d.subject, d.to, d.status]);
    expect(held).toEqual([[`${TAG} Merhaba`, [PEER], 'pending_send']]);
  }, TIMEOUT);

  it('writes nothing without the tag or to somebody else', async () => {
    const a = await start([ours('m-1', 30)]);
    await expect(compose(a.page, { subject: 'Merhaba', to: PEER, body: '' }, OWN)).rejects.toThrow(/no tag/);
    await expect(compose(a.page, { subject: `${TAG} x`, to: 'third@towhom.test', body: '' }, OWN)).rejects.toThrow(/recipient/);
    expect(a.el.querySelector('form.composer')).toBeNull();
  }, TIMEOUT);

  it('opens, fills and discards a tagged draft only', async () => {
    const a = await start([ours('m-1', 30)]);
    const setInputFiles = vi.fn(async () => undefined);
    Object.assign(a.page, { setInputFiles });
    // a draft of the user
    await a.press('[data-action="compose"]');
    await a.shown('#composer-to');
    await a.type('#composer-subject', 'Fatura cevabı');
    await expect(attach(a.page, ['/x'], OWN)).rejects.toThrow(/no tag/);
    await expect(discard(a.page, OWN)).rejects.toThrow(/no tag/);
    expect(setInputFiles).not.toHaveBeenCalled();
    await a.press('[data-action="composer-close"]');
    await compose(a.page, { subject: `${TAG} Taslak`, to: PEER, body: 'Bizim gövde' }, OWN);
    await attach(a.page, ['/x'], OWN);
    expect(setInputFiles).toHaveBeenCalledOnce();
    await a.press('[data-action="composer-close"]');
    await expect(openDraft(a.page, 'Fatura', OWN)).rejects.toThrow(/absent/);
    await openDraft(a.page, 'Taslak', OWN);
    await a.until(() => a.el.querySelector<HTMLInputElement>('#composer-subject')?.value === `${TAG} Taslak`);
    await discard(a.page, OWN);
    await a.until(() => a.el.querySelectorAll('[data-draft-id]').length === 1);
    expect((await a.store.call('listDrafts')).filter((d) => d.status === 'draft').map((d) => d.subject)).toContain('Fatura cevabı');
  }, TIMEOUT);

  it('refuses to send to a third address, in Bcc too, or without the tag', async () => {
    const a = await start([ours('m-1', 30)]);
    await compose(a.page, { subject: `${TAG} Merhaba`, to: PEER, body: 'Bizim gövde' }, OWN);
    await a.press('[data-action="show-bcc"]');
    for (const third of ['third@towhom.test', `${PEER}, third@towhom.test`, `"${PEER}" <third@towhom.test>`, `${PEER} third@towhom.test`]) {
      await a.type('#composer-bcc', third);
      await expect(send(a.page, OWN), third).rejects.toThrow(/a recipient is neither/);
      while (a.el.querySelector('[data-field="bcc"] [data-action="remove-recipient"]')) await a.press('[data-field="bcc"] [data-action="remove-recipient"]');
    }
    await a.type('#composer-bcc', '');
    await a.type('#composer-subject', 'Merhaba');
    await expect(send(a.page, OWN)).rejects.toThrow(/no tag/);
    expect(drafts(a).filter((s) => s.path.endsWith('/send'))).toEqual([]);
    expect((await a.store.call('listDrafts')).filter((d) => d.status === 'pending_send')).toEqual([]);
  }, TIMEOUT);
});

describe('the provider refuses the account', () => {
  /** Connects Gmail as step 9 does; `answer`: what the server says to it. */
  async function connects(answer?: () => Response) {
    const net: Net = { online: true, accounts: [], ...(answer ? { routes: [{ method: 'POST', path: '/v1/accounts', answer }] } : {}) };
    const refused = mailbox(net, ACC2, { folders: FOLDERS, mails: [] });
    const app = await openApp(net);
    const { page } = pageOf(app);
    await app.click('Gmail');
    await app.type('#gmail-email', OWNER);
    await app.submit('#gmail-email');
    for (const said of ['No', 'Yes, it is on', 'I copied the app password']) await app.click(said);
    expect(await providerRefused(page), 'before the password is sent').toBe(false);
    refused.feed.account = { ...refused.feed.account, connection_state: 'auth_required', revision: 2 };
    await app.type('#gmail-secret', 'abcd efgh ijkl mnop');
    await app.submit('#gmail-secret');
    await app.settle();
    return { ...app, page };
  }

  it('is seen on the page after the form, and in the mail after it', async () => {
    const a = await connects();
    await a.until(() => a.el.querySelector('[data-connection="auth_required"]') !== null);
    expect(await providerRefused(a.page)).toBe(true);
    await a.press('[data-action="open-inbox"]');
    await a.until(() => a.el.querySelector('.workspace [data-section="accounts"] [data-state="auth_required"]') !== null);
    expect(a.el.querySelector('[data-connection]')).toBeNull();
    expect(await providerRefused(a.page)).toBe(true);
  }, TIMEOUT);

  it('is seen in the form; a server that is busy is no refusal', async () => {
    const refused = await connects(() => new Response('{}', { status: 400 }));
    expect(refused.el.querySelector('#gmail-secret')).not.toBeNull();
    expect(await providerRefused(refused.page)).toBe(true);
    await unmount();
    const busy = await connects(() => new Response('{}', { status: 429 }));
    expect(busy.el.querySelector('[role="alert"]')).not.toBeNull();
    expect(await providerRefused(busy.page)).toBe(false);
  }, TIMEOUT);
});

describe('the rules', () => {
  it('counts what the app says of an outage only while the server is away, and lost rows always', () => {
    const late = new OutageWatch(4);
    late.look({ named: false, rows: 4 }, 1_000);
    late.end();
    late.look({ named: true, rows: 3 }, 61_000);
    expect([late.named, late.fewest]).toEqual([null, 3]);
    const inTime = new OutageWatch(4);
    inTime.look({ named: true, rows: 4 }, 30_000);
    inTime.look({ named: true, rows: 4 }, 40_000);
    inTime.end();
    inTime.look({ named: true, rows: 4 }, 61_000);
    expect([inTime.named, inTime.fewest]).toEqual([30_000, 4]);
    // "Up to date" before the outage is named counts too (P23.06), after the outage it is true again
    const fine = new OutageWatch(4);
    fine.look({ named: false, fine: true, rows: 4 }, 1_000);
    fine.look({ named: false, fine: true, rows: 4 }, 14_000);
    fine.look({ named: true, fine: false, rows: 4 }, 15_000);
    fine.end();
    fine.look({ named: false, fine: true, rows: 4 }, 61_000);
    expect([fine.fine, fine.named]).toEqual([14_000, 15_000]);
  });

  it('needs both addresses of the run', () => {
    expect(ownAddresses({ TOWHOM_LIVE_GMAIL_ADDRESS: OWNER.toUpperCase(), TOWHOM_LIVE_PEER_ADDRESS: PEER })).toEqual(OWN);
    expect(() => ownAddresses({ TOWHOM_LIVE_GMAIL_ADDRESS: OWNER })).toThrow(/addresses/);
  });

  it('takes the reply prefixes away as the app does', async () => {
    const subjects = [`Re: ${TAG} A`, `YNT: İLT: ${TAG} A`, `RE[2]: Fwd: ${TAG} A`, `Reply: ${TAG} A`, `about ${TAG}`, '[towhom test] A'];
    const a = await start(subjects.map((s, i) => ours(`m-${i}`, 50 - i, s)));
    await take(a);
    for (const s of subjects) expect(a.pictures[0]?.includes(s), s).toBe(replySubject(s).startsWith(`Re: ${TAG}`));
  }, TIMEOUT);
});
