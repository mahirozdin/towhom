// SPDX-License-Identifier: AGPL-3.0-only
// E2E harness of the start-up and desktop memory benches (P17.12, docs/benchmarks/startup-memory.md). It starts the
// way the signed-in app starts on this surface: the store Worker with the surface's key store (web: IndexedDB;
// Electron: the safeStorage vault) opening a persistent profile (OPFS), the app-shell service worker registered through
// the surface adapter (web; Electron has none), and the real MailWorkspace (search on) over the store. The shipped app
// keeps its session tokens in memory only, so a restart of it ends at the sign-in screen; this page stands in for the
// signed-in start over a cached inbox (TODO P17.12 note in docs/benchmarks/startup-memory.md).
// The first load of a profile seeds `messages` synthetic messages (default 5 000; EN + TR words, threads of three,
// half Important) through the Worker protocol and remembers that in localStorage; every later load only opens the
// store and shows the inbox. Seeding is test scaffolding; the page records, relative to its navigation start, when
// the newest rows of the inbox were first in a painted frame (`inboxMs`, and `inboxAt` in wall-clock ms for the
// Electron launch time). Every body comes at once from an in-page source: the golden-corpus newsletter, so an open
// thread and the reply composer's quoted history hold realistic HTML. Query parameter: `messages`.
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { CORPUS } from '../../../../tests/html-corpus/corpus';
import { MailWorkspace } from '../../src/features/mail/MailWorkspace';
import { unavailableServerSearch } from '../../src/features/mail/mailSearch';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import { applyAppearance, buildLayoutStylesheet, buildStylesheet } from '../../src/design';
import type { AccountSummary, FolderMeta, MessageMeta } from '../../src/generated/api';
import { platform } from '../../src/platform';
import { startLocalStoreWorker } from '../../src/store/client';
import type { ClassificationInput } from '../../src/store/importance';
import type { BodySource } from '../../src/store/mailbox';

const params = new URLSearchParams(globalThis.location.search);
const MESSAGES = Math.max(100, Math.min(100_000, Number(params.get('messages') ?? 5_000) || 5_000));
const CHUNK = 5_000;
const SEEDED_KEY = 'towhom.e2e.startup.seeded';

// ── start-up marks: installed first, so nothing the page renders is missed ──────────────────────────────────────
const marks: { inboxMs: number | null; inboxAt: number | null } = { inboxMs: null, inboxAt: null };
const inboxShown = () => document.querySelector('.inbox')?.getAttribute('data-inbox') === 'ready'
  && document.querySelector('.inbox-row[data-message-id="s0"]') !== null;
const watcher = new MutationObserver(() => {
  if (marks.inboxMs !== null || !inboxShown()) return;
  watcher.disconnect();
  // the frame that shows the rows, then the first task after it: painted and the main thread free again
  requestAnimationFrame(() => setTimeout(() => {
    const now = performance.now();
    marks.inboxMs = now;
    marks.inboxAt = performance.timeOrigin + now;
  }, 0));
});
watcher.observe(document, { subtree: true, childList: true, attributes: true });

const surface = platform();
const serviceWorker = surface.registerServiceWorker('/sw.js').catch(() => 'failed' as const);
const store = startLocalStoreWorker(surface.keyStore());
const acct: AccountSummary = { account_id: 'acc-startup', kind: 'personal', protocol: 'imap', provider_preset: 'gmail', connection_state: 'connected', revision: 1 };
const folders: FolderMeta[] = [
  { folder_id: 'in', name: 'INBOX', role: 'inbox', revision: 1 },
  { folder_id: 'ar', name: 'Archive', role: 'archive', revision: 1 },
];

