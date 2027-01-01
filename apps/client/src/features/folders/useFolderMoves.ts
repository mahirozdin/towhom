// SPDX-License-Identifier: AGPL-3.0-only
// A move by hand on the mail screen (P26.06): what the Move menu offers of the user's folders, the move itself, and the one panel after it.
// The move is held in the queue while its panel stands (P26.05) and is sent as "only this message" when the panel ends: after its time,
// by its button, with the next move, or when the mail screen goes. Its Undo is that of every mail action (`useMailNotices`).
// P26.07: the panel asks about the next ones. A lasting answer completes the same operation, so one Undo takes back the move, both filters and
// the pin; the panel then says what came of it. When something else let the move go before the answer, the answer is an operation of its own,
// and the Undo takes back both. P26.21: a page that is hidden or closed lets the move go at once. A message that was moved before its headers
// were there is asked about when they are.
import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { canonicalAddress, sameSender } from '../../store/folderFilter';
import type { MailSpot } from '../../store/folderMembers';
import { PRIMARY } from '../../store/folderOperations';
import type { StoredMessage } from '../../store/localStore';
import type { MailStoreCaller } from '../../store/mailbox';
import type { MailboxFolder } from '../../store/mailboxes';
import type { SenderMail } from '../../store/senderMail';
import type { FolderOp, UserFolderView } from '../../store/userFolders';
import type { UserFolderSource } from '../../sync/userFolders';
import type { FolderMove, MailNotices } from '../shell/useMailNotices';
import { type FolderTarget, changesPlace, folderTargets, movable, placeOf } from './folderMoves';
import { type Answer, type Choices, type MoveScene, changesOf, chosenOf, choicesOf, messagesOf, questionsOf, sumOf, takenOut } from './moveChoices';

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
  /** Messages that only an alias of the user can give a place to go: without it no menu would open for them (P26.18). */
  stuck?: readonly StoredMessage[] | undefined;
  /** Another value: something moved meanwhile. */
  version: string;
  /** The server takes lasting answers: filters can be changed by an operation. */
  lasting: boolean;
  /** The user's own addresses by mailbox, and the aliases of one; mail from them is no reason for a filter. */
  addresses?: ReadonlyMap<string, string> | undefined;
  aliases?: ((accountId: string) => Promise<readonly string[]>) | undefined;
}

/** What came of a lasting answer. */
export interface MoveResult {
  /** As it was before. */
  readonly scene: MoveScene;
  readonly choices: Choices;
  readonly answer: Answer;
  /** Messages the answer names, the moved ones of these senders too; `partial`: at least so many. */
  readonly messages: number;
  readonly partial: boolean;
  /** Earlier ones that Primary shows too while the folder is not pinned. */
  readonly inPrimary: number;
  /** The folder was to be pinned, and no place was free. */
  readonly pinLate: boolean;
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
  /** The folder it came from, as far as it is one. */
  readonly source: string | null;
  /** When it was moved. */
  readonly at: string;
  /** After a lasting answer. */
  readonly result: MoveResult | null;
}

/** The question of the panel; null = none is asked. */
export interface MoveAsk {
  readonly scene: MoveScene;
  readonly choices: Choices;
}

export interface FolderMoves {
  /** Primary and the folders for these messages; empty = none is offered. */
  offer(messages: readonly StoredMessage[]): readonly FolderTarget[];
  /** The messages of these that move there; empty = the target is off or has them all. `spots`: where they are, when no menu asked. */
  taken(messages: readonly StoredMessage[], target: string, spots?: ReadonlyMap<string, MailSpot>): readonly StoredMessage[];
  /** There is a folder to move to. */
  offered: boolean;
  /** The addresses of the user, canonical: of every mailbox, and the aliases as far as they were read. */
  ownAddresses: ReadonlySet<string>;
  /** Keeps the move on this device; `kept` runs when the store has it, or refused it. */
  begin(target: string, messages: readonly StoredMessage[], kept: () => void): void;
  /** The panel, while it stands. */
  done: MoveDone | null;
  ask: MoveAsk | null;
  /** The lasting answer. */
  decide(answer: Answer): void;
  /** The panel ends: only these messages. */
  end(): void;
}

