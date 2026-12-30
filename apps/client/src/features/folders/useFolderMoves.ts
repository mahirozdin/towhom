// SPDX-License-Identifier: AGPL-3.0-only
// A move by hand on the mail screen (P26.06): what the Move menu offers of the user's folders, the move itself, and the one panel after it.
// The move is held in the queue while its panel stands (P26.05) and is sent as "only this message" when the panel ends: after its time,
// by its button, with the next move, or when the mail screen goes. Its Undo is that of every mail action (`useMailNotices`).
import { startTransition, useCallback, useEffect, useRef, useState } from 'react';
import type { MailSpot } from '../../store/folderMembers';
import { PRIMARY } from '../../store/folderOperations';
import type { StoredMessage } from '../../store/localStore';
import type { MailStoreCaller } from '../../store/mailbox';
import type { MailboxFolder } from '../../store/mailboxes';
import type { UserFolderView } from '../../store/userFolders';
import type { UserFolderSource } from '../../sync/userFolders';
import type { FolderMove, MailNotices } from '../shell/useMailNotices';
import { type FolderTarget, changesPlace, folderTargets, movable, placeOf } from './folderMoves';

export interface FolderMovesOptions {
  /** Null = the server takes no moves: nothing is offered. */
  source: UserFolderSource | null;
  store: MailStoreCaller;
  notices: Pick<MailNotices, 'moveBegan' | 'forget' | 'folderTold'>;
  own: readonly UserFolderView[] | null;
  /** The provider's folders. */
  folders: readonly MailboxFolder[];
  /** The list on screen, when it is Primary or one of the user's folders. */
  listed: string | null;
  /** The messages whose Move menu is open, else null: where they are is read then. */
  asking: readonly StoredMessage[] | null;
  /** Another value: something moved meanwhile. */
  version: string;
}

/** What the panel says of the last move. */
export interface MoveDone {
  readonly turn: number;
  readonly request: FolderMove;
  readonly messages: readonly StoredMessage[];
  /** The name of the folder; null = Primary. */
  readonly name: string | null;
  /** It left Primary, because the folder is not pinned. */
  readonly outOfPrimary: boolean;
  /** Names of other folders that had it. */
  readonly also: readonly string[];
}

export interface FolderMoves {
  /** Primary and the folders for these messages; empty = none is offered. */
  offer(messages: readonly StoredMessage[]): readonly FolderTarget[];
  /** The messages of these that move there; empty = the target is off or has them all. */
  taken(messages: readonly StoredMessage[], target: string): readonly StoredMessage[];
  /** Keeps the move on this device; `kept` runs when the store has it, or refused it. */
  begin(target: string, messages: readonly StoredMessage[], kept: () => void): void;
  /** The panel, while it stands. */
  done: MoveDone | null;
  /** The panel ends: only these messages. */
  end(): void;
}

interface Job {
  readonly turn: number;
  request: FolderMove | null;
  /** The entry of the queue, once it is there. */
  id: string | null;
  over: 'ended' | 'undone' | null;
}

const NOWHERE: ReadonlyMap<string, MailSpot> = new Map();
const nothing = () => undefined;

