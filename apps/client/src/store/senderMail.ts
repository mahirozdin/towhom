// SPDX-License-Identifier: AGPL-3.0-only
// The mail of a sender for the question after a move (P26.07, docs/product/folders.md "Moving a message"): how much of it the target would
// hold, what the user put elsewhere by hand, the last three, and what lies in the source by hand. One read inside a call of LocalStore: it
// finds the sender through the index of the correspondents, so the envelopes of all other mail stay sealed. Nothing is written.
import { type FolderDefinition, type Sender, covers, mailFacts, readFilter, senderOf } from './folderFilter';
import { shownWhere } from './folderMembers';
import { PLACE_COUNTS } from './importance';
import { asBytes, type SqlDb } from './sql';

export interface SenderQuestion {
  readonly sender: Sender;
  /** The filter of the target with this sender in it, as JSON; null = the target is Primary, and what counts is the mail in the source. */
  readonly definition: string | null;
}
export interface SenderMailAsk {
  /** The ID of a folder, or `primary`. */
  readonly target: string;
  readonly source: string | null;
  readonly questions: readonly SenderQuestion[];
  /** The messages that were moved: in no example. */
  readonly moved: readonly string[];
}
export interface SenderMail {
  /** What the target holds of it then, the moved ones too; to Primary: what leaves the source, and what was moved. */
  readonly messages: number;
  /** Put into another folder by hand: they stay there. */
  readonly elsewhere: number;
  /** The same with those the user put into Primary. */
  readonly placed: number;
  /** The newest first, at most three. */
  readonly latest: readonly { readonly messageId: string; readonly subject: string; readonly receivedAt: string }[];
  /** They lie in the source by hand, the newest first: of all senders together, and with the moved ones, what a server takes in one operation. One of two senders is in the list of the first only. */
  readonly release: readonly string[];
}
export interface SenderMailAnswer {
  /** In the order of the questions. */
  readonly senders: readonly SenderMail[];
  /** Headers are still on their way: every number is "at least". */
  readonly partial: boolean;
}

export const EXAMPLES = 3;
/** Messages of one operation, at most (`MAX_OPERATION_MESSAGES` of the server). */
const MAX_RELEASED = 1000;

/** `[correspondent, message row, message_id, account_id, received_at, size, has_attachments, by hand, where, in the source]`, the newest first. */
export function mailOfSenders(db: SqlDb, correspondents: readonly number[], source: string | null, screenerSince: string | null): unknown[][] {
  const shown = shownWhere(screenerSince, undefined);
  return db.selectArrays(`SELECT mc.correspondent, m.id, m.message_id, m.account_id, m.received_at, m.size, m.has_attachments, p.placed, p.folder_id,
      EXISTS (SELECT 1 FROM folder_matches f WHERE f.message = m.id AND f.folder_id = ?)
    FROM message_correspondents mc JOIN messages m ON m.id = mc.message LEFT JOIN message_overlay o ON o.message = m.id
      LEFT JOIN folder_placements p ON p.message = m.id AND ${PLACE_COUNTS}
    WHERE mc.role = 'from' AND mc.correspondent IN (SELECT value FROM json_each(?)) AND ${shown.sql}
    ORDER BY m.received_at DESC, m.message_id DESC`, [source, JSON.stringify(correspondents), ...shown.bind]);
}

/** Everybody who wrote something: `[row, key, sealed address]`. */
export const writers = (db: SqlDb): { id: number; key: string; info: Uint8Array }[] =>
  db.selectArrays(`SELECT id, addr_key, info FROM correspondents c WHERE EXISTS (SELECT 1 FROM message_correspondents mc WHERE mc.correspondent = c.id AND mc.role = 'from')`)
    .map(([id, key, info]) => ({ id: Number(id), key: String(key), info: asBytes(info) ?? new Uint8Array() }));

/** The address as a filter compares it; null = no filter can name it. */
export function writerOf(address: string): Writer | null {
  const from = mailFacts({ accountId: '', receivedAt: '', from: address }).from ?? [];
  const sender = senderOf('address', from[0] ?? '');
  return sender && { sender, from };
}
/** `from`: every value of a filter that takes them, as `mailFacts` has it. */
export interface Writer { readonly sender: Sender; readonly from: readonly string[] }

/** A row under "Except" can hold back a message of a listed sender: only then the headers of each are needed. */
export const asksMore = (d: FolderDefinition | null) => d !== null && d.except.rows.length > 0;

export const asksToCc = (d: FolderDefinition | null) => d !== null && d.except.rows.some((r) => r.field === 'to_cc');

export interface SenderRow {
  readonly writer: Sender;
  readonly messageId: string;
  readonly receivedAt: string;
  readonly placed: boolean;
  /** Where the user put it; null = in Primary, when `placed`. */
  readonly folder: string | null;
  readonly inSource: boolean;
  /** Whether the filter of this question lets it in. */
  takes(d: FolderDefinition): boolean;
}

const byHandInSource = (ask: SenderMailAsk, r: SenderRow) => ask.source !== null && r.placed && r.folder === ask.source;

/**
 * What one operation lets go of the source, the newest first, and the question that names it. The limit is that of all its messages, so the
 * senders share what the move leaves of it; the server adds the lengths of the lists, so a message of two senders stands in one list only.
 */
export function releasable(ask: SenderMailAsk, rows: readonly SenderRow[]): ReadonlyMap<string, SenderQuestion> {
  const room = Math.max(0, MAX_RELEASED - new Set(ask.moved).size);
  const releases = new Map<string, SenderQuestion>();
  for (const r of rows) {
    if (releases.size >= room) break;
    if (!byHandInSource(ask, r) || releases.has(r.messageId)) continue;
    const by = ask.questions.find((q) => covers(q.sender, r.writer));
    if (by) releases.set(r.messageId, by);
  }
  return releases;
}

/** Sorts the rows for one question of `ask`; `releases`: those of all questions (`releasable`). */
export function countSender(question: SenderQuestion, ask: SenderMailAsk, rows: readonly SenderRow[], releases: ReadonlyMap<string, SenderQuestion>): Omit<SenderMail, 'latest'> & { latest: string[] } {
  const { sender, definition } = question;
  const d = definition === null ? null : readFilter(definition)?.definition ?? null;
  const moved = new Set(ask.moved);
  const n = { messages: 0, elsewhere: 0, placed: 0 };
  const latest: string[] = [];
  for (const r of rows) {
    if (!covers(sender, r.writer)) continue;
    const here = r.placed && (r.folder ?? 'primary') === ask.target;
    const inSource = byHandInSource(ask, r);
    if (r.placed && !here && !inSource) {
      n.placed++;
      if (r.folder !== null) n.elsewhere++;
      continue;
    }
    // to Primary nothing is added: what counts is what the source gives up
    const counts = definition === null ? (here ? moved.has(r.messageId) : inSource || r.inSource) : here || (d !== null && r.takes(d));
    if (!counts) continue;
    n.messages++;
    if (latest.length < EXAMPLES && !moved.has(r.messageId)) latest.push(r.messageId);
  }
  return { ...n, latest, release: [...releases].filter(([, by]) => by === question).map(([messageId]) => messageId) };
}
