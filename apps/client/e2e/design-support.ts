// SPDX-License-Identifier: AGPL-3.0-only
// P22.08 — the shipped app (index.html → src/main.tsx) with three invented mailboxes, for what only a real browser and real
// text can show: the visual baselines (design-visual.spec.ts), overflow at every width (overflow.spec.ts) and axe over the
// states (states.spec.ts). It answers the mail endpoints itself and leaves the sign-in to session-support.ts. The clock stands
// at NOW; every name, address and text is invented (`.example`). `long` puts in what breaks a layout: a word without a place
// to break, a 64-character address part and a five-digit count.
import { expect, type Page, type Route, test } from '@playwright/test';
import type { AttachmentPart, ConnectionState, MailActionRequest, MessageMeta, ScheduledSend, UserFolder } from '../src/generated/api';
import { FakeBackend, rng } from '../tests/sync-support';
import { SessionBackend } from './session-support';

/** 24 December 2026, 10:15 in Istanbul. */
export const NOW = new Date('2026-12-24T07:15:00Z');
export const TIME_ZONE = 'Europe/Istanbul';
export const LONG_WORD = 'Donaudampfschifffahrtselektrizitätenhauptbetriebswerkbauunterbeamtengesellschaft';
export const LONG_ADDRESS = `${'koordinasyon-ve-gonulluler-'.repeat(3).slice(0, 63)}x@uzun-bir-alan-adi.kiyidernegi.example`;
/** The number of scheduled sends of a `long` backend, shown in the tree. */
export const LONG_COUNT = 12_345;

interface Mail {
  from: [name: string, address: string];
  subject: string;
  snippet: string;
  /** Minutes before NOW. */
  ago: number;
  unread?: true;
  star?: true;
  files?: [name: string, type: string, size: number][];
  text?: string;
  html?: string;
  headers?: { name: string; value: string }[];
  /** Its recipients beside the mailbox itself. */
  to?: string[];
  cc?: string[];
  /** The conversation it is in (default: one of its own). */
  thread?: string;
}
export interface Mailbox { address: string; preset: string; state: ConnectionState; mails: Mail[] }

const PLAIN = `Deniz merhaba,

Güncel ölçüleri ekledim. Acil çıkış koridoru genişlediği için kuzey duvarı 40 cm kısaldı; büyük paneli iki parçaya böldük.

Matbaa dosyaları cuma saat 12.00'de alıyor. Senden iki şeye onay bekliyorum:

1. Kuzey duvarındaki panelin iki parça olması
2. Giriş metninin 30 cm sola kayması

Uygunsa kısa bir "tamam" yeterli.

Sevgiler,
Selin`;
const HTML = `<table width="100%"><tr><td style="padding:24px;font-family:sans-serif"><img data-towhom-remote="0" alt="Liman Enerji" width="120" height="40">
<h1 style="font-size:22px">Aralık faturanız hazır</h1><p>Tutar: <b>842,60 TL</b></p><p>Son ödeme tarihi 4 Ocak 2027.</p>
<p><a href="https://liman.example/fatura" style="background:#0b57d0;color:#fff;padding:12px 20px">Faturayı görün</a></p></td></tr></table>`;

