// SPDX-License-Identifier: AGPL-3.0-only
// P12.01 acceptance: provider draft autosave (UX-04 "drafts auto-saved to the provider where possible", ADR-0006,
// .claude/rules/sync-send.md "never silently overwrite a draft body"). Expected behaviour:
//   * online, the first save creates the provider draft under the local draft ID, later saves update it from the
//     revision last seen; offline nothing is requested;
//   * a create refused because the draft exists continues from revision 1 only (its own lost create); a later revision this
//     device never saw is a conflict (P21.05);
//   * a stale update (changed on another device) stops with `conflict` and is never retried over the other copy;
//     a draft held by a send reports `held`; a network failure keeps the revision for the next try;
//   * nothing is ever sent (no sendDraft).
//   * P12.25: a save the provider accepted whose attachment upload then fails reports `failed` with the revision the
//     provider reached (and where it holds the files placed so far), so the next save is not refused as stale.
//   * P12.30: a conflict on the first attachment upload (another editor saved after this composer's create) stops with
//     `conflict` and never writes this body over the newer copy.
//   * P12.31 (P12 review r1): an attachment upload whose answer is lost never takes another editor's save for its
//     own: a draft that moved under someone else is a conflict and never written over; a draft a send holds reports
//     held.
//   * P12.32: when the read that settles a lost answer fails too, the result is `unresolved` and the next save reads
//     the draft again before it writes (offline and a failed read keep it unresolved; a held draft reports held).
//   * P12.34: an upload is retried under the same Idempotency-Key, which the backend answers from the revision the
//     request committed: a lost answer to a committed upload continues from that revision (at once, or by the next
//     save when the retry is lost too) instead of stopping with a conflict; another editor's save is still refused.
//   * P12.35: when the next save's retry is refused with an error that settles nothing (429, 5xx), the result stays
//     `unresolved`, so the save after it retries by the key again instead of being refused as stale.
//   * P12.36: the lost file is handed back with the unresolved result, so the next save replays that upload first even
//     when the user removed the file (or put others before it) meanwhile; the save then drops the file.
//   * P12.37: an immediate retry the backend answers with an error that settles nothing (429, 5xx) leaves the lost
//     answer open like a retry with no answer: the draft is read, and the next save continues from the upload's revision.
//   * P21.15: an update whose answer is lost is told from another editor's save by its key (getDraft `saveKey`): autosave
//     goes on from the revision it made, at once or at the next save, with the files where that copy holds them. Another
//     editor's save is a conflict and never written over.
import { describe, expect, it } from 'vitest';
import { autosaveProviderDraft, type AutosaveApi } from '../src/composer/autosave';
import { ApiError } from '../src/generated/api';
import type { DraftInput } from '../src/store/drafts';

const D1 = '00000000-0000-4000-8000-0000000000d1';
const draft = (body = 'Merhaba'): DraftInput => ({ draftId: D1, accountId: 'acc-1', to: ['can@acme.com.tr'], cc: [], subject: 'Teklif', body });

function conflictError() {
  return new ApiError({ status: 409, code: 'conflict', message: 'conflict', retryable: false } as never);
}

function fakeApi(opts: { existing?: { revision: number; held: boolean }; updateConflict?: boolean; fail?: boolean } = {}) {
  const calls: { op: string; arg: Record<string, unknown> }[] = [];
  let revision = opts.existing?.revision ?? 0;
  const api: AutosaveApi & { sendDraft?: never } = {
    createDraft: async (arg) => {
      calls.push({ op: 'create', arg: arg as never });
      if (opts.fail) throw new TypeError('network');
      if (opts.existing) throw conflictError();
      revision = 1;
      return { draft_id: D1, account_id: 'acc-1', revision, held: false };
    },
    getDraft: async (arg) => {
      calls.push({ op: 'get', arg: arg as never });
      if (opts.fail) throw new TypeError('network');
      return { draft_id: D1, account_id: 'acc-1', revision, held: opts.existing?.held ?? false };
    },
    updateDraft: async (arg) => {
      calls.push({ op: 'update', arg: arg as never });
      if (opts.fail) throw new TypeError('network');
      if (opts.updateConflict) {
        revision += 5;
        throw conflictError();
      }
      revision += 1;
      return { draft_id: D1, account_id: 'acc-1', revision, held: false };
    },
  };
  return { api, calls };
}

let n = 0;
const keys = () => `k${++n}`;