interface Job {
  readonly turn: number;
  request: FolderMove | null;
  /** The entry of the queue, once it is there. */
  id: string | null;
  over: 'ended' | 'undone' | null;
  /** The page was hidden: the move is not held any more, and its panel stands (P26.21). */
  sent: boolean;
  /** Reads the lists again. */
  kept(): void;
  /** Its lasting answer, once one was given: what the Undo has to take back, too, and what it says of it. Null: the server or the store refused it. */
  decided: Promise<Decided | null> | null;
}
interface Decided {
  /** The answer went out alone: the move was sent before. */
  readonly undo: FolderOp | null;
  readonly answer: Answer;
  readonly scene: MoveScene;
  readonly choices: Choices;
  readonly mail: readonly SenderMail[];
}

const NOWHERE: ReadonlyMap<string, MailSpot> = new Map();
const nothing = () => undefined;
const waitsForHeaders = (m: StoredMessage) => m.envelope === null && !m.envelopeMissing;
const isIn = (at: MailSpot, target: string) => (target === PRIMARY ? at.primary : at.folders.includes(target));

export function useFolderMoves(o: FolderMovesOptions): FolderMoves {
  const { source, store, notices, own, folders, listed } = o;
  const [known, setKnown] = useState<{ key: string; spots: ReadonlyMap<string, MailSpot> }>({ key: '', spots: NOWHERE });
  const [done, setDone] = useState<MoveDone | null>(null);
  const [aliases, setAliases] = useState<ReadonlyMap<string, readonly string[]>>(new Map());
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

  const facts = (messages: readonly StoredMessage[], spots?: ReadonlyMap<string, MailSpot>) => {
    const from = spots ?? (askedIds !== null && known.key === askedIds ? known.spots : NOWHERE);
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
    if (why === 'ended' && now.id !== null && now.decided === null) void source?.answer(now.id).catch(nothing); // nothing to answer: another operation let it go
  }, [source]);
  const end = useCallback(() => over('ended'), [over]);
  // the mail screen goes away, or another one hides it
  useEffect(() => end, [end]);

  // P26.21: a page that is hidden may never come back. An answer given later is an operation of its own.
  useEffect(() => {
    if (source === null) return undefined;
    const send = () => {
      const now = job.current;
      if (!now || now.over !== null || now.decided !== null || now.sent) return;
      now.sent = true;
      if (now.id !== null) void source.answer(now.id).catch(nothing); // else `begin` sends it
    };
    const hidden = () => {
      if (document.visibilityState === 'hidden') send();
    };
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', send);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('pagehide', send);
    };
  }, [source]);

  const { moveBegan, forget, folderTold } = notices;
  useEffect(() => source?.onResult((r) => {
    if (job.current === null || r.id !== job.current.id) return;
    if (r.type === 'done') {
      if (r.notPinned.length > 0) setDone((d) => (d?.result ? { ...d, result: { ...d.result, pinLate: true } } : d));
      return;
    }
    job.current.over ??= 'undone';
    setDone(null);
    if (job.current.request) forget(job.current.request); // it is back already, and told by `useFolderRefusals`
  }), [source, forget]);

  const gone = done !== null && done.request.target !== PRIMARY && own !== null && !own.some((f) => f.folderId === done.request.target);
  useEffect(() => {
    if (gone) end();
  }, [gone, end]);

  // Moved before its headers were there: nobody knows yet whom to ask about. The panel takes them over as they come, and asks once it has all.
  const waiting = done === null ? '[]' : JSON.stringify(done.messages.filter(waitsForHeaders).map((m) => m.messageId));
  const turn = done?.turn;
  useEffect(() => {
    const ids = JSON.parse(waiting) as string[];
    if (ids.length === 0) return undefined;
    let live = true;
    void (async () => {
      const come = new Map<string, StoredMessage>();
      for (const id of ids) {
        const m = await store.call('getMessage', id);
        if (!live) return;
        if (!m || waitsForHeaders(m)) break; // the next change of the mail asks again
        come.set(id, m);
      }
      if (come.size > 0) setDone((d) => (d !== null && d.turn === turn ? { ...d, messages: d.messages.map((m) => come.get(m.messageId) ?? m) } : d));
    })().catch(nothing);
    return () => {
      live = false;
    };
  }, [store, waiting, turn, version]);

  const { addresses } = o;
  const ownAddresses = useMemo(() => new Set([...(addresses?.values() ?? []), ...[...aliases.values()].flat()].flatMap((a) => canonicalAddress(a) ?? [])), [addresses, aliases]);
  const { lasting } = o;
  const ask = useMemo<MoveAsk | null>(() => {
    if (!lasting || done === null || done.result !== null || own === null || done.messages.some(waitsForHeaders)) return null;
    const scene: MoveScene = { messages: done.messages, target: done.request.target, source: done.source, folders: own, own: ownAddresses, at: done.at };
    const choices = choicesOf(scene);
    return choices === null ? null : { scene, choices };
  }, [lasting, done, own, ownAddresses]);
  const { aliases: aliasesOf } = o;
  const readAliases = useCallback((accountIds: Iterable<string>) => {
    for (const accountId of new Set(accountIds)) {
      if (!aliases.has(accountId)) aliasesOf?.(accountId).then((all) => setAliases((was) => new Map(was).set(accountId, all)), nothing);
    }
  }, [aliases, aliasesOf]);
  // P26.18: what came from an alias can go to Sent
  const askedAccounts = JSON.stringify([...new Set([...(o.asking ?? []), ...(o.stuck ?? [])].map((m) => m.accountId))].sort());
  useEffect(() => readAliases(JSON.parse(askedAccounts) as string[]), [askedAccounts, readAliases]);

  const decide = (answer: Answer) => {
    const now = job.current;
    if (source === null || ask === null || done === null || now?.id == null || now.over !== null || now.decided !== null) return;
    const { scene, choices } = ask;
    const { id } = now;
    const chosen = chosenOf(choices, answer);
    if (chosen.length === 0) return;
    const moved = done.messages.map((m) => m.messageId);
    now.decided = (async (): Promise<Decided | null> => {
      const { senders: mail, partial, inPrimary } = await store.call('senderMail', {
        target: scene.target, source: scene.source, questions: questionsOf(scene, chosen, answer), moved, takenOut: takenOut(scene, chosen, answer),
      });
      const changes = changesOf(scene, choices, answer, (s) => mail[chosen.findIndex((x) => sameSender(x, s))]?.release ?? []);
      let r = await source.answer(id, [{ place: { messages: moved, to: scene.target } }, ...changes]);
      const alone = r.refused === 'not_held'; // the move is on its way already
      if (alone) r = await source.change({ kind: 'operation', changes });
      if (r.refused !== undefined) {
        if (now.over !== null) return null;
        folderTold({ phase: 'returned', target: done.name, back: alone ? 0 : moved.length, code: r.refused });
        if (alone) over('ended', now); // the move itself stays, and so does its Undo
        return null;
      }
      now.id = r.id;
      const { notPinned } = r;
      if (now.over === null) setDone((d) => (d?.turn !== now.turn ? d : {
        ...d, result: { scene, choices, answer, partial, inPrimary, pinLate: notPinned.length > 0, messages: answer.earlier ? sumOf(mail).messages : moved.length },
      }));
      return { undo: alone ? r.undo ?? null : null, answer, scene, choices, mail };
    })().catch(async () => {
      // this device failed, not the server: the move is not held back for it, and keeps its Undo
      if (now.over === 'undone') return null; // the Undo takes it back
      folderTold({ phase: 'failed', wish: 'change', name: done.name, code: 'only_moved' });
      over('ended', now);
      await source.answer(id).catch(nothing);
      return null;
    }).then((d) => {
      if (d === null && now.over === null) {
        now.over = 'undone';
        setDone(null);
        if (now.request) forget(now.request);
      }
      now.kept();
      return d;
    });
  };
  /** How many of the messages of a lasting answer went somewhere else since. */
  const wentOn = async (d: Decided, moved: readonly string[], target: string) => {
    const chosen = chosenOf(d.choices, d.answer);
    const named = new Set(messagesOf(d.scene, chosen));
    const others = moved.filter((m) => !d.answer.earlier || !named.has(m));
    const [now, spots] = await Promise.all([
      d.answer.earlier ? store.call('senderMail', { target, source: d.scene.source, questions: questionsOf(d.scene, chosen, d.answer), moved }) : null, store.call('mailSpots', others),
    ]);
    const left = Object.values(spots).filter((at) => !isIn(at, target)).length;
    const stayed = left + Math.max(0, now === null ? 0 : sumOf(now.senders).placed - sumOf(d.mail).placed);
    const all = Object.keys(spots).length + (d.answer.earlier ? sumOf(d.mail).messages : 0);
    return { back: Math.max(0, all - stayed), stayed, filter: stayed > 0 };
  };

  const begin = (target: string, messages: readonly StoredMessage[], kept: () => void) => {
    if (source === null) return;
    end();
    const folder = own?.find((f) => f.folderId === target);
    const mine: Job = { turn: ++turns.current, request: null, id: null, over: null, sent: false, kept, decided: null };
    job.current = mine;
    const at = new Date().toISOString();
    if (lasting) readAliases(folders.map((f) => f.accountId));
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
        const moved = move.moved.map((m) => m.messageId);
        const decided = await mine.decided;
        const told = decided && await wentOn(decided, moved, target).catch(() => null);
        const now = await store.call('mailSpots', moved);
        if (decided?.undo) await source.change(decided.undo);
        const { refused } = await source.change(move.undo);
        if (refused !== undefined) return null;
        const there = Object.values(now).filter((spot) => isIn(spot, target)).length;
        return told ?? { back: there, stayed: Object.keys(now).length - there };
      },
      tellsPin: () => mine.decided !== null && mine.over === null,
    };
    mine.request = request;
    moveBegan(request);
    void made.then((move) => {
      kept();
      if (move === null) {
        mine.over ??= 'undone';
        forget(request);
        return;
      }
      if ((mine.over === 'ended' || (mine.sent && mine.over === null)) && mine.id !== null) void source.answer(mine.id).catch(nothing);
      if (mine.over === null) {
        const { moved, before } = move;
        const had = new Set(moved.flatMap((m) => before[m.messageId]?.folders ?? []));
        const [lay, ...more] = had;
        startTransition(() => setDone({
          turn: mine.turn, request, messages: moved, name: target === PRIMARY ? null : folder?.name ?? '',
          outOfPrimary: folder?.pinPosition === null && moved.some((m) => before[m.messageId]?.primary),
          // out of a list that is no folder, only a move to Primary says what it was taken from
          source: listed !== null && listed !== PRIMARY ? listed : target === PRIMARY && more.length === 0 ? lay ?? null : null, at, result: null,
          also: (own ?? []).filter((f) => had.has(f.folderId) && f.folderId !== target && f.folderId !== listed).map((f) => f.name),
        }));
      }
    });
  };

  const offered = source === null ? null : own;
  return {
    offer: (messages) => (offered === null ? [] : folderTargets(messages, offered, facts(messages))),
    offered: offered !== null && offered.length > 0,
    taken: (messages, target, spots) => {
      const r = offered === null ? null : movable(messages, target, facts(messages, spots));
      return r?.state === 'on' ? r.messages : [];
    },
    ownAddresses, begin, done: gone ? null : done, ask: gone ? null : ask, decide, end,
  };
}
