// SPDX-License-Identifier: AGPL-3.0-only
// E2E harness of the custom smart boxes screen (P10.05, UX-07). It mounts the real SmartBoxes screen over the real
// store Worker (an in-memory profile) seeded with one mailbox's inbox, and the real production source
// (`createSmartBoxSource`) over a stand-in of the backend's `/v1/smart-boxes` (P10.04) that records every request and
// answers like the backend: a new or edited box is a draft whose first preview is partial (3 of 5 messages scored),
// the next one complete; a description about invoices ("invoice" / "fatura") matches m2 and m4 plus one message that
// is not on this device; "everything" / "her şey" matches all (clarification `matches_everything`); "nothing" /
// "hiçbir" matches none (`no_matches`); a description of invisible characters only is refused as `label_unusable`;
// a definition whose version is not the stored version + 1 is a conflict. Query parameters: `locale=tr`.
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SmartBoxes } from '../../src/features/boxes/SmartBoxes';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import '../../src/i18n/all';
import type { Locale } from '../../src/i18n';
import { applyAppearance, buildLayoutStylesheet, buildStylesheet } from '../../src/design';
import { ApiError, type AccountSummary, type FolderMeta, type MessageMeta, type SmartBox, type SmartBoxPreview } from '../../src/generated/api';
import { startLocalStoreWorker } from '../../src/store/client';
import { BOX_ORDER_SETTING } from '../../src/store/smartBoxes';
import { createSmartBoxSource } from '../../src/sync/smartBoxes';

const params = new URLSearchParams(globalThis.location.search);
const store = startLocalStoreWorker();
const T0 = Date.now();
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const acct: AccountSummary = { account_id: 'acc-a', kind: 'personal', protocol: 'imap', provider_preset: 'gmail', connection_state: 'connected', revision: 1 };
const fold = (id: string, name: string, role: NonNullable<FolderMeta['role']>): FolderMeta => ({ folder_id: id, name, role, revision: 1 });
const msg = (id: string, min: number): MessageMeta => ({
  message_id: id, thread_id: `t-${id}`, received_at: at(min), size: 2048, revision: 1, folder_ids: ['a-in'],
  flags: { seen: false, flagged: false, answered: false, draft: false },
});
const MAIL: [string, number, string, string][] = [
  ['m1', -50, 'Newsletter <news@example.org>', 'Weekly digest'],
  ['m2', -40, 'Ayşe Yılmaz <ayse@örnek.com.tr>', 'Fatura: son ödeme çarşamba'],
  ['m3', -30, 'Friend <friend@example.org>', 'Lunch?'],
  ['m4', -20, 'Acme Billing <billing@acme.example>', 'Invoice 2026-114 is due'],
  ['m5', -10, 'Shop <orders@shop.example>', 'Your order has shipped'],
];

interface Stored { box: SmartBox; previews: number }
const boxes = new Map<string, Stored>();
const requests: { op: string; boxId?: string; key?: string; definition?: unknown; confirm?: boolean }[] = [];
let nextId = 1;
let keys = 0;

function labelOf(definition: string): string {
  const d = JSON.parse(definition) as { semantic: { label: string }[] };
  return d.semantic.map((s) => s.label).join(' ').toLowerCase();
}
function refuseUnusable(definition: string): void {
  const d = JSON.parse(definition) as { semantic: { label: string }[] };
  if (d.semantic.some((s) => s.label.replace(/[\u200b-\u200d\u2060\ufeff\s]/g, '') === '')) {
    throw new ApiError({ status: 422, code: 'invalid_policy', message: 'label_unusable', retryable: false, requestId: 'req-e2e', retryAfterSeconds: undefined });
  }
}
const notFound = () => new ApiError({ status: 404, code: 'not_found', message: 'not found', retryable: false, requestId: 'req-e2e', retryAfterSeconds: undefined });

