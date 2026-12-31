// SPDX-License-Identifier: AGPL-3.0-only
// P11.06 acceptance — optimistic actions, store and batch logic. Expected behaviour from docs/product/ux.md ("Mail
// actions and undo": archive, delete, move, star and read are optimistic; undo cancels the pending action; batch
// actions are split per mailbox, respect provider limits and show partial success; "Opening messages": mark-read
// follows user preference) and blueprint §8.4 (desired state, never a toggle; per-account order):
//   * undo of an action still on the device removes it from the outbox and the projection returns to the base;
//   * undo of an action already sent (in flight, accepted) or already reconciled cannot recall it: new desired-state
//     actions restore exactly the state the user saw before (read/star value, previous inbox folder);
//   * undo of a rolled-back action the backend never took only dismisses it;
//   * P20.21: an action the backend took and then failed may be done for some of its messages (the worker keeps what the
//     provider applied): its undo brings every message back, one action each, and is never "undone" at once;
//   * P20.24: an action whose answer was lost may be done too (the backend records it before it answers), so its undo
//     brings every message back in the same way; only an action that was never sent is cancelled;
//   * P20.09b (docs/development/live-mvp/p20-trust.md, ADR-0031): the undo result counts only messages that were
//     cancelled or restored; the others are counted as not undone, per mailbox, and one failed chunk hides nothing;
//     a move that was already sent is only on its way back (`movingBack`);
//   * a batch over several mailboxes becomes one action per mailbox and ≤ 100 messages per action;
//   * a message removed by sync meanwhile fails alone: the rest of its chunk still commits (partial success);
//   * a move goes to the folder of each message's own mailbox (P24.04); a mailbox without a target is reported, not moved elsewhere;
//   * P24.04 (docs/development/folders/p24-shared-boxes.md): the numbered cases of a selection over A (IMAP), G (Gmail), J (JMAP);
//   * P24.05 (same document): the table of which row leaves the list. What `leavesShown` says is what the store's list then has;
//   * the mark-read preference: at once (default), after a delay, never; unknown stored values fall back to default.
import { describe, expect, it } from 'vitest';
import type { FolderMeta, MessageFlags } from '../src/generated/api';
import {
  type ActionRequest, type BatchResult, type ShownList, destinationFolder, doneCount, failedCount, leavesSearch, leavesShown, markReadDelay, markReadPreference, moveTargets, movedBy, optimisticState, runBatch, splitBatch,
  spamRequest, undoBatch,
} from '../src/features/mail/mailActions';
import { LocalStore, type StoredMessage } from '../src/store/localStore';
import { NOT_SENT } from '../src/store/outboxApply';
import type { MailStoreCaller } from '../src/store/mailbox';
import { MemoryKeyStore } from '../src/store/keyStore';
import type { LocalProfile } from '../src/store/profile';
import { account, folder, memDb, message } from './store-support';

const P: LocalProfile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
const NOW = '2026-12-09T10:00:00.000Z';
const iso = (i: number) => new Date(Date.parse('2026-12-01T00:00:00Z') + i * 60_000).toISOString();
const flags = (over: Partial<MessageFlags> = {}): MessageFlags => ({ seen: false, flagged: false, answered: false, draft: false, ...over });

/**
 * A (its folders are no labels, so an archive leaves a-imp too, P24.05): inbox a-in, label a-imp, archive a-ar, trash a-tr, user folder a-user.
 *   a1 inbox+label unread · a2 inbox seen+flagged · a3 inbox unread
 * B: inbox b-in, archive b-ar.   b1 inbox unread
 */
async function fixture() {
  const store = await LocalStore.open({ db: await memDb(), profile: P, keyStore: new MemoryKeyStore() });
  await store.upsertAccount(account('acc-a'));
  await store.upsertAccount(account('acc-b'));
  await store.upsertFolders('acc-a', [
    folder('a-in', 'Gelen Kutusu', 'inbox'), folder('a-imp', 'Önemli'), folder('a-ar', 'Arşiv', 'archive'),
    folder('a-tr', 'Çöp', 'trash'), folder('a-user', 'Projeler'),
  ]);
  await store.upsertFolders('acc-b', [folder('b-in', 'INBOX', 'inbox'), folder('b-ar', 'Archive', 'archive')]);
  await store.upsertMessages('acc-a', [
    message('a1', iso(3), ['a-in', 'a-imp']), message('a2', iso(2), ['a-in'], { flags: flags({ seen: true, flagged: true }) }),
    message('a3', iso(1), ['a-in']),
  ]);
  await store.upsertMessages('acc-b', [message('b1', iso(4), ['b-in'])]);
  const caller: MailStoreCaller = {
    call: (method, ...args) => (store[method] as (...a: unknown[]) => Promise<never>).apply(store, args),
  };
  return { store, caller };
}

const get = async (store: LocalStore, id: string) => (await store.getMessage(id)) as StoredMessage;
const state = async (store: LocalStore, id: string) => {
  const m = await get(store, id);
  return { seen: m.flags.seen, flagged: m.flags.flagged, folders: [...m.folderIds].sort(), pending: m.pending };
};
const first = (r: BatchResult) => {
  const c = r.queued[0];
  if (!c) throw new Error('nothing queued');
  return c;
};
let n = 0;
const ids = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;

/** Sends every due action and lets the backend accept it (the outbox's work, without a network). */
async function sendAll(store: LocalStore) {
  for (const { action } of await store.claimNextActions(NOW)) {
    await store.settleAction(action.actionId, {
      type: 'operation',
      operation: { operation_id: action.actionId, status: 'accepted', provider_confirmed: false, revision: 1, request_id: 'r' },
    }, NOW);
  }
}

