// SPDX-License-Identifier: AGPL-3.0-only
// P25.09: an operation of the history in words, seen from one folder (src/features/folders/changeText.ts; the texts of
// docs/product/folders.md). The text of the server is `{"version":1,"changes":[…]}` (backend/crates/domain/src/folder/payload.rs).
import { describe, expect, it } from 'vitest';
import { changeLines, changesFilter } from '../src/features/folders/changeText';
import type { FolderHistoryItem } from '../src/generated/api';
import type { Change } from '../src/store/folderOperations';
import { translate } from '../src/i18n';
import '../src/i18n/all';

const S = { kind: 'address', value: 'ayse@firma.example' } as const;
const FIRMA = { kind: 'domain', value: 'firma.example' } as const;
const T = '2026-12-29T09:20:00Z';
const item = (kind: FolderHistoryItem['kind'], changes: readonly Change[] | string, message_count = 0): FolderHistoryItem =>
  ({ operation_id: 'op', kind, changes: typeof changes === 'string' ? changes : JSON.stringify({ version: 1, changes }), message_count, applied_at: T });
const lines = (i: FolderHistoryItem, folder = 'B') => changeLines((key, params) => translate('en', key, params), i, folder);
const edit = (removed: unknown[], added: unknown[]) => item('edit', JSON.stringify({ version: 1, changes: [{ edit: { folder: 'B', removed, added } }] }));

describe('what an operation did to this folder', () => {
  it('4a, a permanent move A → B: B got messages and a sender, A lost the sender', () => {
    const move = item('move', [{ place: { messages: [], to: 'B' } }, { add: { folder: 'B', sender: S } }, { close: { folder: 'A', sender: S, release: [] } }], 4);
    expect(lines(move)).toEqual(['4 messages moved here', 'ayse@firma.example added']);
    expect(lines(move, 'A')).toEqual(['ayse@firma.example removed']);
    expect(changesFilter(move)).toBe(true);
    const once = item('move', [{ place: { messages: [], to: 'B' } }], 1);
    expect([lines(once), changesFilter(once)]).toEqual([['1 message moved here'], false]);
  });

  it.each<[string, unknown[], unknown[], string[]]>([
    ['a sender in and one out', [{ sender: S }], [{ sender: FIRMA }], ['firma.example added', 'ayse@firma.example removed']],
    ['taken out only for new mail: it got an end', [{ sender: S }], [{ sender: { ...S, before: T } }], ['ayse@firma.example removed']],
    ['from "only new mail" to always', [{ sender: { ...S, after: T } }], [{ sender: S }], ['Condition changed']],
    ['under Except', [], [{ except_sender: S }], ['ayse@firma.example added to Except']],
    ['out of Except', [{ except_sender: S }], [], ['Condition changed']],
    ['two cards are one line', [{ card: { id: 'c1', rows: [] } }], [{ card: { id: 'c2', rows: [] } }, { sender: S }], ['ayse@firma.example added', 'Condition changed']],
    ['seven senders', [], Array.from({ length: 7 }, (_, i) => ({ sender: { kind: 'address', value: `k${i}@x.example` } })),
      ['k0@x.example added', 'k1@x.example added', 'k2@x.example added', 'k3@x.example added', '3 more']],
  ])('an edit: %s', (_, removed, added, want) => expect(lines(edit(removed, added))).toEqual(want));

  it('the other kinds; what this version does not know is said so', () => {
    expect([
      lines(item('create', '{"version":1,"changes":[{"create":{"folder":"B"}}]}')), lines(item('delete', [{ delete: { folder: 'B', pinned: false } }])),
      lines(item('pause', [{ pause: { folder: 'B', at: T } }])), lines(item('resume', [{ resume: { folder: 'B' } }])), lines(item('pin', [{ pin: { folder: 'B' } }])),
    ].flat()).toEqual(['Folder created', 'Folder deleted', 'Filter paused', 'Filter resumed', 'Folder pinned']);
    for (const strange of ['{"version":1,"changes":[{"mute":{"folder":"B"}}]}', '[{"create":{"folder":"B"}}]', 'no JSON', '{}', 'null', '{"changes":[null, 3]}']) expect(lines(item('edit', strange))).toEqual(["A change this version doesn't know"]);
  });
});
