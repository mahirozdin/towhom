// SPDX-License-Identifier: AGPL-3.0-only
// LocalStore (ADR-0002, blueprint §6.4/§9.5): the client's encrypted, rebuildable cache of one local profile
// (backend instance + organization). It runs inside the store Worker (worker.ts) on SQLite WASM + OPFS; the
// "public computer" mode and the unit tests run the same class on an in-memory database. Feature code never sees
// SQL: it reaches this class through the query/state layer and the Worker protocol (client.ts).
//
// Rules this class owns:
//   - mail text (envelope, participants, body, attachments, folder names, drafts, action payloads) is sealed per
//     row (crypto.ts); search goes through keyed token hashes in the contentless `fts_messages`;
//   - one database + one key pair per profile; a database bound to another profile is refused;
//   - purge is one transaction, followed by crypto-erase (the key pair is dropped and, unless the profile is being
//     signed out, replaced); a store whose keys are gone or do not match is wiped on open, never half-read;
//   - sign-out deletes the cache by default; "keep locked offline archive" keeps file and keys.
import type { AccountSummary, ChangePage, FolderMeta, MessageFlags, MessageMeta, Snapshot, UserFolder } from '../generated/api';
import { MAX_CACHED_HTML_BYTES, type BodyInput, type CachedBody, type HeaderList, type InlinePart } from './bodyCache';
import { seal, sealJson, TokenHasher, unseal, unsealJson, type LocalKeys } from './crypto';
import { createKeys, type KeyStore } from './keyStore';
import { DATA_TABLES, migrate } from './migrations';
import { profileKey, SERVER_STAMP_SETTING, serverStamp, type LocalProfile } from './profile';
import { queryTokenGroups, phraseMatch } from './searchText';
import {
  FTS_FIELDS, MAX_STALE_KEYS, buildCoverage, checkSearchQuery, fieldMatch, keyRange, searchWhere, windowLow, type LocalSearchResult, type MailboxCoverage,
  type SearchQuery,
} from './search';
import { asBytes, run, transaction, type SqlDb, type SqlValue } from './sql';
import {
  applyChangePageTx, applySnapshotPageTx, applySyncedScreenerTx, markResync, readSyncState, rekeyStaleTx, senderKeysOf,
  setScreenerTx, storeClassificationTx, writeAccount, writeFolder, writeMessage, type ChangePageResult, type SealedFolder, type SnapshotPageResult, type SyncState,
} from './syncApply';
import {
  CANCELLABLE_STATES, ROLLED_BACK_STATES, allMailFolders, cancelActionTx, claimNextTx, compensationFor, dismissActionTx, enqueueActionTx, foldersAreLabels, maybeApplied,
  listActionsTx, readAction, reconcileTx, recoverInFlightTx, retryActionTx, settleActionTx, requestOf, validateNewAction, wakeActionsTx, dropConfirmedTx,
  type ActionOutcome, type LocalAction, type NewAction, type UndoOutcome, type UndoRequest,
} from './outboxApply';
import type { MailActionRequest } from '../generated/api';
import { isDraftId, newDraftId } from '../composer/draftId';
import {
  checkDraft, checkSendable, claimLive, DELETE_UNDO_MS, DraftError, holdRunning, holdUnstarted, MAX_SEND_HOLD_MS, sameContent, type DraftAttachment, type DraftInput, type DraftProvider,
  type DraftSaveNote, type LocalDraft, NO_SEND, placedAt, saveNote, type SendAnswer, sendOutcome, type SendOutcome, withSaveNote,
} from './drafts';
import {
  ACTIVE_ACCOUNT, type Arrivals, FOLDERS_OFF_SETTING, ARRIVALS_NEAR, IN_USER_FOLDER, archiveCandidates, checkClassification, importanceOf, inboxWhere, type ClassificationInput, type Importance, type ImportanceDecision, type InboxCounts, type InboxQuery,
  type MailboxAccount, type BoxCounts, type SmartCategory, HAS_REASON, IN_CATEGORY, IS_POSSIBLY_MISSED, IS_REVIEW, POSSIBLY_MISSED_DAYS,
  SMART_CATEGORIES, daysAgo,
} from './importance';
import { type FolderRef, IN_FOLDER, type MailboxFolder, identitySetting, nameAskedSetting, sortFolders } from './mailboxes';
import {
  SCREENER_DENIED, SCREENER_OFF, SCREENER_SETTING, SCREENER_WAITING, ScreenerError, isScreenerChoice, screenerSetting,
  screenerWaitingBind,
  type ScreenerChoice, type ScreenerSetting,
} from './screener';
import {
  CORRESPONDENT_ROLES, MAX_RECIPIENT_BOOK, attachmentKind, checkAttachments, explorerLimit, normalizeAddress, type AttachmentEntry, type AttachmentKind,
  type AttachmentList, type AttachmentMeta, type AttachmentQuery, type ContactList, type ContactQuery, type CorrespondentRole,
  type KnownRecipient,
} from './attachments';
import { parseMailbox } from '../reader/sender';
import { covers, evaluate, mailFacts } from './folderFilter';
import {
  type FolderFilter, type FolderScanProgress, type HiddenMail, type InUserFolders, type MailPlace, type MailSpot, type PreviewChunk, type PreviewRow, type ScanChunk, type UserFolderQuery, PREVIEW_ROWS, asksForAttachments, filterChangedTx, folderFilter,
  PLACED, foldersOfMail, foldersOfMessage, foldersOfMessages, foldersOfPage, hasFilter, mailArrives, messagesInFolder, nextScanStep, previewOf, previewStep, scanProgress, unreadByFolder, userFolderPage, writeMatchesTx, writeScanStepTx,
} from './folderMembers';
import { type SenderMailAnswer, type SenderMailAsk, type SenderRow, type Writer, asksMore, alsoInPrimary, asksToCc, countSender, mailOfSenders, releasable, writerOf, writers } from './senderMail';
import {
  type EnqueuedFolderOp, type FolderOp, type FolderOpOutcome, type FolderOpState, type Folders, type QueuedFolderOp, type SealedOp, type UndoneMessages, type UserFolderView,
  type FolderPatch,
  answered, applyFolderOp, clearServerFolderTx, distinct, foldersOf, mergedFilter, movedBack, numbered, projectPlacementsTx, queued, readFilter, seen, serverPlaces, serverPlacesOf, targetOf, undoneMessages,
  pinPlaceOf, placesPin, withoutRefused,
  writeServerPlacementsTx,
} from './userFolders';
import { type FolderLog, NO_LOG, confirmed, forgotten, leaving, pinnedByHand, undoneIn } from './folderLog';
import {
  FALLBACK_SCOPE, SYNC_PROBLEMS, isOfflineScope, scopeCutoff, scopeFromDays, scopeToDays, type MailboxScope, type OfflineScope,
  type ScopeChange, type SyncHealthRecord, type SyncProblem, type SyncResult,
} from './offlineScope';

export interface MessageEnvelope {
  sender: string;
  subject: string;
  snippet: string;
  /** The message has attachments (P11.07 "has attachment" filter); omitted = not known yet. */
  hasAttachments?: boolean;
  /**
   * Attachment metadata (P11.08 explorer; no bytes). When given, `hasAttachments` follows it (true when a part is not
   * inline) unless set explicitly.
   */
  attachments?: AttachmentMeta[];
}

/**
 * What an envelope being stored holds (P20.08, ADR-0032): `headers` (snippet and attachments are asked for next),
 * `complete`, or `preview_unavailable` (the backend has no preview: header-only for good).
 */
export type EnvelopeState = 'headers' | 'complete' | 'preview_unavailable';
/** The step a message waits for: any envelope at all, or the preview of one that has its headers. */
export type EnvelopeStep = 'headers' | 'preview';
/** `messages.envelope_state` (0 = no envelope yet). */
const ENVELOPE_STATES: Readonly<Record<EnvelopeState, number>> = { headers: 1, complete: 2, preview_unavailable: 3 };
/** No envelope, and the backend has none (P22.32): the next runtime asks once more, but nobody waits for it. */
const ENVELOPE_MISSING = -1;

/** One envelope as `putEnvelopes` takes it. */
export interface EnvelopeInput {
  messageId: string;
  envelope: MessageEnvelope;
  participants?: Participant[];
  /** Default: `complete`. */
  state?: EnvelopeState;
}
/** Envelopes written in one transaction, at most. */
const ENVELOPES_AT_ONCE = 50;

/** One message a correspondent appears in (P11.08 history), with the roles they had in it. */
export interface ContactHistoryItem {
  message: StoredMessage;
  roles: CorrespondentRole[];
}

export interface Participant {
  role: 'from' | 'to' | 'cc' | 'bcc' | 'reply_to';
  address: string;
}

export interface StoredMessage {
  messageId: string;
  accountId: string;
  threadId: string;
  receivedAt: string;
  flags: MessageFlags;
  size: number;
  revision: number;
  folderIds: string[];
  envelope: MessageEnvelope | null;
  /** P22.32: there is no envelope because the backend has none; without this a null `envelope` is still on its way. */
  envelopeMissing?: true;
  /**
   * P22.32: whom a message in a Sent or Drafts folder goes to, as header values: To, else Cc and Bcc; empty = nobody. Absent
   * for any other message, and while the envelope is not known.
   */
  recipients?: string[];
  /** Flags and folders include an optimistic overlay of pending outbox actions (P6.05). */
  pending: boolean;
  /** The backend decision model's result for this message (P11.01); `pending` until one arrived. */
  importance: Importance;
  /** P25.09, P26.01: only in a list of `listUserFolder` or of Primary: which of the user's folders have the message, and whether the user put it there. */
  userFolders?: InUserFolders;
  /** Never set by the store: a search result only the server has (P21.03). It can be read and answered, nothing else. */
  remoteOnly?: true;
}

/** An action claimed for sending with its request body (unsealed from the outbox row). */
export interface ClaimedAction {
  action: LocalAction;
  request: MailActionRequest;
}

export interface StoredFolder {
  folderId: string;
  accountId: string;
  name: string;
  role: string | null;
  revision: number;
}

export interface ListQuery {
  accountId: string;
  folderId?: string;
  limit?: number;
  /** Keyset cursor: return messages strictly older than this one (newest first). */
  before?: { receivedAt: string; messageId: string };
}

/** One list over provider folders of any mailboxes (P24.03): each message once. No folder = no message. */
export interface GroupListQuery {
  folders: readonly FolderRef[];
  limit?: number;
  before?: ListQuery['before'];
}

export type SignOutMode = 'delete' | 'keep_locked_archive';

export class ProfileMismatchError extends Error {
  constructor() {
    super('local store: this database belongs to another local profile');
    this.name = 'ProfileMismatchError';
  }
}

export class StoreClosedError extends Error {
  constructor() {
    super('local store: closed');
    this.name = 'StoreClosedError';
  }
}

export interface OpenOptions {
  db: SqlDb;
  profile: LocalProfile;
  keyStore: KeyStore;
}

/** What `open` had to do with the existing cache (surfaced to the UI as "rebuilding from the server"). */
export type OpenOutcome = 'fresh' | 'reused' | 'wiped_keys_missing' | 'wiped_keys_mismatch';

const PROFILE_KEY = '_profile';
const FTS_REINDEX_KEY = '_fts_reindex';
const CANARY_KEY = '_canary';
/** The surface's default offline scope (P11.09), set by the app when it opens the store. */
const SCOPE_DEFAULT_KEY = '_offline_default';
const CANARY = 'towhom-local-canary-v1';
/** The same message as a draft the backend does not know: a new ID, no provider copy, every file to upload again. */
function newCopy(d: LocalDraft): LocalDraft {
  const { provider: _provider, attachments, ...rest } = d;
  void _provider;
  const files = attachments?.map(({ part: _part, ...a }) => {
    void _part;
    return a;
  });
  return { ...rest, draftId: newDraftId(), edit: 1, ...(files ? { attachments: files } : {}) };
}

/** A draft with what stands beside it: the end of its Undo Send window (P22.16), a save on its way (P23.18). */
const SELECT_DRAFT = `SELECT draft_id, content, (SELECT h.send_after FROM send_holds h WHERE h.draft_id = local_drafts.draft_id),
  (SELECT s.note FROM draft_saves s WHERE s.draft_id = local_drafts.draft_id) FROM local_drafts`;

/** A UUID of any version (a draft ID the store may have to re-key, P16.25); other local IDs are left alone. */
const LEGACY_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DEFAULT_PAGE = 50;
const MAX_PAGE = 500;

const te = new TextEncoder();
const td = new TextDecoder();

export class LocalStore {
  private keys: LocalKeys;
  private hasher: TokenHasher;
  private closed = false;
  private queue: Promise<unknown> = Promise.resolve();
  /** Who wrote mail, by the keyed hash of the address: read once in a session (P26.07). */
  private readonly writers = new Map<string, Writer | null>();
  /** What `readFilters` read; null once a folder changed. */
  private filters: readonly FolderFilter[] | null = null;
  /** The server's operation for each deletion of this session, by its entry of the queue: what its undo names. */
  private readonly deletions = new Map<string, string>();
  /** Where the user's messages were before an undo of the queue was sent, by its entry (P25.09). */
  private readonly undoing = new Map<string, ReadonlyMap<number, string>>();

  private constructor(
    private readonly db: SqlDb,
    readonly profile: string,
    private readonly keyStore: KeyStore,
    keys: LocalKeys,
    readonly outcome: OpenOutcome,
  ) {
    this.keys = keys;
    this.hasher = new TokenHasher(keys.mac);
  }

  /** Opens (migrating, binding and unlocking) the store of `profile` on `db`. */
  static async open({ db, profile, keyStore }: OpenOptions): Promise<LocalStore> {
    const key = await profileKey(profile);
    db.exec('PRAGMA secure_delete = ON');
    migrate(db);
    const bound = readSetting(db, PROFILE_KEY);
    if (bound !== null && td.decode(bound) !== key) throw new ProfileMismatchError();
    if (bound === null) writeSetting(db, PROFILE_KEY, te.encode(key));

    const canary = readSetting(db, CANARY_KEY);
    let keys = await keyStore.load(key);
    let outcome: OpenOutcome = canary ? 'reused' : 'fresh';
    if (canary && !keys) outcome = 'wiped_keys_missing';
    if (canary && keys && !(await canaryOk(keys, canary))) outcome = 'wiped_keys_mismatch';
    if (outcome === 'wiped_keys_missing' || outcome === 'wiped_keys_mismatch') {
      wipeRows(db, key);
      if (keys) await keyStore.drop(key);
      keys = null;
    }
    if (!keys) keys = await createKeys(keyStore, key);
    if (outcome !== 'reused') writeSetting(db, CANARY_KEY, await seal(keys, `settings:${CANARY_KEY}`, CANARY));
    // P8.38: stamp the database with its server (a hash, plaintext), so an offline sign-out tells its own server's
    // unrecorded profile from another server's; a profile from before the stamp gets it on its next open.
    if (readSetting(db, SERVER_STAMP_SETTING) === null) writeSetting(db, SERVER_STAMP_SETTING, te.encode(await serverStamp(profile.instanceId)));
    // A previous session that died mid-send left IN_FLIGHT actions: resend them with the same idempotency key.
    transaction(db, () => {
      recoverInFlightTx(db, new Date().toISOString());
      // P26.05: the question after a move ended with the page, unanswered: it is "only this message".
      run(db, "UPDATE pending_folder_ops SET state = 'queued' WHERE state = 'held'");
    });
    // Too many stale-keyed rows (a cache from before the time keys, or drifted instants) send every search down the
    // full-sort path: give them time keys now; the search index follows through _fts_reindex below (P11 review r1).
    const stale = Number(db.selectValue('SELECT count(*) FROM (SELECT 1 FROM messages WHERE key_stale = 1 LIMIT ?)', [MAX_STALE_KEYS + 1]));
    if (stale > MAX_STALE_KEYS) transaction(db, () => rekeyStaleTx(db, FTS_REINDEX_KEY));
    const store = new LocalStore(db, key, keyStore, keys, outcome);
    await store.recoverSends();
    await store.rekeyOldDrafts();
    if (readSetting(db, FTS_REINDEX_KEY) !== null) await store.reindexSearch();
    return store;
  }

  /**
   * Ends the send claims of an earlier session (P6 review r1). One open store is held by one session (the OPFS pool
   * admits one connection), so a claim found at open belongs to a dispatcher that closed or crashed mid-dispatch;
   * left alone it would hold the queued send back for SEND_CLAIM_MS after the restart. A pinned revision stays: the
   * send request may have left, so the local cancel remains refused and the next run replays it under the same key.
   * A send whose Undo Send hold never started (P22.16) gets the whole of it now.
   */
  private recoverSends(): Promise<void> {
    return this.serial(async () => {
      for (const [id] of this.db.selectArrays('SELECT draft_id FROM local_drafts ORDER BY draft_id')) {
        const d = await this.readDraft(String(id));
        if (d?.claimedAt) await this.writeDraft({ ...d, claimedAt: null });
        if (d && holdUnstarted(d)) this.startHold(d, new Date().toISOString());
      }
    });
  }

  /**
   * Gives every local draft saved under a UUID that is not a UUIDv7 a new UUIDv7 (P16.25). Drafts saved before P16.04
   * hold a version 4 ID, which the backend refuses (`POST /v1/drafts`: "draft_id must be an ID"), so they would never
   * sync or send. Such a draft never reached the backend under that ID, so nothing there refers to it: it is resealed
   * under the new ID (content, status and send key kept; no claim, no pinned revision) and its old row removed in one
   * transaction, so a crash leaves either the old row or the new one, never both. The dispatcher and the composer only
   * read drafts from an opened store, so they never see the old ID.
   */
  private rekeyOldDrafts(): Promise<void> {
    return this.serial(async () => {
      for (const [id] of this.db.selectArrays('SELECT draft_id FROM local_drafts ORDER BY draft_id')) {
        const oldId = String(id);
        if (isDraftId(oldId) || !LEGACY_UUID.test(oldId)) continue;
        const d = await this.readDraft(oldId);
        if (!d) continue;
        const draftId = newDraftId();
        const next: LocalDraft = { ...d, draftId, claimedAt: null, sendRevision: null };
        const blob = await sealJson(this.keys, `local_drafts:${draftId}`, next);
        transaction(this.db, () => {
          run(this.db, 'INSERT INTO local_drafts (draft_id, account_id, content, updated_at) VALUES (?, ?, ?, ?)',
            [draftId, next.accountId, blob, next.updatedAt]);
          run(this.db, 'DELETE FROM local_drafts WHERE draft_id = ?', [oldId]);
        });
      }
    });
  }

  /** Rebuilds the whole search index from the sealed rows (after a schema change of the index, P11.07). */
  private reindexSearch(): Promise<void> {
    return this.serial(async () => {
      const rows = this.db.selectArrays('SELECT id, message_id FROM messages ORDER BY id');
      const cols: [number, [string, string, string, string]][] = [];
      const derived: [number, Derived][] = [];
      for (const [rid, mid] of rows) {
        const id = Number(rid);
        const messageId = String(mid);
        const env = await this.readEnvelope(id, messageId);
        const body = await this.readBody(id, messageId);
        if (env === null && body === null) continue;
        const parts = await this.readParticipants(id, messageId);
        cols.push([id, await this.ftsColumns(env, parts, body)]);
        if (env !== null) derived.push([id, await this.derive(messageId, env, parts)]);
      }
      transaction(this.db, () => {
        run(this.db, "INSERT INTO fts_messages (fts_messages) VALUES ('delete-all')");
        // Correspondent rows stay: a name kept from mail that is gone (the address still linked by an address-only
        // message) is not in any surviving envelope, and writeDerived keeps a stored name when it sees none (P11.15).
        // Rows no message links any more go after the links are rebuilt.
        for (const t of ['attachments', 'message_correspondents']) run(this.db, `DELETE FROM ${t}`);
        for (const [id, c] of cols) this.writeFts(id, c);
        for (const [id, d] of derived) this.writeDerived(id, d);
        pruneCorrespondents(this.db);
        run(this.db, 'DELETE FROM settings WHERE k = ?', [FTS_REINDEX_KEY]);
      });
    });
  }