const WORK: Mail[] = [
  { from: ['Selin Arıkan', 'selin@arikanmimarlik.example'], subject: 'Sergi duvarı ölçüleri ve cuma teslimi', snippet: 'Güncel ölçüleri ekledim. Kuzey duvarı 40 cm kısaldı, cuma öğlene kadar onayın lazım.', ago: 34, unread: true, text: PLAIN,
    files: [['Duvar-olculeri-v4.pdf', 'application/pdf', 2_400_000], ['kuzey-duvari.png', 'image/png', 860_000]] },
  { from: ['Marcus Hale', 'marcus.hale@halelegal.example'], subject: 'Contract draft v3, two open points', snippet: 'Clause 7 is the only one legal still wants to discuss.', ago: 63, unread: true, star: true, files: [['Contract-draft-v3.docx', 'application/msword', 184_000]] },
  { from: ['Priya Nair', 'priya@nairlighting.example'], subject: 'Re: Lighting plan for the north hall', snippet: 'Looks good to me. One question about the dimmer count.', ago: 131, unread: true },
  { from: ['Emre Koçak', 'emre@kocakahsap.example'], subject: 'Marangoz teklifi geldi', snippet: 'Beklediğimizden biraz yüksek ama teslim süresi iki hafta kısa.', ago: 1200, star: true },
  { from: ['Nordlys Studio', 'post@nordlys.example'], subject: 'Invoice 2026-118', snippet: 'Thank you for a great year. Payment terms are 30 days.', ago: 1300 },
  { from: ['Oğuz Yıldırım', 'oguz@kuzeyatolye.example'], subject: 'Kargo depoya ulaştı', snippet: 'Üç koli de eksiksiz. Cam panelleri yarın sabah kontrol edeceğim.', ago: 1400 },
  { from: ['Hannah Weiss', 'hannah@weissfoto.example'], subject: 'Photos from the opening', snippet: 'I picked the twelve best ones.', ago: 2900, star: true },
  { from: ['Sofia Lindqvist', 'sofia@nordtalks.example'], subject: 'Speaker slot in March', snippet: 'We would love to have you on the second day.', ago: 4300 },
];
const HOME: Mail[] = [
  { from: ['Ayşe Demirtaş', 'ayse.demirtas@posta.example'], subject: 'Cumartesi akşamı için yer ayırttım', snippet: 'Sekiz kişilik masa, saat yedi buçuk.', ago: 80, unread: true },
  { from: ['Liman Enerji', 'fatura@liman.example'], subject: 'Aralık faturanız hazır', snippet: 'Son ödeme tarihi 4 Ocak 2027.', ago: 105, html: HTML },
  { from: ['Dr. Leyla Şahin', 'randevu@sahinklinik.example'], subject: 'Kontrol randevunuz 6 Ocak 10:30', snippet: 'Değişiklik için bu iletiyi yanıtlayın.', ago: 2400 },
  { from: ['Çınar Kitabevi', 'siparis@cinarkitabevi.example'], subject: 'Siparişiniz yola çıktı', snippet: 'Tahminî teslim 26 Aralık.', ago: 4100 },
];
const CLUB: Mail[] = [
  { from: ['Kıyı Derneği', 'yonetim@kiyidernegi.example'], subject: 'Yönetim kurulu gündemi, 29 Aralık', snippet: 'Bütçe, gönüllü takvimi ve depo taşınması.', ago: 1100, unread: true },
  { from: ['Zeynep Ulusoy', 'zeynep@kiyidernegi.example'], subject: 'Gönüllü listesi güncellendi', snippet: 'On dört kişi kesinleşti.', ago: 7000 },
];
/** A folder of the user whose filter takes these senders. */
export const userFolder = (id: string, name: string, color = 0, senders: string[] = [], icon = 'folder'): Omit<UserFolder, 'position'> => ({
  folder_id: id, name, icon, color, notify: false, revision: 1,
  definition: JSON.stringify({ version: 1, senders: senders.map((value) => ({ kind: 'address', value })), cards: [], except: { senders: [], rows: [] } }),
});
/** Folders over the mail of BOXES (P25.07). */
export const FOLDERS = () => [
  userFolder('uf-1', 'Sergi', 3, ['selin@arikanmimarlik.example', 'marcus.hale@halelegal.example', 'priya@nairlighting.example', 'emre@kocakahsap.example']),
  userFolder('uf-2', 'Faturalar', 4, ['fatura@liman.example', 'post@nordlys.example'], 'file-text'),
  { ...userFolder('uf-3', 'Dernek', 6, ['yonetim@kiyidernegi.example', 'zeynep@kiyidernegi.example']), paused_at: '2027-01-01T00:00:00Z' },
  userFolder('uf-4', 'Okunacaklar', 0, [], 'book-open'),
];
/** The first of `folders` are pinned, in their order (P26.03). */
export const pinned = (folders: Omit<UserFolder, 'position'>[], n = folders.length): Omit<UserFolder, 'position'>[] => folders.map((f, i) => (i < n ? { ...f, pin_position: i + 1 } : f));
/** Eight for the strip, three of them with unread mail of BOXES: the first, the fourth and the last. */
export const EIGHT_FOLDERS = () => pinned([
  ...FOLDERS().map((f, i) => (i === 2 ? userFolder('uf-3', 'Müşteriler', 6) : i === 3 ? userFolder('uf-4', 'Kıyı Derneği', 2, ['yonetim@kiyidernegi.example']) : f)),
  userFolder('uf-5', 'Banka ve kartlar', 5), userFolder('uf-6', 'Bültenler', 0), userFolder('uf-7', 'Seyahat planları ve biletler', 1),
  userFolder('uf-8', 'Site yönetimi', 6, ['ayse.demirtas@posta.example']),
]);
/** One more, without a pin (P26.04). */
export const NINE_FOLDERS = () => [...EIGHT_FOLDERS(), userFolder('uf-9', 'Okul', 2)];
/** What breaks the sidebar and the strip: a name of 80 characters, mail with a count, and many of them. */
export const LONG_FOLDERS = () => pinned([
  userFolder('uf-long', LONG_WORD.slice(0, 80), 4, [LONG_ADDRESS]),
  // two more with the same mail, so that its rows name the first one
  ...Array.from({ length: 30 }, (_, i) => userFolder(`uf-${i}`, `Klasör ${i + 1}`, i % 7, i < 2 ? [LONG_ADDRESS] : [])),
], 8);

