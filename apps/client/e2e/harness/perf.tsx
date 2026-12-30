// SPDX-License-Identifier: AGPL-3.0-only
// E2E harness of the client performance benches (P11.10, docs/benchmarks/client-perf.md). It mounts the real
// MailWorkspace (search on, actions off) over the real store Worker (an in-memory "public computer" profile, so every
// run starts from the same state) and seeds it through the Worker protocol with a synthetic corpus: `rows` messages
// (default 100,000) in one live mailbox, every one with a sealed envelope indexed for search (English + Turkish words,
// never real mail), half of them Important, one in a thousand starred (P22.03: the view Starred reads far to fill its first page), a cached body on every other one of the newest 400. The body source answers at once
// with the newsletter of the reader golden corpus (tests/html-corpus/corpus.ts): opening an uncached message measures
// sanitizing + rendering realistic HTML, not the network. Seeding is the test scaffolding; the measurements are taken
// by e2e/perf-support.ts. Query parameter: `rows`.
// The shared Archive (P24.01) is measured in stores of its own (`sharedBox`), so that the corpus of the gate stays as it is;
// so is one row of folders of three mailboxes (P24.03, `groupList`). The user's own folders (P25.06, `userFolders`) are made in the store of the gate when its other measurements are over.
// P26.08: `forDragging` turns the mail actions and the user's folders on for the frames of a drag, after the measurements of the gate.
// Since P26.01 eight pinned folders hold 70 % of the mail from the start, one sender each, so that Primary has to walk past them; they go before
// the measurements of P25.06.
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { CORPUS } from '../../../../tests/html-corpus/corpus';
import { MailWorkspace } from '../../src/features/mail/MailWorkspace';
import { unavailableServerSearch } from '../../src/features/mail/mailSearch';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import { applyAppearance, buildLayoutStylesheet, buildStylesheet } from '../../src/design';
import type { AccountSummary, FolderMeta, MessageMeta } from '../../src/generated/api';
import { startLocalStoreWorker } from '../../src/store/client';
import type { ClassificationInput } from '../../src/store/importance';
import { type BodySource, PAGE_SIZE } from '../../src/store/mailbox';
import { FolderScanner } from '../../src/sync/folderScan';
import { createUserFolderSource } from '../../src/sync/userFolders';

const params = new URLSearchParams(globalThis.location.search);
const ROWS = Math.max(1000, Math.min(1_000_000, Number(params.get('rows') ?? 100_000) || 100_000));
const CHUNK = 20_000;
/** Messages with a cached (sealed) body: the even ones among the newest 400, as after reading them; odd ones are not cached. */
const CACHED = 400;

const store = startLocalStoreWorker();
const acct: AccountSummary = { account_id: 'acc-perf', kind: 'personal', protocol: 'imap', provider_preset: 'gmail', connection_state: 'connected', revision: 1 };
const folders: FolderMeta[] = [
  { folder_id: 'in', name: 'INBOX', role: 'inbox', revision: 1 },
  { folder_id: 'ar', name: 'Archive', role: 'archive', revision: 1 },
];

// Deterministic synthetic corpus (mulberry32): the same rows on every surface and every run.
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const WORDS = [
  'invoice', 'meeting', 'notes', 'report', 'schedule', 'project', 'update', 'review', 'contract', 'travel', 'budget', 'design',
  'fatura', 'toplantı', 'notları', 'rapor', 'proje', 'güncelleme', 'sözleşme', 'seyahat', 'bütçe', 'çiçek', 'ışık', 'gözlük',
  'şirket', 'müşteri', 'teklif', 'sipariş', 'kargo', 'ödeme', 'weekly', 'summary', 'release', 'question', 'request', 'order',
];
const PEOPLE = [
  'Ayşe Yılmaz <ayse@ornek.com.tr>', 'Mehmet Öztürk <mehmet@ornek.com.tr>', 'Şükrü Güneş <sukru@ornek.com.tr>',
  'Bob Stone <bob@example.com>', 'Alice Park <alice@example.org>', 'Newsletter <news@example.com>', 'Can Demir <can@example.net>',
  'Zeynep Kaya <zeynep@ornek.com.tr>',
];
/** Of ten messages of a sender seven come from the address above, which a pinned folder takes, and three from this one at the same domain. */
const elsewhere = (sender: string) => sender.replace(/<([^@]+)@/, '<$1.ev@');
const PINNED = PEOPLE.map((sender, i) => ({
  folder_id: `pin-${i + 1}`, name: `Pinned ${i + 1}`, icon: 'folder', color: 0, position: i + 1, pin_position: i + 1, notify: false, revision: 1,
  definition: JSON.stringify({ version: 1, senders: [{ kind: 'address', value: sender.replace(/^.*<(.+)>$/, '$1') }], cards: [], except: { senders: [], rows: [] } }),
}));
const T0 = Date.parse('2026-12-01T12:00:00Z');
/** Message i: newest first (p0 is the newest), one every 7 minutes. */
const messageId = (i: number) => `p${i}`;
const receivedAt = (i: number) => new Date(T0 - i * 7 * 60_000).toISOString();

