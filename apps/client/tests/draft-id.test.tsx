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
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { newDraftId } from '../src/composer/draftId';
import { Composer } from '../src/features/mail/Composer';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { MailStoreCaller } from '../src/store/mailbox';
import { account, memDb, wrapDb } from './store-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
    const real = await memDb();
    const fix = (bind: unknown) => (Array.isArray(bind)
      ? bind.map((v) => (ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : v)) : bind);
    const db = wrapDb(real, {
      exec: ((sql: string, opts?: { bind?: unknown }) => (opts ? real.exec(sql, { ...opts, bind: fix(opts.bind) } as never) : real.exec(sql))) as never,
    });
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
