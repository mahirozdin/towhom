// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P14.03 acceptance — the approval queue (UX-16). Expected behaviour comes from docs/product/ux.md (UX-16: pending
// agent actions that need the user's confirmation, with exact content preview), blueprint §12.2 / ADR-0011 (an
// approval is bound to the exact draft hash, account, recipients, action and expiry; any change invalidates it;
// decisions are first-party) and contracts/openapi.yaml (`listApprovals`, `getApproval`, `decideApproval`):
//   * the queue lists the agent requests with their state; a pending one past its expiry shows as expired and cannot
//     be reviewed; nothing waiting says so; a failed load says so and retries;
//   * "Review" shows the exact message — from, to, cc, subject and the body as plain text (markup in it is shown as
//     text, never rendered, no image or link is created) — and "Approve" sends the payload hash of that preview with
//     a fresh Idempotency-Key; the row then shows the new state;
//   * a draft that changed after the request (409) cannot be approved: the panel says so and still offers Deny,
//     which names the listed hash; a read-only member (403) is told they cannot decide;
//   * every new string exists in English and Turkish, and the Turkish queue renders in Turkish.
import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useWaitingApprovals } from '../src/features/approvals/useWaitingApprovals';
import { ApprovalQueue } from '../src/features/approvals/ApprovalQueue';
import {
  type ApprovalsApi, type ApprovalsSource, approvalProblem, createApprovalsSource, isDecidable, shownStatus,
} from '../src/features/approvals/approvalQueue';
import { ApiError, type Approval, type ApprovalPreview } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { type Locale, catalogues } from '../src/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const HASH = 'a'.repeat(64);
const PREVIEW_HASH = 'b'.repeat(64);
const apiError = (status: number, code: ApiError['code']) =>
  new ApiError({ status, code, message: 'x', retryable: false, requestId: undefined, retryAfterSeconds: undefined });

function approval(over: Partial<Approval> = {}): Approval {
  return {
    approval_id: '01900000-0000-7000-8000-0000000ea001',
    action: 'send',
    account_id: '01900000-0000-7000-8000-00000001a001',
    draft_id: '01900000-0000-7000-8000-0000000de001',
    draft_revision: 2,
    requester_name: 'Satış asistanı',
    payload_hash: HASH,
    status: 'pending',
    expires_at: '2026-12-14T12:00:00.000Z',
    created_at: '2026-12-13T11:00:00.000Z',
    revision: 1,
    ...over,
  };
}

const PENDING = approval();
const USED = approval({ approval_id: '01900000-0000-7000-8000-0000000ea002', status: 'used', requester_name: 'Bot B' });
const STALE = approval({ approval_id: '01900000-0000-7000-8000-0000000ea003', expires_at: '2026-12-13T11:59:00.000Z' });
const BODY = 'Merhaba,\nteklifi onaylıyoruz.\n<img src="https://tracker.test/p.gif" onerror="alert(1)"> <a href="https://evil.test">tıkla</a>';
const PREVIEW: ApprovalPreview = {
  approval: { ...PENDING, payload_hash: PREVIEW_HASH },
  from: 'gönderen@örnek.test',
  content: { to: ['müşteri@example.test'], cc: [], subject: 'Teklif — onay', body_text: BODY },
};

let host: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  host?.remove();
  host = undefined;
  root = undefined;
});

async function mount(source: ApprovalsSource, locale: Locale = 'en', onWaiting?: (count: number) => void) {
  host = document.createElement('div');
  document.body.append(host);
  const r = createRoot(host);
  root = r;
  await act(async () => r.render(
    <StrictMode><I18nProvider locale={locale}><ApprovalQueue approvals={source} now={() => NOW} {...(onWaiting ? { onWaiting } : {})} /></I18nProvider></StrictMode>,
  ));
  const el = host;
  const settle = () => act(async () => { for (let i = 0; i < 20; i++) await new Promise((res) => setTimeout(res, 0)); });
  await settle();
  const button = (text: string, scope: ParentNode = el) => {
    const b = [...scope.querySelectorAll('button')].find((x) => x.textContent === text);
    if (!b) throw new Error(`no button "${text}" in ${el.innerHTML}`);
    return b;
  };
  const click = async (text: string, scope?: ParentNode) => {
    const b = button(text, scope);
    await act(async () => b.click());
    await settle();
  };
  const row = (id: string) => el.querySelector(`[data-approval-id="${id}"]`) as HTMLElement;
  return { el, click, button, row, settle };
}

