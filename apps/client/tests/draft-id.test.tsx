// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P16.04 finding: the shipped composer named its drafts with random (version 4) UUIDs, and the backend refuses every
// `POST /v1/drafts` with "draft_id must be an ID" — its IDs are time-ordered UUIDv7 (RFC 9562; docs/architecture/
// data-model.md "IDs are UUID/ULID — ToWhom uses time-ordered UUIDv7", backend/crates/domain/src/id.rs), and the draft
// ID the client chooses becomes the backend's DraftId. So nothing composed in the app ever reached the provider (the
// fresh self-host e2e stayed "Queued to send"). Expected:
//   * newDraftId() is a canonical lower-case UUIDv7: version nibble 7, variant 10xx, the first 48 bits the Unix time in
//     milliseconds of the given clock; random bits from the given source; IDs of later times sort later as strings;
//   * the Composer's default ID source is newDraftId: a draft saved without an injected ID is stored under a UUIDv7.
// P16.25 (P16 review P16-R0-5): a draft saved before that change still holds its version 4 ID, so `POST /v1/drafts`
// keeps refusing it and it never syncs or sends. Expected: when the store is opened (load; the dispatcher only reads
// drafts from an opened store), every local draft under a UUID that is not a UUIDv7 is re-keyed to a new UUIDv7 —
// its content, account, status and queued send key kept, its old row gone (exactly one row, never a copy), a claim
// of the earlier session released — and a draft that already has a UUIDv7 keeps it. The re-keyed draft is then
// dispatched under its new ID and leaves the device.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { isDraftId, newDraftId } from '../src/composer/draftId';
import { Composer } from '../src/features/mail/Composer';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { MailStoreCaller } from '../src/store/mailbox';
import { dispatchPendingSends, type DraftApi } from '../src/sync/drafts';
import { account, memDb, wrapDb } from './store-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** An in-memory database that takes jsdom's byte arrays (its Uint8Array is not the one sqlite-wasm checks for). */
async function jsdomDb(keepOnClose = false) {
  const real = await memDb();
  const fix = (bind: unknown) => (Array.isArray(bind)
    ? bind.map((v) => (ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : v)) : bind);
  return wrapDb(real, {
    exec: ((sql: string, opts?: { bind?: unknown }) => (opts ? real.exec(sql, { ...opts, bind: fix(opts.bind) } as never) : real.exec(sql))) as never,
    ...(keepOnClose ? { close: () => undefined } : {}),
  });
}

const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('draft IDs are UUIDv7', () => {
  it('encodes the clock in the first 48 bits, version 7, variant 10', () => {
    const t = Date.UTC(2026, 11, 18, 9, 30, 0, 123);
    const id = newDraftId(() => t, (b) => b.fill(0xff));
    expect(id).toMatch(V7);
    expect(parseInt(id.slice(0, 8) + id.slice(9, 13), 16)).toBe(t);
    // every random bit set: only the version and variant bits differ from all-ones
    expect(id).toBe(`${t.toString(16).padStart(12, '0').replace(/^(.{8})/, '$1-')}-7fff-bfff-ffffffffffff`);
    const zero = newDraftId(() => 0, (b) => b.fill(0));
    expect(zero).toBe('00000000-0000-7000-8000-000000000000');
  });

  it('is random per call and sorts by time', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newDraftId()));
    expect(ids.size).toBe(1000);
    for (const id of ids) expect(id).toMatch(V7);
    const early = newDraftId(() => 1_000);
    const late = newDraftId(() => 2_000);
    expect(early < late).toBe(true);
  });

  it('a draft the Composer saves without an injected ID is stored under a UUIDv7', async () => {
    const db = await jsdomDb();
    const store = await LocalStore.open({ db, profile: { instanceId: 'https://mail.example.org', organizationId: 'org-1' }, keyStore: new MemoryKeyStore() });
    await store.upsertAccount(account('acc-1'));
    const caller = { call: (m: string, ...a: unknown[]) => (store as unknown as Record<string, (...x: unknown[]) => Promise<unknown>>)[m]?.(...a) } as unknown as MailStoreCaller;

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<I18nProvider locale="tr"><Composer store={caller} accountId="acc-1" own={['ayse@acme.com.tr']} signature="" /></I18nProvider>));
    const body = host.querySelector<HTMLTextAreaElement>('#composer-body');
    expect(body).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(body, 'Görüşmek üzere');
      body?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('.composer-actions button[type="button"]')?.click());
    let drafts = await store.listDrafts('acc-1');
    for (let i = 0; i < 200 && drafts.length === 0; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
      drafts = await store.listDrafts('acc-1');
    }
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.draftId).toMatch(V7);
    await act(async () => root.unmount());
    host.remove();
  });
});

