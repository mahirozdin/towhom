// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P12.10 acceptance: schedule send in the composer and the reminders mount (UX-09). Expected behaviour from
// docs/todo/open-detail.md#p1210, docs/architecture/sync.md "Scheduled send" / "Scheduled send engine (P8.10)",
// docs/product/ux.md UX-09 and contracts/openapi.yaml (`SendDraftRequest.send_at`, 409 `waiting_for_sync`):
//   * the composer's Send later offers default times from the working hours: the next start of working hours when
//     now is outside them, then tomorrow and next week at the start of the working day, never the same time twice;
//     a custom time in the past is refused;
//   * the chosen time is stored with the queued send (no Undo Send hold) and sent to the backend as `send_at`;
//     a cancel before the backend took it makes the draft editable again; a time that is not a date is refused;
//   * `409 waiting_for_sync` records nothing at the backend: the send stays queued with the same key and revision and
//     the next run replays exactly that request; the composer and the Scheduled view say it waits for sync;
//   * `pushAvailable` comes from the surface's and server's capabilities (Web Push + VAPID key, not public computer);
//   * English and Turkish.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { sendTimeSuggestions } from '../src/composer/schedule';
import { Composer, type ComposerProps } from '../src/features/mail/Composer';
import { ReminderList, type ReminderListProps, reminderCounts } from '../src/features/reminders/ReminderLists';
import { createApiClient } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { DraftError } from '../src/store/drafts';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { MailStoreCaller } from '../src/store/mailbox';
import { dispatchPendingSends, storeClientDraftQueue, type DraftQueueCaller } from '../src/sync/drafts';
import { pushAvailable } from '../src/sync/push';
import type { WorkingHoursView } from '../src/sync/reminders';
import { account, memDb, wrapDb } from './store-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ACC = '01900000-0000-7000-8000-00000001a001';
const D1 = '01900000-0000-7000-8000-0000000de0a1';
const ME = 'ayse@acme.com.tr';

/** Istanbul (UTC+3 all year), Monday–Friday 09:00–17:00. */
const HOURS: WorkingHoursView = {
  enabled: true, timeZone: 'Europe/Istanbul', days: [1, 2, 3, 4, 5], startMinute: 9 * 60, endMinute: 17 * 60, insideNow: false,
};
const iso = (s: { kind: string; at: Date }[]) => s.map((x) => ({ kind: x.kind, at: x.at.toISOString() }));

async function jsdomDb() {
  const real = await memDb();
  const fix = (bind: unknown) => (Array.isArray(bind)
    ? bind.map((v) => (ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : v)) : bind);
  return wrapDb(real, {
    exec: ((sql: string, opts?: { bind?: unknown }) => (opts ? real.exec(sql, { ...opts, bind: fix(opts.bind) } as never) : real.exec(sql))) as never,
  });
}

async function openStore() {
  const store = await LocalStore.open({ db: await jsdomDb(), profile: { instanceId: 'https://mail.example.org', organizationId: 'org-1' }, keyStore: new MemoryKeyStore() });
  await store.upsertAccount(account(ACC));
  return store;
}

function caller(store: LocalStore): MailStoreCaller & DraftQueueCaller {
  return {
    call: (m: string, ...a: unknown[]) => (store as unknown as Record<string, (...x: unknown[]) => Promise<unknown>>)[m]?.(...a),
  } as unknown as MailStoreCaller & DraftQueueCaller;
}

let host: HTMLDivElement | null = null;
afterEach(() => {
  host?.remove();
  host = null;
});

const settle = () => act(async () => {
  let last = '';
  let quiet = 0;
  for (let i = 0; i < 400 && quiet < 5; i++) {
    await new Promise((r) => setTimeout(r, 2));
    const now = host?.innerHTML ?? '';
    quiet = now === last ? quiet + 1 : 0;
    last = now;
  }
});

async function mount(node: React.ReactElement, locale: Locale = 'en') {
  host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<I18nProvider locale={locale}>{node}</I18nProvider>));
  await settle();
  const el = host;
  const type = async (sel: string, v: string) => {
    const i = el.querySelector<HTMLInputElement | HTMLTextAreaElement>(sel);
    if (!i) throw new Error(`missing ${sel}`);
    const proto = i instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(i, v);
      i.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const click = async (sel: string) => {
    const b = el.querySelector<HTMLElement>(sel);
    if (!b) throw new Error(`missing ${sel} in ${el.innerHTML}`);
    await act(async () => b.click());
    await settle();
  };
  const text = (sel: string) => el.querySelector(sel)?.textContent ?? null;
  return { el, type, click, text, unmount: () => act(() => root.unmount()) };
}

