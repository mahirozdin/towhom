// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P10.07 acceptance — UX-08 in the mail workspace (the store side is tests/action-views.test.ts). Expected from
// docs/product/ux.md (UX-08: "Date filter; false positives correctable in one action"), TODO P10.07 ("uncertain
// shown"; "possibly missed" list) and the owner's decision KR38 / ADR-0024 (the message leaves only that view and
// stays in Important):
//   * the tree offers Action Required, Awaiting Reply and Possibly missed; each lists what the store's view returns;
//   * the date filter asks the store for mail since N days ago (action views: any time / 7 / 30 days; Possibly missed:
//     3 / 7 / 14 days, 7 by default);
//   * an uncertain (`needs_review`) row is marked; each action row has its one-action correction, which goes to the
//     backend first, then the store records exactly the backend's answer and the row leaves; a failure changes nothing
//     and says so; no provider action is queued (I-07);
//   * EN + TR.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MailWorkspace } from '../src/features/mail/MailWorkspace';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import type { ImportanceDecision, InboxQuery, MailboxAccount } from '../src/store/importance';
import type { StoredMessage } from '../src/store/localStore';
import type { BodySource, MailStoreCaller } from '../src/store/mailbox';
import type { MailboxFolder } from '../src/store/mailboxes';
import type { TaskCorrector } from '../src/sync/taskCorrection';

const DAY = 86_400_000;
const flags = { seen: false, flagged: false, answered: false, draft: false };
const msg = (id: string, days: number, decision: ImportanceDecision, reasons: string[]): StoredMessage => ({
  messageId: id, accountId: 'acc-a', threadId: `t-${id}`, receivedAt: new Date(Date.now() - days * DAY).toISOString(),
  flags, size: 1, revision: 1, folderIds: ['a-in'], pending: false, importance: { decision, reasons },
  envelope: { sender: 'Ayşe Yılmaz <ayse@örnek.com.tr>', subject: `Konu ${id} — çarşamba`, snippet: '' },
});

/** A store double: views as the store defines them (importance.ts), over a list of rows; records every call. */
function fakeStore() {
  const rows = [
    msg('a1', 1, 'important', ['action_required', 'deadline']), msg('a2', 2, 'needs_review', ['action_required']),
    msg('a4', 3, 'important', ['reply_expected']), msg('a5', 20, 'important', ['action_required', 'reply_expected']),
    msg('a6', 10, 'needs_review', []),
  ];
  const calls: { method: string; args: unknown[] }[] = [];
  const has = (m: StoredMessage, code: string) => ['important', 'needs_review'].includes(m.importance.decision) && m.importance.reasons.includes(code);
  const api: Record<string, (...a: never[]) => unknown> = {
    listAccounts: (): MailboxAccount[] => [{ accountId: 'acc-a', providerPreset: 'gmail', connectionState: 'connected' }],
    listMailboxFolders: (): MailboxFolder[] => [{ accountId: 'acc-a', folderId: 'a-in', name: 'Inbox', role: 'inbox', unread: 5, total: 5 }],
    inboxCounts: () => ({ importantUnread: 0, review: 0 }),
    boxCounts: () => ({ importantUnread: 0, review: 0, actionRequired: 0, awaitingReply: 0, possiblyMissed: 0, allUnread: 0, categories: null }),
    listInbox: (q: InboxQuery) => rows.filter((m) => {
      const recent = q.since === undefined || m.receivedAt >= q.since;
      if (q.view === 'important') return m.importance.decision === 'important';
      if (q.view === 'action_required') return recent && has(m, 'action_required');
      if (q.view === 'awaiting_reply') return recent && has(m, 'reply_expected');
      if (q.view === 'possibly_missed') return recent && m.importance.decision === 'needs_review';
      return true;
    }),
    recordPriority: (id: string, p: { decision: ImportanceDecision; reasons: string[] }) => {
      const at = rows.findIndex((m) => m.messageId === id);
      const row = rows[at];
      if (row) rows[at] = { ...row, importance: p };
      return row !== undefined;
    },
    getSetting: () => null,
    enqueueAction: () => {
      throw new Error('no provider action may be queued');
    },
  };
  const store = {
    call: (method: string, ...args: never[]) => {
      calls.push({ method, args });
      const f = api[method];
      return f ? Promise.resolve().then(() => f(...args)) : Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as MailStoreCaller;
  return { store, calls };
}

const actEnv = (on: boolean) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = on;
};
let host: HTMLElement | null = null;
beforeEach(() => actEnv(true));
afterEach(() => {
  host?.remove();
  host = null;
});
const settle = () => act(async () => {
  for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 5));
});

