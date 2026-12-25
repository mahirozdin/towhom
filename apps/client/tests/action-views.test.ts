// SPDX-License-Identifier: AGPL-3.0-only
// P10.07 acceptance — UX-08 Action Required / Awaiting Reply and the "possibly missed" safety net. Expected behaviour
// from docs/product/ux.md (UX-08: "Date filter; false positives correctable in one action"), TODO P10.07 ("date
// filter, one-action correction, uncertain shown; 'possibly missed' list"), docs/product/smart-boxes.md (importance
// policy item 6: "lists messages scored just below the Important threshold for the last days"; uncertain inferences
// are never presented as certain; views never mutate the provider, I-07) and the owner's decision KR38 / ADR-0024
// (the correction is a per-message `task_correction` override: the message leaves only that view and stays in
// Important, synced across devices):
//   * Action Required = inbox mail whose result carries `action_required`; Awaiting Reply = `reply_expected`; an
//     uncertain (`needs_review`) match is listed and marked; not-important, pending, archived or disabled-mailbox mail
//     is not; the date filter keeps the last N days;
//   * Possibly missed = `needs_review` mail with a calibrated score in the last days (default 7), never Important or
//     unscored mail;
//   * the correction goes to the backend as `task_correction` with that task only; the store records the backend's
//     answer; the message leaves only that view and stays in Important; a failure changes nothing;
//   * no provider action is queued (I-07); EN + TR labels.
// The workspace side (tree, date filter, the one-action correction, notices) is tests/action-views-ui.test.tsx.
import { describe, expect, it } from 'vitest';
import { buildMailboxTree } from '../src/features/mail/MailboxTree';
import { translate, type Locale } from '../src/i18n';
import { ClassificationError, type ClassificationInput, type ImportanceDecision, daysAgo } from '../src/store/importance';
import { LocalStore, type StoredMessage } from '../src/store/localStore';
import { MemoryKeyStore } from '../src/store/keyStore';
import type { LocalProfile } from '../src/store/profile';
import { createTaskCorrector } from '../src/sync/taskCorrection';
import { account, folder, memDb, message } from './store-support';

const P: LocalProfile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString().replace(/\.\d{3}Z$/, 'Z');

const res = (messageId: string, decision: ImportanceDecision, reasons: string[], score: number | null = 0.9): ClassificationInput =>
  ({ messageId, decision, reasons, score, modelVersion: 'dm-1', revision: 1 });

/**
 * Mailbox A (inbox, archive) and a disabled mailbox C. Received N days ago:
 *   a1 important [action_required, deadline]  1d    a2 needs_review [action_required] score .6  2d (uncertain)
 *   a3 not_important                           1d    a4 important [reply_expected]               3d
 *   a5 important [action_required, reply_expected] 20d                a6 needs_review score .55  10d
 *   a7 needs_review, no calibrated score       1d    a8 important [action_required] in the archive  1d
 *   a9 pending                                 1d    a10 important (no task)                     1d
 *   c1 important [action_required, reply_expected] in the disabled mailbox
 */
async function fixture() {
  const store = await LocalStore.open({ db: await memDb(), profile: P, keyStore: new MemoryKeyStore() });
  await store.upsertAccount(account('acc-a'));
  await store.upsertAccount({ ...account('acc-c'), connection_state: 'disabled' });
  await store.upsertFolders('acc-a', [folder('a-in', 'Gelen Kutusu', 'inbox'), folder('a-ar', 'Arşiv', 'archive')]);
  await store.upsertFolders('acc-c', [folder('c-in', 'INBOX', 'inbox')]);
  const at: [string, number, string][] = [
    ['a1', 1, 'a-in'], ['a2', 2, 'a-in'], ['a3', 1.1, 'a-in'], ['a4', 3, 'a-in'], ['a5', 20, 'a-in'], ['a6', 10, 'a-in'],
    ['a7', 1.2, 'a-in'], ['a8', 1.3, 'a-ar'], ['a9', 1.4, 'a-in'], ['a10', 1.5, 'a-in'],
  ];
  await store.upsertMessages('acc-a', at.map(([id, d, f]) => message(id, ago(d), [f])));
  await store.upsertMessages('acc-c', [message('c1', ago(1), ['c-in'])]);
  for (const [id] of at) await store.putEnvelope(id, { sender: 'Ayşe Yılmaz <ayse@örnek.com.tr>', subject: `Konu ${id} — çarşamba`, snippet: '' });
  await store.applyClassifications('acc-a', [
    res('a1', 'important', ['action_required', 'deadline']), res('a2', 'needs_review', ['action_required'], 0.6),
    res('a3', 'not_important', []), res('a4', 'important', ['reply_expected']),
    res('a5', 'important', ['action_required', 'reply_expected']), res('a6', 'needs_review', [], 0.55),
    res('a7', 'needs_review', [], null), res('a8', 'important', ['action_required']), res('a9', 'pending', [], null),
    res('a10', 'important', []),
  ]);
  await store.applyClassifications('acc-c', [res('c1', 'important', ['action_required', 'reply_expected'])]);
  return store;
}

