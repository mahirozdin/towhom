// SPDX-License-Identifier: AGPL-3.0-only
// What steps 9–33 of the live acceptance need around the app (P23.09, docs/development/live-mvp/p23-live-acceptance.md): the
// mailbox seen from outside, the peer, and the run's own stack. Each has two forms. On the live account the mailbox is read by
// gmail_audit.py, and the peer is a person: a step waits for the tagged message, and after a mail to the peer
// it waits until a person has confirmed what the peer received. On the local server (live.sh walk --local) local_audit.py reads, and bob's mailbox sends and is read.
// Both audits know tagged mail only by its folder, flags and a hash; nothing here opens, changes or shows a message in the app.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomInt } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect } from '@playwright/test';
import { CLIENT } from './electron-support';
import { type Held, OWN, PEER, USER, held, mailPassword, mailPort, submitFromPeer } from './live-local';
import { type LivePage, TAG, ownAddresses, providerRefused, stateDir } from './live-support';

export const LOCAL = process.env['LIVE_LOCAL'] === '1';
const LIVE = resolve(CLIENT, '../../infra/compose/live');
export const own = (): readonly string[] => (LOCAL ? OWN : ownAddresses());
export const accountAddress = () => own()[0] as string;
export const peerAddress = () => own()[1] as string;

const file = (name: string) => join(stateDir(), name);
/** Times and observations of the run, for the record: numbers and the app's own words, never mail. */
export const note = (text: string) => appendFileSync(file('notes.log'), `${new Date().toISOString()} ${text}\n`, { mode: 0o600 });

// ---------------------------------------------------------------------------------------------------------------------
// What one step leaves for a later one (run.json)

export interface Memo {
  /** Subjects of the letters of this run on the local server. */
  letters?: Record<string, string>;
  /** The draft of step 22, by surface. */
  draft?: Record<string, string>;
  /** Measured in step 9, judged in step 13. */
  firstSync?: { notified: number; asked: Record<string, number>; names: number | null; previews: number | null };
  /** When step 10 signed in. */
  desktopSignIn?: number;
}
export const memo = (): Memo => (existsSync(file('run.json')) ? JSON.parse(readFileSync(file('run.json'), 'utf8')) as Memo : {});
export const remember = (more: Memo) => writeFileSync(file('run.json'), JSON.stringify({ ...memo(), ...more }), { mode: 0o600 });

// ---------------------------------------------------------------------------------------------------------------------
// The stop rules. A step that stopped its surface: no later step of it runs until that step has passed. A refusal of the
// provider: nothing signs in again, on no surface, until `live.sh down` takes the account off the stack.

const stopFile = (surface: string) => file(`stopped-${surface}`);
export const stop = (surface: string, why: string) => writeFileSync(stopFile(surface), `${why}\n`, { mode: 0o600 });
export const goOn = (surface: string) => rmSync(stopFile(surface), { force: true });
const REFUSED = 'the provider refused the sign-in';
const refusedFile = () => file('provider-refused');
const refuse = () => writeFileSync(refusedFile(), '', { mode: 0o600 });
const refused = () => existsSync(refusedFile());
/** This step may not run now. Steps 0–8 never sign in to the live account. */
export const blocked = (step: number, surface: string) =>
  (step >= 9 && refused()) || (step > 11 && step !== 32 && existsSync(stopFile(surface)));

/** The app, on the page of the step that runs now, says that the provider refuses the account. A page that is gone or does not answer says nothing. */
let appRefused: () => Promise<boolean> = async () => false;
const pause = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

/** A wait for the peer asks this all the time: nobody has to answer for an account that is refused. */
export async function goOnUnlessRefused(): Promise<void> {
  if (!refused() && await Promise.race([appRefused(), pause(2_000).then(() => false)])) refuse();
  if (refused()) throw new Error(REFUSED);
}

/** Runs a step on a page. However it ends, an account the provider refuses stops the run: a refusal also makes steps fail. */
export async function stopWhenRefused(page: () => LivePage, step: () => Promise<void>): Promise<void> {
  const look = async () => providerRefused(page());
  appRefused = () => look().catch(() => false); // the page may be gone
  const failure = await step().then(() => null, (cause: unknown) => ({ cause }));
  const seen = await appRefused();
  appRefused = async () => false;
  if (seen) {
    refuse();
    throw new Error(REFUSED, failure ?? {});
  }
  if (failure) throw failure.cause;
}