async function mount(correct: TaskCorrector | null, locale: Locale = 'en') {
  const f = fakeStore();
  const bodySource: BodySource = () => Promise.resolve({ kind: 'text', content: 'Gövde' });
  host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <I18nProvider locale={locale}>
      <MailWorkspace classification store={f.store} bodySource={bodySource} width={1280} {...(correct ? { actionViews: { correct } } : {})} />
    </I18nProvider>,
  ));
  await settle();
  const el = host;
  const q = (sel: string) => {
    const e = el.querySelector<HTMLElement>(sel);
    if (!e) throw new Error(`missing ${sel}`);
    return e;
  };
  const click = async (sel: string) => {
    await act(async () => q(sel).click());
    await settle();
  };
  const choose = async (value: string) => {
    const select = q('#action-window') as HTMLSelectElement;
    await act(async () => {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();
  };
  const correctable = () => [...el.querySelectorAll('[data-action="task-correction"]')].map((b) => b.getAttribute('data-message-id'));
  const lastSince = () => {
    const list = f.calls.filter((c) => c.method === 'listInbox').map((c) => c.args[0] as InboxQuery);
    return list[list.length - 1]?.since;
  };
  return { ...f, el, q, click, choose, correctable, lastSince, unmount: () => act(() => root.unmount()) };
}

const daysBack = (since: string | undefined) => (since === undefined ? null : Math.round((Date.now() - Date.parse(since)) / DAY));

describe('action views — workspace (UX-08)', () => {
  it('lists, filters by date, marks uncertain rows and corrects in one action; the message stays in Important', async () => {
    const correct = vi.fn<TaskCorrector>(async () => ({ decision: 'important', reasons: ['deadline'] }));
    const w = await mount(correct);
    expect([...w.el.querySelectorAll('[data-section="views"] .tree-item .tree-name')].map((e) => e.textContent))
      .toEqual(['Important', 'Needs review', 'Action Required', 'Awaiting Reply', 'Possibly missed', 'All Inbox']);
    await w.click('.tree-item[data-view="action_required"]');
    expect(w.q('#workspace-list-title').textContent).toBe('Action Required');
    expect(w.correctable()).toEqual(['a1', 'a2', 'a5']);
    expect(w.lastSince()).toBeUndefined();
    expect(w.q('[data-action-hint="action_required"]').textContent).toContain('not a certainty');
    // the uncertain match is marked, the certain ones are not
    expect(w.q('[data-importance="needs_review"] .inbox-importance').textContent).toBe('Needs review');
    expect(w.el.querySelectorAll('.inbox-importance')).toHaveLength(1);
    expect(w.q('[data-action="task-correction"][data-message-id="a1"]').textContent).toBe("Doesn't need action");

    // date filter
    const options = [...(w.q('#action-window') as HTMLSelectElement).options].map((o) => o.textContent);
    expect(options).toEqual(['Any time', 'Last 7 days', 'Last 30 days']);
    await w.choose('7');
    expect(daysBack(w.lastSince())).toBe(7);
    expect(w.correctable()).toEqual(['a1', 'a2']);

    // one action: the backend first, then the store records exactly its answer; a1 leaves Action Required
    await w.click('[data-action="task-correction"][data-message-id="a1"]');
    expect(correct).toHaveBeenCalledWith('a1', 'action_required');
    expect(w.calls.find((c) => c.method === 'recordPriority')?.args).toEqual(['a1', { decision: 'important', reasons: ['deadline'] }]);
    expect(w.correctable()).toEqual(['a2']);
    expect(w.q('[data-task-notice="corrected"]').textContent).toContain('It stays in Important');
    // … and stays in Important
    await w.click('.tree-item[data-view="important"]');
    expect(w.el.querySelector('[data-message-id="a1"]')).not.toBeNull();
    expect(w.el.querySelector('#action-window')).toBeNull();
    // Awaiting Reply has its own correction and opens with any time again
    await w.click('.tree-item[data-view="awaiting_reply"]');
    expect(w.lastSince()).toBeUndefined();
    expect(w.correctable()).toEqual(['a4', 'a5']);
    expect(w.q('[data-action="task-correction"][data-message-id="a4"]').getAttribute('data-task')).toBe('reply_expected');
    expect(w.q('[data-action="task-correction"][data-message-id="a4"]').textContent).toBe('No reply needed');
    expect(w.calls.some((c) => c.method === 'enqueueAction')).toBe(false);
    await w.unmount();
  });

  it('a failed correction changes nothing and says so', async () => {
    const w = await mount(async () => {
      throw new Error('backend unavailable');
    });
    await w.click('.tree-item[data-view="awaiting_reply"]');
    await w.click('[data-action="task-correction"][data-message-id="a4"]');
    expect(w.q('[data-task-notice="failed"] [role="status"]').textContent).toBe('The correction could not be saved. Nothing changed.');
    expect(w.correctable()).toEqual(['a4', 'a5']);
    expect(w.calls.some((c) => c.method === 'recordPriority')).toBe(false);
    await w.unmount();
  });

  it('Possibly missed covers the last 7 days by default with a 3 / 7 / 14 day choice (Turkish)', async () => {
    const w = await mount(async () => ({ decision: 'important', reasons: [] }), 'tr');
    await w.click('.tree-item[data-view="possibly_missed"]');
    expect(w.q('#workspace-list-title').textContent).toBe('Gözden kaçmış olabilir');
    const select = w.q('#action-window') as HTMLSelectElement;
    expect(select.value).toBe('7');
    expect(daysBack(w.lastSince())).toBe(7);
    expect([...select.options].map((o) => o.textContent)).toEqual(['Son 3 gün', 'Son 7 gün', 'Son 14 gün']);
    const listed = () => [...w.el.querySelectorAll('[data-action="why"]')].map((b) => b.getAttribute('data-message-id'));
    expect(listed()).toEqual(['a2']);
    await w.choose('14');
    expect(daysBack(w.lastSince())).toBe(14);
    expect(listed()).toEqual(['a2', 'a6']);
    expect(w.q('[data-action-hint="possibly_missed"]').textContent).toContain('Önemli eşiğinin hemen altında');
    expect(w.el.querySelector('[data-action="task-correction"]')).toBeNull();
    await w.unmount();
  });

  it('without a corrector the workspace offers no action views', async () => {
    const w = await mount(null);
    expect(w.el.querySelector('.tree-item[data-view="action_required"]')).toBeNull();
    expect(w.el.querySelector('.tree-item[data-view="possibly_missed"]')).toBeNull();
    await w.unmount();
  });
});