const ids = (rows: readonly StoredMessage[]) => rows.map((m) => m.messageId);

describe('action views — store (UX-08)', () => {
  it('Action Required and Awaiting Reply select on the task, uncertain matches included, only active provider inboxes', async () => {
    const store = await fixture();
    expect(ids(await store.listInbox({ view: 'action_required' }))).toEqual(['a1', 'a2', 'a5']);
    expect(ids(await store.listInbox({ view: 'awaiting_reply' }))).toEqual(['a4', 'a5']);
    expect((await store.listInbox({ view: 'action_required' }))[1]?.importance.decision).toBe('needs_review');
    expect(ids(await store.listInbox({ view: 'action_required', accountId: 'acc-c' }))).toEqual([]);
  });

  it('the date filter keeps the last N days', async () => {
    const store = await fixture();
    expect(ids(await store.listInbox({ view: 'action_required', since: daysAgo(7) }))).toEqual(['a1', 'a2']);
    expect(ids(await store.listInbox({ view: 'action_required', since: daysAgo(30) }))).toEqual(['a1', 'a2', 'a5']);
    expect(ids(await store.listInbox({ view: 'awaiting_reply', since: daysAgo(2) }))).toEqual([]);
    await expect(store.listInbox({ view: 'action_required', since: 'yesterday-ish' })).rejects.toThrow(ClassificationError);
  });

  it('Possibly missed lists scored needs-review mail of the last 7 days by default, never Important or unscored mail', async () => {
    const store = await fixture();
    expect(ids(await store.listInbox({ view: 'possibly_missed' }))).toEqual(['a2']);
    expect(ids(await store.listInbox({ view: 'possibly_missed', since: daysAgo(14) }))).toEqual(['a2', 'a6']);
  });

  it('recording the backend answer of a correction removes the message from that view only; it stays in Important', async () => {
    const store = await fixture();
    expect(await store.recordPriority('a5', { decision: 'important', reasons: ['action_required'] })).toBe(true);
    expect(ids(await store.listInbox({ view: 'awaiting_reply' }))).toEqual(['a4']);
    expect(ids(await store.listInbox({ view: 'action_required' }))).toEqual(['a1', 'a2', 'a5']);
    expect(ids(await store.listInbox({ view: 'important' }))).toContain('a5');
    expect(await store.recordPriority('nope', { decision: 'important', reasons: [] })).toBe(false);
    await expect(store.recordPriority('a1', { decision: 'important', reasons: ['Not a code'] })).rejects.toThrow(ClassificationError);
    expect(await store.listActions()).toEqual([]);
  });

  it('the corrector sends task_correction with that task only and returns the backend answer', async () => {
    const calls: unknown[] = [];
    const correct = createTaskCorrector({
      changeClassificationOverride: async (o) => {
        calls.push(o);
        return { message_id: o.messageId, decision: 'important', reasons: ['deadline'], provenance: 'model' };
      },
    }, { organizationId: 'org-1', newKey: () => 'key-1' });
    expect(await correct('a1', 'action_required')).toEqual({ decision: 'important', reasons: ['deadline'] });
    expect(calls).toEqual([{ messageId: 'a1', idempotencyKey: 'key-1', organizationId: 'org-1', body: { kind: 'task_correction', tasks: ['action_required'] } }]);
  });

  it('the tree shows the action views only when the workspace can correct them; EN + TR names', () => {
    const counts = { importantUnread: 0, review: 0 };
    expect(buildMailboxTree([], [], counts, new Map(), true).views.map((v) => v.view)).toEqual(['important', 'review', 'all']);
    expect(buildMailboxTree([], [], counts, new Map(), true, true).views.map((v) => v.view))
      .toEqual(['important', 'review', 'action_required', 'awaiting_reply', 'possibly_missed', 'all']);
    const names = (l: Locale) => ['mail.action.required', 'mail.action.awaiting', 'mail.action.missed'].map((k) => translate(l, k as never));
    expect(names('en')).toEqual(['Action Required', 'Awaiting Reply', 'Possibly missed']);
    expect(names('tr')).toEqual(['İşlem Bekleyenler', 'Yanıt Bekleyenler', 'Gözden kaçmış olabilir']);
  });
});