describe('provider draft autosave', () => {
  it('creates the provider draft once, then updates it from the revision it saw', async () => {
    const { api, calls } = fakeApi();
    const first = await autosaveProviderDraft(api, draft('Mer'), null, { online: true, newKey: keys, organizationId: 'org-1' });
    expect(first).toEqual({ outcome: 'saved', revision: 1 });
    const second = await autosaveProviderDraft(api, draft('Merhaba'), first.revision, { online: true, newKey: keys });
    expect(second).toEqual({ outcome: 'saved', revision: 2 });
    expect(calls.map((c) => c.op)).toEqual(['create', 'update']);
    expect(calls[0]?.arg).toMatchObject({
      organizationId: 'org-1',
      body: { draft_id: D1, account_id: 'acc-1', content: { to: ['can@acme.com.tr'], cc: [], subject: 'Teklif', body_text: 'Mer' } },
    });
    expect(calls[1]?.arg).toMatchObject({ draftId: D1, body: { base_revision: 1, content: { body_text: 'Merhaba' } } });
    // Every request has its own idempotency key, scoped to the draft.
    const ks = calls.map((c) => c.arg.idempotencyKey);
    expect(new Set(ks).size).toBe(2);
    for (const k of ks) expect(String(k).startsWith(`autosave-${D1}-`)).toBe(true);
  });

  it('offline requests nothing and keeps the revision', async () => {
    const { api, calls } = fakeApi();
    expect(await autosaveProviderDraft(api, draft(), 3, { online: false })).toEqual({ outcome: 'offline', revision: 3 });
    expect(calls).toEqual([]);
  });

  it("continues from this device's own create whose answer was lost (revision 1)", async () => {
    const { api, calls } = fakeApi({ existing: { revision: 1, held: false } });
    expect(await autosaveProviderDraft(api, draft(), null, { online: true, newKey: keys })).toEqual({ outcome: 'saved', revision: 2 });
    expect(calls.map((c) => c.op)).toEqual(['create', 'get', 'update']);
    expect(calls[2]?.arg).toMatchObject({ body: { base_revision: 1 } });
  });

  it('a later revision this device never saw is a conflict, not written over (P21.05)', async () => {
    const { api, calls } = fakeApi({ existing: { revision: 4, held: false } });
    expect(await autosaveProviderDraft(api, draft(), null, { online: true, newKey: keys })).toEqual({ outcome: 'conflict', revision: null });
    expect(calls.map((c) => c.op)).toEqual(['create', 'get']);
  });

  it('a draft held by a send is not touched', async () => {
    const { api, calls } = fakeApi({ existing: { revision: 2, held: true } });
    expect(await autosaveProviderDraft(api, draft(), null, { online: true, newKey: keys })).toEqual({ outcome: 'held', revision: 2 });
    expect(calls.map((c) => c.op)).toEqual(['create', 'get']);
  });

  it('a stale update stops with conflict and does not overwrite the other copy', async () => {
    const { api, calls } = fakeApi({ existing: { revision: 1, held: false }, updateConflict: true });
    expect(await autosaveProviderDraft(api, draft(), 1, { online: true, newKey: keys })).toEqual({ outcome: 'conflict', revision: 1 });
    expect(calls.map((c) => c.op)).toEqual(['update', 'get']);
  });

  it('a network failure reports failed and keeps the revision for the next try', async () => {
    const { api } = fakeApi({ fail: true });
    expect(await autosaveProviderDraft(api, draft(), null, { online: true, newKey: keys })).toEqual({ outcome: 'failed', revision: null });
    expect(await autosaveProviderDraft(api, draft(), 2, { online: true, newKey: keys })).toEqual({
      outcome: 'failed', revision: 2, lostSaves: [{ key: expect.stringContaining(`autosave-${D1}-`) }],
    });
  });

  it('an attachment upload that fails after the save keeps the revision the provider reached (P12.25)', async () => {
    const { api: base, calls } = fakeApi();
    const uploads: { baseRevision: number }[] = [];
    let backendRevision = 1;
    let failUploads = true;
    const api: AutosaveApi = {
      ...base,
      updateDraft: async (arg) => {
        calls.push({ op: 'update', arg: arg as never });
        const b = (arg as { body: { base_revision: number } }).body.base_revision;
        if (b !== backendRevision) throw conflictError();
        backendRevision += 1;
        return { draft_id: D1, account_id: 'acc-1', revision: backendRevision, held: false, attachments: [] };
      },
      addDraftAttachment: async (arg) => {
        uploads.push({ baseRevision: arg.baseRevision });
        if (failUploads) throw new ApiError({ status: 503, code: 'unavailable', message: 'unavailable', retryable: true } as never);
        if (arg.baseRevision !== backendRevision) throw conflictError();
        backendRevision += 1;
        return { draft_id: D1, account_id: 'acc-1', revision: backendRevision, held: false, attachments: [{ part_id: '2', filename: 'a.txt', content_type: 'text/plain', size: 2 }] } as never;
      },
    };
    const withFile: DraftInput = { ...draft(), attachments: [{ key: 'a', name: 'a.txt', type: 'text/plain', size: 2, data: 'aGk=' }] };
    // The update advances the provider draft to revision 2, then the upload fails: the composer must know revision 2.
    const first = await autosaveProviderDraft(api, withFile, 1, { online: true, newKey: keys });
    expect(first.outcome).toBe('failed');
    expect(first.revision).toBe(2);
    expect(uploads).toEqual([{ baseRevision: 2 }]);
    // The next autosave continues from revision 2 and is not refused as stale.
    failUploads = false;
    const second = await autosaveProviderDraft(api, withFile, first.revision, { online: true, newKey: keys });
    expect(second.outcome).toBe('saved');
    expect(second.revision).toBe(4);
    expect(calls.filter((c) => c.op === 'update').map((c) => (c.arg as { body: { base_revision: number } }).body.base_revision)).toEqual([1, 2]);
    expect(second.attachments?.[0]?.part).toEqual({ id: '2', revision: 4 });
  });

  it('a conflict on the first attachment upload stops with conflict and does not overwrite the newer draft (P12.30)', async () => {
    const { api: base, calls } = fakeApi();
    let backendRevision = 0;
    const api: AutosaveApi = {
      ...base,
      createDraft: async (arg) => {
        calls.push({ op: 'create', arg: arg as never });
        backendRevision = 1;
        return { draft_id: D1, account_id: 'acc-1', revision: 1, held: false, attachments: [] };
      },
      getDraft: async (arg) => {
        calls.push({ op: 'get', arg: arg as never });
        return { draft_id: D1, account_id: 'acc-1', revision: backendRevision, held: false };
      },
      addDraftAttachment: async (arg) => {
        calls.push({ op: 'upload', arg: arg as never });
        // Another editor saved revision 2 between this create and the upload.
        backendRevision = 2;
        throw conflictError();
      },
    };
    const withFile: DraftInput = { ...draft(), attachments: [{ key: 'a', name: 'a.txt', type: 'text/plain', size: 2, data: 'aGk=' }] };
    const r = await autosaveProviderDraft(api, withFile, null, { online: true, newKey: keys });
    expect(r.outcome).toBe('conflict');
    expect(r.revision).toBe(1);
    expect(calls.map((c) => c.op)).toEqual(['create', 'upload', 'get']);
    expect(calls.some((c) => c.op === 'update')).toBe(false);
  });

  it('a draft held by a send during the first attachment upload reports held (P12.30)', async () => {
    const { api: base, calls } = fakeApi();
    const api: AutosaveApi = {
      ...base,
      createDraft: async () => ({ draft_id: D1, account_id: 'acc-1', revision: 1, held: false, attachments: [] }),
      getDraft: async () => ({ draft_id: D1, account_id: 'acc-1', revision: 2, held: true }),
      addDraftAttachment: async () => {
        throw conflictError();
      },
    };
    const withFile: DraftInput = { ...draft(), attachments: [{ key: 'a', name: 'a.txt', type: 'text/plain', size: 2, data: 'aGk=' }] };
    const r = await autosaveProviderDraft(api, withFile, null, { online: true, newKey: keys });
    expect(r).toMatchObject({ outcome: 'held', revision: 1 });
    expect(calls.some((c) => c.op === 'update')).toBe(false);
  });

  describe('an attachment upload whose answer is lost (P12.31, P12.34)', () => {
    const withFile = (): DraftInput => ({ ...draft(), attachments: [{ key: 'a', name: 'a.txt', type: 'text/plain', size: 2, data: 'aGk=' }] });
    function lostUploadApi(o: {
      commit: boolean; otherEditor?: boolean; otherEditorOnce?: boolean; held?: boolean; failedReads?: number;
      failedUploads?: number;
    }) {
      const calls: { op: string; base?: number; key?: string; refs?: unknown[] }[] = [];
      let backendRevision = 1;
      let held = false;
      let loseNext = true;
      // P12.34: the backend's record of the request that saved the draft's latest upload revision (key → revision).
      let mark: { key: string; revision: number } | null = null;
      const answer = () => ({ draft_id: D1, account_id: 'acc-1', revision: backendRevision, held: false, attachments: [{ part_id: '2', filename: 'a.txt', content_type: 'text/plain', size: 2 }] }) as never;
      // P12.32: the connection is still down for this many draft reads (and upload retries) after the lost answer.
      const net = { failedReads: o.failedReads ?? 0, failedUploads: o.failedUploads ?? 0 };
      // P12.35: errors the backend answers the next upload retries and saves with (nothing is written).
      const refuse: { uploads: ApiError[]; updates: ApiError[] } = { uploads: [], updates: [] };
      const api: AutosaveApi = {
        createDraft: async () => {
          throw new Error('not used');
        },
        getDraft: async () => {
          calls.push({ op: 'get' });
          if (net.failedReads > 0) {
            net.failedReads -= 1;
            throw new TypeError('network');
          }
          return { draft_id: D1, account_id: 'acc-1', revision: backendRevision, held };
        },
        updateDraft: async (arg) => {
          const b = (arg as { body: { base_revision: number } }).body.base_revision;
          calls.push({ op: 'update', base: b, refs: (arg as { body: { attachments?: unknown[] } }).body.attachments ?? [] });
          const refused = refuse.updates.shift();
          if (refused) throw refused;
          if (b !== backendRevision) throw conflictError();
          backendRevision += 1;
          // The new copy keeps the parts the save names, renumbered from section 2.
          const refs = (arg as { body: { attachments?: unknown[] } }).body.attachments ?? [];
          const kept = refs.map((_, i) => ({ part_id: String(i + 2), filename: 'a.txt', content_type: 'text/plain', size: 2 }));
          return { draft_id: D1, account_id: 'acc-1', revision: backendRevision, held: false, attachments: kept };
        },
        addDraftAttachment: async (arg) => {
          calls.push({ op: 'upload', base: arg.baseRevision, key: arg.idempotencyKey });
          if (!loseNext && net.failedUploads > 0) {
            net.failedUploads -= 1;
            throw new TypeError('network');
          }
          const refused = loseNext ? undefined : refuse.uploads.shift();
          if (refused) throw refused;
          if (arg.baseRevision !== backendRevision) {
            // The backend answers the retry of the request that saved the current revision; anything else is stale.
            if (!held && mark && mark.key === arg.idempotencyKey && mark.revision === backendRevision && arg.baseRevision === backendRevision - 1) {
              return answer();
            }
            throw conflictError();
          }
          if (loseNext) {
            loseNext = false;
            if (o.commit) {
              backendRevision += 1;
              mark = { key: arg.idempotencyKey, revision: backendRevision };
            }
            if (o.otherEditor) backendRevision += 2;
            // Another editor's single save: the draft is one revision past the upload's base, like a committed upload.
            if (o.otherEditorOnce) backendRevision += 1;
            if (o.held) held = true;
            // The response never arrives (connection dropped after the backend answered, or before it ran).
            throw new TypeError('network');
          }
          backendRevision += 1;
          mark = { key: arg.idempotencyKey, revision: backendRevision };
          return answer();
        },
      };
      return { api, calls, net, refuse, revision: () => backendRevision };
    }
    const ops = (calls: { op: string; base?: number }[]) => calls.map(({ op, base }) => (base === undefined ? { op } : { op, base }));

    it('an upload that committed but whose answer was lost continues from the revision it committed (P12.34)', async () => {
      const { api, calls } = lostUploadApi({ commit: true });
      // Update 1 → 2, the upload commits revision 3 and its answer is lost: the same request again (same key) is
      // answered from revision 3, so autosave knows revision 3 and where the file is.
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first).toMatchObject({ outcome: 'saved', revision: 3 });
      expect(first.unresolved).toBeUndefined();
      expect(first.attachments?.[0]?.part).toEqual({ id: '2', revision: 3 });
      const uploads = calls.filter((c) => c.op === 'upload');
      expect(uploads.map((c) => c.base)).toEqual([2, 2]);
      expect(uploads[1]?.key).toBe(uploads[0]?.key);
      // The next edit saves from revision 3: no conflict, provider autosave stays on.
      const second = await autosaveProviderDraft(api, { ...withFile(), body: 'yeni', attachments: first.attachments ?? [] }, first.revision, { online: true, newKey: keys });
      expect(second).toMatchObject({ outcome: 'saved', revision: 4 });
      expect(ops(calls).filter((c) => c.op === 'update')).toEqual([{ op: 'update', base: 1 }, { op: 'update', base: 3 }]);
    });

    it('a committed upload whose retry and read leave it open is resolved by the next save, which continues from its revision (P12.34)', async () => {
      const { api, calls, revision } = lostUploadApi({ commit: true, failedUploads: 1 });
      // The upload commits revision 3; its answer is lost and so is the retry's. The read sees revision 3, which this
      // composer cannot yet tell from another editor's save: it keeps revision 2 and the upload stays unresolved.
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first).toMatchObject({ outcome: 'failed', revision: 2, unresolved: true });
      expect(revision()).toBe(3);
      // The next edit retries the upload by its key first, learns revision 3 is its own, and saves from it.
      const second = await autosaveProviderDraft(api, { ...withFile(), body: 'yeni' }, first.revision, { online: true, newKey: keys, unresolved: true });
      expect(second).toMatchObject({ outcome: 'saved', revision: 4 });
      expect(second.unresolved).toBeUndefined();
      expect(second.attachments?.[0]?.part).toEqual({ id: '2', revision: 4 });
      expect(ops(calls)).toEqual([
        { op: 'update', base: 1 }, { op: 'upload', base: 2 }, { op: 'upload', base: 2 }, { op: 'get' },
        { op: 'get' }, { op: 'upload', base: 2 }, { op: 'update', base: 3 },
      ]);
      const keysUsed = new Set(calls.filter((c) => c.op === 'upload').map((c) => c.key));
      expect(keysUsed.size).toBe(1);
    });

    it('a lost answer whose retry and recovery read also fail stays unresolved and the next save reads again first (P12.32)', async () => {
      const { api, calls, net } = lostUploadApi({ commit: false, failedReads: 1, failedUploads: 1 });
      // Update 1 → 2, the upload's answer is lost, its retry and the recovery read fail too: the upload is not forgotten.
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first).toMatchObject({ outcome: 'failed', revision: 2, unresolved: true });
      // Offline meanwhile: nothing is requested and the upload stays unresolved.
      const offline = await autosaveProviderDraft(api, withFile(), 2, { online: false, unresolved: true });
      expect(offline).toEqual({ outcome: 'offline', revision: 2, unresolved: true });
      // Still down for the read: no save is attempted before the upload is resolved.
      net.failedReads = 1;
      const second = await autosaveProviderDraft(api, withFile(), 2, { online: true, newKey: keys, unresolved: true });
      expect(second).toMatchObject({ outcome: 'failed', revision: 2, unresolved: true });
      expect(ops(calls)).toEqual([{ op: 'update', base: 1 }, { op: 'upload', base: 2 }, { op: 'upload', base: 2 }, { op: 'get' }, { op: 'get' }]);
      // Reconnected: the read runs before the save; the draft did not move, so the save continues and resolves it.
      const third = await autosaveProviderDraft(api, withFile(), 2, { online: true, newKey: keys, unresolved: true });
      expect(third).toMatchObject({ outcome: 'saved', revision: 4 });
      expect(third.unresolved).toBeUndefined();
      expect(ops(calls.slice(5))).toEqual([{ op: 'get' }, { op: 'update', base: 2 }, { op: 'upload', base: 3 }]);
    });

    it('a draft a send holds is reported held by the retried read, without a save (P12.32)', async () => {
      const { api, calls } = lostUploadApi({ commit: true, held: true, failedReads: 1, failedUploads: 1 });
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first).toMatchObject({ outcome: 'failed', revision: 2, unresolved: true });
      const second = await autosaveProviderDraft(api, withFile(), first.revision, { online: true, newKey: keys, unresolved: true });
      expect(second).toEqual({ outcome: 'held', revision: 2 });
      expect(calls.filter((c) => c.op === 'update').map((c) => c.base)).toEqual([1]);
    });

    it('a lost answer to an upload that never ran is retried and saves', async () => {
      const { api, calls } = lostUploadApi({ commit: false });
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first).toMatchObject({ outcome: 'saved', revision: 3 });
      const second = await autosaveProviderDraft(api, { ...withFile(), attachments: first.attachments ?? [] }, first.revision, { online: true, newKey: keys });
      expect(second).toMatchObject({ outcome: 'saved', revision: 4 });
      expect(calls.filter((c) => c.op === 'update').map((c) => c.base)).toEqual([1, 3]);
    });

    it('a draft that moved further (another editor) is a conflict, never written over', async () => {
      const { api, calls } = lostUploadApi({ commit: false, otherEditor: true });
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first).toMatchObject({ outcome: 'conflict', revision: 2 });
      expect(calls.filter((c) => c.op === 'update').map((c) => c.base)).toEqual([1]);
    });

    it('a lost answer while another editor saved one revision is a conflict, so that save is never written over (P12 review r1)', async () => {
      const { api, calls } = lostUploadApi({ commit: false, otherEditorOnce: true });
      // Update 1 → 2; the upload never runs, but another editor saves revision 3 meanwhile. The retry of the upload
      // is not that save's request, so it is refused and nothing is written over revision 3.
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first).toMatchObject({ outcome: 'conflict', revision: 2 });
      expect(calls.filter((c) => c.op === 'update').map((c) => c.base)).toEqual([1]);
    });

    it('another editor\'s single save found by the next save is a conflict too, never adopted (P12.34)', async () => {
      const { api, calls } = lostUploadApi({ commit: false, otherEditorOnce: true, failedUploads: 1 });
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first).toMatchObject({ outcome: 'failed', revision: 2, unresolved: true });
      // The read sees revision 3 (one past the upload's base, like a committed upload); the retried upload is refused
      // as stale, so revision 3 is reported as a conflict and no save is made over it.
      const second = await autosaveProviderDraft(api, { ...withFile(), body: 'yeni' }, first.revision, { online: true, newKey: keys, unresolved: true });
      expect(second).toMatchObject({ outcome: 'conflict', revision: 2 });
      expect(calls.filter((c) => c.op === 'update').map((c) => c.base)).toEqual([1]);
    });

    const refusal = (status: number, code: string) => new ApiError({ status, code, message: code, retryable: true } as never);

    it.each([[503, 'unavailable'], [429, 'rate_limited'], [500, 'internal']])(
      'a resume whose upload retry is refused with %i stays unresolved and the save after it continues (P12.35)',
      async (status, code) => {
        const { api, calls, refuse } = lostUploadApi({ commit: true, failedUploads: 1 });
        const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
        expect(first).toMatchObject({ outcome: 'failed', revision: 2, unresolved: true });
        // The upload committed revision 3; the retry's error says nothing about it.
        refuse.uploads.push(refusal(status, code));
        const second = await autosaveProviderDraft(api, withFile(), first.revision, { online: true, newKey: keys, unresolved: first.unresolved === true });
        expect(second).toMatchObject({ outcome: 'failed', revision: 2, unresolved: true });
        // What the composer does next: it passes the flag back, and the save continues from revision 3.
        const third = await autosaveProviderDraft(api, { ...withFile(), body: 'yeni' }, second.revision, { online: true, newKey: keys, unresolved: second.unresolved === true });
        expect(third).toMatchObject({ outcome: 'saved', revision: 4 });
        expect(third.unresolved).toBeUndefined();
        expect(calls.filter((c) => c.op === 'update').map((c) => c.base)).toEqual([1, 3]);
      },
    );

    it.each([[503, 'unavailable'], [429, 'rate_limited'], [500, 'internal']])(
      'a committed upload whose immediate retry is refused with %i stays unresolved and the next save continues (P12.37)',
      async (status, code) => {
        const { api, calls, refuse } = lostUploadApi({ commit: true });
        // The upload commits revision 3 and its answer is lost; the retry's error says nothing about it.
        refuse.uploads.push(refusal(status, code));
        const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
        expect(first).toMatchObject({ outcome: 'failed', revision: 2, unresolved: true, lost: { key: 'a', beside: [] } });
        const second = await autosaveProviderDraft(api, { ...withFile(), body: 'yeni' }, first.revision, { online: true, newKey: keys, unresolved: first.unresolved === true, lost: first.lost });
        expect(second).toMatchObject({ outcome: 'saved', revision: 4 });
        expect(second.unresolved).toBeUndefined();
        expect(ops(calls)).toEqual([
          { op: 'update', base: 1 }, { op: 'upload', base: 2 }, { op: 'upload', base: 2 }, { op: 'get' },
          { op: 'get' }, { op: 'upload', base: 2 }, { op: 'update', base: 3 },
        ]);
        expect(new Set(calls.filter((c) => c.op === 'upload').map((c) => c.key)).size).toBe(1);
      },
    );

    it('a refused immediate retry whose recovery read fails too stays unresolved (P12.37)', async () => {
      const { api, refuse } = lostUploadApi({ commit: true, failedReads: 1 });
      refuse.uploads.push(refusal(503, 'unavailable'));
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first).toMatchObject({ outcome: 'failed', revision: 2, unresolved: true, lost: { key: 'a' } });
    });

    it('a refused immediate retry of a draft a send holds reports held (P12.37)', async () => {
      const { api, refuse } = lostUploadApi({ commit: true, held: true });
      refuse.uploads.push(refusal(503, 'unavailable'));
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first).toMatchObject({ outcome: 'held', revision: 2 });
      expect(first.unresolved).toBeUndefined();
    });

    it('another editor\'s save behind a refused immediate retry is a conflict at the next save, never written over (P12.37)', async () => {
      const { api, calls, refuse } = lostUploadApi({ commit: false, otherEditorOnce: true });
      refuse.uploads.push(refusal(503, 'unavailable'));
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first).toMatchObject({ outcome: 'failed', revision: 2, unresolved: true });
      const second = await autosaveProviderDraft(api, withFile(), first.revision, { online: true, newKey: keys, unresolved: true, lost: first.lost });
      expect(second).toMatchObject({ outcome: 'conflict', revision: 2 });
      expect(calls.filter((c) => c.op === 'update').map((c) => c.base)).toEqual([1]);
    });

    it('a refused immediate retry of an upload that never ran leaves nothing open and the next save uploads it (P12.37)', async () => {
      const { api, refuse } = lostUploadApi({ commit: false });
      refuse.uploads.push(refusal(503, 'unavailable'));
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first).toMatchObject({ outcome: 'failed', revision: 2 });
      expect(first.unresolved).toBeUndefined();
      const second = await autosaveProviderDraft(api, withFile(), first.revision, { online: true, newKey: keys });
      expect(second).toMatchObject({ outcome: 'saved', revision: 4 });
    });

    it('a resume whose save is refused after the upload was settled stays unresolved and continues from its revision (P12.35)', async () => {
      const { api, calls, refuse } = lostUploadApi({ commit: true, failedUploads: 1 });
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      refuse.updates.push(refusal(503, 'unavailable'));
      const second = await autosaveProviderDraft(api, withFile(), first.revision, { online: true, newKey: keys, unresolved: true });
      expect(second).toMatchObject({ outcome: 'failed', revision: 3, unresolved: true });
      const third = await autosaveProviderDraft(api, { ...withFile(), attachments: second.attachments ?? [] }, second.revision, { online: true, newKey: keys, unresolved: true });
      expect(third).toMatchObject({ outcome: 'saved', revision: 4 });
      expect(third.unresolved).toBeUndefined();
      expect(calls.filter((c) => c.op === 'update').map((c) => c.base)).toEqual([1, 3, 3]);
    });

    it('another editor\'s save after a refused resume is still a conflict, never written over (P12.35)', async () => {
      const { api, calls, refuse } = lostUploadApi({ commit: false, otherEditorOnce: true, failedUploads: 1 });
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      refuse.uploads.push(refusal(503, 'unavailable'));
      const second = await autosaveProviderDraft(api, withFile(), first.revision, { online: true, newKey: keys, unresolved: true });
      expect(second).toMatchObject({ outcome: 'failed', revision: 2, unresolved: true });
      const third = await autosaveProviderDraft(api, withFile(), second.revision, { online: true, newKey: keys, unresolved: true });
      expect(third).toEqual({ outcome: 'conflict', revision: 2 });
      expect(calls.filter((c) => c.op === 'update').map((c) => c.base)).toEqual([1]);
    });

    const file = (key: string) => ({ key, name: `${key}.txt`, type: 'text/plain', size: 2, data: 'aGk=' });

    it('a lost upload whose file was removed before the resume is replayed, and the save drops the file (P12.36)', async () => {
      const { api, calls, revision } = lostUploadApi({ commit: true, failedUploads: 1 });
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first).toMatchObject({ outcome: 'failed', revision: 2, unresolved: true, lost: { key: 'a' } });
      expect(revision()).toBe(3);
      // The user removes the file: revision 3 is still this composer's own upload, not another editor's save.
      const second = await autosaveProviderDraft(api, { ...draft(), attachments: [] }, first.revision, { online: true, newKey: keys, unresolved: true, lost: first.lost });
      expect(second).toEqual({ outcome: 'saved', revision: 4, attachments: [] });
      expect(ops(calls).slice(4)).toEqual([{ op: 'get' }, { op: 'upload', base: 2 }, { op: 'update', base: 3 }]);
      expect(new Set(calls.filter((c) => c.op === 'upload').map((c) => c.key)).size).toBe(1);
      expect(calls.at(-1)?.refs).toEqual([]);
    });

    it('a file added in place of the removed one is uploaded after the lost upload is settled (P12.36)', async () => {
      const { api, calls } = lostUploadApi({ commit: true, failedUploads: 1 });
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      const second = await autosaveProviderDraft(api, { ...draft(), attachments: [file('b')] }, first.revision, { online: true, newKey: keys, unresolved: true, lost: first.lost });
      expect(second).toMatchObject({ outcome: 'saved', revision: 5 });
      expect(second.attachments?.map((a) => [a.key, a.part])).toEqual([['b', { id: '2', revision: 5 }]]);
      expect(ops(calls).slice(4)).toEqual([
        { op: 'get' }, { op: 'upload', base: 2 }, { op: 'update', base: 3 }, { op: 'upload', base: 4 },
      ]);
    });

    it('the lost file stays known through offline, a failed read and a refused retry after its removal (P12.36)', async () => {
      const { api, calls, net, refuse } = lostUploadApi({ commit: true, failedUploads: 1 });
      const removed: DraftInput = { ...draft(), attachments: [file('b')] };
      let r = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      const again = (online = true) => autosaveProviderDraft(api, removed, r.revision, { online, newKey: keys, unresolved: r.unresolved === true, lost: r.lost });
      const open = { revision: 2, unresolved: true, lost: { key: 'a' } };
      r = await again(false);
      expect(r).toMatchObject({ outcome: 'offline', ...open });
      net.failedReads = 1;
      r = await again();
      expect(r).toMatchObject({ outcome: 'failed', ...open });
      refuse.uploads.push(refusal(503, 'unavailable'));
      r = await again();
      expect(r).toMatchObject({ outcome: 'failed', ...open });
      // The result speaks of the draft's own files, never of the removed one.
      expect(r.attachments?.map((a) => a.key)).toEqual(['b']);
      net.failedUploads = 2;
      r = await again();
      expect(r).toMatchObject({ outcome: 'failed', ...open });
      r = await again();
      expect(r).toMatchObject({ outcome: 'saved', revision: 5 });
      expect(r.unresolved).toBeUndefined();
      expect(r.lost).toBeUndefined();
      expect(calls.filter((c) => c.op === 'update').map((c) => c.base)).toEqual([1, 3]);
    });

    it('another editor\'s save is still a conflict after the lost file was removed (P12.36)', async () => {
      const { api, calls } = lostUploadApi({ commit: false, otherEditorOnce: true, failedUploads: 1 });
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      const second = await autosaveProviderDraft(api, { ...draft(), attachments: [] }, first.revision, { online: true, newKey: keys, unresolved: true, lost: first.lost });
      expect(second).toEqual({ outcome: 'conflict', revision: 2 });
      expect(calls.filter((c) => c.op === 'update').map((c) => c.base)).toEqual([1]);
    });

    it('a lost upload that never ran is not made once its file was removed (P12.36)', async () => {
      const { api, calls } = lostUploadApi({ commit: false, failedReads: 1, failedUploads: 1 });
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first).toMatchObject({ outcome: 'failed', revision: 2, unresolved: true });
      const second = await autosaveProviderDraft(api, { ...draft(), attachments: [] }, first.revision, { online: true, newKey: keys, unresolved: true, lost: first.lost });
      expect(second).toEqual({ outcome: 'saved', revision: 3, attachments: [] });
      expect(ops(calls).slice(4)).toEqual([{ op: 'get' }, { op: 'update', base: 2 }]);
    });

    describe('beside files the provider draft already holds (P12 review r1)', () => {
      const original = { key: 'o', name: 'o.pdf', type: 'application/pdf', size: 5, original: '2' };
      const have = (key: string, id: string, revision: number) => ({ ...file(key), part: { id, revision } });
      // A provider draft that keeps its parts by name, in order: an upload is the last part, a save names what it keeps.
      function provider(start: { revision: number; parts: string[] }) {
        const state = { ...start, uploads: 0, lose: 0, refuse: false };
        let mark = '';
        const answer = () => ({
          draft_id: D1, account_id: 'acc-1', revision: state.revision, held: false,
          attachments: state.parts.map((filename, i) => ({ part_id: String(i + 2), filename, content_type: 'text/plain', size: 2 })),
        }) as never;
        const api: AutosaveApi = {
          createDraft: async () => {
            throw new Error('not used');
          },
          getDraft: async () => ({ draft_id: D1, account_id: 'acc-1', revision: state.revision, held: false }),
          updateDraft: async (arg) => {
            if (arg.body.base_revision !== state.revision) throw conflictError();
            const refs = arg.body.attachments ?? [];
            state.parts = refs.map((r) => (r.source === 'original' ? 'o.pdf' : state.parts[Number(r.part_id) - 2] ?? '?'));
            state.revision += 1;
            return answer();
          },
          addDraftAttachment: async (arg) => {
            state.uploads += 1;
            if (state.refuse && arg.idempotencyKey !== mark) throw refusal(503, 'unavailable');
            if (arg.baseRevision === state.revision) {
              state.parts = [...state.parts, arg.attachmentName];
              state.revision += 1;
              mark = arg.idempotencyKey;
            } else if (arg.idempotencyKey !== mark) throw conflictError();
            if (state.lose > 0 && arg.attachmentName === 'x.txt') {
              state.lose -= 1;
              throw new TypeError('network');
            }
            return answer();
          },
        };
        return { api, state };
      }
      type Files = NonNullable<DraftInput['attachments']>;
      /** Saves `before` with x's upload and its retry unanswered, then `after(…)` while every new upload is refused. */
      async function lostThen(start: { revision: number; parts: string[] }, before: Files, after: (l: Files) => Files) {
        const { api, state } = provider(start);
        state.lose = 2;
        const first = await autosaveProviderDraft(api, { ...draft(), attachments: before }, start.revision, { online: true, newKey: keys });
        expect(first).toMatchObject({ outcome: 'failed', unresolved: true, lost: { key: 'x' } });
        state.refuse = true;
        const uploads = state.uploads;
        const second = await autosaveProviderDraft(api, { ...draft(), attachments: after(first.attachments ?? []) }, first.revision, {
          online: true, newKey: keys, unresolved: true, lost: first.lost,
        });
        // Only the lost upload is replayed; nothing the provider draft holds is streamed in again.
        expect(state.uploads - uploads).toBe(1);
        expect(second).toMatchObject({ outcome: 'saved', revision: state.revision });
        return { parts: state.parts, second };
      }

      it('a kept original part stays beside the recovered file', async () => {
        const { parts, second } = await lostThen({ revision: 1, parts: ['o.pdf'] }, [original, file('x')], (l) => l);
        expect(parts).toEqual(['o.pdf', 'x.txt']);
        expect(second.attachments?.map((a) => a.part)).toEqual([undefined, { id: '3', revision: 4 }]);
      });

      it('an original part removed before the resume is dropped, the recovered file is kept', async () => {
        const { parts } = await lostThen({ revision: 1, parts: ['o.pdf'] }, [original, file('x')], (l) => l.filter((a) => a.key !== 'o'));
        expect(parts).toEqual(['x.txt']);
      });

      it('an uploaded file removed before the resume is dropped, the others are kept', async () => {
        const { parts } = await lostThen(
          { revision: 1, parts: ['b.txt', 'c.txt'] }, [have('b', '2', 1), have('c', '3', 1), file('x')], (l) => l.filter((a) => a.key !== 'b'),
        );
        expect(parts).toEqual(['c.txt', 'x.txt']);
      });

      it('files uploaded in another order than the list are still told apart', async () => {
        // a is streamed in after b, so the provider draft holds b, a, x while the list says a, b, x.
        const { parts } = await lostThen({ revision: 1, parts: ['b.txt'] }, [file('a'), have('b', '2', 1), file('x')], (l) => l.filter((a) => a.key !== 'b'));
        expect(parts).toEqual(['a.txt', 'x.txt']);
      });
    });

    it('a draft held by a send when the answer is lost reports held', async () => {
      const { api } = lostUploadApi({ commit: true, held: true });
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first.outcome).toBe('held');
    });
  });
});

