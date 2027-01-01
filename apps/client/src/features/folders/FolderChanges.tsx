// SPDX-License-Identifier: AGPL-3.0-only
// "Changes" of a folder (P25.09): what was done to it here and on other devices, the newest first, each with its Undo, as far back as
// the server keeps it. The list lives on the server only, so it needs a connection. An undone one stays, marked. What an undo did
// stands under the title, announced once. The creation is taken back by deleting the folder, which asks first and has its own Undo.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Dialog } from '../../design/controls/Dialog';
import { Notice } from '../../design/controls/Notice';
import { useLocale, useT } from '../../i18n/I18nProvider';
import type { FolderHistoryItem } from '../../generated/api';
import { UnansweredError } from '../../store/mailbox';
import type { UserFolderView } from '../../store/userFolders';
import type { FolderHistory } from '../../sync/userFolders';
import { changeLines } from './changeText';
import { counted } from './counts';

export interface FolderChangesProps {
  folder: UserFolderView;
  history: FolderHistory;
  /** How long the server keeps them; null: not known. */
  days: number | null;
  /** What the last undo did, or why it did not happen. */
  said: { readonly text: string; readonly failed: boolean } | null;
  /** Whether it is undone now. */
  onUndo(item: FolderHistoryItem): Promise<boolean>;
  onClose(): void;
}

type Trouble = 'offline' | 'failed';
interface Pages {
  readonly items: readonly FolderHistoryItem[];
  readonly next: string | undefined;
  /** Why the newest ones could not be read. */
  readonly problem: Trouble | null;
  /** Why the page after the last row could not; it ends when that page comes (P25.14), the other one does not. */
  readonly olderProblem: Trouble | null;
  readonly read: boolean;
}

const troubleOf = (e: unknown): Trouble => (e instanceof UnansweredError ? 'offline' : 'failed');

export function FolderChanges({ folder, history, days, said, onUndo, onClose }: FolderChangesProps) {
  const t = useT();
  const locale = useLocale();
  const { folderId, revision } = folder;
  const [{ items, next, problem, olderProblem, read }, setPages] = useState<Pages>({ items: [], next: undefined, problem: null, olderProblem: null, read: false });
  const [busy, setBusy] = useState<string | null>(null);
  const turns = useRef(0);
  const list = useRef<HTMLUListElement>(null);
  const met = useRef(new Set<string>()); // every operation a page brought
  const load = useCallback(async () => {
    const turn = ++turns.current;
    const found: FolderHistoryItem[] = [];
    let after: string | undefined;
    try {
      // more can be new than a page holds: on to the first one known, so that the list has no gap (P25.13)
      do {
        const page = await history(folderId, after);
        if (turn !== turns.current) return;
        found.push(...page.operations);
        after = page.next_cursor;
      } while (after !== undefined && met.current.size > 0 && !found.some((o) => met.current.has(o.operation_id)));
    } catch (e) {
      if (turn === turns.current) setPages((p) => ({ ...p, problem: troubleOf(e) }));
      return;
    }
    const known = new Set(found.map((o) => o.operation_id));
    for (const id of known) met.current.add(id);
    setPages((p) => {
      const others = after === undefined ? [] : p.items.filter((o) => !known.has(o.operation_id));
      return { items: [...found, ...others], next: others.length > 0 ? p.next : after, problem: null, olderProblem: null, read: true };
    });
  }, [history, folderId]);
  /** The page after the last row. It does not end a reading of the newest ones; an answer whose place has gone does not count. */
  const older = async (cursor: string) => {
    try {
      const page = await history(folderId, cursor);
      for (const o of page.operations) met.current.add(o.operation_id);
      setPages((p) => (p.next === cursor ? { ...p, items: [...p.items, ...page.operations], next: page.next_cursor, olderProblem: null } : p));
    } catch (e) {
      setPages((p) => (p.next === cursor ? { ...p, olderProblem: troubleOf(e) } : p));
    }
  };
  // another device changed the folder, or this one did: the first page is read again
  useEffect(() => {
    if (revision > 0) void load();
  }, [load, revision]);
  const unsent = revision === 0; // only this device has the folder yet
  const undo = async (item: FolderHistoryItem) => {
    if (busy !== null) return;
    setBusy(item.operation_id);
    const done = await onUndo(item).catch(() => false);
    setBusy(null);
    if (!done) return;
    setPages((p) => ({ ...p, items: p.items.map((o) => (o === item || o.operation_id === item.operation_id ? { ...o, undone_at: o.undone_at ?? new Date().toISOString() } : o)) }));
    const row = [...(list.current?.children ?? [])].find((li) => li instanceof HTMLElement && li.dataset['operation'] === item.operation_id);
    if (row instanceof HTMLElement) row.focus(); // its button goes
  };
  const when = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
  const trouble = unsent ? 'offline' : problem ?? olderProblem;
  /** Asks for the page that did not come: the newest ones, or the one after the last row. */
  const again = () => void (problem === null && next !== undefined ? older(next) : load());
  return (
    <Dialog wide title={t('folders.changes.title', { folder: folder.name })} className="folder-changes" described={false} onClose={onClose}
      actions={<button type="button" className="btn btn-secondary" data-autofocus="" data-action="changes-close" onClick={onClose}>{t('folders.close')}</button>}>
      <p className={said ? 'change-said' : 'visually-hidden'} role={said?.failed ? 'alert' : 'status'} data-failed={said?.failed ?? false}>{said?.text}</p>
      {trouble ? (
        <Notice tone={trouble === 'offline' ? 'neutral' : 'danger'} {...(unsent ? {} : { action: <button type="button" className="btn btn-link" data-action="changes-again" onClick={again}>{t('folders.wrong.again')}</button> })}>
          {t(`folders.changes.${trouble}`)}
        </Notice>
      ) : !read ? <p className="muted">{t('folders.changes.loading')}</p> : items.length === 0 ? <p data-changes="none">{t('folders.changes.none', { days: days ?? 90 })}</p> : null}
      {items.length > 0 && !unsent ? (
        <ul ref={list} className="change-list" aria-label={t('folders.changes')}>
          {items.map((item) => {
            const lines = changeLines(t, item, folderId);
            const moved = item.kind === 'move';
            return (
              <li key={item.operation_id} className="change-row" tabIndex={-1} data-operation={item.operation_id} data-undone={item.undone_at !== undefined}>
                <div className="change-what">{lines.map((line, i) => <p key={i} dir="auto">{line}</p>)}</div>
                <p className="change-when">
                  <time dateTime={item.applied_at}>{when.format(new Date(item.applied_at))}</time>
                  {!moved && item.message_count > 0 ? ` · ${counted(t, 'folders.suggest.count', item.message_count, false)}` : null}
                </p>
                {item.undone_at !== undefined ? <span className="badge">{t('mail.actions.undone')}</span> : trouble ? null : (
                  <button type="button" className="btn btn-quiet" data-action="undo-change" aria-label={t('folders.changes.undo', { change: lines.join(', ') })} aria-busy={busy === item.operation_id} onClick={() => void undo(item)}>{t('mail.actions.undo')}</button>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {!trouble && next !== undefined ? <button type="button" className="btn btn-secondary" data-action="changes-older" onClick={() => void older(next)}>{t('folders.changes.older')}</button>
        : !trouble && read && items.length > 0 ? <p className="muted change-end">{t('folders.changes.old')}</p> : null}
    </Dialog>
  );
}
