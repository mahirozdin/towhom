// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.01 gate: every capability the mail UI can take is wired in the real app, or says which open task wires it.
// The live run of 2026-12-24 found features with green tests that the shipped app never offered, because those tests
// handed the props over themselves. Here <App/> is signed in against a fake backend (app-support.tsx) and each probe
// acts like the user, then looks at what leaves the client; it never looks at a prop, and an "unavailable" fallback
// source sends nothing, so it fails.
//   - The registries are keyed by the prop types: a new prop without an entry fails `npm run typecheck`.
//   - `notWired` names the open task that wires the capability. The commit that wires the prop replaces the entry by a
//     probe; once the task is closed (or gone from TODO.md) this file is red.
//   - Settings' sources come from the same place (src/app/mailArea.tsx), so they have their own registry.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MailWorkspaceProps } from '../src/features/mail/MailWorkspace';
import type { MessageReaderProps } from '../src/features/mail/MessageReader';
import type { SignedInMailProps } from '../src/features/mail/SignedInMail';
import type { SettingsProps } from '../src/features/settings/Settings';
import type { MailStoreCaller } from '../src/store/mailbox';
import {
  ACC, ORG, mailbox, notifications, openApp, cleanUpApps, type Mail, type MountedApp, type Net, type Route, type Seen, type SignInOptions,
} from './app-support';
import { folder } from './store-support';

cleanUpApps();

type Capability = Exclude<keyof MailWorkspaceProps, 'store' | 'refreshKey' | 'width'>;
type ReaderCapability = Exclude<keyof MessageReaderProps, keyof MailWorkspaceProps | 'message' | 'junkFolders' | 'sanitizer'>;
/** What the mail area shows beside the workspace; `settings` is SETTINGS below, `shell` is in app-shell-screens.test.tsx. */
type AreaCapability = Exclude<keyof SignedInMailProps, keyof MailWorkspaceProps | 'settings' | 'shell'>;
/** Settings without its data and the session's own callbacks (src/app/App.tsx; app-settings.test.tsx covers those). */
type SettingsCapability = Exclude<
  keyof SettingsProps,
  'store' | 'refreshKey' | 'labels' | 'now' | 'server' | 'checkServer' | 'onSwitchServer' | 'onChanged' | 'saveFile' | 'onAccountDeleted' | 'onBack' | 'onSignOut'
  | 'onAddAccount' // the ways between the screens: app-shell-screens.test.tsx
>;

type World = MountedApp & { box: ReturnType<typeof mailbox> };
interface Probe { probe(app: World): Promise<void>; options?: SignInOptions; features?: string[] }
type Entry = Probe | { notWired: string; until: `P${number}.${string}` };

// ------------------------------------------------------------------------------------------------ the fake mailbox