describe('local drafts saved under a version 4 UUID are re-keyed to a UUIDv7 (P16.25)', () => {
  const V4 = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  const V4_QUEUED = 'b1a7c0de-1234-4abc-8def-0123456789ab';
  const KEPT = '01900000-0000-7000-8000-0000000de0aa';
  const profile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };

  it('tells a UUIDv7 from anything else', () => {
    expect(isDraftId(KEPT)).toBe(true);
    expect(isDraftId(newDraftId())).toBe(true);
    expect(isDraftId(V4)).toBe(false);
    expect(isDraftId(KEPT.toUpperCase())).toBe(false);
    expect(isDraftId('01900000-0000-7000-c000-0000000de0aa')).toBe(false); // wrong variant
    expect(isDraftId('')).toBe(false);
  });

  async function reopened() {
    const db = await jsdomDb(true);
    const keyStore = new MemoryKeyStore();
    const first = await LocalStore.open({ db, profile, keyStore });
    await first.upsertAccount(account('acc-1'));
    await first.saveDraft({ draftId: V4, accountId: 'acc-1', to: ['ayşe@örnek.tr'], cc: [], subject: 'Teklif: çğıöşü', body: 'Eski taslak' }, '2026-12-01T09:00:00.000Z');
    await first.saveDraft({ draftId: V4_QUEUED, accountId: 'acc-1', to: ['bora@client.example'], cc: ['can@client.example'], subject: 'Gönderilecek', body: 'Kuyrukta' }, '2026-12-01T09:01:00.000Z');
    const queued = await first.queueSend(V4_QUEUED, '2026-12-01T09:02:00.000Z');
    expect(await first.claimSend(V4_QUEUED, queued.sendKey as string, '2026-12-01T09:02:01.000Z')).not.toBeNull();
    await first.saveDraft({ draftId: KEPT, accountId: 'acc-1', to: [], cc: [], subject: 'Yeni', body: 'v7' }, '2026-12-01T09:03:00.000Z');
    await first.close();
    return { store: await LocalStore.open({ db, profile, keyStore }), sendKey: queued.sendKey as string, db };
  }

  it('re-keys on open, keeping content, status and send key; a UUIDv7 draft keeps its ID', async () => {
    const { store, sendKey, db } = await reopened();
    const drafts = await store.listDrafts('acc-1');
    expect(drafts).toHaveLength(3);
    expect(Number(db.selectValue('SELECT count(*) FROM local_drafts'))).toBe(3);
    for (const d of drafts) expect(d.draftId).toMatch(V7);
    expect(await store.getDraft(V4)).toBeNull();
    expect(await store.getDraft(V4_QUEUED)).toBeNull();
    expect(await store.getDraft(KEPT)).toMatchObject({ subject: 'Yeni', body: 'v7' });
    const old = drafts.find((d) => d.subject === 'Teklif: çğıöşü');
    expect(old).toMatchObject({ accountId: 'acc-1', to: ['ayşe@örnek.tr'], body: 'Eski taslak', status: 'draft', sendKey: null });
    expect(old?.draftId).not.toBe(V4);
    expect(await store.getDraft(old?.draftId as string)).toMatchObject({ body: 'Eski taslak' });
    const q = drafts.find((d) => d.subject === 'Gönderilecek');
    expect(q).toMatchObject({ status: 'pending_send', sendKey, cc: ['can@client.example'], claimedAt: null });
    // the re-keyed draft is editable and saved under its new ID
    expect(await store.saveDraft({ ...(old as NonNullable<typeof old>), body: 'Düzenlendi' })).toMatchObject({ draftId: old?.draftId, body: 'Düzenlendi' });
    expect(await store.listDrafts('acc-1')).toHaveLength(3);
    await store.close();
  });

  it('the re-keyed queued send is dispatched under its UUIDv7 and leaves the device', async () => {
    const { store, sendKey } = await reopened();
    const created: string[] = [];
    const api = {
      createDraft: async (r: { body: { draft_id: string } }) => {
        if (!V7.test(r.body.draft_id)) throw Object.assign(new Error('draft_id must be an ID'), { status: 400 });
        created.push(r.body.draft_id);
        return { draft_id: r.body.draft_id, revision: 1 };
      },
      getDraft: async () => ({ revision: 1 }),
      sendDraft: async () => ({ operation_id: 'op-1', state: 'queued' }),
    } as unknown as DraftApi;
    const out = await dispatchPendingSends(store, api);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ outcome: 'sent' });
    expect(out[0]?.draftId).toMatch(V7);
    expect(created).toEqual([out[0]?.draftId]);
    expect(sendKey).toBeTruthy();
    expect((await store.listDrafts('acc-1')).filter((d) => d.status === 'draft').map((d) => d.subject).sort()).toEqual(['Teklif: çğıöşü', 'Yeni']);
    await store.close();
  });
});
