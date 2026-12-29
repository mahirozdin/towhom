// SPDX-License-Identifier: AGPL-3.0-only
// The browser driver of a live acceptance run (P23.01c, docs/development/live-mvp/p23-live-acceptance.md): the shipped web
// client and the desktop shell in front of a REAL mailbox. Whatever a run opens, changes, sends or photographs goes through
// here, because a mistake would touch or show somebody's mail:
//   * openMessage and act work only once "When I open a message" was set to manual and read back in this profile: the
//     default marks a message read, and archiving opens the next one, which is usually real mail;
//   * act, pressKey, reply, pressFile, openMessage, openNotified, openDraft, attach, discard and send check their target and press the button in one task of the page: nothing can be rendered in between;
//   * compose writes the subject first: autosave could otherwise put an untagged draft into the mailbox;
//   * shot hides everything, shows only what is proven (our tagged mail, the app's own texts), looks again after the picture
//     was taken, and only then writes the file. What appears in between was never shown, so it is hidden.
// A message is ours when its subject starts with `[ToWhom test]` after reply and forward prefixes, and its sender, where the
// app shows an address, is the live account or the peer. Errors name the rule that refused, never what was on the screen.
// tests/live-support.test.tsx runs all of this over the real <App/>; infra/compose/live/live.sh walk runs it live.
import { X509Certificate, createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { connect } from 'node:tls';
import { chromium, expect, request, type Page } from '@playwright/test';
import en from '../src/i18n/locales/en.json' with { type: 'json' };
import tr from '../src/i18n/locales/tr.json' with { type: 'json' };
import { chromePath } from './browsers';
import { CLIENT, launchShell, shellEnv, virtualDisplay } from './electron-support';

export const TAG = '[ToWhom test]';
/** The reply and forward prefixes of src/composer/reply.ts (infra/scripts/test_live_kit.py compares the two). */
const PREFIX = /^(?:\s*(?:re|fwd?|aw|wg|ynt|[iİ]\u0307?lt)\s*(?:\[\d+\])?\s*:\s*)+/iu;

/** What this file needs of a page; the test gives one over jsdom. */
export type LivePage = Pick<Page, 'evaluate' | 'click' | 'fill' | 'selectOption' | 'waitForSelector' | 'waitForTimeout' | 'frames' | 'screenshot' | 'setInputFiles'>;

export class LiveRefusal extends Error {
  override name = 'LiveRefusal';
}

const refuse = (reason: string): never => {
  throw new LiveRefusal(reason);
};

/** The two addresses of the run, from live_env.py. */
export function ownAddresses(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const own = [env['TOWHOM_LIVE_GMAIL_ADDRESS'], env['TOWHOM_LIVE_PEER_ADDRESS']].map((a) => a?.toLowerCase() ?? '');
  return own.every((a) => a.includes('@')) ? own : refuse('the addresses of the run are missing (start it with live.sh walk)');
}

// ---------------------------------------------------------------------------------------------------------------------
// In the page

const ACTIONS = ['archive', 'trash', 'star', 'unstar', 'read', 'unread', 'move'] as const;
export type LiveAction = (typeof ACTIONS)[number];

/** As a Turkish Q keyboard types them (P21.10): `#` is AltGr+3. */
const KEYS = { E: { key: 'e', code: 'KeyE' }, '#': { key: '#', code: 'Digit3', modifierAltGraph: true } } as const;
export type LiveKey = keyof typeof KEYS;

type Task =
  | { do: 'open'; subject: string }
  | { do: 'notified'; subject: string }
  | { do: 'draft'; subject: string }
  | { do: 'act'; press: string }
  | { do: 'key'; key: LiveKey }
  | { do: 'composer'; press: string | null }
  | { do: 'send'; press: string }
  | { do: 'cover' | 'check'; app: readonly string[]; frames: readonly string[] }
  | { do: 'uncover' };
type Job = Task & { keys: typeof KEYS; tag: string; prefix: string; own: readonly string[] };
/** `ok`, `absent` (the button is not there now), or why it was refused. */
type Answer = string;

/** Runs in the page: Playwright sends its source, so it uses nothing from outside. One task: no render happens within it. */
export function inPage(job: Job): Answer {
  const all = (selector: string, root: ParentNode = document) => [...root.querySelectorAll<HTMLElement>(selector)];
  const prefix = new RegExp(job.prefix, 'iu');
  const tagged = (subject: string | null | undefined) => (subject ?? '').trimStart().replace(prefix, '').startsWith(job.tag);
  /** `Name <address>` or an address alone, and it is one of the two. */
  const isOwn = (raw: string | null | undefined) => {
    const address = (/^[^<>]*<([^<>]+)>$/.exec((raw ?? '').trim())?.[1] ?? raw ?? '').trim().toLowerCase();
    return job.own.includes(address);
  };
  const holdsAddress = (text: string | null | undefined) => job.own.some((a) => (text ?? '').toLowerCase().includes(a));
  /** The sender of an expanded message: its address stands beside the name, or in place of a missing one. */
  const fromUs = (card: Element) =>
    isOwn(card.querySelector('.reader-address')?.getAttribute('data-sender-address') ?? card.querySelector('.reader-from b')?.textContent);
  /** The message the reader was opened for: the only one of a conversation whose subject its heading shows. */
  const openedCard = (reader: Element) => {
    const cards = all('.reader-message', reader);
    const current = all('.mail-list .inbox-row[aria-current="true"][data-message-id]')[0]?.dataset['messageId'];
    return cards.find((c) => c.dataset['messageId'] === current) ?? (cards.length === 1 && current === undefined ? cards[0] : undefined);
  };
  const press = (button: HTMLElement | null | undefined): Answer => {
    if (!button) return 'absent';
    if (button.matches(':disabled, [aria-disabled="true"]')) return 'the button is off';
    button.click();
    return 'ok';
  };

  if (job.do === 'open' || job.do === 'notified') {
    const rows = all('.mail-list button.inbox-row[data-message-id]').filter((r) => {
      const subject = r.querySelector('.inbox-subject')?.textContent;
      return tagged(subject) && subject?.includes(job.subject) && isOwn(r.querySelector('.inbox-sender')?.getAttribute('title'));
    });
    if (rows.length > 1) return 'more than one tagged row has this subject';
    if (job.do === 'open') return press(rows[0]);
    // the app names the message in the tag of its notification; another one may have come for somebody's mail meanwhile
    const shown = (globalThis as { __shown?: { tag: string | undefined; onclick: (() => void) | null }[] }).__shown ?? [];
    const [ours, second] = shown.filter((n) => n.tag !== undefined && n.tag === rows[0]?.dataset['messageId']);
    if (second) return 'more than one notification is for this message';
    if (!ours?.onclick) return 'absent';
    ours.onclick();
    return 'ok';
  }

  if (job.do === 'draft') {
    const rows = all('.draft-list [data-draft-id]').filter((r) => {
      const subject = r.querySelector('.inbox-subject')?.textContent;
      return tagged(subject) && subject?.includes(job.subject);
    });
    return rows.length > 1 ? 'more than one tagged draft has this subject' : press(rows[0]?.querySelector<HTMLElement>('button.inbox-row'));
  }

  if (job.do === 'act' || job.do === 'key') {
    if (all('.mail-actions-bulk').length > 0) return 'rows are ticked: the action would not be for the open message';
    const [reader, second] = all('article.reader');
    if (!reader || second) return 'not exactly one message is open';
    if (!tagged(reader.querySelector('#reader-subject')?.textContent)) return 'the open message is not a tagged one';
    // of a conversation the action changes the opened message only: the current row says which one that is
    const card = openedCard(reader);
    if (!card) return 'which message is open is not certain';
    if (!fromUs(card)) return 'the open message is not from the live account or the peer';
    if (job.do === 'act') return press(document.querySelector<HTMLElement>(job.press));
    if (all('form.composer, [aria-modal="true"]').length > 0) return 'something else takes the keys';
    document.body.dispatchEvent(new KeyboardEvent('keydown', { ...job.keys[job.key], bubbles: true, cancelable: true }));
    return 'ok';
  }

  if (job.do === 'send' || job.do === 'composer') {
    const [form, second] = all('form.composer');
    if (!form || second) return 'not exactly one composer is open';
    if (!tagged(form.querySelector<HTMLInputElement>('#composer-subject')?.value)) return 'the subject has no tag';
    if (job.do === 'composer') return job.press === null ? 'ok' : press(form.querySelector<HTMLElement>(job.press));
    const field = (name: string) => form.querySelector(`[data-field="${name}"]`);
    if (!field('to')?.hasAttribute('data-value')) return 'the recipients cannot be read';
    const written = ['to', 'cc', 'bcc'].flatMap((name) => (field(name)?.getAttribute('data-value') ?? '').split(/[,;\n]/)).map((a) => a.trim()).filter((a) => a !== '');
    if (written.length === 0) return 'there is no recipient';
    if (!written.every(isOwn)) return 'a recipient is neither the live account nor the peer';
    return press(form.querySelector<HTMLElement>(job.press));
  }

  const SHOWN = 'data-live-shown';
  if (job.do === 'cover' || job.do === 'uncover') {
    document.querySelector('style[data-live-cover]')?.remove();
    for (const el of all(`[${SHOWN}]`)) el.removeAttribute(SHOWN);
  }
  if (job.do === 'uncover') return 'ok';

  // The parts of the app that show a message, and the element that says which one. One without that element, or a message
  // outside them, is a page this function does not know.
  const UNITS = [['.inbox-item', '.inbox-subject'], ['article.reader', '#reader-subject'], ['form.composer', '#composer-subject'], ['[data-send]', '.outgoing-about strong']] as const;
  const proven = new Set<Element>();
  /** Messages whose own subject and sender are proven: by their row, or by the reader opened for them. */
  const provenIds = new Set<string | undefined>();
  for (const [unit, subject] of UNITS) {
    for (const el of all(unit)) {
      const at = el.querySelector(subject);
      if (!at) return `a ${unit} has no ${subject}`;
      const received = el.querySelector('.inbox-row[data-message-id]');
      if (tagged(at instanceof HTMLInputElement ? at.value : at.textContent)
        && (!received || isOwn(received.querySelector('.inbox-sender')?.getAttribute('title')))) {
        proven.add(el);
        const message = received ?? (unit === 'article.reader' ? openedCard(el) : null);
        if (message) provenIds.add((message as HTMLElement).dataset['messageId']);
      }
    }
  }
  const units = UNITS.map(([unit]) => unit).join();
  if (all('[data-message-id], [data-draft-id]').some((el) => !el.closest(units))) return 'a message stands where none is expected';
  if (!document.querySelector('#app-root, [data-session], .signin')) return 'this is not a page of the app';

  // The app's own texts; a placeholder stands for a number only, whatever else it could be is not the app's.
  const exact = new Set<string>();
  const patterns: RegExp[] = [];
  for (const text of job.app) {
    if (!/\{\w+\}/.test(text)) exact.add(text.trim());
    else patterns.push(new RegExp(`^${text.trim().split(/\{\w+\}/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\d.,]+')}$`));
  }
  const ofTheApp = (text: string) => /^[\d\s.,:%()+/·•…–-]{1,4}$/.test(text) || exact.has(text) || patterns.some((p) => p.test(text));
  const framesClean = job.frames.length === all('iframe').length && !job.frames.some(holdsAddress);

  const allowed = new Set<Element>();
  const visit = (el: Element, ours: boolean): void => {
    const unit = el.matches(units);
    if (unit && !proven.has(el)) return;
    const mine = ours || unit;
    // never shown, not even with tagged mail: the mailbox's name, other people, the user's signature, messages of a
    // conversation whose own subject and sender are not proven (the heading speaks for the opened one only)
    if (el.matches('.inbox-account, .reader-account, .recipient-suggestions, .composer-signature, .reader-collapsed') || (el.matches('.reader-message') && !(provenIds.has((el as HTMLElement).dataset['messageId']) && fromUs(el)))) return;
    const children = [...el.children];
    if (holdsAddress(el.textContent) && !children.some((c) => holdsAddress(c.textContent))) return; // also one cut into pieces
    const own = [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent?.trim() ?? '').filter((s) => s !== '');
    let fine = mine || el.tagName === 'KBD' || own.every(ofTheApp);
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const silent = el instanceof HTMLInputElement && ['checkbox', 'radio', 'button', 'range'].includes(el.type);
      fine = silent || el.value === '' || (mine && !holdsAddress(el.value));
    } else if (el instanceof HTMLSelectElement) {
      fine = [...el.selectedOptions].every((o) => ofTheApp(o.textContent?.trim() ?? ''));
    } else if (el.matches('iframe')) fine = mine && framesClean;
    else if (el.matches('img, video, canvas, object, embed')) fine = mine;
    if (fine) allowed.add(el);
    for (const c of children) visit(c, mine);
  };
  visit(document.documentElement, false);

  if (job.do === 'cover') {
    // what the app itself hides stays hidden
    const marked = [...allowed].filter((el) => getComputedStyle(el).visibility === 'visible');
    for (const el of marked) el.setAttribute(SHOWN, '');
    const style = document.createElement('style');
    style.setAttribute('data-live-cover', '');
    style.textContent = `*, *::before, *::after { transition: none !important; animation: none !important }
      *:not([${SHOWN}]) { visibility: hidden !important } [${SHOWN}] { visibility: visible !important }`;
    document.head.append(style);
  }
  const probe = document.createElement('div');
  document.body.append(probe);
  const covered = getComputedStyle(probe).visibility === 'hidden';
  probe.remove();
  if (!covered) return 'the page cannot be covered';
  return all(`[${SHOWN}]`).every((el) => allowed.has(el)) ? 'ok' : 'changed';
}