/** The mailboxes, each call with mail of its own: a test may change it, and the next test of the worker sees nothing of that. */
export const BOXES = (): Mailbox[] => structuredClone<Mailbox[]>([
  { address: 'deniz@kuzeyatolye.example', preset: 'google_workspace', state: 'connected', mails: WORK },
  { address: 'deniz.aksoy@posta.example', preset: 'gmail', state: 'connected', mails: HOME },
  { address: 'iletisim@kiyidernegi.example', preset: 'fastmail', state: 'connected', mails: CLUB },
]);
/** What breaks a layout; also a copy for each call. */
export const LONG_BOXES = (): Mailbox[] => structuredClone<Mailbox[]>([
  { address: LONG_ADDRESS, preset: 'google_workspace', state: 'connected', mails: [
    { from: [LONG_WORD, LONG_ADDRESS], subject: `${LONG_WORD} ${LONG_WORD}`, snippet: LONG_WORD.repeat(3), ago: 30, unread: true, star: true, text: `${LONG_WORD.repeat(4)}\n${PLAIN}`,
      files: [[`${LONG_WORD}.pdf`, 'application/pdf', 2_400_000], ['kuzey-duvari.png', 'image/png', 860_000]],
      headers: [{ name: 'List-Unsubscribe', value: '<https://posta.kiyidernegi.example/cik>' }] },
    ...Array.from({ length: 110 }, (_, i): Mail => ({ from: [`Gönderen ${i} ${LONG_WORD}`, `g${i}@kiyidernegi.example`], subject: `Konu ${i} ${LONG_WORD}`, snippet: LONG_WORD, ago: 60 + i })),
  ] },
  { address: `x${LONG_ADDRESS}`.slice(2), preset: 'gmail', state: 'auth_required', mails: HOME },
]);

export class DesignBackend {
  readonly session = new SessionBackend();
  readonly boxes: { b: FakeBackend; of: Mailbox; mails: Map<string, Mail> }[];
  /** The folders of the user in their order; null: the server keeps none (P25.07). */
  private folders: Omit<UserFolder, 'position'>[] | null = null;
  /** The text of a message answers with this status. */
  bodyStatus: number | null = null;