// ---------------------------------------------------------------------------------------------------------------------
// The mailbox, seen from outside the app

type Audit = 'prepare' | 'snapshot' | 'list' | 'count' | 'archived' | 'archive-folder' | 'clean' | 'compare';

/** Exit code and output. A refusal of the provider ends the run: every surface stops, and the audit asks no more either. */
export function audit(command: Audit, ...args: string[]): { code: number; out: string } {
  if (refused()) throw new Error(REFUSED);
  const ask = (timeout: number) => spawnSync('python3', [join(LIVE, LOCAL ? 'local_audit.py' : 'gmail_audit.py'), command, ...args], {
    encoding: 'utf8', timeout,
    env: LOCAL ? { ...process.env, LOCAL_IMAP_PORT: mailPort(), E2E_MAIL_PASSWORD: mailPassword() } : process.env,
  });
  // Gmail once left a look into the mailbox without an answer for 5 minutes; a look changes nothing, so it is asked again.
  const look = ['list', 'count', 'archived', 'archive-folder'].includes(command);
  let r = ask(look ? 60_000 : 300_000);
  if (r.status === null && look) r = ask(300_000);
  if (r.status === 3) refuse();
  if (r.status === null || r.status > 1 || (r.status === 1 && command !== 'clean' && command !== 'compare')) throw new Error(`audit ${command}: exit ${r.status} ${r.stderr}`);
  return { code: r.status, out: r.stdout };
}

export interface Place { role: string; flags: string[]; id: string }
/** Every place that holds a tagged message with `subject` in its subject. */
export const places = (subject: string): Place[] => audit('list', subject).out.split('\n').flatMap((line) => {
  const m = /^(\w+) \[([^\]]*)\] (\w+)$/.exec(line);
  return m ? [{ role: m[1] as string, flags: (m[2] as string).split(' '), id: m[3] as string }] : [];
});
export const roles = (subject: string): string => places(subject).map((p) => p.role).sort().join('+');
export const hasFlag = (subject: string, flag: '\\Seen' | '\\Flagged'): boolean => places(subject).some((p) => p.flags.includes(flag));

/** Where a message is, as `roles` says it. Gmail shows every message outside Trash and Spam in All Mail too. */
export const AT = LOCAL ? { inbox: 'INBOX', archived: 'Archive', trash: 'Trash', sent: 'Sent', drafts: 'Drafts' }
  : { inbox: 'All+INBOX', archived: 'All', trash: 'Trash', sent: 'All+Sent', drafts: 'All+Drafts' };
/** Every question is a login: Gmail is asked seldom. */
const intervals = [LOCAL ? 1_000 : 10_000];
export const expectPlace = (subject: string, where: string, timeout = 180_000) => expect.poll(() => roles(subject), { timeout, intervals }).toBe(where);
export const expectFlag = (subject: string, flag: '\\Seen' | '\\Flagged', on: boolean) =>
  expect.poll(() => hasFlag(subject, flag), { timeout: 120_000, intervals }).toBe(on);

// ---------------------------------------------------------------------------------------------------------------------
// The peer