function seedRows(from: number, to: number, r: () => number): { metas: MessageMeta[]; envs: [string, string, string, string, boolean][] } {
  const metas: MessageMeta[] = [];
  const envs: [string, string, string, string, boolean][] = [];
  const words = (n: number) => Array.from({ length: n }, () => WORDS[Math.floor(r() * WORDS.length)]).join(' ');
  for (let i = from; i < to; i++) {
    const id = messageId(i);
    const archived = i % 10 === 9;
    metas.push({
      message_id: id, thread_id: `t-${Math.floor(i / 3)}`, received_at: receivedAt(i), size: 4096, revision: 1,
      folder_ids: [archived ? 'ar' : 'in'], flags: { seen: r() < 0.7, flagged: r() >= 0 && i % 1000 === 500, answered: false, draft: false },
    });
    const who = r() * PEOPLE.length;
    const person = PEOPLE[Math.floor(who)] ?? '';
    const sender = who % 1 < 0.7 ? person : elsewhere(person);
    envs.push([id, sender, `${words(3)} #${i}`, words(12), r() < 0.2]);
  }
  return { metas, envs };
}

const timings: Record<string, number> = {};
async function seed(): Promise<void> {
  const t0 = performance.now();
  await store.open({ instanceId: globalThis.location.origin, organizationId: 'org-e2e-perf' }, { persistent: false });
  await store.call('upsertAccount', acct);
  await store.call('upsertFolders', acct.account_id, folders);
  await store.call('applyUserFolders', PINNED);
  await new FolderScanner({ store }).run(); // nothing to scan yet: every envelope is tested as it is stored
  const r = rng(20261210);
  for (let from = 0; from < ROWS; from += CHUNK) {
    const to = Math.min(ROWS, from + CHUNK);
    const { metas, envs } = seedRows(from, to, r);
    await store.call('upsertMessages', acct.account_id, metas);
    // pipelined: the Worker runs its calls one at a time, the round trips overlap
    await Promise.all(envs.map(([id, sender, subject, snippet, hasAttachments]) =>
      store.call('putEnvelope', id, { sender, subject, snippet, hasAttachments })));
    const results: ClassificationInput[] = metas.map((m, k) => ({
      messageId: m.message_id, decision: (from + k) % 2 === 0 ? 'important' : 'not_important', reasons: [], score: 0.9, modelVersion: 'dm-perf', revision: 1,
    }));
    await store.call('applyClassifications', acct.account_id, results);
  }
  timings['seedMs'] = performance.now() - t0;
  const text = CORPUS.find((c) => c.id === 'receipt')?.body() ?? '';
  for (let i = 0; i < CACHED; i += 2) await store.call('putBody', messageId(i), { kind: 'text', text: `${text.replace(/<[^>]+>/g, ' ')}\nmessage ${i}` }, '2026-12-01T12:00:00Z');
  await store.call('setCursor', acct.account_id, 'c-1', '2026-12-09T00:00:00Z');
}

/** The newest message of Primary, and how many of all messages the pinned folders hold. */
async function primaryFacts() {
  const [first] = await store.call('listInbox', { view: 'primary', limit: 1 });
  let pinned = 0;
  for (const f of PINNED) pinned += await store.call('countUserFolder', f.folder_id);
  return { newest: first?.messageId ?? null, pinned };
}

/** Bodies the device has not cached: the golden-corpus newsletter, at once (the bench measures the client, not the network). */
const NEWSLETTER = CORPUS.find((c) => c.id === 'newsletter')?.body().replace(/\{\{R\}\}/g, 'https://cdn.example/r.png') ?? '';
const bodySource: BodySource = async () => ({ kind: 'html', content: NEWSLETTER });

/**
 * Archive with one archived message in every thousand (P24.01): `archive` = a mailbox with an archive folder, `gmailArchive` =
 * Gmail, where every message is in All Mail and all but those are in the inbox too. ms from the call to the answer of the
 * store: the first page of the list, and `boxCounts`. Two warm-up runs. No row of the sidebar opens the list yet (P24.06).
 */