const t = (key: string) => catalogues.en[key] ?? key;

function fakeSource(over: Partial<ApprovalsSource> = {}) {
  const decided: Array<{ id: string; verdict: string; hash: string }> = [];
  const source: ApprovalsSource = {
    list: vi.fn(async () => [PENDING, USED, STALE]),
    preview: vi.fn(async () => PREVIEW),
    decide: vi.fn(async (id, verdict, hash) => {
      decided.push({ id, verdict, hash });
      return { ...PENDING, approval_id: id, status: verdict === 'approve' ? 'approved' : 'denied', decided_at: '2026-12-13T12:00:01.000Z', revision: 2 } as Approval;
    }),
    ...over,
  };
  return { source, decided };
}

describe('approval source', () => {
  it('lists, previews and decides through the contract operations with a fresh key per decision', async () => {
    const calls: unknown[] = [];
    const api: ApprovalsApi = {
      listApprovals: async (o) => { calls.push(['list', o]); return { approvals: [PENDING] }; },
      getApproval: async (o) => { calls.push(['get', o]); return PREVIEW; },
      decideApproval: async (o) => { calls.push(['decide', o]); return PENDING; },
    };
    let n = 0;
    const s = createApprovalsSource(api, { newKey: () => `key-${++n}` });
    expect(await s.list()).toEqual([PENDING]);
    await s.preview(PENDING.approval_id);
    await s.decide(PENDING.approval_id, 'approve', PREVIEW_HASH);
    await s.decide(PENDING.approval_id, 'deny', HASH);
    expect(calls).toEqual([
      ['list', {}],
      ['get', { approvalId: PENDING.approval_id }],
      ['decide', { approvalId: PENDING.approval_id, idempotencyKey: 'key-1', body: { decision: 'approve', payload_hash: PREVIEW_HASH } }],
      ['decide', { approvalId: PENDING.approval_id, idempotencyKey: 'key-2', body: { decision: 'deny', payload_hash: HASH } }],
    ]);
  });

  it('treats a malformed list as a failure, not as an empty queue', async () => {
    const api = { listApprovals: async () => ({}) } as unknown as ApprovalsApi;
    await expect(createApprovalsSource(api).list()).rejects.toThrow();
  });

  it('maps errors and expiry', () => {
    expect(approvalProblem(apiError(409, 'conflict'))).toBe('changed');
    expect(approvalProblem(apiError(404, 'not_found'))).toBe('gone');
    expect(approvalProblem(apiError(403, 'scope_required'))).toBe('forbidden');
    expect(approvalProblem(apiError(503, 'provider_unavailable'))).toBe('failed');
    expect(approvalProblem(new TypeError('offline'))).toBe('failed');
    expect(approvalProblem(null)).toBe('failed');
    expect(isDecidable(PENDING, NOW)).toBe(true);
    expect(isDecidable(STALE, NOW)).toBe(false);
    expect(isDecidable({ ...PENDING, expires_at: new Date(NOW).toISOString() }, NOW)).toBe(false);
    expect(isDecidable(USED, NOW)).toBe(false);
    expect(shownStatus(STALE, NOW)).toBe('expired');
    expect(shownStatus(USED, NOW)).toBe('used');
    expect(shownStatus(PENDING, NOW)).toBe('pending');
  });
});