const INBOX = 'f-inbox';
const ARCHIVE = 'f-archive';
const TASK = 'm-task';
const mail = (id: string, receivedAt: string, folders: string[], over: Partial<Mail> = {}): Mail => ({
  id, receivedAt, folders, from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Konu ${id}`, snippet: 'Merhaba', ...over,
});

const senderAddress = (address: string, source: string) => ({ address, source, status: 'verified', usable: true });

async function world(o: SignInOptions = {}, more: Partial<Net> = {}): Promise<World> {
  // a server that sorts mail; what one without a decision model leaves out is app-without-model.test.tsx (P21.11)
  const net: Net = { online: true, features: ['classification'], ...more };
  const box = mailbox(net, ACC, {
    folders: [folder(INBOX, 'INBOX', 'inbox'), folder(ARCHIVE, 'Arşiv', 'archive')],
    mails: [mail(TASK, '2026-12-20T09:00:00Z', [INBOX], {
      attachments: [{ part_id: '2', filename: 'rapor.pdf', content_type: 'application/pdf', size: 3, inline: false }],
      classification: { decision: 'important', reasons: ['action_required'], provenance: 'model', score: 0.9, model_version: 'fixture', message_revision: 1 },
    })],
  });
  const streams: Route[] = [
    { method: 'GET', path: /\/stream-grant\?/, answer: (s) => {
      const target = new URL(s.path, 'https://x.example').searchParams.get('target');
      return { grant: `grant-${target}`, url: '/unused', expires_at: '2099-01-01T00:00:00Z' };
    } },
    { method: 'GET', path: /\/body\?/, answer: () => ({
      kind: 'html', content: '<p>Merhaba <img data-towhom-remote="0" alt=""></p>', simplified: false, remote_images: 1, inline: [],
    }) },
    { method: 'GET', path: `/v1/accounts/${ACC}/sender-addresses`, answer: () => ({
      declarable: true, addresses: [senderAddress('me@example.org', 'account'), senderAddress('satis@example.org', 'declared')],
    }) },
  ];
  net.routes?.push(...streams);
  const app = await openApp(net, o);
  await need(app, row(TASK));
  await app.settle();
  return Object.assign(app, { box });
}

// ------------------------------------------------------------------------------------------- acting like the user

const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;

/** Waits until the element is there; a missing control is the failure of a probe. */
async function need(app: MountedApp, selector: string): Promise<void> {
  await app.until(() => app.el.querySelector(selector) !== null);
  if (!app.el.querySelector(selector)) throw new Error(`the app shows no ${selector}`);
}

async function tap(app: MountedApp, selector: string): Promise<void> {
  await need(app, selector);
  await app.press(selector);
}

/** Waits for a request of the session, in the store's organization, and returns it. */
async function sent(app: MountedApp, method: string, path: RegExp, from = 0): Promise<Seen> {
  const find = () => app.seen.slice(from).find((s) => s.method === method && path.test(s.path));
  await app.until(() => find() !== undefined);
  const hit = find();
  if (!hit) throw new Error(`the app sent no ${method} ${path.source}`);
  expect(hit.org, `organization of ${method} ${hit.path}`).toBe(ORG);
  return hit;
}

const override = new RegExp(`^/v1/classifications/${TASK}/override$`);

// ------------------------------------------------------------------------------------------------- the registries

const announced = notifications('granted');

const REGISTRY: Record<Capability | ReaderCapability | AreaCapability, Entry> = {
  // the server's flag, not a source: it decides the start view
  classification: { probe: (app) => need(app, '.tree-item[data-view="important"][aria-current="page"]') },
  bodySource: { async probe(app) {
    await tap(app, row(TASK));
    await sent(app, 'GET', new RegExp(`/messages/${TASK}/stream-grant\\?target=body$`));
    await sent(app, 'GET', new RegExp(`/messages/${TASK}/body\\?grant=grant-body$`));
    await need(app, 'article.reader[data-reader="ready"]');
  } },
  listAttachments: { async probe(app) {
    // a message whose preview the backend cannot give: only the list says what a forward carries
    app.box.deliver(mail('m-big', '2026-12-21T09:00:00Z', [INBOX], { headersOnly: true }));
    await act(async () => app.c.online());
    await tap(app, '[data-view="review"]');
    await tap(app, row('m-big'));
    await tap(app, '[data-action="forward"]');
    await sent(app, 'GET', /\/messages\/m-big\/attachments$/);
  } },
  kick: { async probe(app) {
    await tap(app, '[data-action="compose"]');
    await app.type('#composer-to', 'can@acme.com.tr');
    await app.type('#composer-body', 'Toplantı 15:00');
    await app.settle();
    const before = app.seen.length;
    await tap(app, '.composer button[type="submit"]');
    // the next run by itself is 30 s away
    await sent(app, 'GET', new RegExp(`^/v1/accounts/${ACC}/changes`), before);
  } },
  onVisible: { async probe(app) {
    // Twelve newer messages wait in another folder: only the list on screen makes the old one's preview come first.
    let release: () => void = () => undefined;
    const shown = new Promise<void>((res) => { release = res; });
    app.net.routes?.unshift({ method: 'POST', path: `/v1/accounts/${ACC}/envelopes`, async answer(s) {
      if ((s.body as { parts: string }).parts === 'headers') await shown;
      return app.box.envelopes(s);
    } });
    await tap(app, '[data-view="review"]');
    app.box.deliver(
      mail('m-old', '2026-12-01T09:00:00Z', [INBOX]),
      ...Array.from({ length: 12 }, (_, i) => mail(`m-new-${i}`, `2026-12-22T09:00:${10 + i}Z`, [ARCHIVE])),
    );
    const before = app.seen.length;
    await act(async () => app.c.online());
    await need(app, row('m-old'));
    await app.settle();
    release();
    const previews = () => app.seen.slice(before).filter((s) => (s.body as { parts?: string } | undefined)?.parts === 'preview');
    await app.until(() => previews().length > 0);
    expect((previews()[0]?.body as { message_ids: string[] } | undefined)?.message_ids).toContain('m-old');
  } },
  screener: { async probe(app) {
    app.net.routes?.push({ method: 'POST', path: '/v1/classifications/m-first/override', answer: () => (
      { message_id: 'm-first', decision: 'pending', reasons: [], provenance: 'model', screener: 'allow' }) });
    await app.openSettings();
    await tap(app, '#screener-enabled');
    await app.backToMail();
    await tap(app, '[data-view="screener"]');
    // received after the switch, from a sender the user does not know
    app.box.deliver(mail('m-first', new Date(Date.now() + 60_000).toISOString(), [INBOX], { from: { name: '', address: 'yeni@example.net' } }));
    await act(async () => app.c.online());
    await tap(app, '[data-action="screener-allow"][data-message-id="m-first"]:not(:disabled)');
    expect((await sent(app, 'POST', /^\/v1\/classifications\/m-first\/override$/)).body).toEqual({ kind: 'screener_allow' });
  } },
  actionViews: { async probe(app) {
    app.net.routes?.push({ method: 'POST', path: override, answer: () => (
      { message_id: TASK, decision: 'important', reasons: [], provenance: 'user_override' }) });
    await tap(app, '[data-view="action_required"]');
    await tap(app, `[data-action="task-correction"][data-message-id="${TASK}"]`);
    expect((await sent(app, 'POST', override)).body).toEqual({ kind: 'task_correction', tasks: ['action_required'] });
  } },
  library: { async probe(app) {
    await tap(app, '[data-section="library"] [data-library="boxes"]');
    await sent(app, 'GET', /^\/v1\/smart-boxes$/);
  } },
  // the notice of an action outlives the workspace's screen (P22.02)
  notices: { async probe(app) {
    await tap(app, `[data-select="${TASK}"]`);
    await tap(app, '.mail-list .mail-actions [data-action="archive"]');
    await app.openSettings();
    await need(app, '.mail-notice [data-action="undo"]');
  } },
  // the first new message on a device where nobody chose about notifications (P22.02)
  notifyQuestion: { options: { adapter: announced.adapter }, features: [], async probe(app) {
    app.box.deliver(mail('m-ask', new Date(Date.now() + 60_000).toISOString(), [INBOX]));
    await act(async () => app.c.online());
    await tap(app, '.mail-prompt [data-action="notify-later"]');
  } },
  onSettings: { async probe(app) {
    await tap(app, '[data-action="settings"]');
    await need(app, '.settings');
  } },
  smartBoxes: { async probe(app) {
    await tap(app, '[data-library="boxes"]');
    await sent(app, 'GET', /^\/v1\/smart-boxes$/);
  } },
  senders: { async probe(app) {
    await tap(app, '[data-action="compose"]');
    await sent(app, 'GET', new RegExp(`^/v1/accounts/${ACC}/sender-addresses$`));
    await need(app, '#composer-from');
    expect(app.el.querySelector('#composer-from')?.textContent).toContain('satis@example.org');
  } },
  addresses: { async probe(app) {
    await sent(app, 'GET', new RegExp(`^/v1/accounts/${ACC}/sender-addresses$`));
    await app.until(() => app.el.querySelector('.tree-mailbox-name')?.textContent === 'me@example.org');
    expect(app.el.querySelector('.tree-mailbox-name')?.textContent).toBe('me@example.org');
  } },
  reminders: { async probe(app) {
    await tap(app, '[data-library="snoozed"]');
    await need(app, 'section.reminders[data-reminders="ready"]');
    for (const path of [/^\/v1\/reminders$/, /^\/v1\/sends\/scheduled$/, /^\/v1\/me\/working-hours$/]) await sent(app, 'GET', path);
    await tap(app, '[data-view="all"]');
    await tap(app, row(TASK));
    await tap(app, '[data-action="snooze"]');
    await tap(app, '[data-reminder-picker="snooze"] [data-preset]');
    expect((await sent(app, 'POST', /^\/v1\/reminders$/)).body).toMatchObject({ kind: 'snooze', message_id: TASK });
  } },
  actions: { async probe(app) {
    await tap(app, `[data-select="${TASK}"]`);
    await tap(app, '.mail-list .mail-actions [data-action="archive"]');
    expect((await sent(app, 'POST', /^\/v1\/actions$/)).body).toEqual({ account_id: ACC, action: 'archive', message_ids: [TASK] });
  } },
  // the older screens hand the reader an Archive button of its own; in the workspace it is the action bar over the reader
  onArchive: { async probe(app) {
    await tap(app, row(TASK));
    const before = app.seen.length;
    await tap(app, '.workspace-reader .mail-actions [data-action="archive"]');
    await sent(app, 'POST', /^\/v1\/actions$/, before);
  } },
  // the mailbox of the message, with its own address: its mail is to "you" (P22.04)
  account: { async probe(app) {
    await tap(app, row(TASK));
    await app.until(() => app.el.querySelector('.reader-to')?.textContent === 'To: youme@example.org');
    expect(app.el.querySelector('.reader-to')?.textContent).toBe('To: youme@example.org');
  } },
  // what the open message offers is in the bar over it (P22.04)
  onTools: { async probe(app) {
    await tap(app, row(TASK));
    await need(app, '.reader-message[data-reader="ready"]');
    await app.onOpen('source');
    await sent(app, 'GET', new RegExp(`/messages/${TASK}/stream-grant\\?target=raw$`));
  } },
  health: { async probe(app) {
    await need(app, '[data-sync-foot][data-level="ok"]');
    app.net.online = false;
    await act(async () => app.c.online());
    await need(app, '.sync-health[data-level="offline"] [data-action="sync-retry"]:not(:disabled)');
    app.net.online = true;
    const before = app.seen.length;
    await app.press('[data-action="sync-retry"]');
    await sent(app, 'GET', new RegExp(`^/v1/accounts/${ACC}/changes`), before);
    await need(app, '[data-sync-foot][data-level="ok"]');
  } },
  search: { async probe(app) {
    await app.openSearch();
    await app.type('#mail-search-text', 'fatura');
    await tap(app, '[data-action="search"]');
    expect((await sent(app, 'POST', /^\/v1\/search$/)).body).toMatchObject({ account_ids: [ACC], text: 'fatura' });
  } },
  // a search result that is not on this device: its headers are read once, when it is opened
  readEnvelope: { async probe(app) {
    app.net.routes?.push({ method: 'POST', path: '/v1/search', answer: () => ({ complete: true, hits: [{
      account_id: ACC, message_id: 'm-far', thread_id: 't-far', received_at: '2024-01-01T00:00:00Z', sender: 'Arşiv', subject: 'Eski fatura', seen: true,
    }] }) });
    await app.openSearch();
    await app.type('#mail-search-text', 'fatura');
    await tap(app, '[data-action="search"]');
    await tap(app, row('m-far'));
    expect((await sent(app, 'POST', new RegExp(`^/v1/accounts/${ACC}/envelopes$`), app.seen.findIndex((s) => s.path === '/v1/search'))).body)
      .toMatchObject({ message_ids: ['m-far'] });
  } },
  attachmentFiles: { async probe(app) {
    await tap(app, row(TASK));
    await tap(app, '[data-part-id="2"] [data-action="attachment-save"]');
    await sent(app, 'GET', new RegExp(`/messages/${TASK}/stream-grant\\?target=attachment&part_id=2$`));
    await sent(app, 'GET', new RegExp(`/messages/${TASK}/attachments/2\\?grant=grant-attachment$`));
  } },
  remoteContent: { async probe(app) {
    await tap(app, row(TASK));
    await tap(app, '[data-action="load-remote"]');
    await sent(app, 'GET', new RegExp(`/messages/${TASK}/remote-images/0$`));
  } },
  drafts: { async probe(app) {
    await tap(app, '[data-action="compose"]');
    await app.type('#composer-body', 'Kendiliğinden kaydedilir');
    expect((await sent(app, 'POST', /^\/v1\/drafts$/)).body).toMatchObject({ account_id: ACC, content: { body_text: 'Kendiliğinden kaydedilir' } });
  } },
  // Undo in the outgoing bar (P21.06) opens the draft again
  reopen: { async probe(app) {
    await tap(app, '[data-action="compose"]');
    await app.type('#composer-to', 'can@acme.com.tr');
    await app.type('#composer-body', 'Geri gelsin');
    await app.settle();
    await tap(app, '.composer button[type="submit"]');
    await tap(app, '.outgoing [data-action="undo-send"]');
    await need(app, '.composer[data-composer="editing"]');
    expect(app.el.querySelector<HTMLTextAreaElement>('#composer-body')?.value).toBe('Geri gelsin');
  } },
  // the click of a new-mail notification opens its message (P21.09)
  arrivals: { options: { adapter: announced.adapter }, features: [], async probe(app) {
    await (app.store as unknown as MailStoreCaller).call('setSetting', 'notify.new_mail', true);
    app.box.deliver(mail('m-new', new Date(Date.now() + 60_000).toISOString(), [INBOX]));
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    await act(async () => app.c.online());
    await app.until(() => announced.shown.length > 0);
    await act(async () => announced.shown[0]?.onclick?.());
    await need(app, '.reader-message[data-message-id="m-new"]');
  } },
  commands: { async probe(app) {
    await tap(app, row(TASK));
    await act(async () => void document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true })));
    await need(app, '.command-palette');
    await app.settle();
    const before = app.seen.length; // opening the message marked it read
    await tap(app, '.command-palette [data-command="mail.archive"]');
    expect((await sent(app, 'POST', /^\/v1\/actions$/, before)).body).toMatchObject({ action: 'archive', message_ids: [TASK] });
  } },
  ai: { notWired: 'no server offers AI until a BYOK provider adapter exists', until: 'P13.14' },
};

const asks = (method: string, path: RegExp): Probe => ({ probe: async (app) => void (await sent(app, method, path)) });

/** A list of the member, not of an organization. */
const ofMember = (path: string): Probe => ({ async probe(app) {
  await app.until(() => app.seen.some((s) => s.method === 'GET' && s.path === path));
  expect(app.seen.some((s) => s.method === 'GET' && s.path === path), path).toBe(true);
} });

/** Probed one after the other on one open Settings screen. */
const SETTINGS: Record<SettingsCapability, Probe> = {
  surface: { probe: (app) => need(app, '[data-push-mode]') },
  notifications: asks('GET', /^\/v1\/me\/notification-previews$/),
  ai: asks('GET', /^\/v1\/ai\/consent$/),
  byok: asks('GET', /^\/v1\/ai\/byok-keys$/),
  senders: asks('GET', new RegExp(`^/v1/accounts/${ACC}/sender-addresses$`)),
  developer: asks('GET', /^\/v1\/agent-grants/),
  telemetry: asks('GET', /^\/v1\/telemetry\/consent$/),
  plan: asks('GET', /^\/v1\/entitlements$/),
  security: ofMember('/v1/sessions'),
  approvals: ofMember('/v1/approvals'),
  reading: { async probe(app) {
    await need(app, '#mark-read-preference');
    await need(app, '#screener-enabled');
    await need(app, '#working-hours-enabled');
  } },
  push: { async probe(app) {
    await tap(app, '[data-push-device] button');
    await sent(app, 'PUT', /^\/v1\/devices\/[^/]+\/push$/);
  } },
  accountData: { async probe(app) {
    await tap(app, '[data-action="data-export"]');
    await sent(app, 'POST', /^\/v1\/privacy\/export$/);
  } },
  newMail: { async probe(app) {
    await tap(app, 'input[name="notify-new-mail"]:not(:disabled)');
    await need(app, 'input[name="notify-new-mail"]:checked');
  } },
  disconnect: { async probe(app) {
    await tap(app, '[data-action="mailbox-disconnect"]');
    await tap(app, '[data-action="mailbox-disconnect-confirm"]');
    await sent(app, 'DELETE', new RegExp(`^/v1/accounts/${ACC}$`));
  } },
};

// ------------------------------------------------------------------------------------------------- open tasks

const doc = (path: string) => readFileSync(join(__dirname, '../../..', path), 'utf8');

/** Task ID → whether every place that lists it has its box open. */
function taskBoxes(...texts: string[]): Map<string, boolean> {
  const open = new Map<string, boolean>();
  for (const m of texts.join('\n').matchAll(/^\s*- \[(.)\][^*\n]*\*\*(P\d+\.\d+[a-z]?) —/gm)) {
    const id = m[2] ?? '';
    open.set(id, (open.get(id) ?? true) && m[1] === ' ');
  }
  return open;
}

/** The `notWired` entries whose reason or task does not hold, each named by its capability. */
function brokenPromises(registry: Record<string, Entry>, boxes: ReadonlyMap<string, boolean>): string[] {
  return Object.entries(registry).flatMap(([capability, e]) => {
    if ('probe' in e) return [];
    if (e.notWired.trim() === '') return [`${capability}: no reason`];
    const open = boxes.get(e.until);
    return open ? [] : [`${capability}: ${e.until} is ${open === undefined ? 'unknown' : 'closed'}`];
  });
}

// ------------------------------------------------------------------------------------------------------ tests

const TIMEOUT = 30_000;
const probes = Object.entries(REGISTRY).flatMap(([name, e]) => ('probe' in e ? [[name, e] as const] : []));

afterEach(() => vi.restoreAllMocks());

describe('every capability is wired in the real app (P21.01)', () => {
  it.each(probes)('%s', async (_name, { probe, options, features }) => {
    await probe(await world(options, features ? { features } : {}));
  }, TIMEOUT);

  it('settings: every source', async () => {
    const app = await world({
      adapter: {
        ...announced.adapter,
        capabilities: { ...announced.adapter.capabilities, webPush: true },
        registerServiceWorker: async () => 'registered',
        subscribePush: async () => ({ endpoint: 'https://push.example.net/1', keys: { p256dh: 'p', auth: 'a' } }),
      },
    }, { features: [], push: { web_push: true, mobile: 'none', vapid_public_key: btoa(`\u0004${'k'.repeat(64)}`).replace(/=+$/, '') } });
    app.seen.length = 0;
    await app.openSettings();
    const failed: string[] = [];
    for (const [name, { probe }] of Object.entries(SETTINGS)) {
      await probe(app).catch((e: unknown) => failed.push(`settings.${name}: ${(e as Error).message}`));
    }
    expect(failed).toEqual([]);
  }, TIMEOUT);
});

describe('the action views belong to a server that sorts mail (P21.11)', () => {
  afterEach(() => {
    vi.doUnmock('../src/features/mail/SignedInMail');
    vi.resetModules();
  });

  it.each([[['classification'], true], [[], false]])('features %j: actionViews handed over = %s', async (features, handed) => {
    vi.resetModules();
    const props: SignedInMailProps[] = [];
    vi.doMock('../src/features/mail/SignedInMail', async (load) => {
      const real = await load<typeof import('../src/features/mail/SignedInMail')>();
      return { ...real, SignedInMail: (p: SignedInMailProps) => {
        props.push(p);
        return <real.SignedInMail {...p} />;
      } };
    });
    const { App } = await import('../src/app/App');
    await world({ app: App }, { features });
    expect(props.length).toBeGreaterThan(0);
    expect(props.every((p) => (p.actionViews !== undefined) === handed && p.classification === handed)).toBe(true);
  }, TIMEOUT);
});

describe('a capability that is not wired names an open task (P21.01)', () => {
  it('holds for the registry', () => {
    expect(brokenPromises(REGISTRY, taskBoxes(doc('TODO.md'), doc('docs/todo/open-detail.md')))).toEqual([]);
  });

  it('names the capability of a closed, skipped or unknown task and of a missing reason', () => {
    const boxes = taskBoxes(
      '- [ ] ⛓P1.01,P1.02 **P1.03 — Open.**\n- [x] **P1.01 — Closed.** see **P1.03 — Open.**\n- [~] **P1.02 — Skipped.**\n- [ ] **P1.04 — Open here.**',
      '- [x] **P1.04 — Closed there.**',
    );
    const entry = (until: `P${number}.${string}`, notWired = 'later'): Entry => ({ notWired, until });
    expect(brokenPromises({
      open: entry('P1.03'), closed: entry('P1.01'), skipped: entry('P1.02'), split: entry('P1.04'), unknown: entry('P1.99'), silent: entry('P1.03', ' '),
    }, boxes)).toEqual([
      'closed: P1.01 is closed', 'skipped: P1.02 is closed', 'split: P1.04 is closed', 'unknown: P1.99 is unknown', 'silent: no reason',
    ]);
  });
});

describe('proof by violation (P21.01)', () => {
  afterEach(() => {
    vi.doUnmock('../src/features/mail/SignedInMail');
    vi.resetModules();
  });

  it('a mail area that lost the screener fails the screener probe', async () => {
    vi.resetModules();
    vi.doMock('../src/features/mail/SignedInMail', async (load) => {
      const real = await load<typeof import('../src/features/mail/SignedInMail')>();
      // the real mail area below the real app; only this one source gets lost on the way
      return { ...real, SignedInMail: (p: SignedInMailProps) => <real.SignedInMail {...p} screener={undefined as never} /> };
    });
    const { App } = await import('../src/app/App');
    const app = await world({ app: App });
    await expect((REGISTRY.screener as Probe).probe(app)).rejects.toThrow('the app shows no #screener-enabled');
    await app.backToMail();
    // the rest of the area works: it is the screener that is missing
    await (REGISTRY.actionViews as Probe).probe(app);
  }, TIMEOUT);
});