async function sharedBox(kind: 'archive' | 'gmailArchive', runs: number): Promise<{ list: number[]; counts: number[]; first: string | null }> {
  const gmail = kind === 'gmailArchive';
  const s = startLocalStoreWorker();
  await s.open({ instanceId: globalThis.location.origin, organizationId: `org-e2e-${kind}` }, { persistent: false });
  await s.call('upsertAccount', { ...acct, provider_preset: gmail ? 'gmail' : 'generic' });
  await s.call('upsertFolders', acct.account_id, [
    { folder_id: 'in', name: 'INBOX', role: 'inbox', revision: 1 }, { folder_id: 'tr', name: 'Trash', role: 'trash', revision: 1 },
    { folder_id: 'junk', name: 'Spam', role: 'junk', revision: 1 }, { folder_id: 'sent', name: 'Sent', role: 'sent', revision: 1 },
    { folder_id: 'dr', name: 'Drafts', role: 'drafts', revision: 1 },
    gmail ? { folder_id: 'all', name: 'All Mail', role: 'all', revision: 1 } : { folder_id: 'ar', name: 'Archive', role: 'archive', revision: 1 },
  ]);
  const r = rng(20261229);
  const archived = (i: number) => i % 1000 === 500;
  for (let from = 0; from < ROWS; from += CHUNK) {
    const { metas, envs } = seedRows(from, Math.min(ROWS, from + CHUNK), r);
    await s.call('upsertMessages', acct.account_id, metas.map((m, k) => ({
      ...m, folder_ids: gmail ? (archived(from + k) ? ['all'] : ['all', 'in']) : [archived(from + k) ? 'ar' : 'in'],
    })));
    // the rows of the page have an envelope to open, as in the app
    for (const [id, sender, subject, snippet, hasAttachments] of envs.filter((_, k) => archived(from + k))) {
      await s.call('putEnvelope', id, { sender, subject, snippet, hasAttachments });
    }
  }
  const out = { list: [] as number[], counts: [] as number[], first: null as string | null };
  for (let i = 0; i < runs + 2; i++) {
    const t0 = performance.now();
    const page = await s.call('listInbox', { view: 'archive', limit: PAGE_SIZE });
    const t1 = performance.now();
    await s.call('boxCounts');
    const t2 = performance.now();
    out.first = page[0]?.messageId ?? null;
    if (i >= 2) {
      out.list.push(t1 - t0);
      out.counts.push(t2 - t1);
    }
  }
  await s.close();
  return out;
}

/**
 * One list over the folder "Faturalar" of three mailboxes that share the messages (P24.03): one message in every thousand is in
 * it (`few`), or nine of ten (`most`). ms from the call to the answer of the store with the first page; two warm-up runs.
 */
async function groupList(kind: 'few' | 'most', runs: number): Promise<{ list: number[]; first: string | null; rows: number }> {
  const s = startLocalStoreWorker();
  await s.open({ instanceId: globalThis.location.origin, organizationId: `org-e2e-group-${kind}` }, { persistent: false });
  const ids = ['acc-1', 'acc-2', 'acc-3'];
  for (const id of ids) {
    await s.call('upsertAccount', { ...acct, account_id: id, provider_preset: 'generic' });
    await s.call('upsertFolders', id, [
      { folder_id: `${id}-in`, name: 'INBOX', path: ['INBOX'], role: 'inbox', revision: 1 }, { folder_id: `${id}-fa`, name: 'Faturalar', path: ['Faturalar'], revision: 1 },
    ]);
  }
  const r = rng(20261230);
  const inGroup = (i: number) => (kind === 'few' ? i % 1000 === 500 : i % 10 !== 9);
  for (let from = 0; from < ROWS; from += CHUNK) {
    const { metas, envs } = seedRows(from, Math.min(ROWS, from + CHUNK), r);
    // by the thousand, so that each mailbox has its share of the few
    for (const [n, id] of ids.entries()) {
      await s.call('upsertMessages', id, metas.map((m, k) => ({ ...m, folder_ids: [`${id}-${inGroup(from + k) ? 'fa' : 'in'}`] }))
        .filter((_, k) => Math.floor((from + k) / 1000) % 3 === n));
    }
    for (const [id, sender, subject, snippet, hasAttachments] of envs.filter((_, k) => inGroup(from + k) && (kind === 'few' || from + k < 1000))) {
      await s.call('putEnvelope', id, { sender, subject, snippet, hasAttachments });
    }
  }
  const out = { list: [] as number[], first: null as string | null, rows: 0 };
  for (let i = 0; i < runs + 2; i++) {
    const t0 = performance.now();
    const page = await s.call('listMessages', { folders: ids.map((id) => ({ accountId: id, folderId: `${id}-fa` })), limit: PAGE_SIZE });
    const t1 = performance.now();
    out.first = page[0]?.messageId ?? null;
    out.rows = page.length;
    if (i >= 2) out.list.push(t1 - t0);
  }
  await s.close();
  return out;
}

