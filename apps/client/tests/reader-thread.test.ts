// SPDX-License-Identifier: AGPL-3.0-only
// P11.03 acceptance — UX-03 thread view, store side: `listThread` returns the messages of one thread in one account,
// oldest first. Threads never span accounts (.claude/rules/mime-reader.md, ADR-0006), so another account's message
// with the same thread ID never appears; a very long thread is bounded to its newest MAX_THREAD messages.
// (Node environment: the SQLite WASM build does not bind jsdom's typed arrays.)
import { describe, expect, it } from 'vitest';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore, MAX_THREAD } from '../src/store/localStore';
import type { LocalProfile } from '../src/store/profile';
import { account, folder, memDb, message } from './store-support';

const T0 = Date.parse('2026-12-01T08:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();

describe('store: listThread', () => {
  const P: LocalProfile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };

  it('returns one account\'s thread oldest first, never another account\'s messages with the same thread ID', async () => {
    const store = await LocalStore.open({ db: await memDb(), profile: P, keyStore: new MemoryKeyStore() });
    await store.upsertAccount(account('acc-1'));
    await store.upsertAccount(account('acc-2'));
    await store.upsertFolders('acc-1', [folder('f1', 'INBOX', 'inbox')]);
    await store.upsertFolders('acc-2', [folder('f2', 'INBOX', 'inbox')]);
    await store.upsertMessages('acc-1', [
      message('m3', at(30), ['f1'], { thread_id: 't-1' }), message('m1', at(0), ['f1'], { thread_id: 't-1' }),
      message('m2', at(10), ['f1'], { thread_id: 't-1' }), message('o1', at(5), ['f1'], { thread_id: 't-other' }),
    ]);
    await store.upsertMessages('acc-2', [message('x1', at(20), ['f2'], { thread_id: 't-1' })]);
    expect((await store.listThread('acc-1', 't-1')).map((m) => m.messageId)).toEqual(['m1', 'm2', 'm3']);
    expect((await store.listThread('acc-2', 't-1')).map((m) => m.messageId)).toEqual(['x1']);
    expect(await store.listThread('acc-1', 't-none')).toEqual([]);
  });

  it('shows a Gmail message with four labels once (P20.11)', async () => {
    const store = await LocalStore.open({ db: await memDb(), profile: P, keyStore: new MemoryKeyStore() });
    await store.upsertAccount(account('acc-1'));
    await store.upsertFolders('acc-1', [
      folder('in', 'INBOX', 'inbox'), folder('all', 'All Mail', 'all'), folder('imp', 'Important', 'important'), folder('l', 'İş'),
    ]);
    await store.upsertMessages('acc-1', [
      message('g1', at(0), ['in', 'all', 'imp', 'l'], { thread_id: 't-1' }), message('g2', at(5), ['all'], { thread_id: 't-1' }),
    ]);
    expect((await store.listThread('acc-1', 't-1')).map((m) => m.messageId)).toEqual(['g1', 'g2']);
  });

  it(`keeps the newest ${MAX_THREAD} messages of a very long thread, oldest first`, async () => {
    const store = await LocalStore.open({ db: await memDb(), profile: P, keyStore: new MemoryKeyStore() });
    await store.upsertAccount(account('acc-1'));
    await store.upsertFolders('acc-1', [folder('f1', 'INBOX', 'inbox')]);
    const n = MAX_THREAD + 5;
    await store.upsertMessages('acc-1', Array.from({ length: n }, (_, i) => message(`m${String(i).padStart(4, '0')}`, at(i), ['f1'], { thread_id: 't-long' })));
    const rows = await store.listThread('acc-1', 't-long');
    expect(rows).toHaveLength(MAX_THREAD);
    expect(rows[0]?.messageId).toBe('m0005');
    expect(rows[rows.length - 1]?.messageId).toBe(`m${String(n - 1).padStart(4, '0')}`);
  });
});