describe('approval queue panel', () => {
  it('lists requests with their state; only an unexpired pending one can be reviewed', async () => {
    const { source } = fakeSource();
    const ui = await mount(source);
    expect(ui.el.querySelector('#approval-queue-title')?.textContent).toBe(t('approvals.title'));
    expect(ui.row(PENDING.approval_id).dataset.status).toBe('pending');
    expect(ui.row(PENDING.approval_id).textContent).toContain('Satış asistanı wants to send a message');
    expect(ui.row(USED.approval_id).textContent).toContain(t('approvals.status.used'));
    expect(ui.row(STALE.approval_id).dataset.status).toBe('expired');
    expect(ui.row(STALE.approval_id).querySelector('button')).toBeNull();
    expect(ui.el.textContent).toContain('Waiting for you: 1');
  });

  it('shows the exact message as text and approves with the hash of that preview', async () => {
    const { source, decided } = fakeSource();
    const ui = await mount(source);
    await ui.click(t('approvals.review'), ui.row(PENDING.approval_id));
    expect(source.preview).toHaveBeenCalledWith(PENDING.approval_id, expect.any(AbortSignal));
    const preview = ui.el.querySelector('[data-approvals="preview"]') as HTMLElement;
    expect(preview.textContent).toContain('gönderen@örnek.test');
    expect(preview.querySelector('[data-field="to"]')?.textContent).toBe('müşteri@example.test');
    expect(preview.querySelector('[data-field="cc"]')?.textContent).toBe(t('approvals.preview.none'));
    // No blind recipients: no Bcc row (P12.01).
    expect(preview.querySelector('[data-field="bcc"]')).toBeNull();
    expect(preview.querySelector('[data-field="subject"]')?.textContent).toBe('Teklif — onay');
    expect(preview.querySelector('[data-field="body"]')?.textContent).toBe(BODY);
    // Markup in the message is shown, never rendered: no image is loaded, no link is created.
    expect(ui.el.querySelector('img')).toBeNull();
    expect(ui.el.querySelector('a')).toBeNull();
    await ui.click(t('approvals.approve'), ui.row(PENDING.approval_id));
    expect(decided).toEqual([{ id: PENDING.approval_id, verdict: 'approve', hash: PREVIEW_HASH }]);
    expect(ui.row(PENDING.approval_id).dataset.status).toBe('approved');
    expect(ui.el.querySelector('[data-approvals="preview"]')).toBeNull();
  });

  it('P12.01: a draft with blind recipients shows them in the preview', async () => {
    const withBcc: ApprovalPreview = { ...PREVIEW, content: { ...PREVIEW.content, bcc: ['gizli@örnek.test'] } };
    const { source } = fakeSource({ preview: vi.fn(async () => withBcc) });
    const ui = await mount(source);
    await ui.click(t('approvals.review'), ui.row(PENDING.approval_id));
    const preview = ui.el.querySelector('[data-approvals="preview"]') as HTMLElement;
    expect(preview.querySelector('[data-field="bcc"]')?.textContent).toBe('gizli@örnek.test');
    expect(preview.textContent).toContain(t('approvals.preview.bcc'));
  });

  it('cannot approve a changed draft but can deny it with the listed hash', async () => {
    const { source, decided } = fakeSource({ preview: vi.fn(async () => { throw apiError(409, 'conflict'); }) });
    const ui = await mount(source);
    await ui.click(t('approvals.review'), ui.row(PENDING.approval_id));
    expect(ui.el.querySelector('[data-approvals="problem"]')?.textContent).toBe(t('approvals.problem.changed'));
    expect(ui.button(t('approvals.approve')).disabled).toBe(true);
    await ui.click(t('approvals.deny'), ui.row(PENDING.approval_id));
    expect(decided).toEqual([{ id: PENDING.approval_id, verdict: 'deny', hash: HASH }]);
    expect(ui.row(PENDING.approval_id).dataset.status).toBe('denied');
  });

  it('a refused decision keeps the request open and says why', async () => {
    const { source } = fakeSource({ decide: vi.fn(async () => { throw apiError(403, 'scope_required'); }) });
    const ui = await mount(source);
    await ui.click(t('approvals.review'), ui.row(PENDING.approval_id));
    await ui.click(t('approvals.approve'), ui.row(PENDING.approval_id));
    expect(ui.el.querySelector('[role="alert"]')?.textContent).toBe(t('approvals.problem.forbidden'));
    expect(ui.row(PENDING.approval_id).dataset.status).toBe('pending');
  });

  it('says when nothing waits, and when the queue could not be loaded (then retries)', async () => {
    const empty = await mount(fakeSource({ list: vi.fn(async () => []) }).source);
    expect(empty.el.querySelector('[data-approvals="empty"]')?.textContent).toBe(t('approvals.empty'));
    await act(async () => root?.unmount());
    root = undefined;
    host?.remove();
    let fail = true;
    const list = vi.fn(async () => { if (fail) throw new TypeError('offline'); return [PENDING]; });
    const ui = await mount(fakeSource({ list }).source);
    expect(ui.el.querySelector('[data-approvals="load-failed"]')).not.toBeNull();
    fail = false;
    await ui.click(t('approvals.retry'));
    expect(ui.row(PENDING.approval_id)).not.toBeNull();
  });
});