function preview(s: Stored): SmartBoxPreview {
  s.previews += 1;
  const label = labelOf(s.box.definition);
  const all = MAIL.map(([id, min]) => ({ message_id: id, account_id: 'acc-a', received_at: at(min), score: 0.95 }));
  const base = { box_id: s.box.id, version: s.box.version, status: s.box.status, model_version: 'dm-e2e' };
  const window = { candidates: 5, window_complete: true };
  if (s.previews === 1) {
    const partial = label.includes('invoice') || label.includes('fatura') ? [{ message_id: 'm2', account_id: 'acc-a', received_at: at(-40), score: 0.93 }] : [];
    return { ...base, coverage: { ...window, scored: 3, complete: false }, matches: partial };
  }
  const done = { ...window, scored: 5, complete: true };
  if (label.includes('everything') || label.includes('her şey')) return { ...base, coverage: done, matches: all, clarification: 'matches_everything' };
  if (label.includes('invoice') || label.includes('fatura')) {
    return { ...base, coverage: done, matches: [
      { message_id: 'm2', account_id: 'acc-a', received_at: at(-40), score: 0.93 },
      { message_id: 'm4', account_id: 'acc-a', received_at: at(-20), score: 0.86 },
      { message_id: 'remote-1', account_id: 'acc-a', received_at: at(-500), score: 0.81 },
    ] };
  }
  return { ...base, coverage: done, matches: [], clarification: 'no_matches' };
}

const source = createSmartBoxSource({
  listSmartBoxes: async () => {
    requests.push({ op: 'list' });
    return { boxes: [...boxes.values()].map((s) => s.box) };
  },
  createSmartBox: async (o) => {
    requests.push({ op: 'create', key: o.idempotencyKey, definition: JSON.parse(o.body.definition) });
    refuseUnusable(o.body.definition);
    const d = JSON.parse(o.body.definition) as { name: string };
    const box: SmartBox = { id: `box-${nextId++}`, name: d.name, version: 1, status: 'draft', definition: JSON.stringify(JSON.parse(o.body.definition)) };
    boxes.set(box.id, { box, previews: 0 });
    return box;
  },
  updateSmartBox: async (o) => {
    const s = boxes.get(o.boxId);
    requests.push({ op: 'update', boxId: o.boxId, key: o.idempotencyKey,
      ...(o.body.definition === undefined ? {} : { definition: JSON.parse(o.body.definition) }),
      ...(o.body.confirm === undefined ? {} : { confirm: o.body.confirm }) });
    if (!s) throw notFound();
    if (o.body.definition !== undefined) {
      refuseUnusable(o.body.definition);
      const d = JSON.parse(o.body.definition) as { name: string; version: number };
      if (d.version !== s.box.version + 1) {
        throw new ApiError({ status: 409, code: 'conflict', message: 'stale', retryable: false, requestId: 'req-e2e', retryAfterSeconds: undefined });
      }
      s.box = { ...s.box, name: d.name, version: d.version, definition: JSON.stringify(d) };
      s.previews = 0;
    }
    if (o.body.confirm) s.box = { ...s.box, status: 'active' };
    return s.box;
  },
  deleteSmartBox: async (o) => {
    requests.push({ op: 'delete', boxId: o.boxId, key: o.idempotencyKey });
    if (!boxes.delete(o.boxId)) throw notFound();
    return { id: o.boxId };
  },
  previewSmartBox: async (o) => {
    requests.push({ op: 'preview', boxId: o.boxId });
    const s = boxes.get(o.boxId);
    if (!s) throw notFound();
    return preview(s);
  },
}, { newKey: () => `key-${++keys}` });

async function seed(): Promise<void> {
  await store.open({ instanceId: globalThis.location.origin, organizationId: 'org-e2e-boxes' }, { persistent: false });
  await store.call('upsertAccount', acct);
  await store.call('upsertFolders', 'acc-a', [fold('a-in', 'Gelen Kutusu', 'inbox')]);
  await store.call('upsertMessages', 'acc-a', MAIL.map(([id, min]) => msg(id, min)));
  for (const [id, , sender, subject] of MAIL) await store.call('putEnvelope', id, { sender, subject, snippet: '' });
}

const seeded = seed();
Object.assign(globalThis, {
  __towhomE2E: {
    seeded,
    requests: () => requests.filter((r) => r.op !== 'list' && r.op !== 'preview'),
    order: () => store.call('getSetting', BOX_ORDER_SETTING),
    actions: () => store.call('listActions'),
    folder: (folderId: string) => store.call('listMessages', { accountId: 'acc-a', folderId }),
  },
});

const locale: Locale = params.get('locale') === 'tr' ? 'tr' : 'en';
applyAppearance(document.documentElement, { theme: 'light', contrast: 'standard', density: 'comfortable', motion: 'reduced' });
document.documentElement.lang = locale;

function Harness() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let live = true;
    void seeded.then(() => live && setReady(true));
    return () => {
      live = false;
    };
  }, []);
  return (
    <main id="app-root" data-seeded={ready}>
      <I18nProvider locale={locale}>
        {ready ? <SmartBoxes source={source} store={store} /> : null}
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
