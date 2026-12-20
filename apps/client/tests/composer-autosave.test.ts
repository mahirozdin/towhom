// SPDX-License-Identifier: AGPL-3.0-only
// P12.01 acceptance: provider draft autosave (UX-04 "drafts auto-saved to the provider where possible", ADR-0006,
// .claude/rules/sync-send.md "never silently overwrite a draft body"). Expected behaviour:
//   * online, the first save creates the provider draft under the local draft ID, later saves update it from the
//     revision last seen; offline nothing is requested;
//   * a reopened draft the backend already holds continues from the backend's revision;
//   * a stale update (changed on another device) stops with `conflict` and is never retried over the other copy;
//     a draft held by a send reports `held`; a network failure keeps the revision for the next try;
//   * nothing is ever sent (no sendDraft).
//   * P12.25: a save the provider accepted whose attachment upload then fails reports `failed` with the revision the
//     provider reached (and where it holds the files placed so far), so the next save is not refused as stale.
//   * P12.30: a conflict on the first attachment upload (another editor saved after this composer's create) stops with
//     `conflict` and never writes this body over the newer copy.
//   * P12.31 (P12 review r1): an attachment upload whose answer is lost keeps the revision before the upload: a
//     committed upload and another editor's save cannot be told apart, so a draft that moved is a conflict on the next
//     save and never written over; a draft a send holds reports held.
//   * P12.32: when the read that settles a lost answer fails too, the result is `unresolved` and the next save reads
//     the draft again before it writes (offline and a failed read keep it unresolved; a held draft reports held).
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

  it('a reopened draft the backend already holds continues from its revision', async () => {
    const { api, calls } = fakeApi({ existing: { revision: 4, held: false } });
    expect(await autosaveProviderDraft(api, draft(), null, { online: true, newKey: keys })).toEqual({ outcome: 'saved', revision: 5 });
    expect(calls.map((c) => c.op)).toEqual(['create', 'get', 'update']);
    expect(calls[2]?.arg).toMatchObject({ body: { base_revision: 4 } });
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
    expect(await autosaveProviderDraft(api, draft(), 2, { online: true, newKey: keys })).toEqual({ outcome: 'failed', revision: 2 });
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

  describe('an attachment upload whose answer is lost (P12.31)', () => {
    const withFile = (): DraftInput => ({ ...draft(), attachments: [{ key: 'a', name: 'a.txt', type: 'text/plain', size: 2, data: 'aGk=' }] });
    function lostUploadApi(o: {
      commit: boolean; otherEditor?: boolean; otherEditorOnce?: boolean; held?: boolean; failedReads?: number;
    }) {
      const calls: { op: string; base?: number }[] = [];
      let backendRevision = 1;
      let held = false;
      let loseNext = true;
      // P12.32: the connection is still down for this many draft reads after the lost answer.
      const net = { failedReads: o.failedReads ?? 0 };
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
          calls.push({ op: 'update', base: b });
          if (b !== backendRevision) throw conflictError();
          backendRevision += 1;
          return { draft_id: D1, account_id: 'acc-1', revision: backendRevision, held: false, attachments: [] };
        },
        addDraftAttachment: async (arg) => {
          calls.push({ op: 'upload', base: arg.baseRevision });
          if (arg.baseRevision !== backendRevision) throw conflictError();
          if (loseNext) {
            loseNext = false;
            if (o.commit) backendRevision += 1;
            if (o.otherEditor) backendRevision += 2;
            // Another editor's single save: the draft is one revision past the upload's base, like a committed upload.
            if (o.otherEditorOnce) backendRevision += 1;
            if (o.held) held = true;
            // The response never arrives (connection dropped after the backend answered, or before it ran).
            throw new TypeError('network');
          }
          backendRevision += 1;
          return { draft_id: D1, account_id: 'acc-1', revision: backendRevision, held: false, attachments: [{ part_id: '2', filename: 'a.txt', content_type: 'text/plain', size: 2 }] } as never;
        },
      };
      return { api, calls, net };
    }

    it('a lost answer whose recovery read also fails stays unresolved and the next save reads again first (P12.32)', async () => {
      const { api, calls, net } = lostUploadApi({ commit: false, failedReads: 1 });
      // Update 1 → 2, the upload's answer is lost and the recovery read fails too: the upload is not forgotten.
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first).toMatchObject({ outcome: 'failed', revision: 2, unresolved: true });
      // Offline meanwhile: nothing is requested and the upload stays unresolved.
      const offline = await autosaveProviderDraft(api, withFile(), 2, { online: false, unresolved: true });
      expect(offline).toEqual({ outcome: 'offline', revision: 2, unresolved: true });
      // Still down for the read: no save is attempted before the upload is resolved.
      net.failedReads = 1;
      const second = await autosaveProviderDraft(api, withFile(), 2, { online: true, newKey: keys, unresolved: true });
      expect(second).toMatchObject({ outcome: 'failed', revision: 2, unresolved: true });
      expect(calls).toEqual([{ op: 'update', base: 1 }, { op: 'upload', base: 2 }, { op: 'get' }, { op: 'get' }]);
      // Reconnected: the read runs before the save; the draft did not move, so the save continues and resolves it.
      const third = await autosaveProviderDraft(api, withFile(), 2, { online: true, newKey: keys, unresolved: true });
      expect(third).toMatchObject({ outcome: 'saved', revision: 4 });
      expect(third.unresolved).toBeUndefined();
      expect(calls.slice(4)).toEqual([{ op: 'get' }, { op: 'update', base: 2 }, { op: 'upload', base: 3 }]);
    });

    it('a draft a send holds is reported held by the retried read, without a save (P12.32)', async () => {
      const { api, calls } = lostUploadApi({ commit: true, held: true, failedReads: 1 });
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first).toMatchObject({ outcome: 'failed', revision: 2, unresolved: true });
      const second = await autosaveProviderDraft(api, withFile(), first.revision, { online: true, newKey: keys, unresolved: true });
      expect(second).toEqual({ outcome: 'held', revision: 2 });
      expect(calls.filter((c) => c.op === 'update').map((c) => c.base)).toEqual([1]);
    });

    it('a lost answer to an upload that committed keeps the revision before it, so the next save reports conflict', async () => {
      const { api, calls } = lostUploadApi({ commit: true });
      // Update 1 → 2, then the upload commits revision 3 but its answer is lost. From here this cannot be told apart
      // from another editor's save, so the revision before the upload is kept.
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first).toMatchObject({ outcome: 'failed', revision: 2 });
      // The next edit is refused as stale and reports conflict (keep both and ask), never writing over revision 3.
      const second = await autosaveProviderDraft(api, withFile(), first.revision, { online: true, newKey: keys });
      expect(second).toMatchObject({ outcome: 'conflict', revision: 2 });
      expect(calls).toEqual([
        { op: 'update', base: 1 }, { op: 'upload', base: 2 }, { op: 'get' },
        { op: 'update', base: 2 }, { op: 'get' },
      ]);
    });

    it('a lost answer to an upload that never ran keeps the revision before it', async () => {
      const { api, calls } = lostUploadApi({ commit: false });
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first).toMatchObject({ outcome: 'failed', revision: 2 });
      const second = await autosaveProviderDraft(api, withFile(), first.revision, { online: true, newKey: keys });
      expect(second).toMatchObject({ outcome: 'saved', revision: 4 });
      expect(calls.filter((c) => c.op === 'update').map((c) => c.base)).toEqual([1, 2]);
    });

    it('a draft that moved further (another editor) keeps the revision before the upload, so the next save reports conflict', async () => {
      const { api, calls } = lostUploadApi({ commit: false, otherEditor: true });
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first).toMatchObject({ outcome: 'failed', revision: 2 });
      const second = await autosaveProviderDraft(api, withFile(), first.revision, { online: true, newKey: keys });
      expect(second).toMatchObject({ outcome: 'conflict', revision: 2 });
      expect(calls.filter((c) => c.op === 'update').map((c) => c.base)).toEqual([1, 2]);
    });

    it('a lost answer while another editor saved one revision keeps the base, so that save is never written over (P12 review r1)', async () => {
      const { api, calls } = lostUploadApi({ commit: false, otherEditorOnce: true });
      // Update 1 → 2; the upload never runs, but another editor saves revision 3 meanwhile.
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first).toMatchObject({ outcome: 'failed', revision: 2 });
      // The next edit saves from 2 and is refused as stale: the other editor's revision 3 is kept.
      const second = await autosaveProviderDraft(api, withFile(), first.revision, { online: true, newKey: keys });
      expect(second).toMatchObject({ outcome: 'conflict', revision: 2 });
      expect(calls.filter((c) => c.op === 'update').map((c) => c.base)).toEqual([1, 2]);
    });

    it('a draft held by a send when the answer is lost reports held', async () => {
      const { api } = lostUploadApi({ commit: true, held: true });
      const first = await autosaveProviderDraft(api, withFile(), 1, { online: true, newKey: keys });
      expect(first.outcome).toBe('held');
    });
  });
});