describe('undo (P11.06)', () => {
  it('cancels an action that has not left the device: the outbox is empty and the base shows again', async () => {
    const { store, caller } = await fixture();
    const msgs = [await get(store, 'a1'), await get(store, 'a3')];
    const r = await runBatch(caller, { kind: 'archive' }, msgs, ids);
    expect(await state(store, 'a1')).toEqual({ seen: false, flagged: false, folders: ['a-ar'], pending: true });
    expect(await undoBatch(caller, r)).toEqual({ undone: 2, notUndone: 0, movingBack: 0, left: [] });
    expect(await store.listActions()).toEqual([]);
    expect(await state(store, 'a1')).toEqual({ seen: false, flagged: false, folders: ['a-imp', 'a-in'], pending: false });
    expect(await state(store, 'a3')).toEqual({ seen: false, flagged: false, folders: ['a-in'], pending: false });
  });

  it('restores the previous state with new desired-state actions once the action was sent', async () => {
    const { store, caller } = await fixture();
    const a2 = await get(store, 'a2');
    const a3 = await get(store, 'a3');
    // a2 was read, a3 unread: "mark unread" on both, sent and accepted, then undone
    const r = await runBatch(caller, { kind: 'set_read', value: false }, [a2, a3], ids);
    await sendAll(store);
    expect((await store.listActions()).map((a) => a.state)).toEqual(['ACCEPTED']);
    const out = await store.undoAction({ actionId: first(r).actionId, accountId: 'acc-a', kind: 'set_read', prior: first(r).prior }, NOW);
    expect(out.outcome).toBe('compensated');
    // one action per previous value, each a desired state (never a toggle)
    expect(out.actions.map((a) => [a.kind, a.value, a.messageIds])).toEqual([['set_read', true, ['a2']], ['set_read', false, ['a3']]]);
    expect((await state(store, 'a2')).seen).toBe(true);
    expect((await state(store, 'a3')).seen).toBe(false);
    // queued behind the accepted action (per-account order)
    const seqs = (await store.listActions('acc-a')).map((a) => a.seq);
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
  });

  it('moves an archived or deleted message back to its previous inbox folder, also after reconciliation', async () => {
    const { store, caller } = await fixture();
    const r = await runBatch(caller, { kind: 'trash' }, [await get(store, 'a1'), await get(store, 'a2')], ids);
    await sendAll(store);
    // the provider applied it and the sync delivered it: the action is reconciled and gone from the outbox
    await store.upsertMessages('acc-a', [
      message('a1', iso(3), ['a-tr'], { revision: 2 }), message('a2', iso(2), ['a-tr'], { revision: 2, flags: flags({ seen: true, flagged: true }) }),
    ]);
    expect(await store.listActions()).toEqual([]);
    const out = await store.undoAction({ actionId: first(r).actionId, accountId: 'acc-a', kind: 'trash', prior: first(r).prior }, NOW);
    expect(out.outcome).toBe('compensated');
    expect(out.actions.map((a) => [a.kind, a.targetFolderId, a.messageIds])).toEqual([['move', 'a-in', ['a1', 'a2']]]);
    expect((await state(store, 'a1')).folders).toEqual(['a-in']);
    expect((await state(store, 'a2')).folders).toEqual(['a-in']);
  });

  it('a message whose only previous folder was a user folder goes back there; a message gone at the provider is left alone', async () => {
    const { store, caller } = await fixture();
    await store.upsertMessages('acc-a', [message('a4', iso(0), ['a-user'])]);
    const r = await runBatch(caller, { kind: 'archive' }, [await get(store, 'a4'), await get(store, 'a3')], ids);
    await sendAll(store);
    await store.removeMessages(['a3']);
    const out = await store.undoAction({ actionId: first(r).actionId, accountId: 'acc-a', kind: 'archive', prior: first(r).prior }, NOW);
    expect(out.actions.map((a) => [a.targetFolderId, a.messageIds])).toEqual([['a-user', ['a4']]]);
  });

  it('does not count a message that the sync gave a new row in Trash (P20.09)', async () => {
    const { store, caller } = await fixture();
    const r = await runBatch(caller, { kind: 'trash' }, [await get(store, 'a3')], ids);
    await sendAll(store);
    await store.removeMessages(['a3']);
    await store.upsertMessages('acc-a', [message('a3-new', iso(1), ['a-tr'])]);
    expect(await undoBatch(caller, r)).toEqual({ undone: 0, notUndone: 1, movingBack: 0, left: [{ accountId: 'acc-a', count: 1 }] });
    expect((await state(store, 'a3-new')).folders).toEqual(['a-tr']);
    expect(await store.listActions()).toEqual([]);
  });

  it('reports a sent move as on its way back, not as done; a flag moves nothing (P20.09)', async () => {
    const { store, caller } = await fixture();
    for (const request of [{ kind: 'trash' }, { kind: 'archive' }, { kind: 'move', targets: { 'acc-a': 'a-user' } }] as const) {
      const r = await runBatch(caller, request, [await get(store, 'a3')], ids);
      await sendAll(store); // the provider has it; no sync yet
      expect(await undoBatch(caller, r)).toEqual({ undone: 1, notUndone: 0, movingBack: 1, left: [] });
      await sendAll(store);
    }
    const r = await runBatch(caller, { kind: 'set_flagged', value: true }, [await get(store, 'a1')], ids);
    await sendAll(store);
    expect(await undoBatch(caller, r)).toEqual({ undone: 1, notUndone: 0, movingBack: 0, left: [] });
  });

  it('counts the restored part of a batch: 3 messages, 1 of them gone (P20.09)', async () => {
    const { store, caller } = await fixture();
    const r = await runBatch(caller, { kind: 'trash' }, [await get(store, 'a1'), await get(store, 'a2'), await get(store, 'a3')], ids);
    await sendAll(store);
    await store.removeMessages(['a2']);
    expect(await undoBatch(caller, r)).toEqual({ undone: 2, notUndone: 1, movingBack: 2, left: [{ accountId: 'acc-a', count: 1 }] });
  });

  it('a store error for one chunk does not hide the others (P20.09)', async () => {
    const { store, caller } = await fixture();
    const r = await runBatch(caller, { kind: 'archive' }, [await get(store, 'a1'), await get(store, 'a3'), await get(store, 'b1')], ids);
    const failing: MailStoreCaller = {
      call: (method, ...args) => (method === 'undoAction' && (args[0] as { accountId: string }).accountId === 'acc-b'
        ? Promise.reject(new Error('disk full')) : caller.call(method, ...args)),
    };
    expect(await undoBatch(failing, r)).toEqual({ undone: 2, notUndone: 1, movingBack: 0, left: [{ accountId: 'acc-b', count: 1 }] });
    expect((await state(store, 'a1')).folders).toEqual(['a-imp', 'a-in']);
  });

  it('counts a rolled-back action that is dismissed as undone (P20.09)', async () => {
    const { store, caller } = await fixture();
    const r = await runBatch(caller, { kind: 'archive' }, [await get(store, 'a1')], ids);
    await store.claimNextActions(NOW);
    await store.settleAction(first(r).actionId, { type: 'failed', code: 'failed' }, NOW);
    expect(await undoBatch(caller, r)).toEqual({ undone: 1, notUndone: 0, movingBack: 0, left: [] });
  });

  it('only dismisses a rolled-back action (its projection is already gone)', async () => {
    const { store, caller } = await fixture();
    const r = await runBatch(caller, { kind: 'set_flagged', value: true }, [await get(store, 'a1')], ids);
    const claimed = await store.claimNextActions(NOW);
    expect(claimed.map((c) => c.action.actionId)).toEqual([first(r).actionId]);
    await store.settleAction(first(r).actionId, { type: 'conflict', code: 'conflict' }, NOW);
    const out = await store.undoAction({ actionId: first(r).actionId, accountId: 'acc-a', kind: 'set_flagged', prior: first(r).prior }, NOW);
    expect(out).toEqual({ outcome: 'dismissed', actions: [] });
    expect(await store.listActions()).toEqual([]);
    expect((await state(store, 'a1')).flagged).toBe(false);
  });

  /** The backend took the action, then its operation failed: some of its messages may have moved. */
  async function failAtProvider(store: LocalStore, actionId: string) {
    await sendAll(store);
    await store.settleAction(actionId, {
      type: 'operation',
      operation: { operation_id: actionId, status: 'failed', provider_confirmed: false, revision: 2, request_id: 'r' },
    }, NOW);
  }
  const queue = async (store: LocalStore) => (await store.listActions('acc-a')).map((a) => [a.kind, a.targetFolderId, a.messageIds, a.state]);

  it('a delete that failed for one message moves the others back, before and after the sync saw it (P20.21)', async () => {
    for (const synced of [false, true]) {
      const { store, caller } = await fixture();
      const r = await runBatch(caller, { kind: 'trash' }, [await get(store, 'a2'), await get(store, 'a3')], ids);
      await failAtProvider(store, first(r).actionId);
      expect((await store.listActions()).map((a) => a.state)).toEqual(['FAILED']);
      // the provider moved a2 and refused a3
      if (synced) await store.upsertMessages('acc-a', [message('a2', iso(2), ['a-tr'], { revision: 2, flags: flags({ seen: true, flagged: true }) })]);
      expect(await undoBatch(caller, r)).toEqual({ undone: 2, notUndone: 0, movingBack: 2, left: [] });
      // one action each: a message the backend no longer has must not refuse the way back of the others
      expect(await queue(store)).toEqual([['move', 'a-in', ['a2'], 'QUEUED'], ['move', 'a-in', ['a3'], 'QUEUED']]);
      expect((await state(store, 'a2')).folders).toEqual(['a-in']);
      expect((await state(store, 'a3')).folders).toEqual(['a-in']);
    }
  });

  it('a message that is gone after a partly failed delete is counted as not undone (P20.21)', async () => {
    const { store, caller } = await fixture();
    const r = await runBatch(caller, { kind: 'trash' }, [await get(store, 'a2'), await get(store, 'a3')], ids);
    await failAtProvider(store, first(r).actionId);
    await store.removeMessages(['a3']);
    expect(await undoBatch(caller, r)).toEqual({ undone: 1, notUndone: 1, movingBack: 1, left: [{ accountId: 'acc-a', count: 1 }] });
    expect(await queue(store)).toEqual([['move', 'a-in', ['a2'], 'QUEUED']]);
  });

  it('a partly failed flag change goes back to each previous value (P20.21)', async () => {
    const { store, caller } = await fixture();
    const r = await runBatch(caller, { kind: 'set_flagged', value: true }, [await get(store, 'a1'), await get(store, 'a2')], ids);
    await failAtProvider(store, first(r).actionId);
    expect(await undoBatch(caller, r)).toEqual({ undone: 2, notUndone: 0, movingBack: 0, left: [] });
    expect((await store.listActions()).map((a) => [a.kind, a.value, a.messageIds]))
      .toEqual([['set_flagged', false, ['a1']], ['set_flagged', true, ['a2']]]);
  });

  it('a partly failed delete that was retried is not simply cancelled or dismissed (P20.21)', async () => {
    for (const refused of [false, true]) {
      const { store, caller } = await fixture();
      const r = await runBatch(caller, { kind: 'trash' }, [await get(store, 'a2'), await get(store, 'a3')], ids);
      await failAtProvider(store, first(r).actionId);
      await store.retryAction(first(r).actionId, NOW);
      if (refused) {
        await store.claimNextActions(NOW);
        await store.settleAction(first(r).actionId, { type: 'conflict', code: 'not_found' }, NOW);
      }
      expect(await undoBatch(caller, r)).toEqual({ undone: 2, notUndone: 0, movingBack: 2, left: [] });
      expect(await queue(store)).toEqual([['move', 'a-in', ['a2'], 'QUEUED'], ['move', 'a-in', ['a3'], 'QUEUED']]);
    }
  });

  it.each<[string, (store: LocalStore, id: string) => Promise<unknown>]>([
    ['the answer was lost', (store, id) => store.settleAction(id, { type: 'retry', notBefore: iso(99_999), code: 'network', uncounted: true }, NOW)],
    ['the last try got an unreadable answer', (store, id) => store.settleAction(id, { type: 'failed', code: 'retries_exhausted' }, NOW)],
  ])('a delete that was sent, but %s, is moved back and not called undone (P20.24)', async (_l, settle) => {
    const { store, caller } = await fixture();
    const r = await runBatch(caller, { kind: 'trash' }, [await get(store, 'a2'), await get(store, 'a3')], ids);
    await store.claimNextActions(NOW);
    await settle(store, first(r).actionId);
    expect(await undoBatch(caller, r)).toEqual({ undone: 2, notUndone: 0, movingBack: 2, left: [] });
    // one action each: the backend may have lost one of the messages meanwhile
    expect(await queue(store)).toEqual([['move', 'a-in', ['a2'], 'QUEUED'], ['move', 'a-in', ['a3'], 'QUEUED']]);
    expect((await state(store, 'a2')).folders).toEqual(['a-in']);
  });

  it('an action is cancelled only while no try ever left the device (P20.24)', async () => {
    const lost = { type: 'retry', notBefore: NOW, code: 'network', uncounted: true } as const;
    const notSent = { ...lost, code: NOT_SENT };
    for (const [tries, cancelled] of [[[notSent, notSent], true], [[lost, notSent], false], [[notSent, lost], false]] as const) {
      const { store, caller } = await fixture();
      const r = await runBatch(caller, { kind: 'trash' }, [await get(store, 'a3')], ids);
      for (const outcome of tries) {
        expect(await store.claimNextActions(NOW)).toHaveLength(1);
        await store.settleAction(first(r).actionId, outcome, NOW);
      }
      expect(await undoBatch(caller, r)).toEqual({ undone: 1, notUndone: 0, movingBack: cancelled ? 0 : 1, left: [] });
      expect(await queue(store)).toEqual(cancelled ? [] : [['move', 'a-in', ['a3'], 'QUEUED']]);
    }
  });

  it('a flag change whose answer was lost goes back to each previous value (P20.24)', async () => {
    const { store, caller } = await fixture();
    const r = await runBatch(caller, { kind: 'set_read', value: true }, [await get(store, 'a1'), await get(store, 'a2')], ids);
    await store.claimNextActions(NOW);
    await store.settleAction(first(r).actionId, { type: 'retry', notBefore: iso(99_999), code: 'network', uncounted: true }, NOW);
    expect(await undoBatch(caller, r)).toEqual({ undone: 2, notUndone: 0, movingBack: 0, left: [] });
    expect((await store.listActions()).map((a) => [a.kind, a.value, a.messageIds]))
      .toEqual([['set_read', false, ['a1']], ['set_read', true, ['a2']]]);
  });

  it('refuses an undo that names another mailbox than the action', async () => {
    const { store, caller } = await fixture();
    const r = await runBatch(caller, { kind: 'archive' }, [await get(store, 'a1')], ids);
    await expect(store.undoAction({ actionId: first(r).actionId, accountId: 'acc-b', kind: 'archive', prior: [] }, NOW)).rejects.toThrow(/another mailbox/);
    expect(await store.listActions()).toHaveLength(1);
  });
});

