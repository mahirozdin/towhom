// SPDX-License-Identifier: AGPL-3.0-only
// An operation of a folder's history in words (P25.09), as seen from that folder: what was added to its filter, what was taken out,
// what was moved here. The server sends the changes as the contract writes them (contracts/folder-schema); what this version does
// not know in them is said so, and never guessed. Values are untrusted text.
import type { Translate } from '../../i18n/I18nProvider';
import type { FolderHistoryItem } from '../../generated/api';
import type { Change, Entry } from '../../store/folderOperations';

/** Values one operation names before it counts the rest. */
const NAMED = 4;

/** `{"version":1,"changes":[…]}` (`changes_to_json`, backend/crates/domain/src/folder/payload.rs). */
function changesOf(item: FolderHistoryItem): Partial<Record<string, unknown>>[] {
  try {
    const all = (JSON.parse(item.changes) as { changes?: unknown } | null)?.changes;
    return Array.isArray(all) ? all.filter((c): c is Record<string, unknown> => typeof c === 'object' && c !== null) : [];
  } catch {
    return [];
  }
}

/** It says something else than where messages lie: undoing it changes a filter. */
export const changesFilter = (item: FolderHistoryItem): boolean =>
  !['move', 'pin'].includes(item.kind) || changesOf(item).some((c) => 'add' in c || 'close' in c);

function editText(t: Translate, removed: readonly Entry[], added: readonly Entry[]): string[] {
  const value = (e: Entry) => ('sender' in e ? e.sender : null);
  const gone = removed.flatMap((e) => value(e) ?? []);
  const come = added.flatMap((e) => value(e) ?? []);
  const kept = (s: { value: string }) => come.find((o) => o.value === s.value);
  const was = (s: { value: string }) => gone.some((o) => o.value === s.value);
  const lines = [
    ...come.filter((s) => !was(s)).map((s) => t('folders.changes.added', { value: s.value })),
    // "only new mail": the entry stays with an end, which is how it was taken out
    ...gone.filter((s) => kept(s) === undefined || (kept(s)?.before !== undefined && s.before === undefined)).map((s) => t('folders.changes.removed', { value: s.value })),
    ...added.flatMap((e) => ('except_sender' in e ? [t('folders.changes.excepted', { value: e.except_sender.value })] : [])),
  ];
  const other = [...removed, ...added].some((e) => 'card' in e || 'except_row' in e) || lines.length === 0;
  return other ? [...lines, t('folders.changes.condition')] : lines;
}

/** One line for each thing it did to this folder. */
export function changeLines(t: Translate, item: FolderHistoryItem, folder: string): string[] {
  const lines = (changesOf(item) as unknown as Change[]).flatMap((c): string[] => {
    if ('place' in c) return c.place.to === folder ? [t('folders.changes.moved', { count: item.message_count })] : [];
    if ('create' in c) return c.create.folder === folder ? [t('folders.changes.created')] : [];
    if ('delete' in c) return c.delete.folder === folder ? [t('folders.changes.deleted')] : [];
    if ('add' in c) return c.add.folder === folder ? [t('folders.changes.added', { value: c.add.sender.value })] : [];
    if ('close' in c) return c.close.folder === folder ? [t('folders.changes.removed', { value: c.close.sender.value })] : [];
    if ('edit' in c) return c.edit.folder === folder ? editText(t, c.edit.removed, c.edit.added) : [];
    if ('pause' in c) return c.pause.folder === folder ? [t('folders.changes.paused')] : [];
    if ('resume' in c) return c.resume.folder === folder ? [t('folders.changes.resumed')] : [];
    return 'pin' in c && c.pin.folder === folder ? [t('folders.changes.pinned')] : [];
  });
  if (lines.length === 0) return [t('folders.changes.unknown')];
  return lines.length > NAMED + 1 ? [...lines.slice(0, NAMED), t('folders.sentence.more', { count: lines.length - NAMED })] : lines;
}