const renderComposer = (props: ComposerProps, locale: Locale = 'en') =>
  mount(<Composer newId={() => D1} own={[ME]} signature="" {...props} />, locale);

describe('send time suggestions from the working hours', () => {
  it('outside working hours: their next start first; tomorrow at that same start is not offered twice', () => {
    // Thursday 2026-12-17 23:00 in Istanbul.
    const s = sendTimeSuggestions(new Date('2026-12-17T20:00:00Z'), HOURS);
    expect(iso(s)).toEqual([
      { kind: 'workStart', at: '2026-12-18T06:00:00.000Z' }, // Friday 09:00
      { kind: 'nextWeek', at: '2026-12-21T06:00:00.000Z' }, // Monday 09:00
    ]);
  });

  it('inside working hours: tomorrow and next week at the start of the working day', () => {
    // Thursday 11:00 in Istanbul.
    const s = sendTimeSuggestions(new Date('2026-12-17T08:00:00Z'), HOURS);
    expect(iso(s)).toEqual([
      { kind: 'tomorrow', at: '2026-12-18T06:00:00.000Z' },
      { kind: 'nextWeek', at: '2026-12-21T06:00:00.000Z' },
    ]);
  });

  it('Friday evening: tomorrow (Saturday) and next week both fall on Monday 09:00, offered once', () => {
    const s = sendTimeSuggestions(new Date('2026-12-18T16:00:00Z'), HOURS);
    expect(iso(s)).toEqual([{ kind: 'workStart', at: '2026-12-21T06:00:00.000Z' }]);
  });

  it('without working hours: no working-hours start, two future times', () => {
    const now = new Date('2026-12-17T08:00:00Z');
    const s = sendTimeSuggestions(now, null);
    expect(s.map((x) => x.kind)).toEqual(['tomorrow', 'nextWeek']);
    expect(s.every((x) => x.at.getTime() > now.getTime())).toBe(true);
  });
});

describe('the scheduled send in the local queue', () => {
  it('stores the chosen time without an Undo Send hold; cancel clears it; a non-date is refused', async () => {
    const store = await openStore();
    await store.saveDraft({ draftId: D1, accountId: ACC, to: ['deniz@acme.com.tr'], cc: [], subject: 'Rapor', body: 'Ekte' });
    await expect(store.queueSend(D1, '2026-12-17T20:00:00.000Z', 0, 'yarın sabah')).rejects.toSatisfy(
      (e) => e instanceof DraftError && e.problem === 'bad_send_time');
    expect((await store.getDraft(D1))?.status).toBe('draft');

    const q = await store.queueSend(D1, '2026-12-17T20:00:00.000Z', 10_000, '2026-12-18T09:00:00+03:00');
    expect(q).toMatchObject({ status: 'pending_send', sendAt: '2026-12-18T06:00:00.000Z', sendAfter: null });
    const back = await store.cancelSend(D1, '2026-12-17T20:00:01.000Z');
    expect(back).toMatchObject({ status: 'draft', sendAt: null, sendKey: null });
  });
});

interface Call { path: string; key: string | null; body: Record<string, unknown> | undefined }

/** Drafts and sends as the contract says; the provider draft "arrives" only after `providerReady`. */
function backend() {
  const calls: Call[] = [];
  const state = { providerReady: false, revision: 0 };
  const json = (status: number, v: unknown) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
  const fetchFn = (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    calls.push({ path: url.pathname, key: new Headers(init.headers).get('idempotency-key'), body });
    if (url.pathname === '/v1/drafts' && init.method === 'POST') {
      state.revision = 1;
      return json(201, { draft_id: body?.draft_id, account_id: ACC, revision: 1, held: false });
    }
    if (url.pathname === `/v1/drafts/${D1}/send`) {
      if (!state.providerReady) {
        return json(409, { error: { code: 'waiting_for_sync', message: 'The draft is not at the provider yet; save it first', retryable: false, request_id: 'r1' } });
      }
      return json(202, {
        operation_id: 'op-1', status: 'accepted', provider_confirmed: false, revision: 1, request_id: 'r2',
        send_state: 'scheduled', send_at: body?.send_at,
      });
    }
    return json(404, { error: { code: 'not_found', message: 'Not found', retryable: false, request_id: 'r3' } });
  }) as unknown as typeof fetch;
  return { api: createApiClient({ baseUrl: 'https://mail.example.org', fetch: fetchFn, token: () => 'twa_session' }), calls, state };
}