export interface Letter {
  /** The whole subject. */
  subject: string;
  /** Lines its text shows. */
  lines: string[];
  html?: string;
  files: { name: string; type: string; sha256: string }[];
}
export type LetterName = 'A' | 'B' | 'C' | 'D';

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
const SHEET = Buffer.from('Çizelge\nİğne;12;₺ 40\nŞişe;3;₺ 90\n', 'utf8');
/** A word of letter A, as it is written and as a person types it in capital letters. */
export const SEARCHED = { written: 'Iğdırlı', typed: 'IĞDIRLI' };
/** What the peer sends before a run; for a live run step 0 writes it to .state/for-the-peer. */
const LETTERS: Record<LetterName, { subject: string; lines: string[]; html?: string; files: { name: string; type: string; bytes: Buffer }[] }> = {
  A: { subject: 'A harfler', files: [], lines: [
    'Merhaba, harfler burada: ğ ü ş ı ö ç Ğ Ü Ş İ Ö Ç.', `${SEARCHED.written} dostumuz çayı 1.250 ₺ öderken gülümsedi 🎉`, 'Görüşmek üzere, Bora'] },
  B: { subject: 'B tablo', files: [], lines: ['Haftalık özet', 'Şişli', '₺ 1.250', 'İlk madde', 'İkinci madde'],
    html: '<h2>Haftalık özet</h2><table border="1" cellpadding="6"><tr><th>Şube</th><th>Tutar</th></tr><tr><td>Şişli</td><td>₺ 1.250</td></tr></table><ul><li>İlk madde</li><li>İkinci madde</li></ul>' },
  C: { subject: 'C soru', files: [], lines: ['Toplantıyı perşembe 14.30 saatine alabilir miyiz?'] },
  D: { subject: 'D ekler', lines: ['Dosyalar ekte.'], files: [
    { name: 'teklif.pdf', type: 'application/pdf', bytes: PDF }, { name: 'Çizelge ığüşöç İ.txt', type: 'text/plain', bytes: SHEET }] },
};
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const letterOf = (name: LetterName, subject: string): Letter => {
  const { lines, html, files } = LETTERS[name];
  return { subject, lines, ...(html ? { html } : {}), files: files.map(({ name: n, type, bytes }) => ({ name: n, type, sha256: sha256(bytes) })) };
};

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64').replace(/(.{76})/g, '$1\r\n');
let sentHere = 0;
/** The message as a mail program would send it. */
function mime(subject: string, name?: LetterName): string {
  const { lines, html, files } = name ? LETTERS[name] : { lines: ['Yeni bir ileti: ığüşöç.'], html: undefined, files: [] };
  const text = [`Content-Type: text/${html ? 'html' : 'plain'}; charset=utf-8`, 'Content-Transfer-Encoding: base64', '', b64(html ?? lines.join('\r\n')), ''];
  const head = [`From: Bora Kaya <${PEER}>`, `To: <${USER}>`, `Subject: =?utf-8?B?${Buffer.from(subject).toString('base64')}?=`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`, `Message-ID: <peer-${process.pid}-${Date.now()}-${++sentHere}@towhom.test>`, 'MIME-Version: 1.0'];
  if (files.length === 0) return [...head, ...text].join('\r\n');
  const parts = files.flatMap((f) => ['--parts', `Content-Type: ${f.type}`, `Content-Disposition: attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`,
    'Content-Transfer-Encoding: base64', '', b64(f.bytes), '']);
  return [...head, 'Content-Type: multipart/mixed; boundary="parts"', '', '--parts', ...text, ...parts, '--parts--', ''].join('\r\n');
}

export interface Peer {
  /** One of the four letters; it is in the inbox of the account when this answers. */
  letter(name: LetterName): Promise<Letter>;
  /** Sends one more tagged message now; `at`: when it left, null when only the provider's time is known. */
  sends(what: string): Promise<{ subject: string; at: number | null }>;
  /** What the peer has got with this subject; null: a person has confirmed `what`, "SURFACE STEP: …". Else it throws. */
  received(subject: string, what: string): Promise<Held[] | null>;
}

/** An answer to a letter carries its subject too: it is in Sent, not here. */
const inInbox = (subject: string) => places(subject).some((p) => p.role === 'INBOX');

/** The second mailbox of the local server. */
const bob: Peer = {
  async letter(name) {
    const before = memo().letters?.[name];
    if (before && inInbox(before)) return letterOf(name, before);
    const subject = `${TAG} ${LETTERS[name].subject} ${Date.now().toString(36)}`;
    submitFromPeer(mime(subject, name));
    await expectPlace(subject, AT.inbox);
    remember({ letters: { ...memo().letters, [name]: subject } });
    return letterOf(name, subject);
  },
  async sends(what) {
    const subject = `${TAG} ${what} ${Date.now().toString(36)}`;
    const at = Date.now();
    submitFromPeer(mime(subject));
    return { subject, at };
  },
  async received(subject) {
    const got = () => held(PEER).filter((m) => m.subject === subject);
    await expect.poll(() => got().length, { timeout: 180_000, intervals }).toBeGreaterThan(0);
    return got();
  },
};

/** How long a step waits for the person; the steps that ask have more time than this. */
const ANSWER_WITHIN = 1_200_000;

const linesOf = (name: string) => (existsSync(file(name)) ? readFileSync(file(name), 'utf8').split('\n').map((line) => line.trim()) : []);
/** A code that no earlier question and no line of the answers has: both files stay for all walks of a stack. */
function unusedCode(): string {
  const used = new Set([...linesOf('ask-the-peer.txt'), ...linesOf('peer-says.txt')].map((line) => line.slice(0, 4)));
  const free = Array.from({ length: 0x10000 }, (_, n) => n.toString(16).padStart(4, '0')).filter((code) => !used.has(code));
  if (free.length === 0) throw new Error('every code has been used: empty ask-the-peer.txt and peer-says.txt');
  return free[randomInt(free.length)] as string;
}

/**
 * The provider's Sent copy proves no delivery. The question goes to .state/ask-the-peer.txt with a code of its own, so that no
 * answer about an earlier mail counts; a person adds the line `CODE yes` or `CODE no` to .state/peer-says.txt.
 */
async function confirmed(what: string): Promise<void> {
  const step = /^(?:web|desktop) \d+(?=: )/.exec(what)?.[0];
  if (!step) throw new Error('a question to the peer names its surface and step');
  const code = unusedCode();
  appendFileSync(file('ask-the-peer.txt'), `${code} ${what}. Exactly one, also a minute later?\n`, { mode: 0o600 });
  process.stdout.write(`the peer confirms now: ${step} ${code}\n`);
  for (const end = Date.now() + ANSWER_WITHIN; Date.now() < end;) {
    const said = linesOf('peer-says.txt');
    if (said.includes(`${code} no`)) throw new Error(`the peer did not get what was sent (${step})`);
    if (said.includes(`${code} yes`)) return;
    await goOnUnlessRefused();
    await pause(2_000);
  }
  throw new Error(`nobody confirmed what the peer got (${step})`);
}

/** The person who agreed to be the peer of a live run. Nobody reads their mailbox. */
const person: Peer = {
  async letter(name) {
    const subject = `${TAG} ${LETTERS[name].subject}`;
    await expect.poll(async () => {
      await goOnUnlessRefused();
      return inInbox(subject);
    }, { timeout: 600_000, intervals }).toBe(true);
    return letterOf(name, subject);
  },
  async sends(what) {
    process.stdout.write(`the peer sends now: ${what}\n`);
    return { subject: `${TAG} ${what}`, at: null };
  },
  async received(_, what) {
    await confirmed(what);
    return null;
  },
};
export const peer: Peer = LOCAL ? bob : person;

/** What the peer of a live run is asked to send, with the files. */
export function writeLetters(): void {
  if (LOCAL) return;
  const dir = file('for-the-peer');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const { subject, lines, html, files } of Object.values(LETTERS)) {
    writeFileSync(join(dir, `${subject}.${html ? 'html' : 'txt'}`), `${TAG} ${subject}\n\n${html ?? lines.join('\n')}\n`);
    for (const f of files) writeFileSync(join(dir, f.name), f.bytes);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The ToWhom stack of the run

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 90_000, stdio: ['ignore', 'pipe', 'pipe'] });
/** A container of this checkout's stack and of no other. */
function service(name: 'api' | 'proxy' | 'postgres'): string {
  const ids = docker('ps', '-aq', '--filter', `label=towhom.live.state=${stateDir()}`, '--filter', `label=com.docker.compose.service=${name}`).split('\n').filter(Boolean);
  if (ids.length !== 1) throw new Error(`the stack has no ${name}`);
  return ids[0] as string;
}
export const stopService = (name: 'api' | 'proxy') => void docker('stop', '-t', '5', service(name));
export const startService = (name: 'api' | 'proxy') => void docker('start', service(name));
/** One number from the ToWhom database. */
const count = (query: string) => Number(docker('exec', service('postgres'), 'psql', '-U', 'towhom_owner', '-d', 'towhom', '-Atc', query));
export const serverMessages = () => count(`SELECT count(*) FROM messages m JOIN mailbox_accounts a ON a.id = m.mailbox_account_id
  WHERE m.deleted_at IS NULL AND a.disabled_at IS NULL`);
export const storedCredentials = () => count('SELECT count(*) FROM provider_secrets');