  constructor(boxes: Mailbox[] = BOXES(), readonly long = false) {
    this.boxes = boxes.map((of, i) => {
      const b = new FakeBackend(`acc-${i + 1}`, rng(7 + i));
      b.idTag = `-${i + 1}`;
      b.account = { ...b.account, provider_preset: of.preset, connection_state: of.state };
      const inbox = b.addFolder('INBOX', 'inbox').folder_id;
      for (const [name, role] of [['Taslaklar', 'drafts'], ['Gönderilmiş', 'sent'], ['Tüm Postalar', 'archive'], ['İstenmeyen', 'junk'], ['Çöp Kutusu', 'trash']] as const) b.addFolder(name, role);
      // as the server names them (P24.02): folders with the same path are one row over the mailboxes
      const folder = (name: string) => Object.assign(b.addFolder(name), { path: [name] }).folder_id;
      folder('Faturalar');
      const own = folder(long ? LONG_WORD : 'Müşteriler');
      const mails = new Map<string, Mail>();
      for (const [n, m] of of.mails.entries()) {
        // a draft names what it answers by a UUID, as the backend's IDs are
        const id = `01900000-0000-7000-8000-${String((i + 1) * 100_000 + n).padStart(12, '0')}`;
        const meta: MessageMeta = {
          message_id: id, thread_id: m.thread ?? `t-${id}`, received_at: new Date(NOW.getTime() - m.ago * 60_000).toISOString().replace('.000Z', 'Z'), size: 2048, revision: 1,
          // a provider folder with the long name has a count too (P24.07)
          folder_ids: long && m.unread === true ? [inbox, own] : [inbox],
          flags: { seen: m.unread !== true, flagged: m.star === true, answered: false, draft: false },
        };
        b.messages.set(id, meta);
        mails.set(id, m);
      }
      return { b, of, mails };
    });
  }

  /** The server keeps folders from now on, and has these; before the sign-in. */
  withFolders(folders: Omit<UserFolder, 'position'>[]): this {
    this.folders = folders;
    this.session.features = ['user_folders'];
    return this;
  }

  get hasPins(): boolean {
    return this.folders?.some((f) => f.pin_position !== undefined) === true;
  }

  get online(): boolean {
    return this.session.online;
  }
  set online(on: boolean) {
    this.session.online = on;
  }