export function useFolderMoves(o: FolderMovesOptions): FolderMoves {
  const { source, store, notices, own, folders, listed } = o;
  const [known, setKnown] = useState<{ key: string; spots: ReadonlyMap<string, MailSpot> }>({ key: '', spots: NOWHERE });
  const [done, setDone] = useState<MoveDone | null>(null);
  const turns = useRef(0);
  const job = useRef<Job | null>(null);

  const askedIds = source === null || o.asking === null ? null : JSON.stringify(o.asking.map((m) => m.messageId));
  const { version } = o;
  useEffect(() => {
    if (askedIds === null) return undefined;
    let live = true;
    store.call('mailSpots', JSON.parse(askedIds) as string[]).then((all) => {
      if (live) setKnown({ key: askedIds, spots: new Map(Object.entries(all)) });
    }, nothing);
    return () => {
      live = false;
    };
  }, [store, askedIds, version]);

  const facts = (messages: readonly StoredMessage[]) => {
    const from = askedIds !== null && known.key === askedIds ? known.spots : NOWHERE;
    return { folders, spots: new Map(messages.flatMap((m) => {
      const at = placeOf(m, from, listed);
      return at ? [[m.messageId, at] as const] : [];
    })) };
  };

  const over = useCallback((why: 'ended' | 'undone', only?: Job) => {
    const now = job.current;
    if (!now || now.over !== null || (only && only !== now)) return;
    now.over = why;
    setDone(null);
    if (why === 'ended' && now.id !== null) void source?.answer(now.id).catch(nothing); // nothing to answer: another operation let it go
  }, [source]);
  const end = useCallback(() => over('ended'), [over]);
  // the mail screen goes away, or another one hides it
  useEffect(() => end, [end]);

  const { moveBegan, forget, folderTold } = notices;
  useEffect(() => source?.onResult((r) => {
    if (r.type !== 'refused' || job.current === null || r.id !== job.current.id) return;
    job.current.over ??= 'undone';
    setDone(null);
    if (job.current.request) forget(job.current.request); // it is back already, and told by `useFolderRefusals`
  }), [source, forget]);

  const gone = done !== null && done.request.target !== PRIMARY && own !== null && !own.some((f) => f.folderId === done.request.target);
  useEffect(() => {
    if (gone) end();
  }, [gone, end]);

  const begin = (target: string, messages: readonly StoredMessage[], kept: () => void) => {
    if (source === null) return;
    end();
    const folder = own?.find((f) => f.folderId === target);
    const mine: Job = { turn: ++turns.current, request: null, id: null, over: null };
    job.current = mine;
    const ids = [...new Set(messages.map((m) => m.messageId))];
    const made = (async () => {
      const before = await store.call('mailSpots', ids);
      const moved = messages.filter((m) => {
        const at = before[m.messageId];
        return at !== undefined && changesPlace(at, target);
      });
      if (moved.length === 0) return null;
      const r = await source.hold([{ place: { messages: moved.map((m) => m.messageId), to: target } }]);
      if (r.refused !== undefined) {
        folderTold({ phase: 'returned', target: folder?.name ?? null, back: moved.length, code: r.refused });
        return null;
      }
      mine.id = r.id;
      return { undo: r.undo, moved, before };
    })().catch(() => null);
    const request: FolderMove = {
      target, messageIds: ids,
      async takeBack() {
        over('undone', mine);
        const move = await made;
        if (!move?.undo) return null;
        const now = await store.call('mailSpots', move.moved.map((m) => m.messageId));
        const { refused } = await source.change(move.undo);
        if (refused !== undefined) return null;
        const there = Object.values(now).filter((at) => (target === PRIMARY ? at.primary : at.folders.includes(target))).length;
        return { back: there, stayed: Object.keys(now).length - there };
      },
    };
    mine.request = request;
    moveBegan(request);
    void made.then((move) => {
      kept();
      if (move === null) {
        mine.over ??= 'undone';
        forget(request);
      } else if (mine.over === 'ended' && mine.id !== null) void source.answer(mine.id).catch(nothing);
      else if (mine.over === null) {
        const { moved, before } = move;
        const had = new Set(moved.flatMap((m) => before[m.messageId]?.folders ?? []));
        startTransition(() => setDone({
          turn: mine.turn, request, messages: moved, name: target === PRIMARY ? null : folder?.name ?? '',
          outOfPrimary: folder?.pinPosition === null && moved.some((m) => before[m.messageId]?.primary),
          also: (own ?? []).filter((f) => had.has(f.folderId) && f.folderId !== target && f.folderId !== listed).map((f) => f.name),
        }));
      }
    });
  };

  const offered = source === null ? null : own;
  return {
    offer: (messages) => (offered === null ? [] : folderTargets(messages, offered, facts(messages))),
    taken: (messages, target) => {
      const r = offered === null ? null : movable(messages, target, facts(messages));
      return r?.state === 'on' ? r.messages : [];
    },
    begin, done: gone ? null : done, end,
  };
}