describe('dispatching a scheduled send', () => {
  it('sends send_at; waiting_for_sync keeps it queued and the next run replays the same request', async () => {
    const store = await openStore();
    await store.saveDraft({ draftId: D1, accountId: ACC, to: ['deniz@acme.com.tr'], cc: [], subject: 'Rapor', body: 'Ekte' });
    const q = await store.queueSend(D1, new Date().toISOString(), 0, '2026-12-18T06:00:00.000Z');
    const b = backend();
    const queue = storeClientDraftQueue(caller(store));

    const first = await dispatchPendingSends(queue, b.api, { accountId: ACC });
    expect(first).toEqual([{ draftId: D1, outcome: 'retry', code: 'waiting_for_sync' }]);
    const kept = await store.getDraft(D1);
    expect(kept).toMatchObject({ status: 'pending_send', sendKey: q.sendKey, sendAt: '2026-12-18T06:00:00.000Z', sendRevision: 1 });

    b.state.providerReady = true;
    const second = await dispatchPendingSends(queue, b.api, { accountId: ACC });
    expect(second.map((r) => r.outcome)).toEqual(['sent']);
    expect(await store.getDraft(D1)).toMatchObject({ status: 'sending' });
    const sends = b.calls.filter((c) => c.path.endsWith('/send'));
    expect(sends).toHaveLength(2);
    for (const s of sends) {
      expect(s.key).toBe(q.sendKey);
      expect(s.body).toEqual({ draft_revision: 1, send_at: '2026-12-18T06:00:00.000Z' });
    }
    // One draft save: the replay does not save again.
    expect(b.calls.filter((c) => c.path === '/v1/drafts')).toHaveLength(1);
  });
});

describe('Send later in the composer', () => {
  const now = () => new Date('2026-12-17T20:00:00Z');

  it('offers times from the working hours; the chosen one is queued as a scheduled send that waits for sync', async () => {
    const store = await openStore();
    const queued: unknown[] = [];
    const ui = await renderComposer({ store: caller(store), accountId: ACC, schedule: { hours: HOURS, now }, onQueued: (d) => queued.push(d) });
    expect(ui.el.querySelector('[data-action="schedule-open"]')?.getAttribute('aria-label')).toBe('Send later');
    expect(ui.el.querySelector('[data-send-time]')).toBeNull();
    await ui.click('[data-action="schedule-open"]');
    const offered = [...ui.el.querySelectorAll('[data-send-time]')].map((b) => b.getAttribute('data-send-time'));
    expect(offered).toEqual(['workStart', 'nextWeek']);
    expect(ui.text('[data-send-time="workStart"]')).toMatch(/^When working hours start Fri \d/); // the real time beside it
    await ui.click('[data-action="schedule-open"]');

    await ui.type('#composer-to', 'deniz@acme.com.tr');
    await ui.type('#composer-subject', 'Rapor');
    await ui.click('[data-action="schedule-open"]');
    await ui.click('[data-send-time="workStart"]');
    // a choice sends nothing
    expect(ui.el.querySelector('form.composer')?.getAttribute('data-composer')).toBe('editing');
    expect(ui.text('[data-part="schedule"]')).toMatch(/^Not scheduled yet\. Press Schedule to send it on Friday, December 18, 2026 .*Send now instead$/);
    expect(ui.el.querySelector('[data-part="schedule"]')?.getAttribute('data-send-at')).toBe('2026-12-18T06:00:00.000Z');
    expect(ui.text('button[type="submit"]')).toBe('Schedule');
    // No Undo Send window for a scheduled send.
    expect(ui.el.querySelector('#composer-undo')).toBeNull();

    await ui.click('button[type="submit"]');
    expect(ui.el.querySelector('form.composer')?.getAttribute('data-composer')).toBe('scheduled');
    expect(ui.el.querySelector('[data-send-state="waiting_for_sync"]')?.textContent).toContain('Waiting for sync');
    const d = await store.getDraft(D1);
    expect(d).toMatchObject({ status: 'pending_send', sendAt: '2026-12-18T06:00:00.000Z', sendAfter: null });
    expect(queued).toHaveLength(1);

    // Cancel before the backend took it: editable again.
    await ui.click('.composer-actions button');
    expect((await store.getDraft(D1))?.status).toBe('draft');
    await ui.unmount();
  });

  it('a custom time in the past is refused; "Send now instead" drops the chosen time', async () => {
    const store = await openStore();
    const ui = await renderComposer({ store: caller(store), accountId: ACC, schedule: { hours: null, now } });
    await ui.click('[data-action="schedule-open"]');
    await ui.click('[data-action="schedule-pick"]');
    await ui.type('#composer-send-date', '2020-01-01');
    await ui.type('#composer-send-clock', '10:00');
    expect(ui.text('#composer-send-error')).toBe('Choose a time in the future.');
    // outside the form: Enter in a field of the dialog never sends
    expect(ui.el.querySelector('form.composer')?.contains(ui.el.querySelector('#composer-send-clock'))).toBe(false);
    expect((ui.el.querySelector('[data-action="send-at-custom"]') as HTMLButtonElement).disabled).toBe(true);
    await ui.type('#composer-send-date', '2027-01-04');
    expect(ui.text('.dialog [role="status"]')).toContain('Monday, January 4, 2027');
    await ui.click('[data-action="send-at-custom"]');
    expect(ui.el.querySelector('.dialog')).toBeNull();
    expect(ui.text('button[type="submit"]')).toBe('Schedule');
    await ui.click('[data-action="send-now-instead"]');
    expect(ui.text('button[type="submit"]')).toBe('Send');
    await ui.unmount();
  });

  it('without `schedule` there is no send-time choice', async () => {
    const store = await openStore();
    const ui = await renderComposer({ store: caller(store), accountId: ACC });
    expect(ui.el.querySelector('[data-part="schedule"], [data-action="schedule-open"]')).toBeNull();
    await ui.unmount();
  });

  it('Turkish', async () => {
    const store = await openStore();
    const ui = await renderComposer({ store: caller(store), accountId: ACC, schedule: { hours: HOURS, now } }, 'tr');
    expect(ui.el.querySelector('[data-action="schedule-open"]')?.getAttribute('aria-label')).toBe('Daha sonra gönder');
    await ui.click('[data-action="schedule-open"]');
    expect(ui.text('[data-send-time="workStart"]')).toContain('Çalışma saatleri başladığında');
    await ui.click('[data-send-time="workStart"]');
    expect(ui.text('[data-part="schedule"]')).toMatch(/^Henüz zamanlanmadı\. 18 Aralık 2026 Cuma .* Zamanla düğmesine basın\./);
    expect(ui.text('button[type="submit"]')).toBe('Zamanla');
    await ui.unmount();
  });
});