  /** Operations run one at a time: each async step (crypto) and its synchronous write never interleave. */
  private serial<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.queue.then(() => {
      if (this.closed) throw new StoreClosedError();
      return fn();
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  upsertAccount(a: AccountSummary): Promise<void> {
    return this.serial(() => writeAccount(this.db, a));
  }

  /**
   * Takes over the server's account list (P20.05): upserts each listed account (revision-guarded) and marks a stored one
   * it no longer names as disabled. That hides it everywhere but deletes nothing, so unsent work survives and an account
   * listed again is back with its mail. Resolves to whether the shown accounts changed.
   */
  applyAccountList(accounts: readonly AccountSummary[]): Promise<boolean> {
    return this.serial(() => {
      const shown = () => JSON.stringify(this.db.selectArrays(
        `SELECT account_id, kind, protocol, provider_preset, connection_state, message_limit FROM accounts
         WHERE connection_state <> 'disabled' ORDER BY account_id`));
      const before = shown();
      const listed = new Set(accounts.map((a) => a.account_id));
      transaction(this.db, () => {
        for (const a of accounts) writeAccount(this.db, a);
        for (const [id] of this.db.selectArrays('SELECT account_id FROM accounts')) {
          if (!listed.has(String(id))) run(this.db, `UPDATE accounts SET connection_state = 'disabled' WHERE account_id = ?`, [String(id)]);
        }
      });
      return shown() !== before;
    });
  }

  /**
   * P20.13: the backend stored a new password for the mailbox, so it is connecting. The revision stays, so whatever the
   * server says next applies.
   */
  accountRenewed(accountId: string): Promise<void> {
    return this.serial(() => run(this.db,
      `UPDATE accounts SET connection_state = 'pending' WHERE account_id = ? AND connection_state = 'auth_required'`, [accountId]));
  }

  upsertFolders(accountId: string, folders: FolderMeta[]): Promise<void> {
    return this.serial(async () => {
      const sealed = await this.sealFolders(folders);
      transaction(this.db, () => {
        for (const f of sealed) writeFolder(this.db, accountId, f, null);
      });
    });
  }

  listFolders(accountId: string): Promise<StoredFolder[]> {
    return this.serial(async () => {
      const rows = this.db.selectArrays(
        'SELECT folder_id, role, name, revision FROM folders WHERE account_id = ? ORDER BY folder_id', [accountId]);
      return Promise.all(rows.map(async ([id, role, name, revision]) => ({
        folderId: String(id),
        accountId,
        role: role === null ? null : String(role),
        name: await unseal(this.keys, `folders:${String(id)}`, asBytes(name) ?? new Uint8Array()),
        revision: Number(revision),
      })));
    });
  }

  /**
   * Applies message metadata. A row with a lower revision than the stored one is ignored; the stored envelope and
   * body stay. Folder locations are replaced with the given set.
   */
  upsertMessages(accountId: string, messages: MessageMeta[]): Promise<void> {
    return this.serial(() => {
      transaction(this.db, () => {
        for (const m of messages) writeMessage(this.db, accountId, m, null);
        reconcileTx(this.db, accountId, new Date().toISOString());
      });
    });
  }

  removeMessages(messageIds: string[]): Promise<void> {
    return this.serial(() => {
      transaction(this.db, () => {
        for (const mid of messageIds) {
          const id = this.rowId(mid);
          if (id === null) continue;
          run(this.db, 'DELETE FROM fts_messages WHERE rowid = ?', [id]);
          run(this.db, 'DELETE FROM messages WHERE id = ?', [id]);
        }
        pruneCorrespondents(this.db);
      });
    });
  }

  /**
   * Stores the decrypted-on-read envelope and participants of a cached message and indexes them for search, the
   * attachment explorer and the correspondents (P11.08). Attachment metadata is validated (attachments.ts). Headers
   * (`state`, P20.08) never replace an envelope that is past that step. The filters of the user's folders are asked in
   * the same transaction (P25.06).
   */
  putEnvelope(messageId: string, envelope: MessageEnvelope, participants: Participant[] = [], state: EnvelopeState = 'complete'): Promise<void> {
    return this.serial(async () => {
      this.commitEnvelopes([await this.sealEnvelope({ messageId, envelope, participants, state }, await this.readFilters())]);
    });
  }

  /**
   * The envelopes of one answer (P25.06): sealed first, then up to 50 in one transaction with one clean-up. Resolves to the
   * messages whose envelope the store refuses (gone meanwhile, metadata out of bounds): they are left out alone.
   */
  putEnvelopes(items: readonly EnvelopeInput[]): Promise<string[]> {
    return this.serial(async () => {
      const filters = await this.readFilters();
      const refused: string[] = [];
      for (let i = 0; i < items.length; i += ENVELOPES_AT_ONCE) {
        const sealed = await Promise.all(items.slice(i, i + ENVELOPES_AT_ONCE).map((item) => this.sealEnvelope(item, filters).catch(() => {
          refused.push(item.messageId);
          return null;
        })));
        this.commitEnvelopes(sealed.filter((e) => e !== null));
      }
      return refused;
    });
  }

  private async sealEnvelope({ messageId, envelope: input, participants = [], state = 'complete' }: EnvelopeInput, filters: readonly FolderFilter[]): Promise<SealedEnvelope> {
    const id = this.requireRow(messageId);
    const envelope = normalizeEnvelope(input);
    const env = await sealJson(this.keys, `messages:${messageId}`, envelope);
    const parts = await Promise.all(participants.map((p, i) =>
      sealJson(this.keys, `participants:${messageId}:${i}`, p).then((blob) => [p.role, blob] as const)));
    const fts = await this.ftsColumns(envelope, participants, await this.readBody(id, messageId));
    const derived = await this.derive(messageId, envelope, participants);
    const [accountId, receivedAt, size] = filters.length === 0 ? [] : this.db.selectArrays('SELECT account_id, received_at, size FROM messages WHERE id = ?', [id])[0] ?? [];
    const folders = filters.length === 0 ? null : foldersOfMail(filters, mailFacts({
      accountId: String(accountId), receivedAt: String(receivedAt), size: Number(size), from: envelope.sender, subject: envelope.subject,
      toCc: participants.filter((p) => p.role === 'to' || p.role === 'cc').map((p) => p.address), hasAttachment: envelope.hasAttachments,
    }));
    return { id, state: ENVELOPE_STATES[state], env, parts, fts, derived, attachments: envelope.hasAttachments === undefined ? null : Number(envelope.hasAttachments), folders };
  }

  private commitEnvelopes(envelopes: readonly SealedEnvelope[]): void {
    if (envelopes.length === 0) return;
    transaction(this.db, () => {
      const now = new Date().toISOString();
      for (const { id, state, env, parts, fts, derived, attachments, folders } of envelopes) {
        if (state === ENVELOPE_STATES.headers && Number(this.db.selectValue('SELECT envelope_state FROM messages WHERE id = ?', [id])) > state) continue;
        run(this.db, 'UPDATE messages SET envelope = ?, envelope_state = ?, has_attachments = ? WHERE id = ?', [env, state, attachments, id]);
        run(this.db, 'DELETE FROM participants WHERE message = ?', [id]);
        parts.forEach(([role, blob]) => run(this.db, 'INSERT INTO participants (message, role, address) VALUES (?, ?, ?)', [id, role, blob]));
        this.writeFts(id, fts);
        this.writeDerived(id, derived);
        // P10.10: a Screener choice that arrived with the classification before the sender was known applies now.
        applySyncedScreenerTx(this.db, id, now);
        if (folders) writeMatchesTx(this.db, id, folders);
      }
      pruneCorrespondents(this.db);
    });
  }

  /**
   * Messages of `accountId` that have no envelope yet, newest first (P16.22: the envelope filler asks the backend for
   * them after each sync), skipping `exclude` (IDs the backend already said it has no envelope for). Step `preview`
   * (P20.08): the messages that have only their headers. Those of `first` (the rows on screen, in that order) come first:
   * previews alone while any of them waits, headers with the newest others after them (P22.32).
   */
  listMissingEnvelopes(
    accountId: string, limit = 50, exclude: readonly string[] = [], step: EnvelopeStep = 'headers', first: readonly string[] = [],
  ): Promise<string[]> {
    return this.serial(() => {
      const skip = new Set(exclude);
      const out: string[] = [];
      const waits = step === 'preview' ? 'envelope_state = 1' : 'envelope IS NULL';
      for (const id of first) {
        if (out.length >= limit) break;
        if (skip.has(id)) continue;
        skip.add(id);
        if (this.db.selectValue(`SELECT 1 FROM messages WHERE message_id = ? AND account_id = ? AND ${waits}`, [id, accountId])) out.push(id);
      }
      if (out.length >= limit || (step === 'preview' && out.length > 0)) return out;
      const rows = this.db.selectArrays(
        `SELECT message_id FROM messages WHERE account_id = ? AND ${waits}
         ORDER BY received_at DESC, id DESC LIMIT ?`,
        [accountId, Math.max(0, limit) + skip.size]);
      for (const [mid] of rows) {
        const id = String(mid);
        if (!skip.has(id) && out.length < limit) out.push(id);
      }
      return out;
    });
  }

  /** P22.32: the backend has no envelope for these messages. Resolves to how many of them were still waited for. */
  markEnvelopesMissing(accountId: string, messageIds: readonly string[]): Promise<number> {
    return this.serial(() => transaction(this.db, () => {
      let changed = 0;
      for (const id of messageIds) {
        run(this.db, 'UPDATE messages SET envelope_state = ? WHERE message_id = ? AND account_id = ? AND envelope IS NULL AND envelope_state <> ?',
          [ENVELOPE_MISSING, id, accountId, ENVELOPE_MISSING]);
        changed += Number(this.db.selectValue('SELECT changes()'));
      }
      return changed;
    }));
  }

  /**
   * Caches a message body: its text (search, reply quoting) and, up to MAX_CACHED_HTML_BYTES, the backend's HTML with its
   * inline part descriptors (ADR-0034); re-indexes the message. A message outside its mailbox's offline scope (P11.09)
   * is not kept: the body was shown, but this device does not hold it (returns false). The same goes for a message the
   * store does not hold, a search result of the server (P21.03).
   */
  putBody(messageId: string, body: BodyInput, fetchedAt: string): Promise<boolean> {
    return this.serial(async () => {
      const id = this.rowId(messageId);
      if (id === null || !this.inScope(id, new Date())) return false;
      const { kind, text } = body;
      const htmlBytes = kind === 'html' && body.html !== undefined ? te.encode(body.html).length : 0;
      const html = kind === 'html' && htmlBytes <= MAX_CACHED_HTML_BYTES ? body.html : undefined;
      const blob = await seal(this.keys, `body_cache:${messageId}`, text);
      const htmlBlob = html === undefined ? null : await seal(this.keys, `body_cache.html:${messageId}`, html);
      const partsBlob = html === undefined || !body.parts?.length ? null : await sealJson(this.keys, `body_cache.parts:${messageId}`, body.parts);
      const headers = body.headers === undefined ? null : JSON.stringify(body.headers);
      const headersBlob = headers === null ? null : await seal(this.keys, `body_cache.headers:${messageId}`, headers);
      const bytes = te.encode(text).length + (html === undefined ? 0 : htmlBytes) + (headers === null ? 0 : te.encode(headers).length);
      const fts = await this.ftsColumns(await this.readEnvelope(id, messageId), await this.readParticipants(id, messageId), text);
      transaction(this.db, () => {
        run(this.db, `INSERT INTO body_cache (message, body, kind, html, parts, headers, bytes, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (message) DO UPDATE SET body = excluded.body, kind = excluded.kind, html = excluded.html, parts = excluded.parts,
            headers = excluded.headers, bytes = excluded.bytes, fetched_at = excluded.fetched_at`,
        [id, blob, kind, htmlBlob, partsBlob, headersBlob, bytes, fetchedAt]);
        this.writeFts(id, fts);
      });
      return true;
    });
  }

  getBody(messageId: string): Promise<CachedBody | null> {
    return this.serial(async () => {
      const id = this.rowId(messageId);
      const text = id === null ? null : await this.readBody(id, messageId);
      if (id === null || text === null) return null;
      const [kind, htmlBlob, partsBlob, headersBlob] = this.db.selectArrays('SELECT kind, html, parts, headers FROM body_cache WHERE message = ?', [id])[0] ?? [];
      const html = asBytes(htmlBlob);
      const parts = asBytes(partsBlob);
      const headers = asBytes(headersBlob);
      return {
        kind: kind === 'html' || kind === 'text' ? kind : null, text,
        ...(html ? { html: await unseal(this.keys, `body_cache.html:${messageId}`, html) } : {}),
        ...(parts ? { parts: await unsealJson<InlinePart[]>(this.keys, `body_cache.parts:${messageId}`, parts) } : {}),
        ...(headers ? { headers: await unsealJson<HeaderList>(this.keys, `body_cache.headers:${messageId}`, headers) } : {}),
      };
    });
  }

  getParticipants(messageId: string): Promise<Participant[]> {
    return this.serial(async () => {
      const id = this.rowId(messageId);
      return id === null ? [] : this.readParticipants(id, messageId);
    });
  }

  /**
   * A page of an account (optionally one folder), or of folders of several (P24.03), newest first, decrypted. Several
   * accounts: the page of each, by the statement one folder has, and of these the newest. The folders of an account
   * are asked together, so no message comes twice.
   */
  listMessages(q: ListQuery | GroupListQuery): Promise<StoredMessage[]> {
    return this.serial(async () => {
      const limit = Math.min(Math.max(1, Math.floor(q.limit ?? DEFAULT_PAGE)), MAX_PAGE);
      const asked = new Map<string, string[] | null>();
      if ('folders' in q) for (const f of q.folders) asked.set(f.accountId, [...new Set([...(asked.get(f.accountId) ?? []), f.folderId])]);
      else asked.set(q.accountId, q.folderId === undefined ? null : [q.folderId]);
      const pages = [...asked].map(([accountId, folderIds]) => this.accountPage(accountId, folderIds, q.before, limit, asked.size > 1));
      const [first, ...more] = pages;
      if (!first) return [];
      const rows = more.length === 0 ? this.db.selectArrays(first.sql, first.bind)
        : this.db.selectArrays(`${pages.map((p) => `SELECT * FROM (${p.sql})`).join(' UNION ALL ')} ORDER BY ${RECEIVED_AT_COL} DESC, ${MESSAGE_ID_COL} DESC LIMIT ?`,
          [...pages.flatMap((p) => p.bind), limit]);
      return Promise.all(rows.map((r) => this.toMessage(r)));
    });
  }

  /**
   * The statement of a page of one account: all its mail (`null`) or what is in any of the folders, pending moves included.
   * It walks the account from its newest message. `amongOthers` (P24.03): several such pages make one list, and a walk that
   * finds little reads the whole account each time; folders with at most FEW_IN_FOLDER messages are therefore read as a set.
   */
  private accountPage(
    accountId: string, folderIds: readonly string[] | null, before: ListQuery['before'], limit: number, amongOthers: boolean,
  ): { sql: string; bind: SqlValue[] } {
    const where = ['m.account_id = ?'];
    const bind: SqlValue[] = [accountId];
    if (folderIds !== null) {
      const is = folderIds.length === 1 ? '= ?' : `IN (${folderIds.map(() => '?').join(', ')})`;
      where.push(`(CASE WHEN o.has_locations = 1
          THEN EXISTS (SELECT 1 FROM overlay_locations l WHERE l.message = m.id AND l.folder_id ${is})
          ELSE EXISTS (SELECT 1 FROM message_locations l WHERE l.message = m.id AND l.folder_id ${is}) END)`);
      bind.push(...folderIds, ...folderIds);
      if (amongOthers && Number(this.db.selectValue(`SELECT count(*) FROM (SELECT 1 FROM message_locations l WHERE l.folder_id ${is} LIMIT ${FEW_IN_FOLDER + 1})`, [...folderIds])) <= FEW_IN_FOLDER) {
        where.push(`m.id IN (SELECT l.message FROM message_locations l WHERE l.folder_id ${is} UNION SELECT l.message FROM overlay_locations l WHERE l.folder_id ${is})`);
        bind.push(...folderIds, ...folderIds);
      }
    }
    if (before) {
      where.push('(m.received_at < ? OR (m.received_at = ? AND m.message_id < ?))');
      bind.push(before.receivedAt, before.receivedAt, before.messageId);
    }
    return { sql: `SELECT ${MSG_COLS} FROM ${MSG_FROM} WHERE ${where.join(' AND ')}
        ORDER BY m.received_at DESC, m.message_id DESC LIMIT ?`, bind: [...bind, limit] };
  }

  getMessage(messageId: string): Promise<StoredMessage | null> {
    return this.serial(async () => {
      const r = this.db.selectArrays(`SELECT ${MSG_COLS} FROM ${MSG_FROM} WHERE m.message_id = ?`, [messageId])[0];
      return r ? this.toMessage(r) : null;
    });
  }

  /**
   * The messages of one thread in one account, oldest first (P11.03 thread view). Threads never span accounts
   * (ADR-0006): the account is part of the query. At most `MAX_THREAD` messages, the newest ones.
   */
  listThread(accountId: string, threadId: string): Promise<StoredMessage[]> {
    return this.serial(async () => {
      const rows = this.db.selectArrays(`SELECT ${MSG_COLS} FROM ${MSG_FROM} WHERE m.account_id = ? AND m.thread_id = ?
        ORDER BY m.received_at DESC, m.message_id DESC LIMIT ?`, [accountId, threadId, MAX_THREAD]);
      return (await Promise.all(rows.map((r) => this.toMessage(r)))).reverse();
    });
  }

  /** Local full-text search (ADR-0002 tokenizer, hashed index): best matches first, decrypted. */
  search(query: string, opts: { accountId?: string; limit?: number } = {}): Promise<StoredMessage[]> {
    return this.serial(async () => {
      const groups = queryTokenGroups(query);
      if (groups.length === 0) return [];
      const match = phraseMatch(await Promise.all(groups.map((g) => this.hasher.many(g))));
      if (match === null) return [];
      const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? DEFAULT_PAGE)), MAX_PAGE);
      const acct = opts.accountId === undefined ? '' : 'AND m.account_id = ?';
      const bind: SqlValue[] = opts.accountId === undefined ? [match, limit] : [match, opts.accountId, limit];
      const rows = this.db.selectArrays(`SELECT ${MSG_COLS} FROM fts_messages f JOIN messages m ON m.id = f.rowid LEFT JOIN message_overlay o ON o.message = m.id
        LEFT JOIN classifications c ON c.message = m.id WHERE fts_messages MATCH ? ${acct} ORDER BY f.rank LIMIT ?`, bind);
      return Promise.all(rows.map((r) => this.toMessage(r)));
    });
  }

  /**
   * UX-05 search (P11.07): free text and the from / to / subject filters through the hashed FTS index, date range,
   * unread, has-attachment, mailbox and folder on the metadata; every active mailbox unless one is chosen. Newest
   * first, on the optimistic projection, decrypted. The result states its coverage (search.ts): what this device
   * could see per mailbox, so missing mailboxes and bodies are completed by the server-side provider search.
   * Throws SearchQueryInvalid for an empty or inconsistent query.
   */
  searchMail(query: SearchQuery): Promise<LocalSearchResult<StoredMessage>> {
    return this.serial(async () => {
      const q = checkSearchQuery(query);
      const limit = q.limit ?? DEFAULT_PAGE;
      const parts = await Promise.all((Object.keys(FTS_FIELDS) as (keyof typeof FTS_FIELDS)[])
        .filter((k) => q[k] !== undefined)
        .map(async (k) => ({
          column: FTS_FIELDS[k],
          groups: await Promise.all(queryTokenGroups(q[k] ?? '').map((g) => this.hasher.many(g))),
        })));
      const match = fieldMatch(parts);
      const { where, bind } = searchWhere(q);
      const order = 'ORDER BY m.received_at DESC, m.message_id DESC LIMIT ?';
      let rows: unknown[][];
      const candidates = match === null ? null : this.keyedCandidates(match, q, where, bind, limit);
      if (candidates !== null) {
        rows = this.db.selectArrays(`SELECT ${MSG_COLS} FROM ${MSG_FROM} JOIN accounts a ON a.account_id = m.account_id
          WHERE m.id IN (SELECT value FROM json_each(?)) AND ${where.join(' AND ')} ${order}`,
        [JSON.stringify(candidates), ...bind, limit + 1]);
      } else {
        if (match !== null) {
          where.unshift('m.id IN (SELECT rowid FROM fts_messages WHERE fts_messages MATCH ?)');
          bind.unshift(match);
        }
        rows = this.db.selectArrays(`SELECT ${MSG_COLS} FROM ${MSG_FROM} JOIN accounts a ON a.account_id = m.account_id
          WHERE ${where.join(' AND ')} ${order}`, [...bind, limit + 1]);
      }
      const messages = await Promise.all(rows.slice(0, limit).map((r) => this.toMessage(r)));
      return { messages, truncated: rows.length > limit, coverage: buildCoverage(this.mailboxCoverage(q.accountId), q) };
    });
  }

  /**
   * P21.03: of the messages the server found for `query`, those this device holds, and the rows among them that fit the
   * mailbox, folder, date and read filters as they are here (an action the provider does not know yet counts). Text and
   * attachments are the server's match: this device may not know them.
   */
  matchHeld(query: SearchQuery, messageIds: readonly string[]): Promise<{ held: string[]; messages: StoredMessage[] }> {
    return this.serial(async () => {
      const asked = JSON.stringify(messageIds);
      const held = this.db.selectArrays('SELECT message_id FROM messages WHERE message_id IN (SELECT value FROM json_each(?))', [asked])
        .map(([id]) => String(id));
      if (held.length === 0) return { held, messages: [] };
      const { where, bind } = searchWhere({ ...query, hasAttachment: false });
      const rows = this.db.selectArrays(`SELECT ${MSG_COLS} FROM ${MSG_FROM} JOIN accounts a ON a.account_id = m.account_id
        WHERE m.message_id IN (SELECT value FROM json_each(?)) AND ${where.join(' AND ')}
        ORDER BY m.received_at DESC, m.message_id DESC`, [asked, ...bind]);
      return { held, messages: await Promise.all(rows.map((r) => this.toMessage(r))) };
    });
  }

  /**
   * P11.11: the IDs that can hold the newest `limit + 1` matches, without sorting every hit. The FTS index is read in
   * descending rowid (= time key) order with the filters until `limit + 1` keyed rows match; then every hit from two
   * days below the oldest of them (KEY_ORDER_MARGIN_SECONDS) up to the date range's upper key bound (P11.16), plus
   * every stale-keyed hit, is a candidate, and the caller sorts the candidates exactly. Null when too many rows are stale-keyed (a store from before P11.11): sort every hit.
   */
  private keyedCandidates(match: string, q: SearchQuery, where: string[], bind: SqlValue[], limit: number): number[] | null {
    const stale = Number(this.db.selectValue('SELECT count(*) FROM (SELECT 1 FROM messages WHERE key_stale = 1 LIMIT ?)', [MAX_STALE_KEYS + 1]));
    if (stale > MAX_STALE_KEYS) return null;
    const { low, high } = keyRange(q);
    // CROSS JOIN keeps the FTS scan outside, so its descending rowid order is the result order and the LIMIT stops it
    const keyed = this.db.selectArrays(`SELECT m.id FROM fts_messages f CROSS JOIN messages m ON m.id = f.rowid
      LEFT JOIN message_overlay o ON o.message = m.id JOIN accounts a ON a.account_id = m.account_id
      WHERE fts_messages MATCH ? AND f.rowid >= ? AND f.rowid < ? AND m.key_stale = 0 AND ${where.join(' AND ')}
      ORDER BY f.rowid DESC LIMIT ?`, [match, low, high, ...bind, limit + 1]).map(([id]) => Number(id));
    const boundary = keyed.length > limit ? keyed[keyed.length - 1] : undefined;
    const out = boundary === undefined ? keyed
      // the range's key bounds stay: keyed hits outside them fail the date filter, so they are never candidates
      : this.db.selectArrays('SELECT rowid FROM fts_messages WHERE fts_messages MATCH ? AND rowid >= ? AND rowid < ?',
        [match, Math.max(low, windowLow(boundary)), high])
        .map(([id]) => Number(id));
    if (stale > 0) {
      for (const [id] of this.db.selectArrays(`SELECT m.id FROM messages m WHERE m.key_stale = 1
        AND EXISTS (SELECT 1 FROM fts_messages f WHERE f.rowid = m.id AND fts_messages MATCH ?)`, [match])) out.push(Number(id));
    }
    return out;
  }

  private mailboxCoverage(accountId: string | undefined): MailboxCoverage[] {
    // body_cache drives its count (CROSS JOIN): far fewer bodies than messages; the unindexed rows and the rows with an
    // unknown attachment flag have partial indexes
    const rows = this.db.selectArrays(`SELECT a.account_id, s.phase,
        (SELECT count(*) FROM messages m WHERE m.account_id = a.account_id),
        (SELECT count(*) FROM messages m INDEXED BY messages_unindexed_idx WHERE m.account_id = a.account_id AND m.envelope IS NULL),
        (SELECT count(*) FROM messages m INDEXED BY messages_attachment_unknown_idx WHERE m.account_id = a.account_id AND m.has_attachments IS NULL),
        (SELECT count(*) FROM body_cache b CROSS JOIN messages m ON m.id = b.message WHERE m.account_id = a.account_id),
        (SELECT min(m.received_at) FROM messages m WHERE m.account_id = a.account_id)
      FROM accounts a LEFT JOIN sync_cursors s ON s.account_id = a.account_id
      WHERE a.connection_state <> 'disabled' ${accountId === undefined ? '' : 'AND a.account_id = ?'} ORDER BY a.account_id`,
    accountId === undefined ? [] : [accountId]);
    return rows.map(([id, phase, messages, unindexed, unknownAttachments, bodies, oldest]) => ({
      accountId: String(id),
      sync: phase === null || phase === undefined ? 'not_synced' : phase === 'live' ? 'live' : 'syncing',
      messages: Number(messages),
      indexed: Number(messages) - Number(unindexed),
      attachmentsKnown: Number(messages) - Number(unknownAttachments),
      bodies: Number(bodies),
      oldest: oldest === null || oldest === undefined ? null : String(oldest),
    }));
  }

  /**
   * Attachment explorer (P11.08, UX-11): the attachments (not inline parts) of locally known messages in every active
   * mailbox or one, newest message first, metadata only. `text` matches words of the file name through keyed hashes
   * (same folding as search), `kind` the explorer kind, `contactId` attachments that correspondent sent.
   */
  listAttachments(q: AttachmentQuery = {}): Promise<AttachmentList> {
    return this.serial(async () => {
      const limit = explorerLimit(q.limit);
      const where = ["ac.connection_state <> 'disabled'", 'a.inline = 0'];
      const bind: SqlValue[] = [];
      if (q.accountId !== undefined) {
        where.push('m.account_id = ?');
        bind.push(q.accountId);
      }
      if (q.kind !== undefined) {
        where.push('a.kind = ?');
        bind.push(q.kind);
      }
      if (q.contactId !== undefined) {
        where.push(`EXISTS (SELECT 1 FROM message_correspondents mc JOIN correspondents c ON c.id = mc.correspondent
          WHERE mc.message = m.id AND mc.role = 'from' AND c.addr_key = ?)`);
        bind.push(q.contactId);
      }
      for (const pattern of await this.termPatterns(q.text)) {
        where.push("(' ' || a.terms || ' ') LIKE ?");
        bind.push(pattern);
      }
      const rows = this.db.selectArrays(`SELECT m.message_id, m.account_id, m.thread_id, m.received_at, m.envelope, a.ord, a.kind, a.size, a.meta
        FROM attachments a JOIN messages m ON m.id = a.message JOIN accounts ac ON ac.account_id = m.account_id
        WHERE ${where.join(' AND ')} ORDER BY m.received_at DESC, m.message_id DESC, a.ord LIMIT ?`, [...bind, limit + 1]);
      const envelopes = new Map<string, MessageEnvelope | null>();
      const items: AttachmentEntry[] = [];
      for (const [mid, account, thread, received, envBlob, ord, kind, size, meta] of rows.slice(0, limit)) {
        const messageId = String(mid);
        if (!envelopes.has(messageId)) {
          const blob = asBytes(envBlob);
          envelopes.set(messageId, blob ? await unsealJson<MessageEnvelope>(this.keys, `messages:${messageId}`, blob) : null);
        }
        const env = envelopes.get(messageId) ?? null;
        const m = await unsealJson<SealedAttachment>(this.keys, `attachments:${messageId}:${Number(ord)}`, asBytes(meta) ?? new Uint8Array());
        items.push({
          messageId, accountId: String(account), threadId: String(thread), receivedAt: String(received),
          sender: env?.sender ?? '', subject: env?.subject ?? '',
          attachment: { partId: m.partId, filename: m.filename, mimeType: m.mimeType, size: Number(size), kind: String(kind) as AttachmentKind },
        });
      }
      return { items, truncated: rows.length > limit };
    });
  }

  /**
   * Correspondents (P11.08, UX-11): everyone who appears as sender or recipient (To, Cc, Bcc) of a locally known
   * message in an active mailbox, most recent contact first, with message counts. `text` matches words of the name
   * or address through keyed hashes.
   */
  listContacts(q: ContactQuery = {}): Promise<ContactList> {
    return this.serial(async () => {
      const limit = explorerLimit(q.limit);
      const where = ["ac.connection_state <> 'disabled'"];
      const bind: SqlValue[] = [];
      if (q.accountId !== undefined) {
        where.push('m.account_id = ?');
        bind.push(q.accountId);
      }
      for (const pattern of await this.termPatterns(q.text)) {
        where.push("(' ' || c.terms || ' ') LIKE ?");
        bind.push(pattern);
      }
      const rows = this.db.selectArrays(`SELECT c.addr_key, c.info, count(DISTINCT m.id),
          count(DISTINCT CASE WHEN mc.role = 'from' THEN m.id END), count(DISTINCT CASE WHEN mc.role <> 'from' THEN m.id END),
          min(m.received_at), max(m.received_at), group_concat(DISTINCT m.account_id)
        FROM correspondents c JOIN message_correspondents mc ON mc.correspondent = c.id JOIN messages m ON m.id = mc.message
          JOIN accounts ac ON ac.account_id = m.account_id
        WHERE ${where.join(' AND ')} GROUP BY c.id ORDER BY max(m.received_at) DESC, c.addr_key LIMIT ?`, [...bind, limit + 1]);
      const contacts = await Promise.all(rows.slice(0, limit).map(async ([key, info, messages, sent, received, first, last, accounts]) => {
        const i = await unsealJson<{ address: string; name: string }>(this.keys, `correspondents:${String(key)}`, asBytes(info) ?? new Uint8Array());
        return {
          contactId: String(key), address: i.address, name: i.name, messages: Number(messages), sent: Number(sent),
          received: Number(received), firstAt: String(first), lastAt: String(last),
          accountIds: String(accounts ?? '').split(',').filter((a) => a !== '').sort(),
        };
      }));
      return { contacts, truncated: rows.length > limit };
    });
  }

  /**
   * The people of the active mailboxes to suggest as recipients (P21.12): those the user has written to first (a To, Cc
   * or Bcc of a message in a Sent folder), then the others, the latest contact first in both. The index holds hashes of
   * whole words only, so the start of a name is matched by the caller over this list.
   */
  recipientBook(): Promise<KnownRecipient[]> {
    return this.serial(async () => {
      const rows = this.db.selectArrays(`SELECT c.addr_key, c.info FROM correspondents c
          JOIN message_correspondents mc ON mc.correspondent = c.id JOIN messages m ON m.id = mc.message
          JOIN accounts ac ON ac.account_id = m.account_id
        WHERE ac.connection_state <> 'disabled' GROUP BY c.id
        ORDER BY max(mc.role <> 'from' AND m.id IN (SELECT l.message FROM message_locations l JOIN folders f ON f.folder_id = l.folder_id
            WHERE f.role = 'sent')) DESC, max(m.received_at) DESC, c.addr_key LIMIT ?`, [MAX_RECIPIENT_BOOK]);
      return Promise.all(rows.map(async ([key, info]) => {
        const i = await unsealJson<{ address: string; name: string }>(this.keys, `correspondents:${String(key)}`, asBytes(info) ?? new Uint8Array());
        return { address: i.address, name: i.name };
      }));
    });
  }

  /**
   * A correspondent's history (P11.08): the locally known messages they sent or received in active mailboxes, newest
   * first, keyset-paged like `listMessages`, each with the roles they had. Metadata only; read-only (I-07).
   */
  contactHistory(contactId: string, opts: { limit?: number; before?: ListQuery['before'] } = {}): Promise<ContactHistoryItem[]> {
    return this.serial(async () => {
      const limit = explorerLimit(opts.limit);
      const where = ["ac.connection_state <> 'disabled'",
        'm.id IN (SELECT mc.message FROM message_correspondents mc JOIN correspondents c ON c.id = mc.correspondent WHERE c.addr_key = ?)'];
      const bind: SqlValue[] = [contactId, contactId];
      if (opts.before) {
        where.push('(m.received_at < ? OR (m.received_at = ? AND m.message_id < ?))');
        bind.push(opts.before.receivedAt, opts.before.receivedAt, opts.before.messageId);
      }
      const rows = this.db.selectArrays(`SELECT ${MSG_COLS},
          (SELECT group_concat(mc2.role) FROM message_correspondents mc2 JOIN correspondents c2 ON c2.id = mc2.correspondent
            WHERE mc2.message = m.id AND c2.addr_key = ?)
        FROM ${MSG_FROM} JOIN accounts ac ON ac.account_id = m.account_id
        WHERE ${where.join(' AND ')} ORDER BY m.received_at DESC, m.message_id DESC LIMIT ?`, [...bind, limit]);
      return Promise.all(rows.map(async (r) => {
        const roles = String(r[r.length - 1] ?? '').split(',');
        return {
          message: await this.toMessage(r.slice(0, -1)),
          roles: CORRESPONDENT_ROLES.filter((x) => roles.includes(x)),
        };
      }));
    });
  }

  /** The mailboxes the Unified Inbox spans (every account except disabled ones), in a stable order. */
  listAccounts(): Promise<MailboxAccount[]> {
    return this.serial(() => this.db.selectArrays(
      `SELECT account_id, provider_preset, connection_state, message_limit FROM accounts WHERE connection_state <> 'disabled' ORDER BY account_id`,
    ).map(([id, preset, state, limit]) => ({
      accountId: String(id), providerPreset: String(preset), connectionState: String(state) as MailboxAccount['connectionState'],
      ...(limit === null ? {} : { messageLimitBytes: Number(limit) }),
    })));
  }

  /**
   * The provider folders of every active mailbox (P11.02, UX-02) with unread and total counts on the optimistic
   * projection; mailboxes in a stable order, folders in `sortFolders` order. Read-only (I-07).
   */
  listMailboxFolders(): Promise<MailboxFolder[]> {
    return this.serial(async () => {
      const rows = this.db.selectArrays(`SELECT f.account_id, f.folder_id, f.role, f.name, f.path,
          (SELECT count(*) FROM messages m LEFT JOIN message_overlay o ON o.message = m.id
            WHERE m.account_id = f.account_id AND coalesce(o.seen, m.seen) = 0 AND ${IN_FOLDER}),
          (SELECT count(*) FROM messages m LEFT JOIN message_overlay o ON o.message = m.id
            WHERE m.account_id = f.account_id AND ${IN_FOLDER})
        FROM folders f JOIN accounts a ON a.account_id = f.account_id
        WHERE a.connection_state <> 'disabled' ORDER BY f.account_id`);
      const labelled = new Set([...new Set(rows.map((r) => String(r[0])))].filter((id) => foldersAreLabels(this.db, id)));
      const folders = await Promise.all(rows.map(async ([account, id, role, name, path, unread, total]): Promise<MailboxFolder> => ({
        accountId: String(account),
        folderId: String(id),
        name: await unseal(this.keys, `folders:${String(id)}`, asBytes(name) ?? new Uint8Array()),
        ...(path === null || path === undefined ? {}
          : { path: JSON.parse(await unseal(this.keys, `folders.path:${String(id)}`, asBytes(path) ?? new Uint8Array())) as string[] }),
        role: role === null || role === undefined ? null : String(role) as MailboxFolder['role'],
        unread: Number(unread),
        total: Number(total),
        ...(labelled.has(String(account)) ? { labels: true } : {}),
      })));
      const byAccount = new Map<string, MailboxFolder[]>();
      for (const f of folders) byAccount.set(f.accountId, [...(byAccount.get(f.accountId) ?? []), f]);
      return [...byAccount.values()].flatMap(sortFolders);
    });
  }

  /**
   * A page of the Important view, the review surface (P11.01, UX-01), All Inbox (P11.02, UX-02) or any other view across every active mailbox
   * or one account, newest first, keyset-paged like `listMessages`. Read-only: views never touch provider state (I-07).
   * Archive (P24.01) looks at the next ARCHIVE_NEAR messages first. Only when they do not fill the page, so when little is
   * archived there, it reads the set of what can be: alone, that set would cost the most where nearly all mail is archived.
   */
  listInbox(q: InboxQuery): Promise<StoredMessage[]> {
    return this.serial(async () => {
      const limit = Math.min(Math.max(1, Math.floor(q.limit ?? DEFAULT_PAGE)), MAX_PAGE);
      const allMail = q.view === 'archive' ? allMailFolders(this.db) : [];
      const { where, bind } = inboxWhere(q, q.view, (await this.readScreener()).since, allMail);
      const page = (more: string, moreBind: readonly SqlValue[]) => this.db.selectArrays(`SELECT ${MSG_COLS} FROM ${MSG_FROM} WHERE ${more}${where}
        ORDER BY m.received_at DESC, m.message_id DESC LIMIT ?`, [...moreBind, ...bind, limit]);
      let rows: unknown[][] | null = null;
      if (q.view === 'archive') {
        const end = this.db.selectValue(`SELECT received_at FROM messages WHERE received_at <= ?
          ORDER BY received_at DESC, message_id DESC LIMIT 1 OFFSET ${ARCHIVE_NEAR}`, [q.before?.receivedAt ?? '9999']);
        if (end !== undefined && end !== null) {
          rows = page('m.received_at >= ? AND ', [String(end)]);
          if (rows.length < limit) {
            const set = archiveCandidates(allMail);
            rows = page(`${set.sql} AND `, set.bind);
          }
        }
      }
      rows ??= page('', []);
      if (q.view !== 'primary') return Promise.all(rows.map((r) => this.toMessage(r)));
      const why = foldersOfPage(this.db, rows.map((r) => Number(r[0])));
      return Promise.all(rows.map(async (r) => ({ ...await this.toMessage(r), userFolders: why.get(Number(r[0])) ?? NOWHERE_ELSE })));
    });
  }

  /**
   * Unread counter of Important and size of the review surface, from one consistent read; while the Screener is on
   * (P10.06) those leave out waiting and screened-out mail, and `screener` counts the mail waiting in the Screener.
   */
  inboxCounts(accountId?: string): Promise<InboxCounts> {
    return this.serial(async () => {
      const { where, bind } = inboxWhere(accountId === undefined ? {} : { accountId }, null);
      const { since } = await this.readScreener();
      if (since !== null) {
        const [r] = this.db.selectArrays(`SELECT
            coalesce(sum(CASE WHEN w = 0 AND d = 0 AND decision = 'important' AND seen = 0 THEN 1 ELSE 0 END), 0),
            coalesce(sum(CASE WHEN w = 0 AND d = 0 AND (decision IS NULL OR decision IN ('needs_review', 'pending')) THEN 1 ELSE 0 END), 0),
            coalesce(sum(w), 0)
          FROM (SELECT c.decision AS decision, coalesce(o.seen, m.seen) AS seen, ${SCREENER_WAITING} AS w, ${SCREENER_DENIED} AS d
            FROM ${MSG_FROM} WHERE ${where})`, [...screenerWaitingBind(since), ...bind]);
        return { importantUnread: Number(r?.[0] ?? 0), review: Number(r?.[1] ?? 0), screener: Number(r?.[2] ?? 0) };
      }
      const [r] = this.db.selectArrays(`SELECT
          coalesce(sum(CASE WHEN c.decision = 'important' AND coalesce(o.seen, m.seen) = 0 THEN 1 ELSE 0 END), 0),
          coalesce(sum(CASE WHEN c.decision IS NULL OR c.decision IN ('needs_review', 'pending') THEN 1 ELSE 0 END), 0)
        FROM ${MSG_FROM} WHERE ${where}`, bind);
      return { importantUnread: Number(r?.[0] ?? 0), review: Number(r?.[1] ?? 0) };
    });
  }

  /**
   * Every count of the box groups (P10.11, docs/product/smart-boxes.md "Box groups") from one statement, so the
   * Focus views and the Smart boxes count the same rows at one moment: Important unread, the review surface, Action
   * Required, Awaiting Reply, Possibly missed (its default window), All Inbox unread, the Screener while on, and unread
   * mail per Smart box (null while no message in scope has decided categories). Same scope as the views: provider
   * inbox of the active mailboxes; while the Screener is on, waiting and screened-out mail is counted only there.
   * The unread mail of Archive, Spam and Trash (P24.01) is not in that scope: a second statement of the same step counts
   * it with the clauses of their lists, over every active mailbox also when `accountId` names one. So it does with Primary
   * (P26.01), which leaves out what the live snoozes hide (`snoozed`). `arrivals` (P26.21, P26.23): also the newest mail of
   * Primary one by one, from the same step, so that the screen can say the number of the rows it shows.
   */
  boxCounts(accountId?: string, now: Date = new Date(), snoozed?: HiddenMail, arrivals = false): Promise<BoxCounts> {
    return this.serial(async () => {
      const { where, bind } = inboxWhere(accountId === undefined ? {} : { accountId }, null);
      const { since } = await this.readScreener();
      const on = since !== null;
      const hidden = on ? '(w + d) > 0' : '0';
      const cats = SMART_CATEGORIES.map((c) => `coalesce(sum(CASE WHEN NOT ${hidden} AND seen = 0 AND ${IN_CATEGORY(c)} THEN 1 ELSE 0 END), 0)`);
      const missedSince = new Date(Math.floor(Date.parse(daysAgo(POSSIBLY_MISSED_DAYS, now)) / 1000) * 1000).toISOString().replace('.000Z', 'Z');
      const [r] = this.db.selectArrays(`SELECT
          coalesce(sum(CASE WHEN NOT ${hidden} AND c.decision = 'important' AND seen = 0 THEN 1 ELSE 0 END), 0),
          coalesce(sum(CASE WHEN NOT ${hidden} AND ${IS_REVIEW} THEN 1 ELSE 0 END), 0),
          coalesce(sum(CASE WHEN NOT ${hidden} AND ${HAS_REASON('action_required')} THEN 1 ELSE 0 END), 0),
          coalesce(sum(CASE WHEN NOT ${hidden} AND ${HAS_REASON('reply_expected')} THEN 1 ELSE 0 END), 0),
          coalesce(sum(CASE WHEN NOT ${hidden} AND ${IS_POSSIBLY_MISSED} AND received_at >= ? THEN 1 ELSE 0 END), 0),
          coalesce(sum(CASE WHEN NOT ${hidden} AND seen = 0 THEN 1 ELSE 0 END), 0),
          coalesce(sum(w), 0),
          coalesce(sum(CASE WHEN c.categories IS NOT NULL THEN 1 ELSE 0 END), 0),
          ${cats.join(',\n          ')}
        FROM (SELECT c.decision AS decision, c.reasons AS reasons, c.score AS score, c.categories AS categories,
            m.received_at AS received_at, coalesce(o.seen, m.seen) AS seen,
            ${on ? SCREENER_WAITING : '0'} AS w, ${on ? SCREENER_DENIED : '0'} AS d
          FROM ${MSG_FROM} WHERE ${where}) c`, [missedSince, ...(on ? screenerWaitingBind(since) : []), ...bind]);
      const allMail = allMailFolders(this.db);
      const primary = inboxWhere(snoozed ? { snoozed } : {}, 'primary', since);
      const near = arrivals ? this.readArrivals(primary) : null;
      // all of its unread mail is named: no second walk for their number
      const named = near?.from === null ? near.mail.filter((m) => m.unread).length : null;
      const boxes = [...(['archive', 'junk', 'trash'] as const).map((view) => inboxWhere({}, view, null, allMail)), ...(named === null ? [primary] : [])];
      const [shared] = this.db.selectArrays(`SELECT ${boxes.map((b) =>
        `(SELECT count(*) FROM ${MSG_FROM} WHERE coalesce(o.seen, m.seen) = 0 AND ${b.where})`).join(', ')}`, boxes.flatMap((b) => b.bind));
      const n = (i: number) => Number(r?.[i] ?? 0);
      const categorized = n(7) > 0;
      return {
        importantUnread: n(0), review: n(1),
        ...(on ? { screener: n(6) } : {}),
        actionRequired: n(2), awaitingReply: n(3), possiblyMissed: n(4), allUnread: n(5), primaryUnread: named ?? Number(shared?.[3] ?? 0),
        archiveUnread: Number(shared?.[0] ?? 0), junkUnread: Number(shared?.[1] ?? 0), trashUnread: Number(shared?.[2] ?? 0),
        categories: categorized
          ? Object.fromEntries(SMART_CATEGORIES.map((c, i) => [c, n(8 + i)])) as Record<SmartCategory, number>
          : null,
        ...(near ? { arrivals: near } : {}),
      };
    });
  }

  /** `primary`: the clause of its list. However much newer mail lies outside Primary, the newest of Primary are named. */
  private readArrivals(primary: ReturnType<typeof inboxWhere>): Arrivals {
    const unread = 'coalesce(o.seen, m.seen) = 0';
    const loading = 'm.envelope IS NULL AND m.envelope_state = 0';
    const named = (time: string, bind: SqlValue[], end = '') => this.db.selectArrays(`SELECT m.message_id, m.account_id, m.received_at, m.size, ${loading} AND NOT ${PLACED}, ${unread}
      FROM messages m INDEXED BY messages_received_idx LEFT JOIN message_overlay o ON o.message = m.id
      WHERE ${time} AND (${unread} OR (${loading})) AND ${primary.where} ${end}`, [...bind, ...primary.bind]);
    let mail = named('1', [], `ORDER BY m.received_at DESC, m.message_id DESC LIMIT ${ARRIVALS_NEAR + 1}`);
    const from = mail.length > ARRIVALS_NEAR ? String(mail.at(-1)?.[2]) : null;
    // all that came at that second
    if (from !== null) mail = [...mail.filter((m) => String(m[2]) !== from), ...named('m.received_at = ?', [from])];
    const missing = Number(this.db.selectValue(`SELECT count(*) FROM (SELECT 1 FROM messages INDEXED BY messages_unindexed_idx
      WHERE envelope IS NULL AND envelope_state = 0 LIMIT ${FILL_FROM + 1})`));
    return {
      mail: mail.map(([id, account, at, size, waits, isUnread]) => ({
        messageId: String(id), accountId: String(account), receivedAt: String(at), size: Number(size), waits: Number(waits) === 1, unread: Number(isUnread) === 1,
      })),
      from,
      live: missing > FILL_FROM ? [] : this.db.selectArrays("SELECT account_id FROM sync_cursors WHERE phase = 'live'").map(([id]) => String(id)),
    };
  }

  /** The Screener switch (P10.06, UX-10): off by default. */
  getScreener(): Promise<ScreenerSetting> {
    return this.serial(() => this.readScreener());
  }

  /**
   * Switches the Screener on or off. Switching on records the moment (senders who wrote before it are known); switching
   * on while on keeps the first moment. Off forgets the moment, never the allow/deny choices.
   */
  setScreener(enabled: boolean, now: string = new Date().toISOString()): Promise<ScreenerSetting> {
    return this.serial(async () => {
      const current = await this.readScreener();
      const next: ScreenerSetting = !enabled ? SCREENER_OFF : current.enabled ? current : { enabled: true, since: now };
      writeSetting(this.db, SCREENER_SETTING, await sealJson(this.keys, `settings:${SCREENER_SETTING}`, next));
      return next;
    });
  }

  /**
   * Records the user's Screener choice for the From sender of `messageId` — the backend's answer to the
   * `screener_allow` / `screener_deny` override; null clears it. It applies to every message of that sender, in every
   * mailbox. Returns the number of senders recorded. Only the local view state changes: nothing is moved or deleted
   * and no provider action is queued (I-07).
   */
  recordScreenerChoice(messageId: string, choice: ScreenerChoice | null, now: string = new Date().toISOString()): Promise<number> {
    return this.serial(() => {
      if (choice !== null && !isScreenerChoice(choice)) throw new ScreenerError('choice');
      const id = this.db.selectValue('SELECT id FROM messages WHERE message_id = ?', [messageId]);
      if (id === undefined || id === null) throw new ScreenerError('unknown message');
      const keys = senderKeysOf(this.db, Number(id));
      if (keys.length === 0) throw new ScreenerError('message has no known sender');
      return transaction(this.db, () => {
        setScreenerTx(this.db, keys, choice, now);
        return keys.length;
      });
    });
  }

  /**
   * Records the backend's answer to one of the user's own overrides of `messageId` (P10.07 task correction): the
   * decision and reason codes the user now sees, as `MessagePriority` gave them. The stored result's model version,
   * score and revision stay; the next synced `priority.updated` of the message carries the same choice. A message
   * without a stored result is left to sync. Returns whether a result was updated. View state only: nothing is moved,
   * flagged or queued at the provider (I-07).
   */
  recordPriority(messageId: string, priority: { decision: ImportanceDecision; reasons: string[] }): Promise<boolean> {
    return this.serial(() => {
      const clean = checkClassification({ messageId, decision: priority.decision, reasons: priority.reasons, score: null, modelVersion: 'override', revision: 1 });
      const id = this.db.selectValue('SELECT id FROM messages WHERE message_id = ?', [messageId]);
      if (id === undefined || id === null) return false;
      const had = this.db.selectValue('SELECT 1 FROM classifications WHERE message = ?', [Number(id)]);
      if (had === undefined || had === null) return false;
      run(this.db, 'UPDATE classifications SET decision = ?, reasons = ? WHERE message = ?', [clean.decision, JSON.stringify(clean.reasons), Number(id)]);
      return true;
    });
  }

  /**
   * Stores the decision model's results of an account's messages (codes and labels only). A result computed from an
   * older message revision than the stored one is ignored; unknown messages and other accounts' messages are skipped.
   * Returns how many results were stored.
   */
  applyClassifications(accountId: string, results: ClassificationInput[]): Promise<number> {
    return this.serial(() => {
      const clean = results.map(checkClassification);
      return transaction(this.db, () => {
        let stored = 0;
        for (const c of clean) {
          const row = this.db.selectArrays('SELECT id, account_id FROM messages WHERE message_id = ?', [c.messageId])[0];
          if (!row || String(row[1]) !== accountId) continue;
          if (storeClassificationTx(this.db, Number(row[0]), c)) stored++;
        }
        return stored;
      });
    });
  }

  setCursor(accountId: string, cursor: string, updatedAt: string): Promise<void> {
    return this.serial(() => {
      run(this.db, `INSERT INTO sync_cursors (account_id, cursor, updated_at) VALUES (?, ?, ?)
        ON CONFLICT (account_id) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`, [accountId, cursor, updatedAt]);
    });
  }

  getCursor(accountId: string): Promise<string | null> {
    return this.serial(() => {
      const v = this.db.selectValue('SELECT cursor FROM sync_cursors WHERE account_id = ?', [accountId]);
      return typeof v === 'string' ? v : null;
    });
  }

  /** The sync engine's state of an account (P6.04), or null before its first snapshot page. */
  getSyncState(accountId: string): Promise<SyncState | null> {
    return this.serial(() => readSyncState(this.db, accountId));
  }

  /** Marks an account for a fresh snapshot (reset_required / cursor_expired); local pending actions stay. */
  requestResync(accountId: string): Promise<void> {
    return this.serial(() => markResync(this.db, accountId, new Date().toISOString()));
  }

  /** Applies one snapshot page in one transaction (syncApply.ts). `first` starts a new snapshot. */
  applySnapshotPage(accountId: string, page: Snapshot, first: boolean): Promise<SnapshotPageResult> {
    return this.serial(async () => {
      const sealed = await this.sealFolders(page.folders);
      const own = await this.waitingFolders();
      return transaction(this.db, () => {
        const now = new Date().toISOString();
        const res = applySnapshotPageTx(this.db, accountId, page, first, sealed, now);
        reconcileTx(this.db, accountId, now);
        if (own) projectPlacementsTx(this.db, own.server, own.queue, own.log);
        if (res.done) pruneCorrespondents(this.db);
        return res;
      });
    });
  }

  /** Applies one change page and advances the cursor in one transaction (syncApply.ts). */
  applyChangePage(accountId: string, page: ChangePage): Promise<ChangePageResult> {
    return this.serial(async () => {
      const own = await this.waitingFolders();
      return transaction(this.db, () => {
        const now = new Date().toISOString();
        const res = applyChangePageTx(this.db, accountId, page, now);
        reconcileTx(this.db, accountId, now);
        if (own) projectPlacementsTx(this.db, own.server, own.queue, own.log);
        pruneCorrespondents(this.db);
        return res;
      });
    });
  }

  // ── The user's own folders (P25.05, userFolders.ts) ─────────────────────────────────────────────────────────────

  /** The server's list of the user's folders takes the place of the last one; the queue stays. Whether what the user sees changed. */
  applyUserFolders(folders: readonly UserFolder[]): Promise<boolean> {
    return this.serial(async () => {
      const was = await this.readFolders();
      return this.writeFolders(was, foldersOf(folders), was.queue);
    });
  }

  private foldersOff(): boolean {
    return readSetting(this.db, FOLDERS_OFF_SETTING) !== null;
  }

  /**
   * Whether the server keeps folders, by its latest handshake. While it does not, the folders of this device stay stored, with what waits,
   * but take no mail out of Primary: nothing on the screen would lead to it. Kept without any folder here too: a list that was asked
   * for before can come after it. Whether that changed what the user sees.
   */
  setFoldersKept(kept: boolean): Promise<boolean> {
    return this.serial(async () => {
      if (kept !== this.foldersOff()) return false;
      if (kept) run(this.db, 'DELETE FROM settings WHERE k = ?', [FOLDERS_OFF_SETTING]);
      else writeSetting(this.db, FOLDERS_OFF_SETTING, new Uint8Array([1])); // only its presence says something
      return this.db.selectValue('SELECT 1 FROM user_folders LIMIT 1') !== undefined;
    });
  }

  /** The user's folders as they are with the waiting operations, in the user's order. */
  listUserFolders(): Promise<UserFolderView[]> {
    return this.serial(async () => {
      const asked = new Map<string, string[]>();
      for (const { id, op } of (await this.readFolderOps()).filter((q) => q.conflict)) {
        if (op.kind === 'filter') asked.set(op.folder, [...(asked.get(op.folder) ?? []), id]);
      }
      const rows = this.db.selectArrays(`SELECT folder_id, body, icon, color, position, pin_position, paused_at, notify, revision
        FROM user_folders WHERE shown = 1 ORDER BY position`);
      return Promise.all(rows.map(async ([id, body, icon, color, position, pin, paused, notify, revision]) => {
        const folderId = String(id);
        const { name, definition } = await unsealJson<Pick<UserFolder, 'name' | 'definition'>>(this.keys, `user_folders:${folderId}`, asBytes(body) ?? new Uint8Array());
        return {
          folderId, name, definition, icon: String(icon), color: Number(color), editable: readFilter(definition)?.editable ?? false, filtered: hasFilter(definition),
          pausedAt: paused === null ? null : String(paused), position: Number(position), pinPosition: pin === null ? null : Number(pin),
          notify: Number(notify) === 1, revision: Number(revision), conflicts: asked.get(folderId) ?? [],
        };
      }));
    });
  }

  /**
   * Keeps what the user did with folders and shows it at once; nothing waits for the network. Refused, and nothing changed, when
   * it cannot count on what is known here: a name in use, a folder that is gone, a saved filter whose entry changed meanwhile. The
   * answer to a deletion has the operation that takes it back. `answers`: the saved filters that waited for the user's answer
   * (`UserFolderView.conflicts`); this one is the answer and takes their place. `held`: a move whose question stands on the screen; it
   * is not sent before `answerFolderOp`, the next operation or the next start of the app. An operation that never left this device is
   * dropped by its undo.
   */
  enqueueFolderOp(asked: FolderOp, answers: readonly string[] = [], held = false): Promise<EnqueuedFolderOp> {
    return this.serial(async () => {
      const was = await this.readFolders();
      const waiting = was.queue.filter((q) => !(q.conflict && answers.includes(q.id))).map((q) => (q.state === 'held' ? { ...q, state: 'queued' as const } : q));
      let op: FolderOp = asked.kind === 'operation' ? { kind: 'operation', changes: distinct(asked.changes) } : asked;
      if (op.kind === 'undelete') {
        const { of } = op;
        const operationId = this.deletions.get(of);
        // deleted, and this device does not know by what: another one was faster, or it is long ago
        if (operationId === undefined && !was.queue.some((q) => q.id === of)) return { refused: 'not_found' };
        op = operationId === undefined ? op : { ...op, operationId };
      }
      if (op.kind === 'undo') { // pressed twice: one undo
        const { operationId } = op;
        const same = was.queue.find((q) => q.op.kind === 'undo' && q.op.operationId === operationId);
        if (same) return { id: same.id, notPinned: [] };
      }
      if (op.kind === 'revert') {
        const { of } = op;
        const same = was.queue.find((q) => q.op.kind === 'revert' && q.op.of === of);
        if (same) return { id: same.id, notPinned: [] };
        const own = waiting.find((q) => q.id === of && q.op.kind === 'operation');
        if (own?.state === 'queued') {
          await this.writeFolders(was, was.server, waiting.filter((q) => q !== own), undefined, forgotten(was.log, (o) => o.id === of));
          return { id: of, notPinned: [] };
        }
        const operationId = was.log.ops.find((o) => o.id === of)?.operationId;
        if (!own && operationId === undefined) return { refused: 'not_found' }; // taken back already, refused, or long ago
        op = operationId === undefined ? op : { ...op, operationId };
      }
      if (op.kind === 'filter' && !(readFilter(op.base)?.editable && readFilter(op.definition)?.editable)) return { refused: 'not_editable' };
      const now = seen(was.server, waiting, was.log);
      const r = applyFolderOp(now, op);
      if (r.refused !== undefined) return { refused: r.refused };
      const entry: QueuedFolderOp = {
        seq: (was.queue.at(-1)?.seq ?? 0) + 1, id: crypto.randomUUID(), opKey: crypto.randomUUID(), op, conflict: false, attempts: 0, notBefore: null, pauseUntil: null,
        state: held && op.kind === 'operation' ? 'held' : 'queued', ...named(op, now),
      };
      let queue = queued(was.server, waiting, entry, was.log);
      // not through `queued`: a setting from before the deletion must not take it, and both are kept in one write
      const place = r.notPinned.length > 0 || now.list.some((f) => 'folder' in op && f.folder_id === op.folder) ? null : pinPlaceOf(op);
      if (place) queue = [...queue, { ...entry, seq: entry.seq + 1, id: crypto.randomUUID(), opKey: crypto.randomUUID(), op: place }];
      const folder = op.kind === 'delete' ? numbered(now).find((f) => f.folder_id === op.folder) : undefined;
      const undo = op.kind === 'operation' ? wayBack(entry) : folder && { undo: {
        kind: 'undelete' as const, folder: folder.folder_id, of: entry.id, was: folder,
        messages: this.db.selectArrays('SELECT m.message_id FROM folder_placements p JOIN messages m ON m.id = p.message WHERE p.placed = 1 AND p.folder_id = ?', [folder.folder_id]).map(([id]) => String(id)),
      } };
      await this.writeFolders(was, was.server, queue);
      return { id: queue.find((q) => q.opKey === entry.opKey)?.id ?? entry.id, notPinned: r.notPinned, ...undo };
    });
  }

  /**
   * The question after a held move ended (P26.05): it is sent as it is, or as `changes`, the move together with what the user chose. Those
   * replace it whole or are refused whole, and then the message is back where it was. `not_held`: it was released before.
   */
  answerFolderOp(id: string, changes?: readonly FolderPatch[]): Promise<EnqueuedFolderOp> {
    return this.serial(async () => {
      const was = await this.readFolders();
      const own = was.queue.find((q) => q.id === id && q.state === 'held');
      if (!own) return { refused: 'not_held' };
      const others = was.queue.filter((q) => q !== own);
      const op: FolderOp = changes === undefined ? own.op : { kind: 'operation', changes: distinct(changes) };
      const now = seen(was.server, others, was.log);
      const r = applyFolderOp(now, op);
      if (r.refused !== undefined && changes !== undefined) {
        await this.writeFolders(was, was.server, others);
        return { refused: r.refused };
      }
      // what cannot count here any more is refused by the server, which says why
      const next: QueuedFolderOp = { ...own, op, state: 'queued', ...named(op, now) };
      await this.writeFolders(was, was.server, [...others, next]);
      return { id, notPinned: r.refused === undefined ? r.notPinned : [], ...wayBack(next) };
    });
  }

  /** The waiting operations in order, with the saved filters that wait for an answer. */
  listFolderOps(): Promise<QueuedFolderOp[]> {
    return this.serial(() => this.readFolderOps());
  }

  /**
   * The next operation to send, or none: one goes after the other, and one that waits holds the later ones back. `woken`: the
   * connection is back, which ends every wait the server did not ask for. A saved filter gets its request here, from what the
   * server has now; one that needs an answer of the user is set aside (`changed`). The answer has the entry as it was: `queued` = this is
   * its first request that can arrive.
   */
  claimFolderOp(now: string, woken = false): Promise<{ op: QueuedFolderOp | null; changed: boolean }> {
    return this.serial(async () => {
      const was = await this.readFolders();
      let { queue } = was;
      const changed = (log = was.log) => (queue !== was.queue || log !== was.log) && this.writeFolders(was, was.server, queue, undefined, log);
      /** An edit was set aside: no folder looks different, but its line says that a change waits. */
      let asks = false;
      const take = async (q: QueuedFolderOp) => {
        // written before the request leaves: from now on the server may know it
        queue = queue.map((o) => (o.seq === q.seq && o.state !== 'sending' ? { ...q, state: 'sending' } : o));
        const log = q.state === 'sending' ? was.log : leaving(was.log, q, { ...was.server, placements: serverPlacesOf(this.db, q.op) });
        const other = await changed(log);
        return { op: q, changed: other || asks };
      };
      for (const q of was.queue) {
        if (q.conflict || q.state === 'held') continue;
        const wait = woken ? q.pauseUntil : q.notBefore;
        if (wait !== null && wait > now) break;
        // before the request leaves: its result can come with the sync before its answer does
        if ((q.op.kind === 'undo' || q.op.kind === 'revert') && !this.undoing.has(q.id)) this.undoing.set(q.id, serverPlaces(this.db));
        if (q.op.kind !== 'filter' || q.sent) return take(q);
        const { op } = q;
        const folder = was.server.list.find((f) => f.folder_id === op.folder);
        // Not on the server any more: it says so itself.
        const definition = folder ? mergedFilter(op, folder.definition) : op.definition;
        const next: QueuedFolderOp = definition === null ? { ...q, conflict: true } : { ...q, sent: { definition, revision: folder?.revision ?? 1 } };
        queue = queue.map((o) => (o === q ? next : o));
        if (!next.conflict) return take(next);
        asks = true;
      }
      const other = await changed();
      return { op: null, changed: other || asks };
    });
  }

  /**
   * What became of the request with this key. A refused operation goes, and with a folder that could not be made the later ones
   * that name it (`dropped`), or with its undo that waits; `back`: so many messages are back where they were. An answer to a request that a newer setting took the place of still says what the server has. For an
   * undo it says what became of the messages.
   */
  settleFolderOp(opKey: string, outcome: FolderOpOutcome): Promise<{ changed: boolean; dropped: FolderOp[]; back?: number; undone?: UndoneMessages }> {
    return this.serial(async () => {
      const was = await this.readFolders();
      const { server } = was;
      const own = was.queue.find((q) => q.opKey === opKey);
      const put = (q: QueuedFolderOp) => this.writeFolders(was, server, was.queue.map((o) => (o === own ? q : o)));
      if (outcome.type === 'done') {
        const r = own && applyFolderOp(server, own.op);
        const now = answered(r === undefined || r.refused !== undefined ? server : { ...r.state, placements: server.placements }, outcome.folders ?? []);
        const { operationId } = outcome;
        const undone = own?.op.kind === 'undo' || own?.op.kind === 'revert' ? { undone: undoneMessages(this.db, this.undoing.get(own.id) ?? serverPlaces(this.db), outcome.placements ?? []) } : {};
        if (own) this.undoing.delete(own.id);
        if (own?.op.kind === 'delete' && operationId !== undefined) this.deletions.set(own.id, operationId);
        const back = own?.op.kind === 'undelete' ? own.op.folder : null;
        const unpinned = back !== null && !now.pins.includes(back); // no place was free there
        const rest = was.queue.filter((q) => q !== own && !(unpinned && placesPin(q.op, back)))
          .map((q) => (operationId !== undefined && (q.op.kind === 'undelete' || q.op.kind === 'revert') && q.op.of === own?.id ? { ...q, op: { ...q.op, operationId } } : q));
        const changed = await this.writeFolders(was, now, rest, () => {
          if (own?.op.kind === 'delete') clearServerFolderTx(this.db, own.op.folder);
          writeServerPlacementsTx(this.db, outcome.placements ?? []);
        }, own ? logAfter(was.log, own, outcome, undoneIn(was.queue)) : was.log);
        return { changed, dropped: [], ...undone };
      }
      if (!own) return { changed: false, dropped: [] };
      if (outcome.type === 'refused') {
        this.undoing.delete(own.id);
        const { queue, dropped } = withoutRefused(was.queue, own);
        const back = movedBack(this.db, own.op, queue);
        return { changed: await this.writeFolders(was, server, queue, undefined, forgotten(was.log, (o) => o.id === own.id)), dropped, ...(back > 0 ? { back } : {}) };
      }
      if (outcome.type === 'stale') {
        const { sent: _sent, ...rest } = own;
        void _sent;
        return { changed: await put({ ...rest, state: 'queued', opKey: crypto.randomUUID(), notBefore: outcome.notBefore ?? null, pauseUntil: null }), dropped: [] };
      }
      const { notBefore, pauseUntil = null, uncounted, unsent = false } = outcome;
      return { changed: await put({ ...own, state: unsent ? 'queued' : own.state, attempts: own.attempts + (uncounted ? 0 : 1), notBefore, pauseUntil }), dropped: [] };
    });
  }

  // ── What is in them (P25.06, folderMembers.ts) ──────────────────────────────────────────────────────────────────

  /**
   * A page of one of the user's folders over every active mailbox or one, newest first, keyset-paged like `listInbox`: what its
   * filter matches and the user put nowhere, and what the user put there. Never Spam, Trash or mail that was only sent; the
   * Screener as in All Inbox; `snoozed` = what the live snoozes hide.
   */
  listUserFolder(q: UserFolderQuery): Promise<StoredMessage[]> {
    return this.serial(async () => {
      const page = userFolderPage(this.db, q, Math.min(Math.max(1, Math.floor(q.limit ?? DEFAULT_PAGE)), MAX_PAGE), (await this.readScreener()).since);
      if (page.length === 0) return [];
      const why = new Map(page.map((p) => [p.id, { byHand: p.byHand, folders: p.folders }]));
      const rows = this.db.selectArrays(`SELECT ${MSG_COLS} FROM ${MSG_FROM} WHERE m.id IN (SELECT value FROM json_each(?))
        ORDER BY m.received_at DESC, m.message_id DESC`, [JSON.stringify(page.map((p) => p.id))]);
      return Promise.all(rows.map(async (r) => ({ ...await this.toMessage(r), userFolders: why.get(Number(r[0])) ?? NOWHERE_ELSE })));
    });
  }

  /** How many messages lie in one of the user's folders, read ones and snoozed ones too, over every active mailbox. */
  countUserFolder(folderId: string): Promise<number> {
    return this.serial(async () => messagesInFolder(this.db, folderId, (await this.readScreener()).since));
  }

  /** How many messages the filter of this folder holds that Primary shows now (P26.04): what its pin kept away. `snoozed` as in `listInbox`. */
  countFolderInPrimary(folderId: string, snoozed?: HiddenMail): Promise<number> {
    return this.serial(async () => {
      const { where, bind } = inboxWhere(snoozed ? { snoozed } : {}, 'primary', (await this.readScreener()).since);
      return Number(this.db.selectValue(`SELECT count(*) FROM ${MSG_FROM} WHERE m.id IN (SELECT message FROM folder_matches WHERE folder_id = ?)
        AND NOT ${PLACED} AND ${where}`, [folderId, ...bind]));
    });
  }

  /** Who wrote the mail that the user's folders can hold, with the number of messages: what a new folder is suggested from. */
  listSenders(): Promise<{ address: string; messages: number }[]> {
    return this.serial(async () => {
      const rows = this.db.selectArrays(`SELECT c.addr_key, c.info, count(*) FROM correspondents c
          JOIN message_correspondents mc ON mc.correspondent = c.id AND mc.role = 'from' JOIN messages m ON m.id = mc.message
          LEFT JOIN message_overlay o ON o.message = m.id
        WHERE ${IN_USER_FOLDER} AND ${ACTIVE_ACCOUNT} GROUP BY c.id`);
      return Promise.all(rows.map(async ([key, info, n]) => {
        const { address } = await unsealJson<{ address: string }>(this.keys, `correspondents:${String(key)}`, asBytes(info) ?? new Uint8Array());
        return { address, messages: Number(n) };
      }));
    });
  }

  /** Unread messages of each of the user's folders over every active mailbox, by the clause of `listUserFolder`. */
  userFolderCounts(snoozed?: HiddenMail): Promise<Record<string, number>> {
    return this.serial(async () => unreadByFolder(this.db, (await this.readScreener()).since, snoozed));
  }

  /** In which lists the message is now (P26.02): Primary and the user's folders, by the clauses of their lists; null = it is gone. */
  mailPlace(messageId: string): Promise<MailPlace | null> {
    return this.serial(async () => {
      if (this.db.selectValue('SELECT 1 FROM messages WHERE message_id = ?', [messageId]) === undefined) return null;
      const { since } = await this.readScreener();
      const { where, bind } = inboxWhere({}, 'primary', since);
      const primary = this.db.selectValue(`SELECT 1 FROM ${MSG_FROM} WHERE m.message_id = ? AND ${where}`, [messageId, ...bind]) !== undefined;
      return { primary, ...foldersOfMessage(this.db, messageId, this.foldersOff() ? [] : await this.readFilters(), since) };
    });
  }

  /** The same for the messages of a move by hand (P26.06): what the Move menu offers for them, and where a move took them from. One that is gone has no entry. */
  mailSpots(messageIds: readonly string[]): Promise<Record<string, MailSpot>> {
    return this.serial(async () => {
      const { since } = await this.readScreener();
      const ids = JSON.stringify(messageIds);
      const { where, bind } = inboxWhere({}, 'primary', since);
      const read = (sql: string, more: readonly SqlValue[] = []) => this.db.selectArrays(sql, [ids, ...more]).map(([id]) => String(id));
      const primary = new Set(read(`SELECT m.message_id FROM ${MSG_FROM} WHERE m.message_id IN (SELECT value FROM json_each(?)) AND ${where}`, bind));
      const folders = foldersOfMessages(this.db, messageIds, since);
      return Object.fromEntries(read('SELECT message_id FROM messages WHERE message_id IN (SELECT value FROM json_each(?))')
        .map((id) => [id, { primary: primary.has(id), folders: folders.get(id) ?? [] }]));
    });
  }

  /** The mail of some senders for the question after a move by hand (P26.07). */
  senderMail(ask: SenderMailAsk): Promise<SenderMailAnswer> {
    return this.serial(async () => {
      const filters = ask.questions.map((q) => (q.definition === null ? null : readFilter(q.definition)?.definition ?? null));
      const found = new Map<number, Writer>();
      await Promise.all(writers(this.db).map(async ({ id, key, info }) => {
        const writer = this.writers.get(key) ?? writerOf((await unsealJson<{ address: string }>(this.keys, `correspondents:${key}`, info)).address);
        this.writers.set(key, writer);
        if (writer !== null && ask.questions.some((q) => covers(q.sender, writer.sender))) found.set(id, writer);
      }));
      const { since } = await this.readScreener();
      const all = mailOfSenders(this.db, [...found.keys()], ask.source, since);
      const envelope = async (id: number, messageId: string): Promise<Pick<MessageEnvelope, 'sender' | 'subject'> | null> => {
        const blob = asBytes(this.db.selectValue('SELECT envelope FROM messages WHERE id = ?', [id]));
        return blob === null ? null : unsealJson<MessageEnvelope>(this.keys, `messages:${messageId}`, blob);
      };
      const more = filters.some(asksMore);
      const toCc = filters.some(asksToCc);
      const rows = await Promise.all(all.map(async ([writer, rid, mid, account, received, size, attachments, placed, folder, matches, inbox, pinned]): Promise<SenderRow> => {
        const [id, messageId, own] = [Number(rid), String(mid), found.get(Number(writer)) as Writer];
        const mail = more ? await envelope(id, messageId) : null;
        // who wrote it is read once for all of their mail
        const facts = { ...mailFacts({
          accountId: String(account), receivedAt: String(received), size: Number(size), subject: mail?.subject,
          hasAttachment: attachments === null ? undefined : Number(attachments) === 1, ...(toCc ? { toCc: await this.readAddresses(id, messageId, ['to', 'cc']) } : {}),
        }), from: own.from };
        return {
          writer: own.sender, messageId, receivedAt: String(received), placed: Number(placed) === 1, folder: folder === null ? null : String(folder), inSource: Number(matches) === 1,
          inbox: Number(inbox) === 1, pinned: JSON.parse(String(pinned)) as string[],
          takes: (d) => evaluate(d, facts).in,
        };
      }));
      const releases = releasable(ask, rows);
      const senders = await Promise.all(ask.questions.map(async (q) => {
        const n = countSender(q, ask, rows, releases);
        return { ...n, latest: await Promise.all(n.latest.map(async (messageId) => {
          const row = all.find((r) => r[2] === messageId);
          return { messageId, subject: (await envelope(Number(row?.[1]), messageId))?.subject ?? '', receivedAt: String(row?.[4]) };
        })) };
      }));
      return { senders, inPrimary: alsoInPrimary(ask, rows, releases), partial: mailArrives(this.db, false) };
    });
  }

  /** How much of the mail each filter has seen: until it is `complete`, a number reads "at least". */
  folderScanProgress(): Promise<FolderScanProgress[]> {
    return this.serial(async () => scanProgress(this.db, new Set((await this.readFilters()).filter(asksForAttachments).map((f) => f.folderId))));
  }

  /**
   * One step of the scan (sync/folderScan.ts): messages whose facts changed, else the next `limit` messages for the filters that
   * have not seen them. Its place is stored, so it goes on after a restart; other calls get their turn between two steps.
   */
  scanFolderChunk(limit: number): Promise<ScanChunk> {
    return this.serial(async () => {
      const filters = await this.readFilters();
      const step = nextScanStep(this.db, filters, Math.max(1, Math.floor(limit)));
      if (step === null) return { more: false, scanned: false, changed: false };
      const toCc = step.filters.some((f) => f.toCc);
      const found = new Map(await Promise.all(step.rows.map(async ([rid, mid, account, received, size, attachments, blob]) => {
        const [id, messageId, envelope] = [Number(rid), String(mid), asBytes(blob)];
        if (envelope === null) return [id, new Set<string>()] as const;
        const { sender, subject } = await unsealJson<MessageEnvelope>(this.keys, `messages:${messageId}`, envelope);
        return [id, foldersOfMail(step.filters, mailFacts({
          accountId: String(account), receivedAt: String(received), size: Number(size), from: sender, subject,
          hasAttachment: attachments === null ? undefined : Number(attachments) === 1,
          ...(toCc ? { toCc: await this.readAddresses(id, messageId, ['to', 'cc']) } : {}),
        }))] as const;
      })));
      const changed = transaction(this.db, () => writeScanStepTx(this.db, step, found));
      return { more: true, scanned: step.range !== null, changed };
    });
  }

  /**
   * One step of the preview of a filter (P25.08): what saving `definition` in the folder (null = a new one) would do to the
   * messages before `before`. Nothing is written; the page asks step by step, so other calls get their turn.
   */
  previewFolderChunk(definition: string, folderId: string | null, before: number | null, limit: number): Promise<PreviewChunk> {
    return this.serial(async () => {
      const own = folderId === null ? undefined : this.db.selectArrays('SELECT body, paused_at FROM user_folders WHERE folder_id = ? AND shown = 1', [folderId])[0];
      const now = own ? (await unsealJson<Pick<UserFolder, 'definition'>>(this.keys, `user_folders:${String(folderId)}`, asBytes(own[0]) ?? new Uint8Array())).definition : null;
      const paused = own?.[1] === undefined || own[1] === null ? null : String(own[1]);
      const next = folderFilter('', definition, paused);
      const old = now === null ? null : folderFilter('', now, paused);
      const size = Math.max(1, Math.floor(limit));
      const rows = previewStep(this.db, (await this.readScreener()).since, before, size);
      const n = { now: 0, in: 0, out: 0, blocked: 0, byHand: 0 };
      const kept = { in: 0, out: 0, stay: 0 };
      const shown: PreviewRow[] = [];
      const toCc = next.toCc || old?.toCc === true;
      const read = await Promise.all(rows.map(async (row) => {
        const [rid, mid, account, received, bytes, attachments, blob] = row;
        const envelope = asBytes(blob);
        if (envelope === null) return null;
        const messageId = String(mid);
        const { sender, subject } = await unsealJson<MessageEnvelope>(this.keys, `messages:${messageId}`, envelope);
        return { sender, subject, facts: mailFacts({
          accountId: String(account), receivedAt: String(received), size: Number(bytes), from: sender, subject,
          hasAttachment: attachments === null ? undefined : Number(attachments) === 1,
          ...(toCc ? { toCc: await this.readAddresses(Number(rid), messageId, ['to', 'cc']) } : {}),
        }) };
      }));
      rows.forEach(([, mid, account, received, , , , inList, blocked, placed, where], i) => {
        const mail = read[i];
        const is = mail ? evaluate(next.definition, mail.facts, paused) : { in: false, by: null };
        const at = { shown: Number(inList) === 1, blocked: Number(blocked) === 1, placed: Number(placed) === 1, here: folderId !== null && where === folderId };
        const what = previewOf(at, is, mail !== null && mail !== undefined && old !== null && evaluate(old.definition, mail.facts, paused).in);
        if (what === null) return;
        if (what === 'blocked' || what === 'byHand') {
          n[what]++;
          return;
        }
        if (what !== 'in') n.now++;
        if (what !== 'stay') n[what]++;
        if (++kept[what] > PREVIEW_ROWS) return;
        shown.push({ messageId: String(mid), accountId: String(account), receivedAt: String(received), sender: mail?.sender ?? '', subject: mail?.subject ?? '', change: what, by: at.placed ? null : is.by });
      });
      const last = rows.length < size;
      return { ...n, rows: shown, next: last ? null : Number(rows.at(-1)?.[0]), partial: last && mailArrives(this.db, [next, old].some((f) => f !== null && asksForAttachments(f))) };
    });
  }

  /** The filters of the folders the user sees, read once until one changes. */
  private async readFilters(): Promise<readonly FolderFilter[]> {
    if (this.filters === null) {
      const rows = this.db.selectArrays('SELECT u.folder_id, u.body, u.paused_at FROM user_folders u JOIN folder_scans s ON s.folder_id = u.folder_id WHERE u.shown = 1');
      this.filters = await Promise.all(rows.map(async ([id, body, paused]) => {
        const { definition } = await unsealJson<Pick<UserFolder, 'definition'>>(this.keys, `user_folders:${String(id)}`, asBytes(body) ?? new Uint8Array());
        return folderFilter(String(id), definition, paused === null ? null : String(paused));
      }));
    }
    return this.filters;
  }

  private async readFolderOps(): Promise<QueuedFolderOp[]> {
    const rows = this.db.selectArrays('SELECT seq, op_key, op, conflict, attempts, not_before, pause_until, state FROM pending_folder_ops ORDER BY seq');
    return Promise.all(rows.map(async ([seq, key, op, conflict, attempts, notBefore, pauseUntil, state]) => ({
      ...await unsealJson<SealedOp>(this.keys, `pending_folder_ops:${String(key)}`, asBytes(op) ?? new Uint8Array()),
      seq: Number(seq), opKey: String(key), conflict: Number(conflict) === 1, attempts: Number(attempts),
      notBefore: notBefore === null ? null : String(notBefore), pauseUntil: pauseUntil === null ? null : String(pauseUntil),
      state: String(state) as FolderOpState,
    })));
  }

  /** What the server said last, without the places of messages, the queue, and what this device sent. */
  private async readFolders(): Promise<{ server: Folders; queue: QueuedFolderOp[]; log: FolderLog }> {
    const rows = this.db.selectArrays('SELECT folder_id, server_body FROM user_folders WHERE server_body IS NOT NULL');
    const folders = await Promise.all(rows.map(([id, body]) =>
      unsealJson<UserFolder>(this.keys, `user_folders.server:${String(id)}`, asBytes(body) ?? new Uint8Array())));
    const log = readSetting(this.db, FOLDER_LOG_SETTING);
    return { server: foldersOf(folders), queue: await this.readFolderOps(), log: log === null ? NO_LOG : await unsealJson<FolderLog>(this.keys, `settings:${FOLDER_LOG_SETTING}`, log) };
  }

  /** The same while something waits, for a sync page to apply the queue again on the places it wrote. */
  private async waitingFolders(): Promise<{ server: Folders; queue: QueuedFolderOp[]; log: FolderLog } | null> {
    return this.db.selectValue('SELECT 1 FROM pending_folder_ops WHERE conflict = 0 LIMIT 1') === undefined ? null : this.readFolders();
  }

  /**
   * Writes the server's part, the queue and what the user sees of them in one transaction; `inTx` writes the places the server
   * has. Whether the folders the user sees changed. A filter that waits for an answer goes with its folder.
   */
  private async writeFolders(was: { server: Folders; queue: readonly QueuedFolderOp[]; log: FolderLog }, server: Folders, waiting: readonly QueuedFolderOp[], inTx: () => void = () => undefined, log = was.log): Promise<boolean> {
    const byId = (s: Folders) => new Map(numbered(s).map((f) => [f.folder_id, f]));
    const here = new Set(server.list.map((f) => f.folder_id));
    const queue = waiting.filter(({ conflict, op }) => !conflict || op.kind !== 'filter' || here.has(op.folder));
    const [serverWas, serverNow] = [byId(was.server), byId(server)];
    const [seenWas, seenNow] = [byId(seen(was.server, was.queue, was.log)), byId(seen(server, queue, log))];
    let changed = false;
    const rows: [string, SqlValue[] | null][] = [];
    const filtered = new Map<string, boolean>();
    for (const id of new Set([...serverWas.keys(), ...serverNow.keys(), ...seenWas.keys(), ...seenNow.keys()])) {
      const [own, shown] = [serverNow.get(id), seenNow.get(id)];
      const other = JSON.stringify(shown) !== JSON.stringify(seenWas.get(id));
      changed ||= other;
      const before = seenWas.get(id);
      if (shown?.definition !== before?.definition || shown?.paused_at !== before?.paused_at) filtered.set(id, shown !== undefined && hasFilter(shown.definition));
      if (!other && JSON.stringify(own) === JSON.stringify(serverWas.get(id))) continue;
      const f = shown ?? own;
      rows.push([id, f === undefined ? null : [
        id, Number(shown !== undefined), await sealJson(this.keys, `user_folders:${id}`, { name: f.name, definition: f.definition }), f.icon, f.color, f.position,
        f.pin_position ?? null, f.paused_at ?? null, Number(f.notify), f.revision, own ? await sealJson(this.keys, `user_folders.server:${id}`, own) : null,
      ]]);
    }
    const gone = was.queue.filter((q) => !queue.includes(q));
    const added = await Promise.all(queue.filter((q) => !was.queue.includes(q)).map(async ({ seq, opKey, conflict, attempts, notBefore, pauseUntil, state, ...op }): Promise<SqlValue[]> =>
      [seq, opKey, await sealJson(this.keys, `pending_folder_ops:${opKey}`, op satisfies SealedOp), Number(conflict), attempts, notBefore, pauseUntil, state]));
    const sent = log === was.log ? null : await sealJson(this.keys, `settings:${FOLDER_LOG_SETTING}`, log);
    transaction(this.db, () => {
      for (const [id, row] of rows) {
        run(this.db, 'DELETE FROM user_folders WHERE folder_id = ?', [id]);
        if (row) {
          run(this.db, `INSERT INTO user_folders (folder_id, shown, body, icon, color, position, pin_position, paused_at, notify, revision, server_body)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, row);
        }
      }
      for (const q of gone) run(this.db, 'DELETE FROM pending_folder_ops WHERE seq = ?', [q.seq]);
      for (const row of added) {
        run(this.db, 'INSERT INTO pending_folder_ops (seq, op_key, op, conflict, attempts, not_before, pause_until, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', row);
      }
      if (sent) writeSetting(this.db, FOLDER_LOG_SETTING, sent);
      for (const [id, has] of filtered) filterChangedTx(this.db, id, has);
      inTx();
      projectPlacementsTx(this.db, server, queue, log);
    });
    if (filtered.size > 0) this.filters = null;
    return changed;
  }

  /**
   * Records a desired-state action (P6.05, blueprint §8.4): the outbox row and the optimistic projection commit in
   * one transaction; nothing waits for the network. A repeat of the same action ID with the same payload returns
   * the first action.
   */
  enqueueAction(n: NewAction, now: string = new Date().toISOString()): Promise<LocalAction> {
    return this.serial(async () => {
      const actionId = n.actionId ?? crypto.randomUUID();
      const valid = validateNewAction(this.db, n, actionId);
      const sealed = await sealJson(this.keys, `pending_actions:${actionId}`, requestOf(valid));
      return transaction(this.db, () => enqueueActionTx(this.db, actionId, valid, sealed, now));
    });
  }

  /** The outbox, oldest first per account (rolled-back actions included until retried or dismissed). */
  listActions(accountId?: string): Promise<LocalAction[]> {
    return this.serial(() => listActionsTx(this.db, accountId));
  }

  /** Claims the next sendable action of every account (per-account order) and returns it with its request body. */
  claimNextActions(now: string = new Date().toISOString()): Promise<ClaimedAction[]> {
    return this.serial(async () => {
      const claimed = transaction(this.db, () => claimNextTx(this.db, now));
      return Promise.all(claimed.map(async (action) => {
        const blob = asBytes(this.db.selectValue('SELECT payload FROM pending_actions WHERE action_id = ?', [action.actionId]));
        const request = await unsealJson<MailActionRequest>(this.keys, `pending_actions:${action.actionId}`, blob ?? new Uint8Array());
        return { action, request };
      }));
    });
  }

  /** Applies what the backend answered (or an operation poll) to an action; a stale outcome is ignored (null). */
  settleAction(actionId: string, outcome: ActionOutcome, now: string = new Date().toISOString()): Promise<LocalAction | null> {
    return this.serial(() => transaction(this.db, () => settleActionTx(this.db, actionId, outcome, now)));
  }

  /** The waiting actions of an account are due at once, except those the server told to wait (P22.34); how many. */
  wakeActions(accountId: string, now: string = new Date().toISOString()): Promise<number> {
    return this.serial(() => transaction(this.db, () => wakeActionsTx(this.db, accountId, now)));
  }

  /** After a complete read of the feed begun at `readFrom`: confirmed actions it should have shown long ago go (P22.34); how many. */
  dropConfirmed(accountId: string, readFrom: string, now: string = new Date().toISOString()): Promise<number> {
    return this.serial(() => transaction(this.db, () => dropConfirmedTx(this.db, accountId, readFrom, now)));
  }

  /** The user's retry of a rolled-back action (FAILED / CONFLICT / UNKNOWN_OUTCOME). */
  retryAction(actionId: string, now: string = new Date().toISOString()): Promise<LocalAction> {
    return this.serial(() => transaction(this.db, () => retryActionTx(this.db, actionId, now)));
  }

  /** Removes a rolled-back action the user dismissed. */
  dismissAction(actionId: string): Promise<void> {
    return this.serial(() => transaction(this.db, () => dismissActionTx(this.db, actionId)));
  }

  /**
   * The user's undo of an action (P11.06, docs/product/ux.md "Mail actions and undo"), atomically: an action the
   * backend has no record of is cancelled (removed from the outbox, its projection gone); a rolled-back one the backend
   * never took is dismissed; one already sent or reconciled cannot be recalled, so new desired-state actions restore the
   * state the user saw before it (`compensationFor`), queued behind it in per-account order. One that waits or failed
   * but may be done, or done for some of its messages (`maybeApplied`; P20.21, P20.24), is removed and restored the
   * same way, with one action per message: the backend refuses a whole action that names a message it no longer has, and
   * that must not keep the others where they are. `labelStays`: the messages that keep the label a move gave them (P22.33).
   */
  undoAction(u: UndoRequest, now: string = new Date().toISOString()): Promise<{ outcome: UndoOutcome; actions: LocalAction[]; labelStays?: string[] }> {
    return this.serial(async () => {
      const a = readAction(this.db, u.actionId);
      if (a && a.accountId !== u.accountId) throw new Error('local store: undo names another mailbox');
      const maybeDone = a !== null && maybeApplied(a);
      if (a && !maybeDone && CANCELLABLE_STATES.includes(a.state)) {
        transaction(this.db, () => cancelActionTx(this.db, u.actionId));
        return { outcome: 'cancelled' as const, actions: [] };
      }
      if (a && !maybeDone && ROLLED_BACK_STATES.includes(a.state)) {
        transaction(this.db, () => dismissActionTx(this.db, u.actionId));
        return { outcome: 'dismissed' as const, actions: [] };
      }
      const { actions: back, labelStays } = compensationFor(this.db, u);
      const plans = (maybeDone ? back.flatMap((n) => n.messageIds.map((id) => ({ ...n, messageIds: [id] }))) : back).map((n) => {
        const actionId = crypto.randomUUID();
        return { actionId, valid: validateNewAction(this.db, n, actionId) };
      });
      const sealed = await Promise.all(plans.map((p) => sealJson(this.keys, `pending_actions:${p.actionId}`, requestOf(p.valid))));
      const actions = transaction(this.db, () => {
        if (a && maybeDone && CANCELLABLE_STATES.includes(a.state)) cancelActionTx(this.db, u.actionId);
        if (a && maybeDone && ROLLED_BACK_STATES.includes(a.state)) dismissActionTx(this.db, u.actionId);
        return plans.map((p, i) => enqueueActionTx(this.db, p.actionId, p.valid, sealed[i] as Uint8Array, now));
      });
      return { outcome: 'compensated' as const, actions, ...(labelStays.length === 0 ? {} : { labelStays }) };
    });
  }

  /**
   * Saves a draft (sealed). A draft already queued for sending is not editable until cancelled. The number of its content
   * and what is known about the provider's copy stay with it (P21.05).
   */
  saveDraft(d: DraftInput, now: string = new Date().toISOString()): Promise<LocalDraft> {
    return this.serial(() => this.putDraft(d, now));
  }

  /**
   * Another mailbox sends this draft (P21.07): it is saved under its new ID there, and only then the drafts it came from
   * (`from`) are deleted without Undo, so their provider copies go to Trash (`sync/draftDeletes.ts`). A draft of `from`
   * that was never saved, or is no longer editable, is left as it is.
   */
  moveDraft(from: readonly string[], d: DraftInput, now: string = new Date().toISOString()): Promise<LocalDraft> {
    return this.serial(async () => {
      const moved = await this.putDraft(d, now);
      for (const id of from) {
        const old = id === moved.draftId ? null : await this.readDraft(id);
        if (old?.status === 'draft') await this.writeDraft({ ...old, status: 'deleted', claimedAt: null, deleteAfter: now });
      }
      return moved;
    });
  }

  private async putDraft(d: DraftInput, now: string): Promise<LocalDraft> {
    const clean = checkDraft(d);
    const prev = await this.readDraft(clean.draftId);
    if (prev && prev.accountId !== clean.accountId) throw new DraftError('unknown_draft', 'draft belongs to another account');
    if (prev && prev.status !== 'draft') throw new DraftError('not_editable');
    const edit = prev ? (prev.edit ?? 0) + (sameContent(prev, clean) ? 0 : 1) : 1;
    const draft: LocalDraft = {
      ...clean, status: 'draft', sendKey: null, queuedAt: null, updatedAt: now, edit, ...(prev?.provider ? { provider: prev.provider } : {}),
    };
    await this.writeDraft(draft);
    return draft;
  }

  /**
   * P21.05: what a save at the provider's Drafts reached, with where it holds the files (`placed`). The content and its
   * number stay as they are, so an edit made meanwhile is still to be saved. An unknown draft is ignored.
   */
  recordDraftProvider(draftId: string, provider: DraftProvider, placed: readonly Pick<DraftAttachment, 'key' | 'part'>[] = []): Promise<void> {
    return this.serial(async () => {
      const prev = await this.readDraft(draftId);
      if (!prev) return;
      const attachments = placedAt(prev.attachments, placed);
      await this.writeDraft({ ...prev, provider, ...(attachments ? { attachments } : {}) });
    });
  }

  /**
   * P23.18: the same before a request of that save goes out. Should the app end before the answer, the next save knows
   * by it that what the provider holds is this device's own. An unknown draft is ignored.
   */
  noteDraftSave(draftId: string, provider: DraftProvider, placed: readonly Pick<DraftAttachment, 'key' | 'part'>[] = []): Promise<void> {
    return this.serial(async () => {
      const note = await sealJson(this.keys, `draft_saves:${draftId}`, saveNote(provider, placed));
      run(this.db, 'INSERT OR REPLACE INTO draft_saves (draft_id, note) SELECT draft_id, ? FROM local_drafts WHERE draft_id = ?', [note, draftId]);
    });
  }

  /**
   * Queues a draft for sending (the user pressed Send; works offline). The first call sets one send key; a repeat
   * returns the same queued draft and key, so a double press or a retry after a crash never makes a second send.
   * `holdMs` is the Undo Send window (P12.02, at most MAX_SEND_HOLD_MS): no dispatcher claims the send before
   * `sendAfter`, so a cancel within the window always takes it back. The window starts when the message is stored
   * (P22.16), which takes seconds with a large file: so callers give no `now`, a fixed clock is for tests. Interrupted
   * before that, the send is still queued and starts its window at the next claim or open. The hold is stored, so it survives closing the
   * composer, going offline and restarts. `sendAt` (P12.10) schedules the send: the chosen time is stored with the
   * queued draft and sent as `send_at`; a scheduled send has no Undo Send hold (it waits for its time, cancellable).
   * A `sendAt` that is not a date is refused (`bad_send_time`), never turned into an immediate send.
   * P21.06: a draft whose provider copy was changed elsewhere is queued under a new draft ID (see the result): this
   * device's text is sent and the other version stays in the provider's Drafts.
   */
  queueSend(draftId: string, now?: string, holdMs = 0, sendAt: string | null = null): Promise<LocalDraft> {
    return this.serial(async () => {
      const prev = await this.readDraft(draftId);
      if (!prev) throw new DraftError('unknown_draft');
      const clock = () => now ?? new Date().toISOString();
      if (prev.status === 'pending_send') return holdUnstarted(prev) ? this.startHold(prev, clock()) : prev;
      if (prev.status === 'deleted') throw new DraftError('unknown_draft');
      if (prev.status !== 'draft') throw new DraftError('not_editable');
      checkSendable(prev);
      if (sendAt !== null && !Number.isFinite(Date.parse(sendAt))) throw new DraftError('bad_send_time');
      const at = sendAt === null ? null : new Date(Date.parse(sendAt)).toISOString();
      const hold = at === null && Number.isFinite(holdMs) ? Math.min(Math.max(Math.round(holdMs), 0), MAX_SEND_HOLD_MS) : 0;
      const pressed = clock();
      const queued: LocalDraft = {
        ...(prev.provider?.conflict ? newCopy(prev) : prev), ...NO_SEND,
        status: 'pending_send', sendKey: crypto.randomUUID(), queuedAt: pressed, updatedAt: pressed, holdMs: hold > 0 ? hold : null, sendAt: at,
      };
      await this.replaceDraft(prev.draftId, queued);
      if (hold === 0) return queued;
      try {
        return this.startHold(queued, clock());
      } catch {
        return queued; // the message is queued all the same: its window starts with the next claim
      }
    });
  }

  /** The Undo Send window of a stored send starts at `now` (P22.16): a small write, whatever the message holds. */
  private startHold(d: LocalDraft, now: string): LocalDraft {
    const sendAfter = new Date(Date.parse(now) + Math.min(d.holdMs ?? 0, MAX_SEND_HOLD_MS)).toISOString();
    run(this.db, 'INSERT OR REPLACE INTO send_holds (draft_id, send_after) VALUES (?, ?)', [d.draftId, sendAfter]);
    return { ...d, sendAfter };
  }

  /**
   * Takes a queued send back to an editable draft — only before a dispatcher has claimed it (P8.09) and before its
   * send request may have reached the backend: while a live claim holds it, or once a revision is pinned to its send
   * key (the send request is issued right after the pin; its answer may have been lost, or it may still be in flight
   * after the claim ran out), the send may already be on its way, so the cancel is refused (`not_editable`; undo is
   * then a cancel of the backend operation). The pin is dropped only when the backend definitely did not record it.
   */
  cancelSend(draftId: string, now: string = new Date().toISOString()): Promise<LocalDraft> {
    return this.serial(async () => {
      const prev = await this.readDraft(draftId);
      if (!prev || prev.status === 'deleted') throw new DraftError('unknown_draft');
      if (prev.status !== 'draft' && prev.status !== 'pending_send') throw new DraftError('not_editable');
      if (prev.status === 'pending_send' && (claimLive(prev, now) || typeof prev.sendRevision === 'number')) {
        throw new DraftError('not_editable');
      }
      const draft: LocalDraft = { ...prev, ...NO_SEND, status: 'draft', updatedAt: now };
      await this.writeDraft(draft);
      return draft;
    });
  }

  /**
   * The dispatcher claims a queued send (`sync/drafts.ts`): the current draft when it is still queued under
   * `sendKey`, its Undo Send hold is over and no other live claim holds it, else null (cancelled, sent, still held
   * or claimed elsewhere; a held send is picked up by a later run). A hold that never started starts now (P22.16).
   */
  claimSend(draftId: string, sendKey: string, now: string = new Date().toISOString()): Promise<LocalDraft | null> {
    return this.serial(async () => {
      const prev = await this.readDraft(draftId);
      if (!prev || prev.status !== 'pending_send' || prev.sendKey !== sendKey || claimLive(prev, now) || holdRunning(prev, now)) return null;
      if (holdUnstarted(prev)) {
        this.startHold(prev, now);
        return null;
      }
      const claimed: LocalDraft = { ...prev, claimedAt: now };
      await this.writeDraft(claimed);
      return claimed;
    });
  }

  /**
   * The provider's copy of a claimed send holds a version this device did not save (or is gone): the send goes on
   * under a new draft ID, as `queueSend` does for a known conflict, with its key and its claim. Null = it is not queued
   * under `sendKey` any more.
   */
  moveSend(draftId: string, sendKey: string): Promise<LocalDraft | null> {
    return this.serial(async () => {
      const prev = await this.readDraft(draftId);
      if (!prev || prev.status !== 'pending_send' || prev.sendKey !== sendKey) return null;
      const moved: LocalDraft = { ...newCopy(prev), sendRevision: null };
      await this.replaceDraft(draftId, moved);
      return moved;
    });
  }

  /**
   * Records the backend revision the send key is submitted with, before the send request; returns the recorded
   * revision (an earlier one wins), or null when the draft is no longer queued under `sendKey`.
   */
  pinSendRevision(draftId: string, sendKey: string, revision: number): Promise<number | null> {
    return this.serial(async () => {
      const prev = await this.readDraft(draftId);
      if (!prev || prev.status !== 'pending_send' || prev.sendKey !== sendKey) return null;
      if (typeof prev.sendRevision === 'number') return prev.sendRevision;
      // The dispatcher saved this content as `revision`: a cancelled send is edited from there (P21.05).
      await this.writeDraft({ ...prev, sendRevision: revision, provider: { revision, saved: prev.edit ?? 0 } });
      return revision;
    });
  }

  /** Ends a claim without a send (the draft stays queued, `waiting`); `unpin` also forgets the recorded revision, `code`: the refusal. */
  releaseSend(draftId: string, sendKey: string, unpin = false, code: string | null = null): Promise<void> {
    return this.serial(async () => {
      const prev = await this.readDraft(draftId);
      if (!prev || prev.status !== 'pending_send' || prev.sendKey !== sendKey) return;
      await this.writeDraft({ ...prev, claimedAt: null, waiting: true, waitCode: code, ...(unpin ? { sendRevision: null } : {}) });
    });
  }

  /**
   * The backend took the send (P21.06): the draft stays as `sending` with its operation, or takes the outcome when the
   * answer already has one. Null = it is not queued under `sendKey` any more.
   */
  finishSend(draftId: string, sendKey: string, answer: SendAnswer): Promise<SendOutcome | null> {
    return this.serial(async () => {
      const prev = await this.readDraft(draftId);
      if (!prev || prev.status !== 'pending_send' || prev.sendKey !== sendKey) return null;
      return this.takeOutcome(prev, answer);
    });
  }

  /** What became of a send the backend took (P21.06); null = no send on this device waits for that operation. */
  settleSend(draftId: string, answer: SendAnswer): Promise<SendOutcome | null> {
    return this.serial(async () => {
      const prev = await this.readDraft(draftId);
      if (!prev || (prev.status !== 'sending' && prev.status !== 'unknown') || prev.operationId !== answer.operationId) return null;
      return this.takeOutcome(prev, answer);
    });
  }

  /**
   * The backend refused a claimed send (P21.06): it is not tried again by itself. `maybeSent`: an earlier request of
   * this key got no answer, so the refusal does not prove that nothing was sent.
   */
  failSend(draftId: string, sendKey: string, code: string, maybeSent = false): Promise<void> {
    return this.serial(async () => {
      const prev = await this.readDraft(draftId);
      if (!prev || prev.status !== 'pending_send' || prev.sendKey !== sendKey) return;
      await this.writeDraft({ ...prev, status: maybeSent ? 'unknown' : 'failed', resultCode: code, claimedAt: null });
    });
  }

  /**
   * The user edits a send that failed or is uncertain (P21.06): a new draft with the same recipients, text and files
   * takes its place, under a new ID, so nothing of the old send can be sent or replayed with it.
   */
  reopenSend(draftId: string, now: string = new Date().toISOString()): Promise<LocalDraft> {
    return this.serial(async () => {
      const prev = await this.readDraft(draftId);
      if (!prev) throw new DraftError('unknown_draft');
      if (prev.status !== 'failed' && prev.status !== 'unknown') throw new DraftError('not_editable');
      const draft: LocalDraft = { ...newCopy(prev), ...NO_SEND, status: 'draft', updatedAt: now };
      await this.replaceDraft(draftId, draft);
      return draft;
    });
  }

  /** The user gives up a send that failed or is uncertain (P21.06): its text goes from this device. */
  dismissSend(draftId: string): Promise<void> {
    return this.serial(async () => {
      const prev = await this.readDraft(draftId);
      if (prev?.status === 'failed' || prev?.status === 'unknown') run(this.db, 'DELETE FROM local_drafts WHERE draft_id = ?', [draftId]);
    });
  }

  private async takeOutcome(d: LocalDraft, answer: SendAnswer): Promise<SendOutcome> {
    const outcome = sendOutcome(answer);
    // Only its Sent copy settles an uncertain send.
    if (d.status === 'unknown' && outcome !== 'sent') return 'unknown';
    if (outcome === 'sent') run(this.db, 'DELETE FROM local_drafts WHERE draft_id = ?', [d.draftId]);
    else if (outcome === 'draft') await this.writeDraft({ ...d, ...NO_SEND, status: 'draft' });
    else await this.writeDraft({ ...d, status: outcome, claimedAt: null, waiting: false, operationId: answer.operationId, resultCode: answer.resultCode });
    return outcome;
  }

  /**
   * The account's own addresses as far as the device knows them (P12.02 compose guards): the From addresses of its
   * most recent messages in a provider Sent folder (aliases included), normalized, de-duplicated. Empty when nothing
   * sent is cached yet.
   */
  ownAddresses(accountId: string, limit = 50): Promise<string[]> {
    return this.serial(async () => {
      const rows = this.db.selectArrays(`SELECT m.id, m.message_id FROM messages m
        WHERE m.account_id = ?
          AND EXISTS (SELECT 1 FROM message_locations l JOIN folders f ON f.folder_id = l.folder_id WHERE l.message = m.id AND f.role = 'sent')
          AND EXISTS (SELECT 1 FROM participants p WHERE p.message = m.id AND p.role = 'from')
        ORDER BY m.received_at DESC, m.id DESC LIMIT ?`, [accountId, Math.min(Math.max(Math.floor(limit), 1), 500)]);
      const seen = new Set<string>();
      for (const [id, messageId] of rows) {
        for (const p of await this.readParticipants(Number(id), String(messageId))) {
          if (p.role !== 'from') continue;
          const a = normalizeAddress(parseMailbox(p.address).address || p.address);
          if (a) seen.add(a);
        }
      }
      return [...seen];
    });
  }

  getDraft(draftId: string): Promise<LocalDraft | null> {
    return this.serial(() => this.readDraft(draftId));
  }

  /** Drafts and pending sends, most recently changed first. */
  listDrafts(accountId?: string): Promise<LocalDraft[]> {
    return this.serial(async () => {
      const rows = accountId === undefined
        ? this.db.selectArrays(`${SELECT_DRAFT} ORDER BY updated_at DESC, draft_id`)
        : this.db.selectArrays(`${SELECT_DRAFT} WHERE account_id = ? ORDER BY updated_at DESC, draft_id`, [accountId]);
      return Promise.all(rows.map((r) => this.openDraft(r)));
    });
  }

  /**
   * The user deletes a draft (P21.05): it leaves the drafts at once, and stays in the store until its Undo ended and the
   * provider's copy is gone (`sync/draftDeletes.ts`), so the request survives a restart and being offline. A queued send
   * is refused; it is cancelled first.
   */
  discardDraft(draftId: string, now: string = new Date().toISOString()): Promise<LocalDraft> {
    return this.serial(async () => {
      const prev = await this.readDraft(draftId);
      if (!prev) throw new DraftError('unknown_draft');
      if (prev.status !== 'draft') throw new DraftError('not_editable');
      const gone: LocalDraft = {
        ...prev, status: 'deleted', claimedAt: null, deleteAfter: new Date(Date.parse(now) + DELETE_UNDO_MS).toISOString(),
      };
      await this.writeDraft(gone);
      return gone;
    });
  }

  /** Undo of `discardDraft`; false once the request may be on its way, or when the draft is gone. */
  restoreDraft(draftId: string, now: string = new Date().toISOString()): Promise<boolean> {
    return this.serial(async () => {
      const prev = await this.readDraft(draftId);
      if (prev?.status !== 'deleted' || claimLive(prev, now)) return false;
      await this.writeDraft({ ...prev, status: 'draft', claimedAt: null, deleteAfter: null });
      return true;
    });
  }

  /** The dispatcher claims a deletion whose Undo ended; null = undone, not due yet, or claimed by another run. */
  claimDelete(draftId: string, now: string = new Date().toISOString()): Promise<LocalDraft | null> {
    return this.serial(async () => {
      const prev = await this.readDraft(draftId);
      if (prev?.status !== 'deleted' || claimLive(prev, now) || holdRunning({ sendAfter: prev.deleteAfter ?? null }, now)) return null;
      const claimed: LocalDraft = { ...prev, claimedAt: now };
      await this.writeDraft(claimed);
      return claimed;
    });
  }

  /** Ends a claimed deletion: `done` removes the draft, `retry` keeps it for a later run, `refused` makes it a draft again. */
  settleDelete(draftId: string, outcome: 'done' | 'retry' | 'refused'): Promise<void> {
    return this.serial(async () => {
      const prev = await this.readDraft(draftId);
      if (prev?.status !== 'deleted') return;
      if (outcome === 'done') run(this.db, 'DELETE FROM local_drafts WHERE draft_id = ?', [draftId]);
      else await this.writeDraft({ ...prev, claimedAt: null, ...(outcome === 'refused' ? { status: 'draft' as const, deleteAfter: null } : {}) });
    });
  }

  deleteDraft(draftId: string): Promise<void> {
    return this.serial(() => {
      run(this.db, 'DELETE FROM local_drafts WHERE draft_id = ?', [draftId]);
    });
  }

  /** User setting (sealed: settings can name accounts or folders). Keys starting with "_" are reserved. */
  setSetting(k: string, value: unknown): Promise<void> {
    return this.serial(async () => {
      if (k.startsWith('_')) throw new Error('local store: reserved setting key');
      writeSetting(this.db, k, await sealJson(this.keys, `settings:${k}`, value));
    });
  }

  getSetting<T>(k: string): Promise<T | null> {
    return this.serial(async () => {
      const blob = readSetting(this.db, k);
      return blob === null || k.startsWith('_') ? null : unsealJson<T>(this.keys, `settings:${k}`, blob);
    });
  }

  /** The surface's default offline scope (P11.09): mailboxes without their own choice follow it. */
  setOfflineScopeDefault(scope: OfflineScope): Promise<void> {
    return this.serial(() => {
      if (!isOfflineScope(scope)) throw new Error('local store: unknown offline scope');
      writeSetting(this.db, SCOPE_DEFAULT_KEY, te.encode(JSON.stringify(scope)));
    });
  }

  /** Every active mailbox's offline scope and what this device holds of it (P11.09, UX-12/UX-13). */
  listOfflineScopes(): Promise<MailboxScope[]> {
    return this.serial(() => {
      const fallback = this.scopeDefault();
      return this.db.selectArrays(`SELECT a.account_id, s.account_id IS NOT NULL, s.days,
          (SELECT count(*) FROM messages m JOIN body_cache b ON b.message = m.id WHERE m.account_id = a.account_id),
          (SELECT coalesce(sum(b.bytes), 0) FROM messages m JOIN body_cache b ON b.message = m.id WHERE m.account_id = a.account_id)
          + (SELECT coalesce(sum(c.bytes), 0) FROM messages m JOIN attachment_cache c ON c.message = m.id WHERE m.account_id = a.account_id)
        FROM accounts a LEFT JOIN offline_scopes s ON s.account_id = a.account_id
        WHERE a.connection_state <> 'disabled' ORDER BY a.account_id`).map(([id, explicit, days, bodies, bytes]) => ({
        accountId: String(id),
        scope: explicit === 1 ? scopeFromDays(days, fallback) : fallback,
        explicit: explicit === 1,
        cachedBodies: Number(bodies),
        cachedBytes: Number(bytes),
      }));
    });
  }

  /** What choosing `scope` for a mailbox would remove from this device now (shown before a narrowing is confirmed). */
  previewOfflineScope(accountId: string, scope: OfflineScope, now: string = new Date().toISOString()): Promise<ScopeChange> {
    return this.serial(() => {
      if (!isOfflineScope(scope)) throw new Error('local store: unknown offline scope');
      const out = this.outOfScope(accountId, scope, new Date(now));
      return { accountId, scope, purgedBodies: out.length, purgedBytes: out.reduce((n, [, , b]) => n + b, 0) };
    });
  }

  /**
   * Sets a mailbox's offline scope and removes the local copies (bodies, attachment bytes, their search text) of its
   * messages received before the new cutoff, in one transaction. Local only: no action is queued, the provider and
   * the server are untouched (I-07); message metadata stays.
   */
  setOfflineScope(accountId: string, scope: OfflineScope, now: string = new Date().toISOString()): Promise<ScopeChange> {
    return this.serial(async () => {
      if (!isOfflineScope(scope)) throw new Error('local store: unknown offline scope');
      if (this.db.selectValue('SELECT 1 FROM accounts WHERE account_id = ?', [accountId]) === undefined) {
        throw new Error('local store: unknown mailbox');
      }
      const out = this.outOfScope(accountId, scope, new Date(now));
      const fts = await this.ftsWithoutBodies(out);
      transaction(this.db, () => {
        run(this.db, `INSERT INTO offline_scopes (account_id, days) VALUES (?, ?)
          ON CONFLICT (account_id) DO UPDATE SET days = excluded.days`, [accountId, scopeToDays(scope)]);
        this.dropCopies(out, fts);
      });
      return { accountId, scope, purgedBodies: out.length, purgedBytes: out.reduce((n, [, , b]) => n + b, 0) };
    });
  }

  /**
   * Applies every mailbox's scope at `now` (the window moves every day): local copies that fell out of it are
   * removed. Called by the mail runtime after a sync run. Returns the number of messages whose copies went.
   */
  enforceOfflineScopes(now: string = new Date().toISOString()): Promise<number> {
    return this.serial(async () => {
      const at = new Date(now);
      const fallback = this.scopeDefault();
      const out: [number, string, number][] = [];
      for (const [id, explicit, days] of this.db.selectArrays(`SELECT a.account_id, s.account_id IS NOT NULL, s.days
        FROM accounts a LEFT JOIN offline_scopes s ON s.account_id = a.account_id`)) {
        out.push(...this.outOfScope(String(id), explicit === 1 ? scopeFromDays(days, fallback) : fallback, at));
      }
      if (out.length === 0) return 0;
      const fts = await this.ftsWithoutBodies(out);
      transaction(this.db, () => this.dropCopies(out, fts));
      return out.length;
    });
  }

  /** Records how a sync attempt of a mailbox ended (P11.09). An unknown mailbox (never synced) is not recorded. */
  recordSyncResult(accountId: string, r: SyncResult): Promise<void> {
    return this.serial(() => {
      const problem = r.ok ? null : SYNC_PROBLEMS.includes(r.problem as SyncProblem) ? (r.problem as SyncProblem) : 'error';
      run(this.db, `INSERT INTO sync_health (account_id, last_success_at, last_attempt_at, problem)
          SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM accounts WHERE account_id = ?)
        ON CONFLICT (account_id) DO UPDATE SET last_attempt_at = excluded.last_attempt_at, problem = excluded.problem,
          last_success_at = coalesce(excluded.last_success_at, sync_health.last_success_at)`,
      [accountId, r.ok ? r.at : null, r.at, problem, accountId]);
    });
  }

  /** The stored sync health of every active mailbox that has been tried on this device. */
  listSyncHealth(): Promise<SyncHealthRecord[]> {
    return this.serial(() => this.db.selectArrays(`SELECT h.account_id, h.last_success_at, h.last_attempt_at, h.problem
      FROM sync_health h JOIN accounts a ON a.account_id = h.account_id
      WHERE a.connection_state <> 'disabled' ORDER BY h.account_id`).map(([id, ok, at, problem]) => ({
      accountId: String(id),
      lastSuccessAt: ok === null || ok === undefined ? null : String(ok),
      lastAttemptAt: String(at),
      problem: problem === null || problem === undefined ? null : (String(problem) as SyncProblem),
    })));
  }

  /** Removes one account and everything under it (account removed, or narrowed to nothing) in one transaction. */
  purgeAccount(accountId: string): Promise<void> {
    return this.serial(() => {
      transaction(this.db, () => {
        run(this.db, 'DELETE FROM fts_messages WHERE rowid IN (SELECT id FROM messages WHERE account_id = ?)', [accountId]);
        run(this.db, 'DELETE FROM messages WHERE account_id = ?', [accountId]);
        run(this.db, 'DELETE FROM accounts WHERE account_id = ?', [accountId]);
        run(this.db, 'DELETE FROM settings WHERE k IN (?, ?)', [identitySetting(accountId), nameAskedSetting(accountId)]);
        pruneCorrespondents(this.db);
      });
    });
  }

  /**
   * Purges the whole cache: every row in one transaction, then crypto-erase by key rotation (the old pair is dropped,
   * so a copy of the file taken earlier no longer decrypts), then VACUUM. The store stays open and empty. The server
   * stamp (P8.38) survives: the profile is still its server's, so work saved after the purge is never taken for a
   * pre-stamp profile at another server's offline sign-out (KARAR review r1). It is kept inside the wipe's own
   * transaction, so a failed write rolls the whole wipe back instead of leaving the profile unstamped (KARAR review r2).
   */
  purgeAll(): Promise<void> {
    return this.serial(async () => {
      wipeRows(this.db, this.profile, [SERVER_STAMP_SETTING]);
      this.filters = null;
      await this.keyStore.drop(this.profile);
      const fresh = await createKeys(this.keyStore, this.profile);
      this.keys = fresh;
      this.hasher = new TokenHasher(fresh.mac);
      writeSetting(this.db, CANARY_KEY, await seal(fresh, `settings:${CANARY_KEY}`, CANARY));
      this.db.exec('VACUUM');
    });
  }

  /**
   * Sign-out. `delete` (the default): purge every row and drop the keys (crypto-erase); the caller then deletes the
   * file. `keep_locked_archive`: file and keys stay for the next sign-in of the same profile. The store is closed after.
   */
  signOut(mode: SignOutMode = 'delete'): Promise<void> {
    return this.serial(async () => {
      try {
        if (mode === 'delete') {
          wipeRows(this.db, this.profile);
          run(this.db, 'DELETE FROM settings');
          await this.keyStore.drop(this.profile);
          this.db.exec('VACUUM');
        }
      } finally {
        this.shut(); // also after a failed wipe: the next try opens the file again (P20.18)
      }
    });
  }

  close(): Promise<void> {
    return this.serial(() => this.shut());
  }

  private shut(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private scopeDefault(): OfflineScope {
    const raw = readSetting(this.db, SCOPE_DEFAULT_KEY);
    if (raw === null) return FALLBACK_SCOPE;
    try {
      const v: unknown = JSON.parse(td.decode(raw));
      return isOfflineScope(v) ? v : FALLBACK_SCOPE;
    } catch {
      return FALLBACK_SCOPE;
    }
  }

  private scopeOf(accountId: string): OfflineScope {
    const r = this.db.selectArrays('SELECT days FROM offline_scopes WHERE account_id = ?', [accountId])[0];
    const fallback = this.scopeDefault();
    return r ? scopeFromDays(r[0], fallback) : fallback;
  }

  /** True when message row `id` lies within its mailbox's offline scope at `now`. */
  private inScope(id: number, now: Date): boolean {
    const r = this.db.selectArrays('SELECT account_id, received_at FROM messages WHERE id = ?', [id])[0];
    if (!r) return false;
    const cutoff = scopeCutoff(this.scopeOf(String(r[0])), now);
    return cutoff === null || Number(this.db.selectValue('SELECT julianday(?) >= julianday(?)', [String(r[1]), cutoff])) === 1;
  }

  /** Messages of a mailbox with local copies received before the scope's cutoff: [row id, message ID, bytes]. */
  private outOfScope(accountId: string, scope: OfflineScope, now: Date): [number, string, number][] {
    const cutoff = scopeCutoff(scope, now);
    if (cutoff === null) return [];
    return this.db.selectArrays(`SELECT m.id, m.message_id,
        coalesce((SELECT b.bytes FROM body_cache b WHERE b.message = m.id), 0)
        + coalesce((SELECT sum(c.bytes) FROM attachment_cache c WHERE c.message = m.id), 0)
      FROM messages m WHERE m.account_id = ? AND julianday(m.received_at) < julianday(?)
        AND (EXISTS (SELECT 1 FROM body_cache b WHERE b.message = m.id) OR EXISTS (SELECT 1 FROM attachment_cache c WHERE c.message = m.id))
      ORDER BY m.id`, [accountId, cutoff]).map(([id, mid, bytes]) => [Number(id), String(mid), Number(bytes)]);
  }

  /** Search columns of each message without its body (metadata stays searchable). */
  private async ftsWithoutBodies(rows: readonly [number, string, number][]): Promise<[number, [string, string, string, string]][]> {
    const out: [number, [string, string, string, string]][] = [];
    for (const [id, messageId] of rows) {
      out.push([id, await this.ftsColumns(await this.readEnvelope(id, messageId), await this.readParticipants(id, messageId), null)]);
    }
    return out;
  }

  /** Inside a transaction: drops the copies of `rows` and rewrites their search text. */
  private dropCopies(rows: readonly [number, string, number][], fts: readonly [number, [string, string, string, string]][]): void {
    for (const [id] of rows) {
      run(this.db, 'DELETE FROM body_cache WHERE message = ?', [id]);
      run(this.db, 'DELETE FROM attachment_cache WHERE message = ?', [id]);
    }
    for (const [id, cols] of fts) this.writeFts(id, cols);
  }

  private sealFolders(folders: readonly FolderMeta[]): Promise<SealedFolder[]> {
    return Promise.all(folders.map(async (f) => [
      f, await seal(this.keys, `folders:${f.folder_id}`, f.name),
      f.path === undefined || f.path.length === 0 ? null : await seal(this.keys, `folders.path:${f.folder_id}`, JSON.stringify(f.path)),
    ] as const));
  }

  private rowId(messageId: string): number | null {
    const v = this.db.selectValue('SELECT id FROM messages WHERE message_id = ?', [messageId]);
    return v === undefined || v === null ? null : Number(v);
  }

  private requireRow(messageId: string): number {
    const id = this.rowId(messageId);
    if (id === null) throw new Error('local store: unknown message');
    return id;
  }

  /** The text of a cached body (what is searched). */
  private async readBody(id: number, messageId: string): Promise<string | null> {
    const blob = asBytes(this.db.selectValue('SELECT body FROM body_cache WHERE message = ?', [id]));
    return blob ? unseal(this.keys, `body_cache:${messageId}`, blob) : null;
  }

  private async readDraft(draftId: string): Promise<LocalDraft | null> {
    const row = this.db.selectArrays(`${SELECT_DRAFT} WHERE draft_id = ?`, [draftId])[0];
    return row ? this.openDraft(row) : null;
  }

  /** A row of SELECT_DRAFT. */
  private async openDraft([id, blob, sendAfter, saving]: unknown[]): Promise<LocalDraft> {
    let d = await unsealJson<LocalDraft>(this.keys, `local_drafts:${String(id)}`, asBytes(blob) ?? new Uint8Array());
    const note = asBytes(saving);
    if (note) d = withSaveNote(d, await unsealJson<DraftSaveNote>(this.keys, `draft_saves:${String(id)}`, note));
    return typeof sendAfter === 'string' ? { ...d, sendAfter } : d;
  }

  /** Writes `d` in the place of the draft `draftId`, which it may continue under a new ID. */
  private async replaceDraft(draftId: string, d: LocalDraft): Promise<void> {
    const blob = await sealJson(this.keys, `local_drafts:${d.draftId}`, d);
    transaction(this.db, () => {
      run(this.db, 'DELETE FROM local_drafts WHERE draft_id = ?', [draftId]);
      run(this.db, 'INSERT INTO local_drafts (draft_id, account_id, content, updated_at) VALUES (?, ?, ?, ?)', [d.draftId, d.accountId, blob, d.updatedAt]);
    });
  }

  private async writeDraft(d: LocalDraft): Promise<void> {
    const blob = await sealJson(this.keys, `local_drafts:${d.draftId}`, d);
    transaction(this.db, () => {
      run(this.db, `INSERT INTO local_drafts (draft_id, account_id, content, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (draft_id) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`,
      [d.draftId, d.accountId, blob, d.updatedAt]);
      run(this.db, 'DELETE FROM send_holds WHERE draft_id = ?', [d.draftId]); // `d` holds its time now
      run(this.db, 'DELETE FROM draft_saves WHERE draft_id = ?', [d.draftId]); // and what was noted
    });
  }

  private async readScreener(): Promise<ScreenerSetting> {
    const blob = readSetting(this.db, SCREENER_SETTING);
    return blob === null ? SCREENER_OFF : screenerSetting(await unsealJson<unknown>(this.keys, `settings:${SCREENER_SETTING}`, blob));
  }

  private async readEnvelope(id: number, messageId: string): Promise<MessageEnvelope | null> {
    const blob = asBytes(this.db.selectValue('SELECT envelope FROM messages WHERE id = ?', [id]));
    return blob ? unsealJson<MessageEnvelope>(this.keys, `messages:${messageId}`, blob) : null;
  }

  /** Whom a message goes to: To, else Cc and Bcc (`StoredMessage.recipients`). */
  private async readRecipients(id: number, messageId: string): Promise<string[]> {
    const to = await this.readAddresses(id, messageId, ['to']);
    return to.length > 0 ? to : this.readAddresses(id, messageId, ['cc', 'bcc']);
  }

  /** The participants in these roles, as header values; the others stay sealed. */
  private async readAddresses(id: number, messageId: string, roles: readonly Participant['role'][]): Promise<string[]> {
    const rows = this.db.selectArrays('SELECT role, address FROM participants WHERE message = ? ORDER BY id', [id]).map(([role, blob], i) => ({ role: String(role), blob, i }));
    return Promise.all(rows.filter((r) => roles.some((x) => x === r.role)).map(async ({ blob, i }) =>
      (await unsealJson<Participant>(this.keys, `participants:${messageId}:${i}`, asBytes(blob) ?? new Uint8Array())).address));
  }

  private async readParticipants(id: number, messageId: string): Promise<Participant[]> {
    const rows = this.db.selectArrays('SELECT address FROM participants WHERE message = ? ORDER BY id', [id]);
    return Promise.all(rows.map(([blob], i) =>
      unsealJson<Participant>(this.keys, `participants:${messageId}:${i}`, asBytes(blob) ?? new Uint8Array())));
  }

  /** Index columns: sender (name + From address), recipients (To/Cc/Bcc), subject, body (snippet + cached text). */
  private async ftsColumns(env: MessageEnvelope | null, parts: readonly Participant[], body: string | null): Promise<[string, string, string, string]> {
    const of = (roles: Participant['role'][]) => parts.filter((p) => roles.includes(p.role)).map((p) => p.address);
    return [
      await this.hasher.column([env?.sender ?? '', ...of(['from'])].join('\n')),
      await this.hasher.column(of(['to', 'cc', 'bcc']).join('\n')),
      await this.hasher.column(env?.subject ?? ''),
      await this.hasher.column([env?.snippet ?? '', body ?? ''].join('\n')),
    ];
  }

  private writeFts(id: number, [sender, recipients, subject, body]: [string, string, string, string]): void {
    run(this.db, 'DELETE FROM fts_messages WHERE rowid = ?', [id]);
    run(this.db, 'INSERT INTO fts_messages (rowid, sender, recipients, subject, body) VALUES (?, ?, ?, ?, ?)',
      [id, sender, recipients, subject, body]);
  }

  /** LIKE patterns over a `terms` column (space-separated hex hashes): one per query word, its tokens as a phrase. */
  private async termPatterns(text: string | undefined): Promise<string[]> {
    const groups = queryTokenGroups((text ?? '').slice(0, 500));
    return Promise.all(groups.map(async (g) => `% ${(await this.hasher.many(g)).join(' ')} %`));
  }

  /** Sealed attachment rows and correspondent links of one message (P11.08), computed before the write transaction. */
  private async derive(messageId: string, env: MessageEnvelope, parts: readonly Participant[]): Promise<Derived> {
    const attachments = await Promise.all((env.attachments ?? []).map(async (a, ord) => ({
      ord, kind: attachmentKind(a), size: a.size, inline: a.inline === true ? 1 : 0,
      meta: await sealJson(this.keys, `attachments:${messageId}:${ord}`, { partId: a.partId, filename: a.filename, mimeType: a.mimeType }),
      terms: await this.hasher.column(a.filename),
    })));
    const sender = parseMailbox(env.sender);
    const byAddress = new Map<string, { address: string; name: string; roles: Set<CorrespondentRole> }>();
    const add = (raw: string, role: CorrespondentRole, fallbackName = '') => {
      const mb = parseMailbox(raw);
      const address = normalizeAddress(mb.address);
      if (address === '') return;
      const entry = byAddress.get(address) ?? { address, name: '', roles: new Set<CorrespondentRole>() };
      entry.name ||= mb.name || fallbackName;
      entry.roles.add(role);
      byAddress.set(address, entry);
    };
    // The envelope's sender names the From address (when it carries no address of its own, or the same one).
    const senderNames = (raw: string) =>
      sender.address === '' || normalizeAddress(sender.address) === normalizeAddress(parseMailbox(raw).address);
    if (!parts.some((p) => p.role === 'from') && sender.address !== '') add(env.sender, 'from');
    for (const p of parts) {
      if (p.role === 'reply_to') continue;
      add(p.address, p.role, p.role === 'from' && senderNames(p.address) ? sender.name : '');
    }
    const correspondents = await Promise.all([...byAddress.values()].map(async (c) => {
      const [key = ''] = await this.hasher.many([`\u0000addr\u0000${c.address}`]);
      return {
        key, named: c.name !== '', roles: [...c.roles],
        info: await sealJson(this.keys, `correspondents:${key}`, { address: c.address, name: c.name }),
        terms: await this.hasher.column(`${c.name}\n${c.address}`),
      };
    }));
    return { attachments, correspondents };
  }

  private writeDerived(id: number, d: Derived): void {
    run(this.db, 'DELETE FROM attachments WHERE message = ?', [id]);
    run(this.db, 'DELETE FROM message_correspondents WHERE message = ?', [id]);
    for (const a of d.attachments) {
      run(this.db, 'INSERT INTO attachments (message, ord, kind, size, inline, meta, terms) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, a.ord, a.kind, a.size, a.inline, a.meta, a.terms]);
    }
    for (const c of d.correspondents) {
      // a newer name replaces the stored one; an address seen without a name keeps the name it has
      run(this.db, `INSERT INTO correspondents (addr_key, info, terms) VALUES (?, ?, ?)
        ON CONFLICT (addr_key) DO ${c.named ? 'UPDATE SET info = excluded.info, terms = excluded.terms' : 'NOTHING'}`, [c.key, c.info, c.terms]);
      const cid = Number(this.db.selectValue('SELECT id FROM correspondents WHERE addr_key = ?', [c.key]));
      for (const role of c.roles) run(this.db, 'INSERT OR IGNORE INTO message_correspondents (correspondent, message, role) VALUES (?, ?, ?)', [cid, id, role]);
    }
  }

  private async toMessage(r: unknown[]): Promise<StoredMessage> {
    const [id, mid, account, thread, received, seen, flagged, answered, draft, size, revision, env, overlay, moved, decision, reasons, envelopeState] = r;
    const messageId = String(mid);
    const blob = asBytes(env);
    const locations = moved === 1 ? 'overlay_locations' : 'message_locations';
    const folders = this.db.selectArrays(`SELECT l.folder_id, f.role FROM ${locations} l LEFT JOIN folders f ON f.folder_id = l.folder_id
      WHERE l.message = ? ORDER BY l.folder_id`, [Number(id)]);
    const own = blob !== null && folders.some(([, role]) => role === 'sent' || role === 'drafts');
    return {
      messageId,
      accountId: String(account),
      threadId: String(thread),
      receivedAt: String(received),
      flags: { seen: seen === 1, flagged: flagged === 1, answered: answered === 1, draft: draft === 1 },
      size: Number(size),
      revision: Number(revision),
      folderIds: folders.map((f) => String(f[0])),
      envelope: blob ? await unsealJson<MessageEnvelope>(this.keys, `messages:${messageId}`, blob) : null,
      ...(blob === null && envelopeState === ENVELOPE_MISSING ? { envelopeMissing: true as const } : {}),
      ...(own ? { recipients: await this.readRecipients(Number(id), messageId) } : {}),
      pending: overlay !== null,
      importance: importanceOf(decision, reasons),
    };
  }
}

/** What this device sent about folders (`FolderLog`), sealed: it names messages and senders. */
const FOLDER_LOG_SETTING = 'user_folders.sent';
/** The name of the folder an operation puts messages in, for the time when it may be gone. */
function named(op: FolderOp, now: Folders): { target?: string } {
  if (op.kind === 'revert') return op.target === undefined ? {} : { target: op.target };
  const id = targetOf(op);
  const target = id === null ? undefined : now.list.find((f) => f.folder_id === id)?.name;
  return target === undefined ? {} : { target };
}
/** What takes an operation back. */
const wayBack = ({ id, target }: QueuedFolderOp): { undo: FolderOp } => ({ undo: { kind: 'revert', of: id, ...(target === undefined ? {} : { target }) } });
/** What this device sent, after the server did `own`. */
function logAfter(log: FolderLog, { id, op }: QueuedFolderOp, answer: Extract<FolderOpOutcome, { type: 'done' }>, undone: ReadonlySet<string>): FolderLog {
  const { operationId, appliedAt, notPinned = [] } = answer;
  switch (op.kind) {
    case 'operation':
    case 'delete':
      return operationId === undefined ? forgotten(log, (o) => o.id === id) : confirmed(log, id, { operationId, appliedAt, notPinned }, undone);
    case 'undelete':
    case 'undo':
    case 'revert':
      return op.operationId === undefined ? log : forgotten(log, (o) => o.operationId === op.operationId);
    case 'setting':
      return op.set.pinned === undefined ? log : pinnedByHand(log, [op.folder, ...(op.set.replaces === undefined ? [] : [op.set.replaces])]);
    default:
      return log;
  }
}

const NOWHERE_ELSE: InUserFolders = { byHand: false, folders: [] };

/** Most messages one thread view loads (P11.03). */
export const MAX_THREAD = 200;

// Reads show the optimistic projection: overlay flags and, when the overlay moved the message, overlay locations.
const MSG_COLS = `m.id, m.message_id, m.account_id, m.thread_id, m.received_at, coalesce(o.seen, m.seen), coalesce(o.flagged, m.flagged),
  m.answered, m.draft, m.size, m.revision, m.envelope, o.message, o.has_locations, c.decision, c.reasons, m.envelope_state`;
/** The places of `m.message_id` and `m.received_at` in MSG_COLS, counted from 1: to order a UNION of such rows. */
const MESSAGE_ID_COL = 2;
const RECEIVED_AT_COL = 5;
/** Up to this many messages in its folders, an account's part of a merged list is read from the folders (P24.03). */
const FEW_IN_FOLDER = 2000;
/** How many messages from the start of a page a list of Archive looks at before it reads the whole set (P24.01). */
const ARCHIVE_NEAR = 5000;
/** With more messages than this without headers the device fills, and none of them is new mail (P26.21). */
const FILL_FROM = 1000;
const MSG_FROM = 'messages m LEFT JOIN message_overlay o ON o.message = m.id LEFT JOIN classifications c ON c.message = m.id';

interface SealedAttachment {
  partId: string;
  filename: string;
  mimeType: string;
}

interface Derived {
  attachments: { ord: number; kind: AttachmentKind; size: number; inline: number; meta: Uint8Array; terms: string }[];
  correspondents: { key: string; named: boolean; roles: CorrespondentRole[]; info: Uint8Array; terms: string }[];
}

/** An envelope ready to be written; `folders`: those whose filter lets it in, null when no folder has one. */
interface SealedEnvelope {
  id: number;
  state: number;
  env: Uint8Array;
  parts: readonly (readonly [Participant['role'], Uint8Array])[];
  fts: [string, string, string, string];
  derived: Derived;
  attachments: number | null;
  folders: ReadonlySet<string> | null;
}

/** Validated envelope: attachment metadata checked; `hasAttachments` follows it unless given. */
function normalizeEnvelope(e: MessageEnvelope): MessageEnvelope {
  if (e.attachments === undefined) return e;
  const attachments = checkAttachments(e.attachments);
  return { ...e, attachments, hasAttachments: e.hasAttachments ?? attachments.some((a) => a.inline !== true) };
}

/** Drops correspondents no locally known message refers to any more (their sealed address goes with the mail). */
function pruneCorrespondents(db: SqlDb): void {
  run(db, 'DELETE FROM correspondents WHERE NOT EXISTS (SELECT 1 FROM message_correspondents mc WHERE mc.correspondent = correspondents.id)');
}

function readSetting(db: SqlDb, k: string): Uint8Array | null {
  return asBytes(db.selectValue('SELECT v FROM settings WHERE k = ?', [k]));
}

function writeSetting(db: SqlDb, k: string, v: Uint8Array): void {
  run(db, 'INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', [k, v]);
}

async function canaryOk(keys: LocalKeys, blob: Uint8Array): Promise<boolean> {
  try {
    return (await unseal(keys, `settings:${CANARY_KEY}`, blob)) === CANARY;
  } catch {
    return false;
  }
}

/**
 * Deletes every cached row in one transaction; keeps only the profile binding and the settings named in `keep`, which
 * are restored inside the same transaction (all of it commits or none of it does).
 */
function wipeRows(db: SqlDb, profile: string, keep: readonly string[] = []): void {
  transaction(db, () => {
    const kept = keep.flatMap((k) => {
      const v = readSetting(db, k);
      return v === null ? [] : [[k, v] as const];
    });
    for (const t of DATA_TABLES) {
      if (t === 'fts_messages') run(db, "INSERT INTO fts_messages (fts_messages) VALUES ('delete-all')");
      else run(db, `DELETE FROM ${t}`);
    }
    writeSetting(db, PROFILE_KEY, te.encode(profile));
    for (const [k, v] of kept) writeSetting(db, k, v);
  });
}