describe('batch actions (P11.06)', () => {
  const fake = (id: string, accountId: string): StoredMessage => ({
    messageId: id, accountId, threadId: id, receivedAt: NOW, flags: flags(), size: 1, revision: 1, folderIds: [], envelope: null,
    pending: false, importance: { decision: 'pending', reasons: [], score: null, modelVersion: null },
  } as unknown as StoredMessage);

  it('splits per mailbox and into chunks of at most 100 messages, keeping order and dropping duplicates', () => {
    const a = Array.from({ length: 230 }, (_, i) => fake(`a${i}`, 'acc-a'));
    const b = Array.from({ length: 3 }, (_, i) => fake(`b${i}`, 'acc-b'));
    const chunks = splitBatch([...a.slice(0, 1), ...b.slice(0, 1), ...a.slice(1), ...b.slice(1), ...a.slice(5, 6)]);
    expect(chunks.map((c) => [c.accountId, c.messages.length])).toEqual([['acc-a', 100], ['acc-a', 100], ['acc-a', 30], ['acc-b', 3]]);
    expect(chunks[0]?.messages.slice(0, 3).map((m) => m.messageId)).toEqual(['a0', 'a1', 'a2']);
    expect(splitBatch([])).toEqual([]);
  });

  it('commits one action per mailbox; all messages change', async () => {
    const { store, caller } = await fixture();
    const r = await runBatch(caller, { kind: 'archive' }, [await get(store, 'a1'), await get(store, 'b1'), await get(store, 'a3')], ids);
    expect(r.failed).toEqual([]);
    expect(doneCount(r)).toBe(3);
    expect((await store.listActions()).map((a) => [a.accountId, a.kind, a.messageIds])).toEqual([
      ['acc-a', 'archive', ['a1', 'a3']], ['acc-b', 'archive', ['b1']],
    ]);
    expect((await state(store, 'b1')).folders).toEqual(['b-ar']);
  });

  it('partial success: a message removed by sync meanwhile fails alone, the rest of its chunk commits', async () => {
    const { store, caller } = await fixture();
    const shown = [await get(store, 'a1'), await get(store, 'a2'), await get(store, 'a3'), await get(store, 'b1')];
    await store.removeMessages(['a2']);
    const r: BatchResult = await runBatch(caller, { kind: 'set_flagged', value: true }, shown, ids);
    expect(r.total).toBe(4);
    expect(doneCount(r)).toBe(3);
    expect(failedCount(r)).toBe(1);
    expect(r.failed).toEqual([{ accountId: 'acc-a', messageIds: ['a2'], reason: 'gone' }]);
    expect((await state(store, 'a1')).flagged).toBe(true);
    expect((await state(store, 'a3')).flagged).toBe(true);
    expect((await state(store, 'b1')).flagged).toBe(true);
  });

  it('a move only applies to the mailbox that owns the folder', async () => {
    const { store, caller } = await fixture();
    const r = await runBatch(caller, { kind: 'move', targets: { 'acc-a': 'a-user' } },
      [await get(store, 'a3'), await get(store, 'b1')], ids);
    expect(doneCount(r)).toBe(1);
    expect(r.failed).toEqual([{ accountId: 'acc-b', messageIds: ['b1'], reason: 'other_mailbox' }]);
    expect((await state(store, 'a3')).folders).toEqual(['a-user']);
    expect((await state(store, 'b1')).folders).toEqual(['b-in']);
  });

  it('rows leave the list for archive, delete and a move elsewhere; never for flag changes', async () => {
    const { store } = await fixture();
    const folders = await store.listMailboxFolders();
    const list = (folderId: string) => ({ folders: [{ accountId: 'acc-a', folderId }] });
    const leaves = async (r: ActionRequest, shown: ShownList, id: string) => leavesShown(r, shown, await get(store, id), folders);
    expect(await leaves({ kind: 'archive' }, { view: 'all' }, 'a3')).toBe(true);
    expect(await leaves({ kind: 'trash' }, list('a-in'), 'a3')).toBe(true);
    expect(await leaves({ kind: 'move', targets: { 'acc-a': 'a-user' } }, list('a-in'), 'a3')).toBe(true);
    expect(await leaves({ kind: 'move', targets: { 'acc-a': 'a-user' } }, list('a-user'), 'a3')).toBe(false);
    expect(await leaves({ kind: 'set_read', value: true }, { view: 'all' }, 'a3')).toBe(false);
    expect(await leaves({ kind: 'set_flagged', value: false }, list('a-in'), 'a2')).toBe(false);
  });

  // P20.11 (ADR-0031): on Gmail one message is in several folders; a row leaves the list only with its label.
  const plain = (['inbox', 'all', 'trash', 'junk', null, 'sent'] as const).map((role) => (
    { accountId: 'acc-g', folderId: `g-${role ?? 'label'}`, name: role ?? 'İş', role, unread: 0, total: 0 }));
  const gmail = plain.map((f) => ({ ...f, labels: true as const }));
  const at = (...folderIds: string[]) => ({ accountId: 'acc-g', messageId: folderIds.join(), folderIds, flags: flags() }) as unknown as StoredMessage;

  /** The message is in the listed folder, and in All Mail where that is not alone. */
  const listed = (folderId: string) => (['g-trash', 'g-junk', 'g-all'].includes(folderId) ? at(folderId) : at(folderId, 'g-all'));

  it('on Gmail a row stays in a label list that its message stays in', () => {
    const leaves = (r: ActionRequest, folderId: string) => leavesShown(r, { folders: [{ accountId: 'acc-g', folderId }] }, listed(folderId), gmail);
    const toLabel = { kind: 'move', targets: { 'acc-g': 'g-label' } } as const;
    const toInbox = { kind: 'move', targets: { 'acc-g': 'g-inbox' } } as const;
    expect(['g-inbox', 'g-label', 'g-all'].map((f) => leaves({ kind: 'archive' }, f))).toEqual([true, false, false]);
    expect(['g-inbox', 'g-label', 'g-sent', 'g-all', 'g-junk'].map((f) => leaves(toLabel, f))).toEqual([true, false, false, false, true]);
    expect(['g-label', 'g-trash'].map((f) => leaves(toInbox, f))).toEqual([false, true]);
    expect(['g-inbox', 'g-label', 'g-all'].map((f) => leaves({ kind: 'trash' }, f))).toEqual([true, true, true]);
    expect(leaves({ kind: 'move', targets: { 'acc-g': 'g-junk' } }, 'g-label')).toBe(true);
    expect(leavesShown({ kind: 'archive' }, { view: 'all' }, listed('g-inbox'), gmail)).toBe(true);
  });

  it('outside Gmail an All Mail folder does not keep a row in the list, and archive is not said to go there (P20.23)', () => {
    const leaves = (r: ActionRequest, folderId: string) => leavesShown(r, { folders: [{ accountId: 'acc-g', folderId }] }, at(folderId), plain);
    expect(['g-label', 'g-all', 'g-sent'].map((f) => leaves({ kind: 'move', targets: { 'acc-g': 'g-inbox' } }, f))).toEqual([true, true, true]);
    expect(leaves({ kind: 'move', targets: { 'acc-g': 'g-label' } }, 'g-label')).toBe(false);
    expect(moveTargets([at('g-label')], plain).map((f) => f.key)).toEqual(['g-inbox', 'g-all', 'g-trash', 'g-junk']);
    expect(destinationFolder({ kind: 'archive' }, 'acc-g', plain)).toBeUndefined();
    expect(destinationFolder({ kind: 'archive' }, 'acc-g', gmail)?.folderId).toBe('g-all');
  });

  it('offers only moves that change something', () => {
    const ids = (...m: StoredMessage[]) => moveTargets(m, gmail).map((f) => f.key);
    expect(ids(at('g-all', 'g-inbox'))).toEqual(['g-all', 'g-trash', 'g-junk', 'g-label']);
    expect(ids(at('g-all', 'g-label'))).toEqual(['g-inbox', 'g-trash', 'g-junk']);
    expect(ids(at('g-all', 'g-inbox'), at('g-all'))).toContain('g-inbox');
  });

  it('on Gmail no move goes to Starred, Drafts or Sent (P22.32)', () => {
    const own = (labels: boolean) => (['inbox', 'flagged', 'important', 'drafts', 'sent', null] as const).map((role) => (
      { accountId: 'acc-g', folderId: `g-${role ?? 'label'}`, name: role ?? 'İş', role, unread: 0, total: 0, ...(labels ? { labels: true as const } : {}) }));
    expect(moveTargets([at('g-inbox')], own(true)).map((f) => f.key)).toEqual(['g-important', 'g-label']);
    expect(moveTargets([at('g-inbox')], own(false)).map((f) => f.key)).toEqual(['g-flagged', 'g-important', 'g-label']);
  });

  describe('Drafts and Sent as targets (P26.18)', () => {
    const OWN = new Set(['deniz@kuzeyatolye.example', 'satis@kuzeyatolye.example']);
    const roles = ['inbox', 'drafts', 'sent', 'archive', 'trash'] as const;
    const both = (['a', 'b'] as const).flatMap((accountId) => roles.map((role) => ({ accountId, folderId: `${accountId}-${role}`, name: role, role, unread: 0, total: 0 })));
    const from = (accountId: string, role: string, sender: string | null, draft = false) => ({
      accountId, messageId: `${accountId}-${role}-${sender}-${draft}`, folderIds: [`${accountId}-${role}`], flags: flags({ draft }),
      envelope: sender === null ? null : { sender, subject: '', snippet: '' },
    }) as unknown as StoredMessage;
    const RECEIVED = 'Priya Nair <priya@nairlighting.example>';
    const MINE = 'Deniz Aksoy <Deniz@KuzeyAtolye.example>';
    const ALIAS = 'satis@kuzeyatolye.example';
    const offered = (messages: StoredMessage[], own: ReadonlySet<string> = OWN, folders: Parameters<typeof moveTargets>[1] = both) =>
      moveTargets(messages, folders, { accounts: [], roles: {} }, own).flatMap((x) => (x.role === 'drafts' || x.role === 'sent' ? [x.role] : []));

    it.each([
      ['a received message', [from('a', 'inbox', RECEIVED)], []],
      ['received messages of two mailboxes', [from('a', 'inbox', RECEIVED), from('b', 'archive', RECEIVED)], []],
      ['a draft in Trash', [from('a', 'trash', MINE, true)], ['drafts']],
      ['drafts of two mailboxes in Trash', [from('a', 'trash', MINE, true), from('b', 'trash', null, true)], ['drafts']],
      ['a sent message in Trash', [from('a', 'trash', MINE)], ['sent']],
      ['sent messages of two mailboxes', [from('a', 'trash', MINE), from('b', 'archive', ALIAS)], ['sent']],
      ['a draft and a sent message', [from('a', 'trash', MINE, true), from('a', 'trash', MINE)], []],
      ['a draft and a received one', [from('a', 'trash', MINE, true), from('b', 'inbox', RECEIVED)], []],
      ['a sent and a received one', [from('a', 'trash', MINE), from('a', 'inbox', RECEIVED)], []],
      ['from an alias, in Archive', [from('a', 'archive', ALIAS)], ['sent']],
      ['a sender that only looks like the user', [from('a', 'archive', `"${ALIAS}" <priya@nairlighting.example>`)], []],
      ['a message without a sender yet, or with none', [from('a', 'archive', null)], []],
      ['an empty sender', [from('a', 'archive', '')], []],
    ] as const)('%s', (_, messages, expected) => {
      expect(offered([...messages])).toEqual(expected);
    });

    it('without the own addresses nothing is called sent; Gmail makes neither by a move', () => {
      expect(offered([from('a', 'trash', MINE)], new Set())).toEqual([]);
      const labels = both.map((f) => ({ ...f, labels: true as const }));
      const mixed = both.map((f) => (f.accountId === 'b' ? { ...f, labels: true as const } : f));
      expect(offered([from('a', 'trash', MINE), from('b', 'trash', MINE)], OWN, mixed)).toEqual([]);
      expect([offered([from('a', 'inbox', RECEIVED)], OWN, labels), offered([from('a', 'trash', MINE)], OWN, labels), offered([from('a', 'trash', MINE, true)], OWN, labels)]).toEqual([[], [], []]);
    });

    it('when only they would be left there is no target', () => {
      const few = both.filter((f) => f.accountId === 'a' && ['inbox', 'drafts', 'sent'].includes(f.role));
      expect(moveTargets([from('a', 'inbox', RECEIVED)], few, undefined, OWN)).toEqual([]);
    });

    it.each(['sent', 'drafts'] as const)('a hidden %s folder still says how the mailbox names its paths: INBOX/Projeler is not Projeler', (role) => {
      const at = (accountId: string, id: string, path: string[], r: 'inbox' | 'sent' | 'drafts' | null = null) =>
        ({ accountId, folderId: `${accountId}-${id}`, name: path.at(-1) ?? '', role: r, path, unread: 0, total: 0 });
      const folders = [at('a', 'inbox', ['INBOX'], 'inbox'), at('a', 'pr', ['INBOX', 'Projeler']), at('a', role, ['Kök'], role), at('b', 'inbox', ['INBOX'], 'inbox'), at('b', 'pr', ['Projeler'])];
      const found = moveTargets([from('a', 'inbox', RECEIVED), from('b', 'inbox', RECEIVED)], folders, { accounts: [], roles: {} }, OWN);
      expect(found.filter((x) => x.role === null).map((x) => [x.name, x.targets, x.missing])).toEqual([
        ['INBOX/Projeler', { a: 'a-pr' }, ['b']], ['Projeler', { b: 'b-pr' }, ['a']],
      ]);
      expect(found.map((x) => x.role)).not.toContain(role);
    });
  });

  it('a draft is not reported as spam (P22.32)', () => {
    const drafts = [...gmail, { accountId: 'acc-g', folderId: 'g-drafts', name: 'Taslaklar', role: 'drafts' as const, unread: 0, total: 0, labels: true as const }];
    expect(spamRequest([at('g-all', 'g-drafts')], drafts)).toBeNull();
    expect(spamRequest([at('g-all'), { ...at('g-all'), flags: flags({ draft: true }) }], drafts)).toBeNull();
    expect(spamRequest([at('g-all')], drafts)).not.toBeNull();
  });

  it('a search result leaves only when it no longer fits the search (P22.32)', () => {
    const leaves = (r: ActionRequest, query: Parameters<typeof leavesSearch>[1]) => leavesSearch(r, query, listed(query.folderId ?? 'g-inbox'), gmail);
    const move = (role: string) => ({ kind: 'move', targets: { 'acc-g': `g-${role}` } }) as const;
    const all = [{ kind: 'archive' as const }, { kind: 'trash' as const }, move('junk'), move('trash'), move('label'), { kind: 'set_read' as const, value: true }];
    expect(all.map((r) => leaves(r, {}))).toEqual([false, true, true, true, false, false]);
    expect(all.map((r) => leaves(r, { accountId: 'acc-g' }))).toEqual([false, true, true, true, false, false]);
    expect(all.map((r) => leaves(r, { includeJunkTrash: true }))).toEqual([false, false, false, false, false, false]);
    expect(all.map((r) => leaves(r, { accountId: 'acc-g', folderId: 'g-inbox' }))).toEqual([true, true, true, true, true, false]);
    expect(all.map((r) => leaves(r, { accountId: 'acc-g', folderId: 'g-label', includeJunkTrash: true }))).toEqual([false, true, true, true, false, false]);
  });

  it('only messages that would go somewhere else count as archived or deleted (P22.17)', () => {
    const moved = (kind: 'archive' | 'trash', folders: Parameters<typeof movedBy>[2], ...m: StoredMessage[]) => movedBy({ kind }, m, folders).map((x) => x.messageId);
    expect(moved('trash', plain, at('g-inbox'), at('g-trash'), at('g-junk'))).toEqual(['g-inbox', 'g-junk']);
    const archive = [...plain, { accountId: 'acc-g', folderId: 'g-archive', name: 'Arşiv', role: 'archive' as const, unread: 0, total: 0 }];
    expect(moved('archive', archive, at('g-inbox'), at('g-archive'), at('g-trash'))).toEqual(['g-inbox', 'g-trash']);
    expect(moved('archive', gmail, at('g-all', 'g-inbox'), at('g-all', 'g-label'), at('g-trash'))).toEqual(['g-all,g-inbox']);
    // each by the folders of its own mailbox; where they are not known yet, every message counts
    expect(moved('trash', plain, at('g-trash'), { ...at('g-trash'), accountId: 'acc-b', messageId: 'other' })).toEqual(['other']);
  });

  it('without a folder to archive to nothing is archived; the other mailboxes of the selection are (P23.06)', () => {
    const moved = (folders: Parameters<typeof movedBy>[2], ...m: StoredMessage[]) => movedBy({ kind: 'archive' }, m, folders).map((x) => x.messageId);
    // the server refuses it there; All Mail of a server without Gmail's labels is no archive either
    expect(moved(plain, at('g-inbox'), at('g-label'), at('g-trash'))).toEqual([]);
    expect(moved(gmail.filter((f) => f.role !== 'all'), at('g-inbox'))).toEqual([]);
    const other = { ...at('b-in'), accountId: 'acc-b' };
    const b = (['inbox', 'archive'] as const).map((role) => ({ accountId: 'acc-b', folderId: role === 'inbox' ? 'b-in' : 'b-ar', name: role, role, unread: 0, total: 0 }));
    expect(moved([...plain, ...b], at('g-inbox'), other)).toEqual(['b-in']);
  });

  it('spam (P21.02): outside Spam it reports, all in Spam takes back, a mixed selection offers neither', () => {
    const offers = (...m: StoredMessage[]) => {
      const r = spamRequest(m, gmail);
      return r && [r.request.targets?.['acc-g'], r.request.spam];
    };
    expect(offers(at('g-all', 'g-inbox'), at('g-all'))).toEqual(['g-junk', true]);
    expect(offers(at('g-junk'), at('g-junk'))).toEqual(['g-inbox', false]);
    expect(offers(at('g-junk'), at('g-all'))).toBeNull();
    expect(offers()).toBeNull();
    expect(spamRequest([at('g-all')], gmail.filter((f) => f.role !== 'junk'))).toBeNull();
  });
});

