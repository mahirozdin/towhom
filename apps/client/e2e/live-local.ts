// SPDX-License-Identifier: AGPL-3.0-only
// The local mail server of the live acceptance (P23.05, P23.09, docs/development/live-mvp/p23-live-acceptance.md): a
// Stalwart with the synthetic users alice (the mailbox of the run) and bob, started by infra/compose/live/live.sh up --local.
// Wrong passwords, a password change, a stopped server and bulk actions would lock or change a real mailbox. So everything here
// refuses to work outside `live.sh walk --local`, and it reaches the server only through the container of that stack.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { CLIENT } from './electron-support';
import { stateDir } from './live-support';

export const USER = 'alice@towhom.test';
export const PEER = 'bob@towhom.test';
export const OWN: readonly string[] = [USER, PEER];
export const HOST = 'mail.towhom.test';
const PROJECT = 'towhom-live-local';

function local(name: string): string {
  if (process.env['LIVE_LOCAL'] !== '1') throw new Error('this is for the local mail server only (live.sh walk --local)');
  return join(stateDir(), name);
}
const secret = (name: string) => readFileSync(local(name), 'utf8').trim();
export const mailPassword = () => secret('mail-password');

/** Times and observations of the run, for the record; synthetic data only. */
export const note = (text: string) => appendFileSync(local('notes.log'), `${new Date().toISOString()} ${text}\n`);

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 90_000, stdio: ['ignore', 'pipe', 'pipe'] });
function container(): string {
  local('');
  const ids = docker('ps', '-aq', '--filter', `label=com.docker.compose.project=${PROJECT}`, '--filter', 'label=com.docker.compose.service=stalwart').split('\n').filter(Boolean);
  if (ids.length !== 1) throw new Error('the local stack has no mail server');
  return ids[0] as string;
}
/** The published port; it changes with every start of the server. */
const port = (inside: number) => docker('port', container(), `${inside}/tcp`).split('\n').find((l) => l.startsWith('127.0.0.1:'))?.slice('127.0.0.1:'.length) ?? '';

export const mailPort = () => port(993);

function provision(command: string, args: string[], o: { user?: string; input?: string; password?: string } = {}): string {
  return execFileSync('python3', ['-I', resolve(CLIENT, '../../infra/compose/e2e/provision.py'), command, ...args], {
    env: { ...process.env, STALWART_ADMIN: secret('mail-admin'), E2E_MAIL_PASSWORD: o.password ?? (o.user === PEER ? secret('peer-password') : mailPassword()), E2E_MAIL_USER: o.user ?? USER },
    encoding: 'utf8', timeout: 120_000, stdio: ['pipe', 'pipe', 'pipe'], input: o.input ?? '',
  });
}

export interface Seed {
  subject: string;
  text?: string;
  html?: string;
  folder?: string;
  /** When it was received; default now. */
  at?: Date;
}
let seeded = 0;

/** Puts a message of bob into the mailbox. */
export function seed(m: Seed): void {
  const at = m.at ?? new Date();
  const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
  const raw = [
    'From: Bora Kaya <bob@towhom.test>', `To: alice <${USER}>`, `Subject: =?utf-8?B?${Buffer.from(m.subject, 'utf8').toString('base64')}?=`,
    `Date: ${at.toUTCString().replace('GMT', '+0000')}`, `Message-ID: <live-${process.pid}-${Date.now()}-${++seeded}@towhom.test>`, 'MIME-Version: 1.0',
    `Content-Type: text/${m.html === undefined ? 'plain' : 'html'}; charset=utf-8`, 'Content-Transfer-Encoding: base64', '', b64(m.html ?? m.text ?? 'Merhaba'), '',
  ].join('\r\n');
  provision('append', [port(993), local('pki/ca.pem'), m.folder ?? 'INBOX', String(Math.floor(at.getTime() / 1000))], { input: raw });
}