const run = (page: LivePage, own: readonly string[], task: Task): Promise<Answer> =>
  page.evaluate(inPage, { ...task, keys: KEYS, tag: TAG, prefix: PREFIX.source, own } as Job);

/** Asks until the answer is not `absent` any more. */
async function pressed(page: LivePage, own: readonly string[], task: Task, what: string, tries = 50): Promise<void> {
  for (let i = 0; ; i++) {
    const answer = await run(page, own, task);
    if (answer === 'ok') return;
    if (answer !== 'absent' || i >= tries) refuse(`${what}: ${answer}`);
    await page.waitForTimeout(100);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Where things are in the sidebar (P24.07)

/** The row of a mailbox, which says how it is connected. */
export const MAILBOX = '[data-section="accounts"] [data-account]';
/** A folder of the provider that is no box of its own; `data-folder-id` names it while one mailbox has it. */
export const FOLDER = '[data-section="provider-folders"] [data-kind="group"]';
/** The boxes of all mailboxes, by the role of the folder they show. */
const BOX = { inbox: 'all', sent: 'sent', archive: 'archive', junk: 'junk', trash: 'trash' } as const;
/** Opens the inbox, Sent, Archive, Spam or Trash. */
export const openFolder = (page: LivePage, role: keyof typeof BOX): Promise<void> => page.click(`.tree-item[data-view="${BOX[role]}"]`, { timeout: 120_000 });

// ---------------------------------------------------------------------------------------------------------------------
// What a step of a run does

/** The pages whose profile was seen to leave mail unread when it is opened. */
const manual = new WeakSet<LivePage>();
const needManual = (page: LivePage) => {
  if (!manual.has(page)) refuse('"When I open a message" was not set to manual in this profile (requireManualMarkOnOpen)');
};

/** Sets "When I open a message" to manual in Settings and reads it back from the device. Per profile: web and desktop each. */
export async function requireManualMarkOnOpen(page: LivePage): Promise<void> {
  const choice = '#mark-read-preference';
  await page.click('[data-action="settings"]');
  await page.click('[data-settings-page="reading"]');
  await page.waitForSelector(choice);
  await page.selectOption(choice, 'manual');
  // the page asks the device again when it opens
  await page.click('[data-settings-page="appearance"]');
  await page.waitForSelector(choice, { state: 'detached' });
  await page.click('[data-settings-page="reading"]');
  await page.waitForSelector(choice);
  const kept = await page.evaluate((s) => document.querySelector<HTMLSelectElement>(s)?.value, choice);
  if (kept !== 'manual') refuse('"When I open a message" was not kept as manual');
  await page.click('[data-action="settings-back"]');
  manual.add(page);
}

/** Opens the one tagged message whose subject contains `subject`. */
export async function openMessage(page: LivePage, subject: string, own = ownAddresses()): Promise<void> {
  needManual(page);
  await pressed(page, own, { do: 'open', subject }, 'open');
}

/** Takes the place of the system's notifications and remembers them; `openNotified` clicks one. */
export async function recordNotifications(page: LivePage & Pick<Page, 'addInitScript'>): Promise<void> {
  const record = () => {
    const shown: { title: string; tag: string | undefined; onclick: (() => void) | null }[] = [];
    class Recorded {
      static permission = 'granted';
      static requestPermission = async () => 'granted';
      readonly tag: string | undefined;
      onclick: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(readonly title: string, options?: { tag?: string }) {
        this.tag = options?.tag;
        shown.push(this);
      }
      close() {}
    }
    Object.assign(globalThis, { Notification: Recorded, __shown: shown });
  };
  await page.addInitScript(record);
  await page.evaluate(record);
}
export const notified = (page: LivePage) => page.evaluate(() => (globalThis as unknown as { __shown: unknown[] }).__shown.length);

/** Clicks the one notification of the one tagged message whose subject contains `subject`; its row is in the list. */
export async function openNotified(page: LivePage, subject: string, own = ownAddresses()): Promise<void> {
  needManual(page);
  await pressed(page, own, { do: 'notified', subject }, 'notification');
}

/** The only way to change a message: the open one, checked in the same moment. `folder`: for `move`, the folder ID or `role:inbox`. */
export async function act(page: LivePage, action: LiveAction, folder?: string, own = ownAddresses()): Promise<void> {
  needManual(page);
  if (!ACTIONS.includes(action) || (action === 'move') !== (folder !== undefined && /^(role:)?[\w-]+$/.test(folder))) refuse('no such action');
  const button = `.reader-bar [data-action="${action}"]`;
  const first = await run(page, own, { do: 'act', press: button });
  if (first === 'absent') { // in the More menu
    await pressed(page, own, { do: 'act', press: '.reader-bar [data-action="more"]' }, 'more', 0);
    await pressed(page, own, { do: 'act', press: button }, action);
  } else if (first !== 'ok') refuse(`${action}: ${first}`);
  const target = folder?.startsWith('role:') ? `[data-folder-target][data-role="${folder.slice('role:'.length)}"]` : `[data-folder-target="${folder}"]`;
  if (folder !== undefined) await pressed(page, own, { do: 'act', press: `.reader-bar ${target}` }, action);
}

/** A shortcut that changes the open message. */
export async function pressKey(page: LivePage, key: LiveKey, own = ownAddresses()): Promise<void> {
  needManual(page);
  await pressed(page, own, { do: 'key', key }, `key ${key}`);
}

/** Answers the open message; its composer opens. */
export async function reply(page: LivePage, own = ownAddresses()): Promise<void> {
  needManual(page);
  await pressed(page, own, { do: 'act', press: '.reply-actions [data-action="reply"]' }, 'reply');
}

/** Shows or saves a file of the open message. */
export async function pressFile(page: LivePage, name: string, what: 'preview' | 'save', own = ownAddresses()): Promise<void> {
  needManual(page);
  if (/["\\]/.test(name)) refuse('no such file name');
  const card = `article.reader .attachment:has(.attachment-open[title="${name}"])`;
  await pressed(page, own, { do: 'act', press: `${card} [data-action="attachment-${what}"]` }, `file ${what}`);
}

/** Goes on with the one tagged draft whose subject contains `subject`. */
export async function openDraft(page: LivePage, subject: string, own = ownAddresses()): Promise<void> {
  await page.click('[data-library="drafts"]');
  await pressed(page, own, { do: 'draft', subject }, 'draft');
  await page.waitForSelector('#composer-subject');
}

/** Puts files into the open tagged draft. */
export async function attach(page: LivePage, paths: string[], own = ownAddresses()): Promise<void> {
  await pressed(page, own, { do: 'composer', press: null }, 'attach', 0);
  await page.setInputFiles('#composer-attach', paths);
}

/** Deletes the open tagged draft. */
export async function discard(page: LivePage, own = ownAddresses()): Promise<void> {
  await pressed(page, own, { do: 'composer', press: '[data-action="composer-delete"]' }, 'discard', 0);
}

export interface LiveMail {
  subject: string;
  to: string;
  body: string;
}

/** Writes a new message: the subject first. */
export async function compose(page: LivePage, mail: LiveMail, own = ownAddresses()): Promise<void> {
  if (!mail.subject.startsWith(TAG)) refuse('the subject has no tag');
  if (!own.includes(mail.to.toLowerCase())) refuse('the recipient is neither the live account nor the peer');
  await page.click('.workspace-sidebar [data-action="compose"]');
  await page.waitForSelector('#composer-subject');
  await page.fill('#composer-subject', mail.subject);
  await page.fill('#composer-to', mail.to);
  await page.fill('#composer-body', mail.body);
}

/** Sends the open draft, also through the question before it; both presses are checked. */
export async function send(page: LivePage, own = ownAddresses()): Promise<void> {
  await pressed(page, own, { do: 'send', press: '[data-action="send"]' }, 'send', 0);
  for (let i = 0; i < 150; i++) {
    const step = await page.evaluate(() => document.querySelector('form.composer')?.getAttribute('data-composer') ?? 'gone');
    if (['gone', 'holding', 'queued'].includes(step)) return;
    if (step === 'review') await pressed(page, own, { do: 'send', press: '[data-action="confirm-send"]' }, 'send');
    await page.waitForTimeout(100);
  }
  refuse('send: the app did not take it');
}

/** What the app showed while the mail server was away and after (step 7). Only what it said during the outage counts as said. */
export class OutageWatch {
  /** When the app named the provider. */
  named: number | null = null;
  /** When the app last said, during the outage, that everything is up to date. */
  fine: number | null = null;
  fewest: number;
  private away = true;
  constructor(rows: number) {
    this.fewest = rows;
  }
  /** The server is about to be started again: what the app says from now on is late. */
  end(): void {
    this.away = false;
  }
  look(seen: { named: boolean; fine?: boolean; rows: number }, at = Date.now()): void {
    if (seen.named && this.away) this.named ??= at;
    if (seen.fine && this.away) this.fine = at;
    this.fewest = Math.min(this.fewest, seen.rows);
  }
}

const APP_TEXTS = [...Object.values(en), ...Object.values(tr)];

const REFUSED = [en, tr].map((texts) => texts['onboarding.connect.problem.refused']);

/** The app shows that the provider refuses the account: in the form, on the page after it, or in the mail. */
export const providerRefused = (page: LivePage): Promise<boolean> => page.evaluate((refused) =>
  document.querySelector('[data-connection="auth_required"], [data-section="accounts"] [data-state="auth_required"]') !== null
  || [...document.querySelectorAll('.onboarding [role="alert"]')].some((el) => refused.some((text) => el.textContent?.includes(text))), REFUSED);

/** The text of every frame in the page; a frame that cannot be read makes all of them hidden. */
async function frameTexts(page: LivePage): Promise<string[]> {
  const read = page.frames().slice(1).map((f) => f.evaluate(() => document.body.textContent ?? '').catch(() => null));
  return (await Promise.all(read)).filter((s) => s !== null);
}

/** A screenshot in which nothing but tagged mail and the app itself can be read, or no file. Returns its path. */
export async function shot(page: LivePage, name: string, dir = join(stateDir(), 'shots'), own = ownAddresses()): Promise<string> {
  if (!/^[a-z0-9-]+$/.test(name)) refuse('a screenshot is named with small letters, digits and hyphens');
  let answer: Answer = 'changed';
  try {
    for (let i = 0; i < 5 && answer === 'changed'; i++) {
      answer = await run(page, own, { do: 'cover', app: APP_TEXTS, frames: await frameTexts(page) });
      if (answer !== 'ok') continue;
      const picture = await page.screenshot();
      answer = await run(page, own, { do: 'check', app: APP_TEXTS, frames: await frameTexts(page) });
      if (answer !== 'ok') continue;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const path = join(dir, `${name}.png`);
      writeFileSync(path, picture, { mode: 0o600 });
      chmodSync(path, 0o600);
      return path;
    }
  } finally {
    await run(page, own, { do: 'uncover' });
  }
  return refuse(`no screenshot: ${answer}`);
}

// ---------------------------------------------------------------------------------------------------------------------
// The two surfaces

/** infra/compose/live/.state, from live.sh. */
export function stateDir(): string {
  return process.env['LIVE_STATE_DIR'] ?? refuse('LIVE_STATE_DIR is missing (start it with live.sh walk)');
}
const stateFile = (name: string) => readFileSync(join(stateDir(), name), 'utf8').trim();

export interface Surface {
  page: Page;
  close(): Promise<void>;
  /** Without a network, until it is called with false; it ends with the surface. */
  offline(on: boolean): Promise<void>;
}

/** The next opening of this surface starts as on a device that never saw the app. */
export const forgetProfile = (surface: 'web' | 'desktop') => rmSync(join(stateDir(), `profile-${surface}`), { recursive: true, force: true });

/** The browser and the shell get no mail credential. */
const withoutCredentials = (env: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(Object.entries(env).flatMap(([k, v]) => (v === undefined || k.startsWith('TOWHOM_LIVE_') ? [] : [[k, v]])));

const CONTINUE = '[data-action="signin-continue"]';
const SIGNED_IN = '[data-session="signed-in"]';

/** Goes on to the identity provider; a server that is new to this profile is shown first, with the field for the setup code. */
async function goOn(page: Page, left: () => Promise<boolean>): Promise<void> {
  const setup = page.locator('#signin-setup-code');
  // the page's own server names itself, and only then it is known whether it is new here (P22.37)
  await page.locator('[data-own-server="asking"]').waitFor({ state: 'detached', timeout: 30_000 });
  if (await setup.isVisible()) {
    await setup.fill(stateFile('setup-code'));
    await page.click(CONTINUE);
    return;
  }
  await page.click(CONTINUE);
  await expect.poll(async () => (await left()) || setup.isVisible(), { timeout: 30_000 }).toBe(true);
  if (await left()) return;
  await setup.fill(stateFile('setup-code')); // the server does not look at it once somebody signed in
  await page.click(CONTINUE);
}

/**
 * Accepts exactly the certificates the stack answers with: ToWhom's (signed by Caddy's own CA) and the identity provider's.
 * Playwright's `ignoreHTTPSErrors` does not reach the service worker, and without that the app cannot be opened offline.
 */
async function acceptCertificates(): Promise<string> {
  const { hostname, port } = new URL(stateFile('url'));
  const idp = /^idp=(\d+)$/m.exec(stateFile('ports'))?.[1];
  const pins = await Promise.all([port, idp].map(async (at) => {
    const raw = await new Promise<Buffer>((resolve, reject) => {
      const s = connect({ host: hostname, port: Number(at), servername: hostname, rejectUnauthorized: false }, () => {
        const { raw: der } = s.getPeerCertificate();
        s.destroy();
        resolve(der);
      });
      s.on('error', reject);
    });
    return createHash('sha256').update(new X509Certificate(raw).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  }));
  return `--ignore-certificate-errors-spki-list=${pins.join()}`;
}

/** The web client in Chromium. No remote-debugging port: Playwright talks to it over a pipe, so no other process can. */
export async function openWeb(): Promise<Surface> {
  const context = await chromium.launchPersistentContext(join(stateDir(), 'profile-web'), {
    args: [await acceptCertificates()], viewport: { width: 1440, height: 900 }, env: withoutCredentials(process.env),
    downloadsPath: join(stateDir(), 'downloads'), ...(chromePath ? { executablePath: chromePath } : {}),
  });
  const close = () => context.close();
  const offline = (on: boolean) => context.setOffline(on);
  try {
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(`${stateFile('url')}/`);
    await page.locator(`${SIGNED_IN}, ${CONTINUE}`).first().waitFor({ timeout: 60_000 });
    const signedIn = page.locator(SIGNED_IN);
    if (!await signedIn.isVisible()) await goOn(page, () => signedIn.isVisible());
    await signedIn.waitFor({ timeout: 60_000 });
    return { page, close, offline };
  } catch (e) {
    await close();
    throw e;
  }
}

/** Built once in a run of Playwright. */
let built = false;

/** The desktop shell with the official build of the client; the server is entered as a self-hosting user does (as in selfhost.spec.ts). */
export async function openDesktop(): Promise<Surface> {
  const url = stateFile('url');
  const work = stateDir();
  const dist = join(work, 'desktop-dist');
  for (const name of ['TOWHOM_BACKEND_ORIGIN', 'VITE_TOWHOM_BACKEND']) Reflect.deleteProperty(process.env, name);
  const { build } = await import('vite');
  if (!built) await build({ configFile: join(CLIENT, 'vite.config.ts'), root: CLIENT, logLevel: 'silent', build: { outDir: dist, emptyOutDir: true, sourcemap: false } });
  built = true;
  const x = await virtualDisplay();
  const browserSide = await request.newContext({ ignoreHTTPSErrors: true });
  const app = await launchShell(withoutCredentials(shellEnv({ dist, userData: join(work, 'profile-desktop'), page: '/index.html', work, display: x?.display ?? null })))
    .catch((e: unknown) => {
      x?.stop();
      throw e;
    });
  const close = async () => {
    await app.close().catch(() => undefined);
    await browserSide.dispose();
    x?.stop();
  };
  const offline = (on: boolean) => app.context().setOffline(on);
  try {
    await app.evaluate(({ session, shell }, host) => {
      // the certificate of the stack comes from Caddy's own CA: accepted for this host only
      session.defaultSession.setCertificateVerifyProc((req: { hostname: string }, callback: (result: number) => void) => callback(req.hostname === host ? 0 : -3));
      const opened: string[] = [];
      (globalThis as { __opened?: string[] }).__opened = opened;
      shell.openExternal = async (to: string) => void opened.push(to);
    }, new URL(url).hostname);
    const page = await app.firstWindow();
    await page.locator(`${SIGNED_IN}, ${CONTINUE}`).first().waitFor({ timeout: 60_000 });
    if (await page.locator(SIGNED_IN).isVisible()) return { page, close, offline };
    const opened = () => app.evaluate(() => (globalThis as { __opened?: string[] }).__opened ?? []);
    await page.click('[data-action="server-change"]');
    await page.fill('#signin-server-address', `${url}/api`);
    await page.press('#signin-server-address', 'Enter');
    await page.locator('.signin-server-summary[data-state="verified"]').waitFor({ timeout: 60_000 }); // the page reloads once
    await goOn(page, async () => (await opened()).length > 0);
    // the system browser: server → identity provider → server → towhom://auth/callback
    await expect.poll(async () => (await opened()).length, { timeout: 30_000 }).toBeGreaterThan(0);
    let next = (await opened())[0] ?? '';
    for (let hop = 0; hop < 6 && !next.startsWith('towhom:'); hop++) {
      const location = (await browserSide.get(next, { maxRedirects: 0 })).headers()['location'];
      next = new URL(location ?? refuse('the sign-in did not come back to the app'), next).href;
    }
    await app.evaluate(({ app: a }, to) => a.emit('open-url', { preventDefault: () => undefined }, to), next);
    await page.locator(SIGNED_IN).waitFor({ timeout: 60_000 });
    return { page, close, offline };
  } catch (e) {
    await close();
    throw e;
  }
}