describe('how many wait (P22.07)', () => {
  it('is read at the start, again when the window comes back after 5 minutes; a failed read keeps it', async () => {
    let clock = NOW;
    let list: Approval[] = [PENDING, USED, STALE];
    const read = vi.fn(async () => list);
    const { source } = fakeSource({ list: read });
    const now = () => clock;
    function Count() {
      const [n, report] = useWaitingApprovals(source, now);
      return <button type="button" onClick={() => report(3)}>{String(n)}</button>;
    }
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const button = () => host?.querySelector('button');
    const wait = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const focus = async () => {
      await act(async () => void window.dispatchEvent(new Event('focus')));
      await wait();
    };
    await act(async () => root?.render(<Count />));
    await wait();
    expect(button()?.textContent).toBe('1');
    clock += 4 * 60_000;
    await focus();
    expect(read).toHaveBeenCalledTimes(1);
    clock += 60_000;
    list = [];
    await focus();
    expect(read).toHaveBeenCalledTimes(2);
    expect(button()?.textContent).toBe('0');
    await act(async () => button()?.click());
    expect(button()?.textContent).toBe('3');
    read.mockImplementationOnce(async () => { throw new TypeError('offline'); });
    clock += 6 * 60_000;
    await focus();
    expect(read).toHaveBeenCalledTimes(3);
    expect(button()?.textContent).toBe('3');
  });

  it('the queue tells how many it found, and a decision lowers it at once', async () => {
    const { source } = fakeSource();
    const waiting: number[] = [];
    const ui = await mount(source, 'en', (n) => waiting.push(n));
    expect(new Set(waiting)).toEqual(new Set([1]));
    await ui.click(t('approvals.review'), ui.row(PENDING.approval_id));
    await ui.click(t('approvals.deny'), ui.row(PENDING.approval_id));
    expect(waiting.at(-1)).toBe(0);
    expect(ui.el.querySelector('[data-waiting]')).toBeNull();
  });
});

describe('approval queue strings', () => {
  it('exist in English and Turkish, and the Turkish queue is Turkish', async () => {
    const keys = Object.keys(catalogues.en).filter((k) => k.startsWith('approvals.'));
    expect(keys.length).toBeGreaterThan(20);
    for (const k of keys) {
      expect(catalogues.tr[k], k).toBeTruthy();
      if (catalogues.en[k] !== '(none)') expect(catalogues.tr[k], k).not.toBe(catalogues.en[k]);
    }
    for (const s of ['pending', 'approved', 'denied', 'expired', 'used']) {
      expect(catalogues.en[`approvals.status.${s}`], s).toBeTruthy();
    }
    const ui = await mount(fakeSource().source, 'tr');
    expect(ui.el.querySelector('#approval-queue-title')?.textContent).toBe(catalogues.tr['approvals.title']);
    expect(ui.row(PENDING.approval_id).textContent).toContain('Satış asistanı bir ileti göndermek istiyor');
  });
});