  readonly handle = async (route: Route): Promise<void> => {
    if (!this.online) return route.abort('internetdisconnected');
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^.*?(?=\/v1\/)/, '');
    const reply = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify(body) });
    if (path === '/v1/accounts' && req.method() === 'GET') return reply(200, { accounts: this.boxes.map((x) => x.b.account) });
    if (path === '/v1/sends/scheduled' && this.long) {
      return reply(200, { sends: Array.from({ length: LONG_COUNT }, (_, i): ScheduledSend => ({ operation_id: `op-${i}`, account_id: 'acc-1', draft_id: `draft-${i}`, send_at: '2027-01-04T06:00:00Z', send_state: 'scheduled', can_cancel: true })) });
    }
    if (this.folders && path === '/v1/user-folders' && req.method() === 'GET') {
      return reply(200, { folders: this.folders.map((f, i) => ({ ...f, position: i + 1 })), limits: {}, history_days: 90, fields: ['from', 'to_cc', 'subject', 'has_attachment', 'size', 'account'], changes: ['place', 'add', 'close', 'pause', 'resume', 'pin'] });
    }
    if (this.folders && path === '/v1/folder-operations' && req.method() === 'GET') {
      const folder = url.searchParams.get('folder_id') ?? '';
      const long = this.long ? LONG_ADDRESS : 'fatura@liman.example';
      return reply(200, { operations: [
        { operation_id: 'op-3', kind: 'move', changes: JSON.stringify({ version: 1, changes: [{ place: { messages: [], to: folder } }, { add: { folder, sender: { kind: 'address', value: long } } }] }), message_count: 3, applied_at: '2026-12-20T09:00:00Z' },
        { operation_id: 'op-2', kind: 'pause', changes: JSON.stringify({ version: 1, changes: [{ pause: { folder, at: '2026-12-19T09:00:00Z' } }] }), message_count: 0, applied_at: '2026-12-19T09:00:00Z', undone_at: '2026-12-19T10:00:00Z' },
        { operation_id: 'op-1', kind: 'create', changes: JSON.stringify({ version: 1, changes: [{ create: { folder } }] }), message_count: 0, applied_at: '2026-12-18T09:00:00Z' },
      ] });
    }
    if (path === '/v1/search') return reply(200, { hits: [], complete: true });
    if (path === '/v1/actions' && req.method() === 'POST') {
      const body = req.postDataJSON() as MailActionRequest;
      const at = this.boxes.find((x) => x.b.accountId === body.account_id);
      if (at) return reply(202, await at.b.createAction({ idempotencyKey: req.headers()['idempotency-key'] ?? '', body }));
    }
    const operationId = /^\/v1\/operations\/([^/]+)$/.exec(path)?.[1];
    for (const { b } of operationId === undefined ? [] : this.boxes) {
      const known = await b.getOperation({ operationId: operationId as string }).catch(() => null);
      if (known) return reply(200, known);
    }
    const upload = this.session.mail.drafts.get(/^\/v1\/drafts\/([^/]+)\/attachments$/.exec(path)?.[1] ?? '');
    if (upload) {
      upload.revision += 1;
      return reply(201, { draft_id: path.split('/')[3], account_id: upload.account_id, revision: upload.revision, held: false,
        attachments: [{ part_id: '2', filename: decodeURIComponent(req.headers()['x-attachment-name'] ?? 'dosya'), content_type: 'text/plain', size: req.postDataBuffer()?.length ?? 0 }] });
    }
    const m = /^\/v1\/accounts\/([^/]+)\/(.+)$/.exec(path);
    const box = this.boxes.find((x) => x.b.accountId === m?.[1]);
    if (!m || !box) return this.session.handle(route);
    const { b, of, mails } = box;
    const q = (k: string) => url.searchParams.get(k);
    if (m[2] === 'snapshot') return reply(200, await b.getAccountSnapshot({ accountId: b.accountId, ...(q('page_token') === null ? {} : { pageToken: q('page_token') as string }) }));
    if (m[2] === 'changes') return reply(200, await b.getAccountChanges({ accountId: b.accountId, cursor: q('cursor') ?? '' }));
    if (m[2] === 'sender-addresses') return reply(200, { declarable: true, addresses: [{ address: of.address, name: 'Deniz Aksoy', source: 'account', status: 'verified', usable: true }] });
    if (m[2] === 'envelopes') {
      const ids = (req.postDataJSON() as { message_ids: string[] }).message_ids;
      return reply(200, { missing: ids.filter((id) => !mails.has(id)), envelopes: ids.flatMap((id) => {
        const x = mails.get(id);
        const [name = '', address = ''] = x?.from ?? [];
        const attachments: AttachmentPart[] = (x?.files ?? []).map(([filename, content_type, size], i) => ({ part_id: `${i + 2}`, filename, content_type, size, inline: false }));
        return x ? [{ message_id: id, subject: x.subject, sent_at: b.messages.get(id)?.received_at, from: [{ name, address }], sender: [], to: [{ name: 'Deniz Aksoy', address: of.address }, ...(x.to ?? []).map((to) => ({ name: '', address: to }))], cc: (x.cc ?? []).map((cc) => ({ name: '', address: cc })), bcc: [], reply_to: [],
          snippet: x.snippet, attachments }] : [];
      }) });
    }
    const part = /^messages\/([^/]+)\/(stream-grant|body)$/.exec(m[2] ?? '');
    const x = mails.get(part?.[1] ?? '');
    if (part && x) {
      if (part[2] === 'stream-grant') return reply(200, { grant: 'g', url: `${path.replace(/stream-grant$/, 'body')}?grant=g`, expires_at: '2099-01-01T00:00:00Z' });
      if (this.bodyStatus !== null) return reply(this.bodyStatus, { error: { code: 'unavailable', message: 'unavailable', retryable: true, request_id: 'req_design' } });
      return reply(200, { kind: x.html ? 'html' : 'text', content: x.html ?? x.text ?? x.snippet, simplified: false, remote_images: x.html ? 1 : 0, inline: [], ...(x.headers ? { headers: x.headers } : {}) });
    }
    return this.session.handle(route);
  };
}