describe('an update whose answer is lost (P21.15)', () => {
  type Files = NonNullable<DraftInput['attachments']>;
  const own = (key: string, id: string, revision: number): Files[number] => ({ key, name: `${key}.txt`, type: 'text/plain', size: 2, data: 'aGk=', part: { id, revision } });
  /** A backend that knows by its key which update made the current revision, and loses answers. */
  function backend(parts: string[] = []) {
    const state = { revision: 1, held: false, body: 'eski', parts, mark: '', updates: 0, uploads: 0 };
    /** What happens to the next updates: `commit` = made, answer lost; `never` = it does not arrive; else the answer. */
    const updates: ('commit' | 'never' | ApiError)[] = [];
    const net = { reads: 0 };
    const answer = (named = true) => ({
      draft_id: D1, account_id: 'acc-1', revision: state.revision, held: state.held,
      ...(named ? { attachments: state.parts.map((filename, i) => ({ part_id: String(i + 2), filename, content_type: 'text/plain', size: 2 })) } : {}),
    }) as never;
    const api: AutosaveApi = {
      createDraft: async () => { throw conflictError(); },
      getDraft: async (a) => {
        if (net.reads > 0) {
          net.reads -= 1;
          throw new TypeError('network');
        }
        return answer(!state.held && a.saveKey !== undefined && a.saveKey === state.mark);
      },
      updateDraft: async (a) => {
        state.updates += 1;
        const fate = updates.shift();
        if (fate === 'never') throw new TypeError('network');
        if (a.body.base_revision !== state.revision || state.held) throw conflictError();
        state.parts = (a.body.attachments ?? []).map((r) => state.parts[Number(r.part_id) - 2] ?? '?');
        state.body = a.body.content.body_text;
        state.revision += 1;
        state.mark = a.idempotencyKey;
        if (fate === 'commit') throw new TypeError('network');
        if (fate) throw fate;
        return answer();
      },
      addDraftAttachment: async (a) => {
        state.uploads += 1;
        if (a.baseRevision !== state.revision) throw conflictError();
        state.parts = [...state.parts, a.attachmentName];
        state.revision += 1;
        state.mark = '';
        return answer();
      },
    };
    const elsewhere = () => {
      state.revision += 1;
      state.mark = 'another device';
      state.body = 'başka';
    };
    return { api, state, updates, net, elsewhere };
  }
  const go = { online: true, newKey: keys };

  it('goes on at once from the revision it made', async () => {
    const b = backend();
    b.updates.push('commit');
    expect(await autosaveProviderDraft(b.api, draft('yeni'), 1, go)).toEqual({ outcome: 'saved', revision: 2 });
    expect(b.state).toMatchObject({ updates: 1, body: 'yeni' });
  });

  it.each(['unexpected_response', 'internal'] as const)('an answer that is not the backend\'s word on it (%s) is settled the same way', async (code) => {
    const b = backend();
    b.updates.push(new ApiError({ status: 502, code, message: '', retryable: false } as never));
    expect(await autosaveProviderDraft(b.api, draft('yeni'), 1, go)).toEqual({ outcome: 'saved', revision: 2 });
  });

  it('is settled by the next save when the connection stays down, also with a newer text', async () => {
    const b = backend();
    b.updates.push('commit');
    b.net.reads = 1;
    const first = await autosaveProviderDraft(b.api, draft('yeni'), 1, go);
    expect(first).toMatchObject({ outcome: 'failed', revision: 1, lostSaves: [{}] });
    // Offline, and a read that fails again: nothing is written and nothing is forgotten.
    expect(await autosaveProviderDraft(b.api, draft('en yeni'), 1, { online: false, lostSaves: first.lostSaves })).toEqual({ ...first, outcome: 'offline' });
    b.net.reads = 1;
    expect(await autosaveProviderDraft(b.api, draft('en yeni'), 1, { ...go, lostSaves: first.lostSaves })).toEqual(first);
    expect(b.state.updates).toBe(1);
    expect(await autosaveProviderDraft(b.api, draft('en yeni'), 1, { ...go, lostSaves: first.lostSaves })).toEqual({ outcome: 'saved', revision: 3 });
    expect(b.state.body).toBe('en yeni');
  });

  it('one that arrives late, after the read that did not see it, is still known as its own', async () => {
    const b = backend();
    b.updates.push('never');
    const first = await autosaveProviderDraft(b.api, draft('yeni'), 1, go);
    expect(first).toMatchObject({ outcome: 'failed', revision: 1, lostSaves: [{}] });
    // A second one is lost too, then the first arrives.
    b.updates.push('never');
    const second = await autosaveProviderDraft(b.api, draft('yeni 2'), 1, { ...go, lostSaves: first.lostSaves });
    expect(second.lostSaves).toHaveLength(2);
    b.state.revision = 2;
    b.state.mark = first.lostSaves?.[0]?.key ?? '';
    expect(await autosaveProviderDraft(b.api, draft('yeni 3'), 1, { ...go, lostSaves: second.lostSaves })).toEqual({ outcome: 'saved', revision: 3 });
  });

  it("another editor's save is a conflict, never written over: at once and at the next save", async () => {
    const b = backend();
    b.updates.push('never');
    b.net.reads = 1;
    const first = await autosaveProviderDraft(b.api, draft('yeni'), 1, go);
    b.elsewhere();
    expect(await autosaveProviderDraft(b.api, draft('yeni'), 1, { ...go, lostSaves: first.lostSaves })).toEqual({ outcome: 'conflict', revision: 1 });
    expect(b.state).toMatchObject({ body: 'başka', updates: 1 });
    const c = backend();
    c.updates.push('never');
    c.elsewhere();
    expect(await autosaveProviderDraft(c.api, draft('yeni'), 1, go)).toEqual({ outcome: 'conflict', revision: 1 });
    expect(c.state.body).toBe('başka');
  });

  it('a later save of another editor over the lost one is a conflict too', async () => {
    const b = backend();
    b.updates.push('commit');
    b.net.reads = 1;
    const first = await autosaveProviderDraft(b.api, draft('yeni'), 1, go);
    b.elsewhere();
    expect(await autosaveProviderDraft(b.api, draft('yeni'), 1, { ...go, lostSaves: first.lostSaves })).toEqual({ outcome: 'conflict', revision: 1 });
    expect(b.state.body).toBe('başka');
  });

  it('a send that holds the draft keeps the question open until it is over', async () => {
    const b = backend();
    b.updates.push('commit');
    b.net.reads = 1;
    const first = await autosaveProviderDraft(b.api, draft('yeni'), 1, go);
    b.state.held = true;
    const held = await autosaveProviderDraft(b.api, draft('yeni'), 1, { ...go, lostSaves: first.lostSaves });
    expect(held).toEqual({ ...first, outcome: 'held' });
    b.state.held = false;
    expect(await autosaveProviderDraft(b.api, draft('yeni'), 1, { ...go, lostSaves: held.lostSaves })).toEqual({ outcome: 'saved', revision: 3 });
  });

  it('a refusal by the backend is no lost answer', async () => {
    const b = backend();
    b.updates.push('never');
    b.api.updateDraft = async () => { throw new ApiError({ status: 503, code: 'provider_unavailable', message: '', retryable: true } as never); };
    expect(await autosaveProviderDraft(b.api, draft('yeni'), 1, go)).toEqual({ outcome: 'failed', revision: 1 });
  });

  it('files stay where the lost copy holds them: a removed one goes, none is uploaded again', async () => {
    const b = backend(['a.txt', 'b.txt', 'c.txt']);
    b.updates.push('commit');
    b.net.reads = 1;
    // The lost update dropped a, so b and c moved to other parts.
    const first = await autosaveProviderDraft(b.api, { ...draft('yeni'), attachments: [own('b', '3', 1), own('c', '4', 1)] }, 1, go);
    expect(first.lostSaves).toMatchObject([{ kept: ['b', 'c'] }]);
    const second = await autosaveProviderDraft(b.api, { ...draft('en yeni'), attachments: [own('c', '4', 1)] }, 1, { ...go, lostSaves: first.lostSaves });
    expect(second).toMatchObject({ outcome: 'saved', revision: 3, attachments: [{ key: 'c', part: { id: '2', revision: 3 } }] });
    expect(b.state).toMatchObject({ parts: ['c.txt'], uploads: 0 });
  });

  it('a new file goes up after an update settled at once', async () => {
    const b = backend(['a.txt']);
    b.updates.push('commit');
    const { part: _part, ...fresh } = own('b', '9', 9);
    void _part;
    const r = await autosaveProviderDraft(b.api, { ...draft('yeni'), attachments: [own('a', '2', 1), fresh] }, 1, go);
    expect(r).toMatchObject({ outcome: 'saved', revision: 3 });
    expect(b.state).toMatchObject({ parts: ['a.txt', 'b.txt'], uploads: 1 });
  });

  it('the update after a create whose answer was lost is remembered from revision 1', async () => {
    const b = backend();
    b.updates.push('commit');
    let reads = 0;
    const read = b.api.getDraft;
    b.api.getDraft = async (a) => {
      reads += 1;
      if (reads === 2) throw new TypeError('network');
      return read(a);
    };
    const first = await autosaveProviderDraft(b.api, draft('yeni'), null, go);
    expect(first).toMatchObject({ outcome: 'failed', revision: 1, lostSaves: [{}] });
    expect(await autosaveProviderDraft(b.api, draft('yeni'), 1, { ...go, lostSaves: first.lostSaves })).toEqual({ outcome: 'saved', revision: 3 });
  });
});