describe('the Scheduled view lists a send still on this device as waiting for sync', () => {
  const base: ReminderListProps = {
    name: 'scheduled', load: 'ready', reminders: [], sends: [], pushAvailable: false, now: new Date('2026-12-17T20:00:00Z'), currentId: null,
    waiting: [{ draftId: D1, accountId: ACC, sendAt: '2026-12-18T06:00:00.000Z' }],
    store: { call: async () => null } as unknown as MailStoreCaller,
    onOpen: () => undefined, onCancel: () => undefined, onCancelSend: () => undefined, onRetry: () => undefined, onCancelWaiting: () => undefined,
  };

  it('shows it with Cancel, which takes it back on this device', async () => {
    const cancelled: string[] = [];
    const ui = await mount(<ReminderList {...base} onCancelWaiting={(id) => cancelled.push(id)} />);
    expect(reminderCounts(base)).toEqual({ snoozed: 0, scheduled: 1, followups: 0 });
    const item = ui.el.querySelector(`[data-draft-id="${D1}"]`);
    expect(item?.getAttribute('data-status')).toBe('waiting_for_sync');
    expect(item?.textContent).toContain('Waiting for sync');
    await ui.click('[data-action="cancel-waiting-send"]');
    expect(cancelled).toEqual([D1]);
    await ui.unmount();
  });

  it('Turkish', async () => {
    const ui = await mount(<ReminderList {...base} />, 'tr');
    expect(ui.text(`[data-draft-id="${D1}"]`)).toContain('Eşitleme bekleniyor');
    await ui.unmount();
  });
});

describe('pushAvailable from capabilities', () => {
  // An uncompressed P-256 point: 0x04 then 64 bytes (base64url).
  const VAPID = btoa(String.fromCharCode(4, ...new Array<number>(64).fill(7))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const web = { capabilities: { webPush: true } } as Parameters<typeof pushAvailable>[0];
  const noWeb = { capabilities: { webPush: false } } as Parameters<typeof pushAvailable>[0];

  it('needs a Web Push surface, a server with Web Push and a usable key, and no public computer', () => {
    expect(pushAvailable(web, { webPush: true, vapidPublicKey: VAPID })).toBe(true);
    expect(pushAvailable(web, { webPush: true, vapidPublicKey: VAPID }, true)).toBe(false);
    expect(pushAvailable(noWeb, { webPush: true, vapidPublicKey: VAPID })).toBe(false);
    expect(pushAvailable(web, { webPush: false, vapidPublicKey: VAPID })).toBe(false);
    expect(pushAvailable(web, { webPush: true })).toBe(false);
    expect(pushAvailable(web, { webPush: true, vapidPublicKey: 'bozuk anahtar' })).toBe(false);
  });
});