export interface Held {
  folder: string;
  subject: string;
  id: string;
  from: string;
  /** The Message-ID it answers. */
  answers: string;
  flags: string[];
  text: string;
  files: { name: string; sha256: string }[];
}
/** What the mail server holds, read without changing a flag. */
export const held = (user = USER): Held[] => JSON.parse(provision('dump', [port(993), local('pki/ca.pem')], { user })) as Held[];
/** Sends a whole message from bob to alice, over the mail server's own submission. */
export const submitFromPeer = (raw: string) => void provision('submit', [port(465), local('pki/ca.pem'), USER], { user: PEER, input: raw });
/** The folders that hold a message whose subject contains `part`, one entry per copy. */
export const foldersOf = (part: string, user = USER): string[] => held(user).filter((m) => m.subject.includes(part)).map((m) => m.folder.toUpperCase() === 'INBOX' ? 'INBOX' : m.folder).sort();

/** alice's password becomes a new one on the server; the app is told nothing. */
export function changePassword(): string {
  const next = `local-${process.pid}-${Date.now()}`;
  provision('password', [`http://127.0.0.1:${port(8080)}`], { password: next });
  writeFileSync(local('mail-password'), `${next}\n`, { mode: 0o600 });
  return next;
}

export const stopMail = () => void docker('stop', '-t', '5', container());
export function startMail(): void {
  docker('start', container());
  provision('wait', [`http://127.0.0.1:${port(8080)}`]);
}

/** The refused logins of alice in the server's own log, whoever made them. */
export function refusedLogins(): number {
  const log = spawnSync('docker', ['logs', container()], { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  if (log.status !== 0) throw new Error('the log of the mail server cannot be read');
  return `${log.stdout}\n${log.stderr}`.split('\n').filter((l) => l.includes('(auth.failed)') && l.includes(`"${USER}"`)).length;
}

// ---------------------------------------------------------------------------------------------------------------------
// In the app

export const row = (page: Page, subject: string) => page.locator('.mail-list .inbox-row', { has: page.locator('.inbox-subject', { hasText: subject }) });
export const MAILBOX = 'section[data-section="mailbox"]';
export const openFolder = (page: Page, role: string) => page.locator(`${MAILBOX} [data-kind="folder"][data-role="${role}"]`).click({ timeout: 120_000 });
export const bodyOf = (page: Page) => page.frameLocator('article.reader iframe.reader-frame').first().locator('body');

/** The mailbox is connected and its inbox is on the screen. */
export async function openInbox(page: Page): Promise<void> {
  await expect(page.locator(MAILBOX)).toHaveAttribute('data-state', 'connected', { timeout: 120_000 });
  await openFolder(page, 'inbox');
}

/**
 * How long the list is, not how many of its rows are drawn. Of a list longer than a page the app keeps only the first page
 * after new mail and gives no length (-1): that is no lost row, so it counts as endless.
 */
export async function listLength(page: Page): Promise<number> {
  const item = page.locator('.mail-list .inbox-item').first();
  const size = await item.count() === 0 ? 0 : Number(await item.getAttribute('aria-setsize'));
  return size === -1 ? Infinity : size;
}

/** Loads the whole list on the screen, page by page, and goes back to its top; how many rows it has. */
export async function wholeList(page: Page): Promise<number> {
  const list = page.locator('.mail-list .inbox');
  await expect(async () => {
    await list.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    const size = await listLength(page);
    expect(size > 0 && size < Infinity, 'every page is there').toBe(true);
  }).toPass({ timeout: 300_000, intervals: [100] });
  const size = await listLength(page);
  await list.evaluate((el) => { el.scrollTop = 0; });
  return size;
}

/** Ticks these rows and nothing else. */
export async function tick(page: Page, subjects: readonly string[]): Promise<void> {
  for (const s of subjects) await page.locator('.mail-list .inbox-item', { hasText: s }).locator('.inbox-select').check();
  await expect(page.locator('.mail-actions-bulk')).toHaveAttribute('data-targets', String(subjects.length));
}

/** An action of the bar over ticked rows, from its More menu when it is not in the bar. */
export async function bulk(page: Page, action: string): Promise<void> {
  const button = page.locator(`.mail-actions-bulk [data-action="${action}"]`);
  if (!await button.isVisible()) await page.locator('.mail-actions-bulk [data-action="more"]').click();
  await button.click();
}