/** Signs in and waits for the list. The page needs the time zone, the language and reduced motion from its context. */
export async function openDesign(page: Page, fake: DesignBackend, look: Record<string, unknown> = {}, signsIn = true): Promise<void> {
  // the waits below may take longer than the 60 s of a test in playwright.config.ts: they decide, not that limit
  test.setTimeout(Math.max(test.info().timeout, 90_000));
  await page.clock.setFixedTime(NOW);
  // no key of the tests reaches a notification, and nobody was asked about them
  await page.addInitScript((appearance) => {
    if (Object.keys(appearance).length > 0) localStorage.setItem('towhom.appearance', JSON.stringify(appearance));
  }, look);
  await page.route((url) => url.pathname.startsWith('/api/'), fake.handle);
  await page.goto('/');
  if (!signsIn) return;
  // the server's page sends the browser back by itself, however long that takes; the address it comes back to works once
  const start = page.locator('[data-action="signin-continue"]');
  for (let tries = 1; ; tries++) {
    const back = page.waitForEvent('framenavigated', { predicate: (f) => f === page.mainFrame() && new URL(f.url()).pathname === '/auth/callback', timeout: 30_000 });
    await start.click();
    await back;
    // signed in, or asked again: a page that was loaded again after a network change (network-change.ts) lost its sign-in
    const signedIn = page.locator('[data-session="signed-in"]');
    await expect(signedIn.or(start)).toBeVisible({ timeout: 45_000 });
    if (await signedIn.isVisible() || tries === 3) break;
  }
  if (fake.boxes.length === 0) return;
  // a mailbox is called by its provider until its address was read; where the boxes stand beside the list, each has to be there
  const named = async () => {
    const beside = await page.locator('.workspace').getAttribute('data-layout') === 'three';
    if (beside) await expect(page.locator('.tree-mailbox-name')).toHaveCount(fake.boxes.length, { timeout: 20_000 });
    await expect(page.locator('.inbox-account, .tree-mailbox-name').filter({ hasText: /^(google_workspace|gmail|fastmail)$/ })).toHaveCount(0, { timeout: 20_000 });
  };
  if (fake.boxes.every((x) => x.mails.size === 0)) {
    await expect(page.locator('.mail-list .pane-empty')).toBeVisible({ timeout: 45_000 });
    return named();
  }
  await expect(page.locator('.inbox-row').first()).toBeVisible({ timeout: 45_000 });
  // the headers come after the list, and the files of the newest message after those; a pinned folder has that message (P26.03)
  await expect.poll(async () => {
    const waits = await page.locator('.inbox-row[data-loading]').count() + (fake.hasPins || await page.locator('.inbox-attachment').count() > 0 ? 0 : 1);
    if (waits > 0) await page.evaluate(() => void globalThis.dispatchEvent(new Event('online')));
    return waits;
  }, { timeout: 30_000, intervals: [100, 500] }).toBe(0);
  await named();
}

/** Waits until the screen shows what the server holds: an opened message is read there, the rows and the unread counts say
 * so, and no sync runs. A picture taken before shows how fast the machine is. */
export async function settled(page: Page, fake: DesignBackend): Promise<void> {
  await expect.poll(() => {
    const unread = Object.fromEntries(fake.boxes.flatMap(({ b }) => [...b.messages.values()].map((m) => [m.message_id, !m.flags.seen])));
    const inboxes = fake.boxes.reduce((n, { b }) => {
      const inbox = [...b.folders.values()].find((f) => f.role === 'inbox')?.folder_id ?? '';
      return n + [...b.messages.values()].filter((m) => !m.flags.seen && m.folder_ids.includes(inbox)).length;
    }, 0);
    return page.evaluate((server) => {
      const open: string[] = [];
      // the mail behind the settings stands still until it shows again
      const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].filter((el) => el.checkVisibility());
      const count = (el: Element | null | undefined) => Number(el?.querySelector('.tree-count')?.textContent ?? 0);
      for (const el of all('.reader-message')) if (server.unread[el.dataset['messageId'] ?? '']) open.push('the open message is unread on the server');
      for (const { dataset: d } of all('.inbox-row[data-message-id]')) {
        if (d['pending'] === 'true' || d['unread'] !== String(server.unread[d['messageId'] ?? ''])) open.push(`row ${d['messageId'] ?? ''}`);
      }
      for (const el of all('.tree-item[data-view="all"]')) if (count(el) !== server.inboxes) open.push('the count of all inboxes');
      // the foot of the boxes stands alone on a phone, where the status of the list is not on screen
      for (const el of all('[data-sync-foot]')) if (['loading', 'syncing'].includes(el.dataset['level'] ?? '')) open.push('the foot of the boxes');
      if (all('.folder-scan').length > 0) open.push('a scan for the folders');
      for (const el of all('[data-sync-status]')) if (['loading', 'syncing'].includes(el.dataset['syncStatus'] ?? '')) open.push('a sync');
      return open;
    }, { unread, inboxes });
  }, { timeout: 20_000 }).toEqual([]);
}

export const row = (page: Page, subject: string) => page.locator('.inbox-row', { has: page.locator('.inbox-subject', { hasText: subject }) }).first();