describe('a selection over several mailboxes (P24.04)', () => {
  const ROLES = { inbox: 'Inbox', archive: 'Archive', junk: 'Spam', trash: 'Trash', drafts: 'Drafts', all: 'All Mail' };
  const NAMES = {
    accounts: [
      { accountId: 'a', address: 'deniz@kuzeyatolye.example' }, { accountId: 'g', address: 'deniz.aksoy@posta.example' }, { accountId: 'j', address: 'iletisim@kiyidernegi.example' },
    ],
    roles: ROLES,
  };
  const at = (id: string, path: string[], role?: FolderMeta['role']): FolderMeta => ({ ...folder(id, path.at(-1) ?? '', role), path });

  /** One message of each account in its inbox (`a1`, `g1`, `j1`), `more` further ones of A in `extra`. */
  async function three(o: { hidden?: boolean } = {}) {
    const db = await memDb();
    const store = await LocalStore.open({ db, profile: P, keyStore: new MemoryKeyStore() });
    await store.upsertAccount(account('a'));
    await store.upsertAccount({ ...account('g'), provider_preset: 'gmail' });
    await store.upsertAccount({ ...account('j'), protocol: 'jmap', provider_preset: 'fastmail' });
    await store.upsertFolders('a', [at('a-in', ['INBOX'], 'inbox'), at('a-ar', ['Archive'], 'archive'), at('a-ju', ['Junk'], 'junk'), at('a-tr', ['Trash'], 'trash'),
      at('a-dr', ['Drafts'], 'drafts'), at('a-fa', ['Faturalar']), at('a-ve', ['Vergi'])]);
    await store.upsertFolders('g', [at('g-in', ['INBOX'], 'inbox'), ...(o.hidden ? [] : [at('g-all', ['[Gmail]', 'All Mail'], 'all')]), at('g-ju', ['[Gmail]', 'Spam'], 'junk'),
      at('g-tr', ['[Gmail]', 'Trash'], 'trash'), at('g-dr', ['[Gmail]', 'Drafts'], 'drafts'), at('g-fa', ['FATURALAR'])]);
    await store.upsertFolders('j', [at('j-in', ['Inbox'], 'inbox'), at('j-ar', ['Archive'], 'archive'), at('j-ju', ['Junk'], 'junk'), at('j-tr', ['Trash'], 'trash'), at('j-fa', ['faturalar'])]);
    const g = o.hidden ? ['g-in'] : ['g-in', 'g-all'];
    await store.upsertMessages('a', [message('a1', iso(3), ['a-in']), message('a2', iso(2), ['a-fa'])]);
    await store.upsertMessages('g', [message('g1', iso(4), g)]);
    await store.upsertMessages('j', [message('j1', iso(5), ['j-in'])]);
    const caller: MailStoreCaller = { call: (method, ...args) => (store[method] as (...x: unknown[]) => Promise<never>).apply(store, args) };
    const folders = await store.listMailboxFolders();
    const read = (...ids: string[]) => Promise.all(ids.map((id) => get(store, id)));
    const menu = (messages: StoredMessage[]) => moveTargets(messages, folders, NAMES);
    const entry = (messages: StoredMessage[], name: string) => {
      const found = menu(messages).filter((x) => x.name === name);
      expect(found.map((x) => x.name)).toEqual([name]);
      return found[0] as ReturnType<typeof menu>[number];
    };
    const actions = async () => (await store.listActions()).map((x) => [x.accountId, x.kind, x.targetFolderId, x.messageIds]);
    const places = async (...ids: string[]) => (await read(...ids)).map((m) => m.folderIds);
    return { db, store, caller, folders, read, menu, entry, actions, places };
  }

  it('1: three messages go to Faturalar, each in its own mailbox', async () => {
    const { caller, folders, read, entry, actions, places } = await three();
    const messages = await read('a1', 'g1', 'j1');
    const to = entry(messages, 'Faturalar');
    expect([to.targets, to.missing]).toEqual([{ a: 'a-fa', g: 'g-fa', j: 'j-fa' }, []]);
    const request = { kind: 'move', targets: to.targets } as const;
    const r = await runBatch(caller, request, messages, ids);
    expect([doneCount(r), r.failed]).toEqual([3, []]);
    expect(await actions()).toEqual([['a', 'move', 'a-fa', ['a1']], ['g', 'move', 'g-fa', ['g1']], ['j', 'move', 'j-fa', ['j1']]]);
    expect(await places('a1', 'g1', 'j1')).toEqual([['a-fa'], ['g-all', 'g-fa'], ['j-fa']]);
    // what the open message shows before the store answers
    expect(messages.map((m) => optimisticState(m, request, folders).folderIds)).toEqual([['a-fa'], ['g-all', 'g-fa'], ['j-fa']]);
    expect(['a', 'g', 'j'].map((id) => destinationFolder(request, id, folders)?.folderId)).toEqual(['a-fa', 'g-fa', 'j-fa']);
  });

  it('2: one Undo brings all three back, before and after they were sent', async () => {
    for (const sent of [false, true]) {
      const { store, caller, read, entry, places } = await three();
      const messages = await read('a1', 'g1', 'j1');
      const r = await runBatch(caller, { kind: 'move', targets: entry(messages, 'Faturalar').targets }, messages, ids);
      if (sent) await sendAll(store);
      expect(await undoBatch(caller, r)).toEqual({ undone: 3, notUndone: 0, movingBack: sent ? 3 : 0, left: [] });
      expect(await places('a1', 'g1', 'j1')).toEqual([['a-in'], ['g-all', 'g-in'], ['j-in']]);
    }
  });

  it('3: where All Mail is hidden the label stays, and the undo names that mailbox only', async () => {
    const { store, caller, read, entry, places } = await three({ hidden: true });
    const messages = await read('a1', 'g1', 'j1');
    const r = await runBatch(caller, { kind: 'move', targets: entry(messages, 'Faturalar').targets }, messages, ids);
    await sendAll(store);
    expect(await undoBatch(caller, r)).toEqual({ undone: 3, notUndone: 0, movingBack: 3, left: [], labelStays: ['g'] });
    expect(await places('a1', 'j1')).toEqual([['a-in'], ['j-in']]);
  });

  it('4: a folder that a mailbox does not have is in the menu and names that mailbox; roles come first', async () => {
    const { read, menu, entry } = await three();
    const messages = await read('a1', 'g1');
    expect(entry(messages, 'Vergi')).toMatchObject({ targets: { a: 'a-ve' }, missing: ['g'] });
    // all are in the inbox: it is not offered. Archive of Gmail is All Mail (S2); a draft is not made by a move on Gmail (P22.32)
    expect(menu(messages).map((x) => [x.name, x.missing])).toEqual([
      ['Archive', []], ['All Mail', ['a']], ['Spam', []], ['Trash', []], ['Faturalar', []], ['Vergi', ['g']],
    ]);
    expect(entry(messages, 'Archive').targets).toEqual({ a: 'a-ar', g: 'g-all' });
    // a mailbox that is not selected neither adds nor misses anything
    expect(entry(await read('a1', 'j1'), 'Faturalar').targets).toEqual({ a: 'a-fa', j: 'j-fa' });
  });

  it('4: messages of Gmail mailboxes only have Archive too: the All Mail of each (P24.09)', async () => {
    const { store, caller, read, places } = await three();
    await store.upsertAccount({ ...account('h'), provider_preset: 'gmail' });
    await store.upsertFolders('h', [at('h-in', ['INBOX'], 'inbox'), at('h-all', ['[Gmail]', 'All Mail'], 'all'), at('h-tr', ['[Gmail]', 'Trash'], 'trash')]);
    await store.upsertMessages('h', [message('h1', iso(6), ['h-in', 'h-all']), message('h2', iso(7), ['h-all'])]);
    await store.upsertMessages('g', [message('g2', iso(8), ['g-all'])]);
    const folders = await store.listMailboxFolders();
    const archive = (messages: StoredMessage[], known = folders) => moveTargets(messages, known, NAMES).filter((x) => x.key === 'role:archive');
    const messages = await read('g1', 'h1');
    const offered = archive(messages);
    expect(offered).toEqual([{ key: 'role:archive', name: 'Archive', role: 'archive', targets: { g: 'g-all', h: 'h-all' }, missing: [] }]);
    // archived already: it would change nothing
    expect(archive(await read('g2', 'h2'))).toEqual([]);
    // All Mail hidden from the app in one of them: off, with its name; in both: there is nothing to archive to
    expect(archive(messages, folders.filter((f) => f.folderId !== 'g-all'))).toMatchObject([{ targets: { h: 'h-all' }, missing: ['g'] }]);
    expect(archive(messages, folders.filter((f) => f.role !== 'all'))).toEqual([]);
    const r = await runBatch(caller, { kind: 'move', targets: offered[0]?.targets ?? {} }, messages, ids);
    expect([doneCount(r), r.failed]).toEqual([2, []]);
    expect(await places('g1', 'h1')).toEqual([['g-all'], ['h-all']]);
  });

  it('of one mailbox the menu is its own folders, none of them off', async () => {
    const { read, menu } = await three();
    expect(menu(await read('a1', 'a2')).map((x) => [x.key, x.targets, x.missing])).toEqual(
      ['a-in', 'a-ar', 'a-ju', 'a-tr', 'a-fa', 'a-ve'].map((id) => [id, { a: id }, []]));
  });

  it('5: a message that is in the folder already neither moves nor counts', async () => {
    const { folders, read, entry } = await three();
    const messages = await read('a1', 'a2', 'g1');
    const request = { kind: 'move', targets: entry(messages, 'Faturalar').targets } as const;
    expect(movedBy(request, messages, folders).map((m) => m.messageId)).toEqual(['a1', 'g1']);
    // nothing would change anywhere: no entry
    const { store, menu, read: again } = await three();
    await store.upsertMessages('g', [message('g1', iso(4), ['g-fa', 'g-all'], { revision: 2 })]);
    expect(menu(await again('a2', 'g1')).map((x) => x.name)).not.toContain('Faturalar');
  });

  it('5: a JMAP message that is in the folder already keeps its other folders when messages of other mailboxes move there', async () => {
    const { store, caller, read } = await three();
    await store.upsertFolders('j', [at('j-ve', ['Vergi'])]);
    await store.upsertMessages('j', [message('j2', iso(6), ['j-fa', 'j-ve']), message('j3', iso(7), ['j-fa', 'j-in']), message('j4', iso(8), ['j-in', 'j-ju']),
      message('j5', iso(9), ['j-in', 'j-fa', 'j-ve'])]);
    const folders = await store.listMailboxFolders();
    const request = { kind: 'move', targets: { a: 'a-fa', j: 'j-fa' } } as const;
    const messages = await read('a1', 'j2');
    const moved = movedBy(request, messages, folders);
    expect(moved.map((m) => m.messageId)).toEqual(['a1']);
    expect(doneCount(await runBatch(caller, request, moved, ids))).toBe(1);
    expect((await read('a1', 'j2')).map((m) => m.folderIds)).toEqual([['a-fa'], ['j-fa', 'j-ve']]);
    // in the inbox as well, with a third folder or without: it is in the folder already, so it stays as it is
    await store.upsertMessages('a', [message('a3', iso(1), ['a-in'])]);
    const starred = await read('a3', 'j3', 'j5');
    expect(moveTargets(starred, folders, NAMES).map((x) => x.name)).toContain('Faturalar');
    const others = movedBy(request, starred, folders);
    expect(doneCount(await runBatch(caller, request, others, ids))).toBe(1);
    expect((await read('j3', 'j5')).map((m) => m.folderIds)).toEqual([['j-fa', 'j-in'], ['j-fa', 'j-in', 'j-ve']]);
    // in Spam as well: the move takes it out of there
    expect(movedBy({ kind: 'move', targets: { a: 'a-in', j: 'j-in' } }, await read('a2', 'j4'), folders).map((m) => m.messageId)).toEqual(['a2', 'j4']);
    // all are there: the menu has no entry that would change nothing
    expect(moveTargets(await read('a2', 'j2'), folders, NAMES).map((x) => x.name)).not.toContain('Faturalar');
    // of one mailbox it is a choice for this message, as before (row 4 of P24.05)
    expect(movedBy(request, await read('j2'), folders).map((m) => m.messageId)).toEqual(['j2']);
  });

  it('6: Report spam and Not spam use the folders of each mailbox', async () => {
    const { caller, folders, read, places } = await three();
    const report = spamRequest(await read('a1', 'g1'), folders);
    expect(report).toEqual({ request: { kind: 'move', targets: { a: 'a-ju', g: 'g-ju' }, spam: true }, missing: [] });
    if (!report) return;
    await runBatch(caller, report.request, await read('a1', 'g1'), ids);
    expect(await places('a1', 'g1')).toEqual([['a-ju'], ['g-ju']]);
    const back = spamRequest(await read('a1', 'g1'), folders);
    expect(back).toEqual({ request: { kind: 'move', targets: { a: 'a-in', g: 'g-in' }, spam: false }, missing: [] });
    if (!back) return;
    await runBatch(caller, back.request, await read('a1', 'g1'), ids);
    expect(await places('a1', 'g1')).toEqual([['a-in'], ['g-all', 'g-in']]);
  });

  it('6: a mailbox without a Spam folder is named; when none has one there is nothing to offer', async () => {
    const { folders, read } = await three();
    const without = folders.filter((f) => f.folderId !== 'g-ju');
    expect(spamRequest(await read('a1', 'g1'), without)).toMatchObject({ request: { targets: { a: 'a-ju' } }, missing: ['g'] });
    expect(spamRequest(await read('a1', 'g1'), folders.filter((f) => f.role !== 'junk'))).toBeNull();
  });

  it('7: one in Spam and one outside, or a draft among them: neither', async () => {
    const { store, folders, read } = await three();
    await store.upsertMessages('a', [message('a-spam', iso(1), ['a-ju']), message('a-draft', iso(1), ['a-dr'])]);
    expect(spamRequest(await read('a-spam', 'g1'), folders)).toBeNull();
    expect(spamRequest(await read('g1', 'a-draft'), folders)).toBeNull();
  });

  it('8: 250 messages of three mailboxes are chunks of at most 100 each, one result and one Undo', async () => {
    const { store, caller, read, entry } = await three();
    const make = (account: string, count: number, folders: string[]) => Array.from({ length: count }, (_, i) => message(`${account}-n${i}`, iso(i), folders));
    await store.upsertMessages('a', make('a', 120, ['a-in']));
    await store.upsertMessages('g', make('g', 101, ['g-in', 'g-all']));
    await store.upsertMessages('j', make('j', 29, ['j-in']));
    const messages = await read(...[['a', 120], ['g', 101], ['j', 29]].flatMap(([x, count]) => Array.from({ length: Number(count) }, (_, i) => `${x}-n${i}`)));
    const r = await runBatch(caller, { kind: 'move', targets: entry(messages, 'Faturalar').targets }, messages, ids);
    expect(r.queued.map((c) => [c.accountId, c.messageIds.length])).toEqual([['a', 100], ['a', 20], ['g', 100], ['g', 1], ['j', 29]]);
    expect([doneCount(r), r.total]).toEqual([250, 250]);
    expect(await undoBatch(caller, r)).toEqual({ undone: 250, notUndone: 0, movingBack: 0, left: [] });
    expect(await store.listActions()).toEqual([]);
  });

  it('9: a message named twice moves once; one that sync removed meanwhile fails alone', async () => {
    const { store, caller, read, entry, actions } = await three();
    const [a1, g1, j1] = await read('a1', 'g1', 'j1') as [StoredMessage, StoredMessage, StoredMessage];
    const targets = entry([a1, g1, j1], 'Faturalar').targets;
    await store.removeMessages(['g1']);
    const r = await runBatch(caller, { kind: 'move', targets }, [a1, g1, j1, a1], ids);
    expect([r.total, doneCount(r), r.failed]).toEqual([3, 2, [{ accountId: 'g', messageIds: ['g1'], reason: 'gone' }]]);
    expect(await actions()).toEqual([['a', 'move', 'a-fa', ['a1']], ['j', 'move', 'j-fa', ['j1']]]);
  });

  it('13: where the folder was deleted a moment ago the messages fail with a reason; Undo works for the others', async () => {
    const { db, caller, read, entry, places } = await three();
    const messages = await read('a1', 'g1', 'j1');
    const targets = entry(messages, 'Faturalar').targets;
    db.exec("DELETE FROM folders WHERE folder_id = 'g-fa'"); // the sync read `folder.deleted`
    const r = await runBatch(caller, { kind: 'move', targets }, messages, ids);
    expect([doneCount(r), r.failed]).toEqual([2, [{ accountId: 'g', messageIds: ['g1'], reason: 'gone' }]]);
    expect(await places('a1', 'g1', 'j1')).toEqual([['a-fa'], ['g-all', 'g-in'], ['j-fa']]);
    expect(await undoBatch(caller, r)).toEqual({ undone: 2, notUndone: 0, movingBack: 0, left: [] });
    expect(await places('a1', 'g1', 'j1')).toEqual([['a-in'], ['g-all', 'g-in'], ['j-in']]);
  });

  it('two folders of one mailbox with the same name stay apart, each off for the others', async () => {
    const { store, read } = await three();
    await store.upsertFolders('a', [at('a-p1', ['Projeler']), at('a-p2', ['PROJELER'])]);
    await store.upsertFolders('g', [at('g-p', ['projeler'])]);
    const rows = moveTargets(await read('a1', 'g1'), await store.listMailboxFolders(), NAMES).filter((x) => /^projeler/i.test(x.name));
    expect(rows.map((x) => [x.targets, x.missing]).sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)))).toEqual([
      [{ a: 'a-p1' }, ['g']], [{ a: 'a-p2' }, ['g']], [{ g: 'g-p' }, ['a']],
    ]);
    expect(new Set(rows.map((x) => x.name)).size).toBe(3);
  });

  it('a list or search asks for the folder of its own mailbox', async () => {
    const { folders, read } = await three();
    const [a1, a2, g1] = await read('a1', 'a2', 'g1') as [StoredMessage, StoredMessage, StoredMessage];
    const spam = { kind: 'move', targets: { a: 'a-ju', g: 'g-ju' }, spam: true } as const;
    const label = { kind: 'move', targets: { a: 'a-fa', g: 'g-fa' } } as const;
    expect([spam, label].map((r) => leavesSearch(r, {}, a1, folders))).toEqual([true, false]);
    // Spam of another mailbox: this message does not move
    expect(leavesSearch({ kind: 'move', targets: { a: 'a-ju' } }, {}, g1, folders)).toBe(false);
    const list = (accountId: string, folderId: string) => ({ folders: [{ accountId, folderId }] });
    expect(leavesShown(label, list('a', 'a-fa'), a2, folders)).toBe(false);
    expect(leavesShown(label, list('a', 'a-in'), a1, folders)).toBe(true);
    expect(leavesShown(label, list('g', 'g-in'), g1, folders)).toBe(true);
    expect(leavesShown(label, { view: 'all' }, g1, folders)).toBe(true);
  });

  describe('which row leaves the list (P24.05)', () => {
    const FA = [{ accountId: 'a', folderId: 'a-fa' }, { accountId: 'g', folderId: 'g-fa' }, { accountId: 'j', folderId: 'j-fa' }];
    const FATURALAR: ShownList = { folders: FA };
    /** A folder of the user whose filter takes every row (P25.06, row 15). */
    const OWN: ShownList = { userFolder: 'own' };
    const inIn = [['a-in'], ['g-all', 'g-in'], ['j-in']];
    const [ARCHIVE, SPAM, TRASH, SENT, STARRED, INBOX] = (['archive', 'junk', 'trash', 'sent', 'starred', 'all'] as const).map((view) => ({ view }));
    /** A move to `<account>-<id>`. */
    const to = (id: string, spam?: boolean): ActionRequest =>
      ({ kind: 'move', targets: { a: `a-${id}`, g: `g-${id}`, j: `j-${id}` }, ...(spam === undefined ? {} : { spam }) });
    const archive: ActionRequest = { kind: 'archive' };
    const trash: ActionRequest = { kind: 'trash' };
    type Row = 'leaves' | 'stays' | 'not offered';
    /** The folders of the message of A, G and J (`null`: no such case), and what happens to its row. */
    type Case = [string, ShownList | undefined, ActionRequest, (string[] | null)[], (Row | null)[]];
    const inFa = [['a-fa'], ['g-all', 'g-fa'], ['j-fa']];
    const inAr = [['a-ar'], ['g-all'], ['j-ar']];
    const inJu = [['a-ju'], ['g-ju'], ['j-ju']];
    const inTr = [['a-tr'], ['g-tr'], ['j-tr']];
    const all = (x: Row) => [x, x, x];
    const flagCases = ([['Faturalar', FATURALAR, inFa], ['Archive', ARCHIVE, inAr], ['Spam', SPAM, inJu], ['Trash', TRASH, inTr],
      ['Sent', SENT, [['a-se'], ['g-se', 'g-all'], ['j-se']]], ['All Inbox', INBOX, [['a-in'], ['g-in', 'g-all'], ['j-in']]]] as const).flatMap(([name, list, at]) =>
      ([['star', { kind: 'set_flagged', value: true }], ['unstar', { kind: 'set_flagged', value: false }], ['read', { kind: 'set_read', value: true }], ['unread', { kind: 'set_read', value: false }]] as const)
        .map(([what, r]): Case => [`12: ${name}, ${what}`, list, r, at.map((x) => [...x]), all('stays')]));

    it.each<Case>([
      ['1: Faturalar, Archive, also in the inbox', FATURALAR, archive, [null, ['g-all', 'g-fa', 'g-in'], ['j-fa', 'j-in']], [null, 'stays', 'leaves']],
      ['2: Faturalar, Archive, only there', FATURALAR, archive, inFa, ['leaves', 'not offered', 'leaves']],
      ['3: Faturalar, to Vergi', FATURALAR, to('ve'), inFa, ['leaves', 'stays', 'leaves']],
      ['4: Faturalar, to Faturalar', FATURALAR, to('fa'), inFa, all('not offered')],
      ['4: Faturalar, to Faturalar, G also in the inbox', FATURALAR, to('fa'), [null, ['g-all', 'g-fa', 'g-in'], null], [null, 'stays', null]],
      ['4: Faturalar, to Faturalar, J also elsewhere', FATURALAR, to('fa'), [null, null, ['j-fa', 'j-ve']], [null, null, 'stays']],
      ['4: the same with other mailboxes (case 5 of P24.04)', FATURALAR, to('fa'), [null, ['g-all', 'g-fa', 'g-in'], ['j-fa', 'j-ve']], [null, 'stays', 'not offered']],
      ['5: Faturalar, Delete', FATURALAR, trash, inFa, all('leaves')],
      ['5: Faturalar, Report spam', FATURALAR, to('ju', true), inFa, all('leaves')],
      ['5: Archive, Delete', ARCHIVE, trash, inAr, all('leaves')],
      ['5: Archive, Report spam', ARCHIVE, to('ju', true), inAr, all('leaves')],
      ['6: Archive, to Inbox', ARCHIVE, to('in'), inAr, all('leaves')],
      ['7: Archive, to Faturalar', ARCHIVE, to('fa'), inAr, ['leaves', 'stays', 'leaves']],
      ['8: Spam, Not spam', SPAM, to('in', false), inJu, all('leaves')],
      ['9: Spam, Archive', SPAM, archive, inJu, ['leaves', 'not offered', 'leaves']],
      ['10: Trash, Delete', TRASH, trash, inTr, all('not offered')],
      ['10a: Spam, Delete', SPAM, trash, inJu, all('leaves')],
      ['11: Trash, to Inbox', TRASH, to('in'), inTr, all('leaves')],
      ['P25.06 15: own folder, Archive', OWN, archive, inIn, all('stays')],
      ['P25.06 15: own folder, Delete', OWN, trash, inIn, all('leaves')],
      ['P25.06 15: own folder, Delete, archived mail', OWN, trash, inAr, all('leaves')],
      ['P25.06 15: own folder, Report spam', OWN, to('ju', true), inIn, all('leaves')],
      ['P25.06 15: own folder, to Vergi', OWN, to('ve'), inIn, all('stays')],
      ['P25.06 15: own folder, star', OWN, { kind: 'set_flagged', value: true }, inIn, all('stays')],
      ['P25.06 15: own folder, read', OWN, { kind: 'set_read', value: true }, inIn, all('stays')],
      ['13: Sent, to Faturalar', SENT, to('fa'), [['a-se'], ['g-all', 'g-se'], ['j-se']], ['leaves', 'stays', 'leaves']],
      ['13: Starred, Archive', STARRED, archive, [['a-in'], ['g-all', 'g-in'], ['j-in']], all('stays')],
      ['13: Starred, Delete', STARRED, trash, [['a-in'], ['g-all', 'g-in'], ['j-in']], all('leaves')],
      ['13: Starred, unstar', STARRED, { kind: 'set_flagged', value: false }, [['a-in'], ['g-all', 'g-in'], ['j-in']], all('leaves')],
      ...flagCases,
    ])('%s', async (_name, list, request, places, expected) => {
      if (!list) throw new Error('no list');
      const { store, caller, read } = await three();
      for (const x of ['a', 'g', 'j']) await store.upsertFolders(x, [at(`${x}-ve`, ['Vergi']), at(`${x}-se`, ['Sent'], 'sent')]);
      const inTable = ['a', 'g', 'j'].flatMap((x, i) => (places[i] ? [{ id: `${x}-row`, x, at: places[i], row: expected[i] }] : []));
      for (const [i, m] of inTable.entries()) {
        await store.upsertMessages(m.x, [message(m.id, iso(20 + i), m.at, { flags: flags({ flagged: list === STARRED }) })]);
      }
      if ('userFolder' in list) {
        await store.applyUserFolders([{ folder_id: list.userFolder, name: 'Own', icon: 'folder', color: 0, position: 1, notify: false, revision: 1,
          definition: '{"version":1,"senders":[{"kind":"domain","value":"firma.example"}],"cards":[],"except":{"senders":[],"rows":[]}}' }]);
        await store.putEnvelopes(inTable.map((m) => ({ messageId: m.id, envelope: { sender: 'ayse@firma.example', subject: '', snippet: '' } })));
      }
      const folders = await store.listMailboxFolders();
      const shown = async () => ('view' in list ? await store.listInbox(list) : 'userFolder' in list ? await store.listUserFolder({ folderId: list.userFolder }) : await store.listMessages(list))
        .map((m) => m.messageId);
      const before = await shown();
      const rows = inTable.map((m) => m.id);
      expect(before.filter((id) => rows.includes(id)).sort()).toEqual([...rows].sort());
      const messages = await read(...rows);
      const flag = request.kind === 'set_read' || request.kind === 'set_flagged';
      const moved = flag ? messages : movedBy(request, messages, folders);
      const says = messages.map((m) => (!moved.includes(m) ? 'not offered' : leavesShown(request, list, m, folders) ? 'leaves' : 'stays'));
      expect(says).toEqual(inTable.map((m) => m.row));
      // what the store has afterwards is what was said: no row comes back, and none is missing
      const r = await runBatch(caller, request, moved, ids);
      expect([doneCount(r), failedCount(r)]).toEqual([moved.length, 0]);
      const gone = inTable.filter((m) => m.row === 'leaves').map((m) => m.id);
      expect(await shown()).toEqual(before.filter((id) => !gone.includes(id)));
      if (list === SPAM && request.kind === 'archive') expect((await store.listInbox({ view: 'archive' })).map((m) => m.messageId)).toEqual(['j-row', 'a-row']);
      // Undo puts each row at its old place (case 16)
      await undoBatch(caller, r);
      expect(await shown()).toEqual(before);
    });

    it('14: A and G archived together in Faturalar: only the row of A leaves, both count', async () => {
      const { store, caller, folders } = await three();
      await store.upsertMessages('g', [message('g2', iso(1), ['g-all', 'g-fa', 'g-in'])]);
      const messages = await store.listMessages(FATURALAR as { folders: typeof FA });
      expect(messages.map((m) => m.messageId)).toEqual(['a2', 'g2']);
      expect(messages.map((m) => leavesShown({ kind: 'archive' }, FATURALAR, m, folders))).toEqual([true, false]);
      expect(doneCount(await runBatch(caller, { kind: 'archive' }, messages, ids))).toBe(2);
      expect((await store.listMessages({ folders: FA })).map((m) => m.messageId)).toEqual(['g2']);
    });

    it('18: a message without folders does not throw, nor does a mailbox whose folders are not known', async () => {
      const { folders, read } = await three();
      const [a1] = await read('a1') as [StoredMessage];
      const requests = [archive, trash, to('fa'), { kind: 'set_read', value: true }] as const;
      for (const list of [FATURALAR, { view: 'archive' }, { view: 'starred' }, { view: 'all' }] as ShownList[]) {
        for (const r of requests) {
          for (const [m, known] of [[{ ...a1, folderIds: [] }, folders], [a1, []], [{ ...a1, folderIds: ['gone'] }, folders]] as [StoredMessage, typeof folders][]) {
            expect(typeof leavesShown(r, list, m, known)).toBe('boolean');
          }
        }
      }
      expect(leavesShown(to('fa'), FATURALAR, { ...a1, folderIds: [] }, folders)).toBe(false);
    });
  });
});

describe('mark-read preference (P11.06)', () => {
  it('defaults to marking read on open; a delay or never are the alternatives; unknown values fall back', async () => {
    expect(markReadPreference(null)).toBe('open');
    expect(markReadPreference('delay')).toBe('delay');
    expect(markReadPreference('manual')).toBe('manual');
    expect(markReadPreference('sometimes')).toBe('open');
    expect(markReadDelay('open')).toBe(0);
    expect(markReadDelay('delay', 1500)).toBe(1500);
    expect(markReadDelay('manual')).toBeNull();
    const { store } = await fixture();
    await store.setSetting('mail.markRead', 'manual');
    expect(markReadPreference(await store.getSetting('mail.markRead'))).toBe('manual');
  });
});