// Deterministic synthetic corpus (mulberry32), as the list benches' harness (e2e/harness/perf.tsx).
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
];
const PEOPLE = [
  'Ayşe Yılmaz <ayse@ornek.com.tr>', 'Mehmet Öztürk <mehmet@ornek.com.tr>', 'Bob Stone <bob@example.com>',
  'Alice Park <alice@example.org>', 'Newsletter <news@example.com>', 'Zeynep Kaya <zeynep@ornek.com.tr>',
];
const T0 = Date.parse('2026-12-01T12:00:00Z');
const messageId = (i: number) => `s${i}`;

async function seed(): Promise<void> {
  await store.call('upsertAccount', acct);
  await store.call('upsertFolders', acct.account_id, folders);
  const r = rng(20261219);
  const words = (n: number) => Array.from({ length: n }, () => WORDS[Math.floor(r() * WORDS.length)]).join(' ');
  for (let from = 0; from < MESSAGES; from += CHUNK) {
    const to = Math.min(MESSAGES, from + CHUNK);
    const metas: MessageMeta[] = [];
    for (let i = from; i < to; i++) {
      metas.push({
        message_id: messageId(i), thread_id: `t-${Math.floor(i / 3)}`, received_at: new Date(T0 - i * 11 * 60_000).toISOString(),
        size: 48_000, revision: 1, folder_ids: [i % 10 === 9 ? 'ar' : 'in'],
        flags: { seen: r() < 0.7, flagged: r() < 0.05, answered: false, draft: false },
      });
    }
    await store.call('upsertMessages', acct.account_id, metas);
    await Promise.all(metas.map((m, k) => store.call('putEnvelope', m.message_id, {
      sender: PEOPLE[Math.floor(r() * PEOPLE.length)] ?? '', subject: `${words(3)} #${from + k}`, snippet: words(12), hasAttachments: r() < 0.2,
    })));
    const results: ClassificationInput[] = metas.map((m, k) => ({
      messageId: m.message_id, decision: (from + k) % 2 === 0 ? 'important' : 'not_important', reasons: [], score: 0.9, modelVersion: 'dm-startup', revision: 1,
    }));
    await store.call('applyClassifications', acct.account_id, results);
  }
  await store.call('setCursor', acct.account_id, 'c-1', '2026-12-19T00:00:00Z');
}

const timings: { seedMs: number | null; openMs: number | null } = { seedMs: null, openMs: null };
const ready = (async () => {
  const t0 = performance.now();
  await store.open({ instanceId: globalThis.location.origin, organizationId: 'org-e2e-startup' }, { persistent: true });
  timings.openMs = performance.now() - t0;
  if (globalThis.localStorage.getItem(SEEDED_KEY) !== String(MESSAGES)) {
    const t1 = performance.now();
    await seed();
    timings.seedMs = performance.now() - t1;
    globalThis.localStorage.setItem(SEEDED_KEY, String(MESSAGES));
  }
})();

/** Every body at once: the golden-corpus newsletter (the bench measures the client, not the network). */
const NEWSLETTER = CORPUS.find((c) => c.id === 'newsletter')?.body().replace(/\{\{R\}\}/g, 'https://cdn.example/r.png') ?? '';
const bodySource: BodySource = async () => ({ kind: 'html', content: NEWSLETTER });

Object.assign(globalThis, {
  __towhomE2E: {
    ready, marks, timings, messages: MESSAGES, serviceWorker,
    controlled: () => globalThis.navigator.serviceWorker?.controller != null,
  },
});

applyAppearance(document.documentElement, { theme: 'light', contrast: 'standard', density: 'comfortable', motion: 'reduced' });
const SEARCH = { server: unavailableServerSearch };

function Harness() {
  const [shown, setShown] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    ready.then(() => live && setShown(true), (e: unknown) => live && setFailed(String(e)));
    return () => {
      live = false;
    };
  }, []);
  return (
    <main id="app-root" data-ready={shown} data-failed={failed ?? ''}>
      <I18nProvider locale="en">
        {shown ? <MailWorkspace store={store} bodySource={bodySource} search={SEARCH} /> : null}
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