/**
 * The user's own folders over the corpus of the gate (P25.06), in its own store: half the mail (everyone at one domain), 50
 * messages (their numbers), none. First one filter is run over all mail by the scanner of the app while a list is asked for every
 * 50 ms (`listWhileScan`); then, with nobody asking, the two others. Then the first page of each folder and all numbers of the
 * sidebar. ms from the call to the answer of the store; two warm-up runs, none for the scans.
 */
async function userFolders(runs: number) {
  const filter = (senders: object[], cards: object[] = []) => JSON.stringify({ version: 1, senders, cards, except: { senders: [], rows: [] } });
  const definitions = {
    folderMany: filter([{ kind: 'domain', value: 'ornek.com.tr' }]),
    folderFew: filter([], [{ id: '0193d3c2-7a10-7000-8000-00000000c001', rows: [{ field: 'subject', any: Array.from({ length: 50 }, (_, i) => `#${ROWS / 2 + i * Math.floor(ROWS / 100)}`) }] }]),
    folderNone: filter([{ kind: 'address', value: 'kimse@baska.example' }]),
  };
  type Name = keyof typeof definitions;
  const names = Object.keys(definitions) as Name[];
  const have = (n: number) => store.call('applyUserFolders', names.slice(0, n).map((name, i) => (
    { folder_id: name, name, icon: 'folder', color: 0, definition: definitions[name], position: i + 1, notify: false, revision: 1 })));
  const scan = async () => {
    const t0 = performance.now();
    await new FolderScanner({ store }).run();
    return performance.now() - t0;
  };
  const listWhileScan: number[] = [];
  await have(1);
  let scanning = true;
  const alone = scan().finally(() => { scanning = false; });
  for (let i = 0; scanning; i++) {
    const t0 = performance.now();
    await (i % 2 ? store.call('listUserFolder', { folderId: 'folderMany', limit: PAGE_SIZE }) : store.call('listInbox', { view: 'all', limit: PAGE_SIZE }));
    listWhileScan.push(performance.now() - t0);
    await new Promise((r) => { setTimeout(r, 50); });
  }
  const scanAloneMs = await alone;
  await have(3);
  const scanTwoMs = await scan();
  const lists: Record<Name, number[]> = { folderMany: [], folderFew: [], folderNone: [] };
  const rows: Partial<Record<Name, number>> = {};
  for (let i = 0; i < runs + 2; i++) {
    for (const name of names) {
      const t0 = performance.now();
      const page = await store.call('listUserFolder', { folderId: name, limit: PAGE_SIZE });
      if (i >= 2) lists[name].push(performance.now() - t0);
      rows[name] = page.length;
    }
  }
  const counts: number[] = [];
  const ownCounts: number[] = [];
  for (let i = 0; i < runs + 2; i++) {
    const t0 = performance.now();
    await store.call('userFolderCounts');
    await store.call('folderScanProgress');
    const t1 = performance.now();
    await Promise.all([store.call('listMailboxFolders'), store.call('boxCounts')]);
    if (i >= 2) {
      ownCounts.push(t1 - t0);
      counts.push(performance.now() - t0);
    }
  }
  return { ...lists, listWhileScan, counts, ownCounts, scanAloneMs, scanTwoMs, rows, progress: await store.call('folderScanProgress') };
}

let turnOn: () => void = () => undefined;
const FOLDERS = createUserFolderSource(store, () => undefined);
async function forDragging(): Promise<void> {
  await store.call('setSetting', 'user_folders.offer', { fields: [], changes: ['place'], limits: {}, history_days: 90 });
  turnOn();
}

const seeded = seed();
Object.assign(globalThis, { __towhomE2E: { seeded, rows: ROWS, cached: CACHED, timings, sharedBox, groupList, userFolders, primaryFacts, forDragging } });

applyAppearance(document.documentElement, { theme: 'light', contrast: 'standard', density: 'comfortable', motion: 'reduced' });
const ACTIONS = { noticeMs: 0 };
const SEARCH = { server: unavailableServerSearch };

function Harness() {
  const [ready, setReady] = useState(false);
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    let live = true;
    turnOn = () => setDragging(true);
    void seeded.then(() => live && setReady(true));
    return () => {
      live = false;
    };
  }, []);
  return (
    <main id="app-root" data-seeded={ready}>
      <I18nProvider locale="en">
        {ready ? <MailWorkspace classification store={store} bodySource={bodySource} search={SEARCH} width={1280} {...(dragging ? { actions: ACTIONS, userFolders: FOLDERS } : {})} /> : null}
      </I18nProvider>
    </main>
  );
}

const style = document.createElement('style');
style.textContent = buildStylesheet() + buildLayoutStylesheet();
document.head.append(style);
const container = document.getElementById('root');
if (!container) throw new Error('#root element missing');
createRoot(container).render(
  <StrictMode>
    <Harness />
  </StrictMode>,
);
