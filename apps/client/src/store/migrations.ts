// SPDX-License-Identifier: AGPL-3.0-only
// Client SQLite schema (blueprint §9.5, docs/architecture/data-model.md#client-sqlite-schema) and its migrations.
// One database file per local profile (instance + organization, profile.ts). Every text column that can carry mail
// content is an encrypted blob (crypto.ts); only IDs, times, flags, sizes and revisions stay plain so lists can sort
// and count without decrypting. `fts_messages` is contentless and holds keyed token hashes only.
// The version lives in PRAGMA user_version; each migration runs in its own transaction.
import { transaction, type SqlDb } from './sql';

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'client schema §9.5',
    sql: `
CREATE TABLE settings (k TEXT PRIMARY KEY, v BLOB NOT NULL) WITHOUT ROWID;
CREATE TABLE accounts (
  account_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  protocol TEXT NOT NULL,
  provider_preset TEXT NOT NULL,
  connection_state TEXT NOT NULL,
  revision INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE folders (
  folder_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts (account_id) ON DELETE CASCADE,
  role TEXT,
  name BLOB NOT NULL,
  revision INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX folders_account_idx ON folders (account_id);
CREATE TABLE threads (
  thread_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts (account_id) ON DELETE CASCADE,
  last_received_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE messages (
  id INTEGER PRIMARY KEY,
  message_id TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL REFERENCES accounts (account_id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  seen INTEGER NOT NULL,
  flagged INTEGER NOT NULL,
  answered INTEGER NOT NULL,
  draft INTEGER NOT NULL,
  size INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  envelope BLOB
);
CREATE INDEX messages_account_received_idx ON messages (account_id, received_at DESC, message_id DESC);
CREATE INDEX messages_thread_idx ON messages (thread_id, received_at);
CREATE TABLE message_locations (
  message INTEGER NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  folder_id TEXT NOT NULL REFERENCES folders (folder_id) ON DELETE CASCADE,
  PRIMARY KEY (folder_id, message)
) WITHOUT ROWID;
CREATE INDEX message_locations_message_idx ON message_locations (message);
CREATE TABLE participants (
  id INTEGER PRIMARY KEY,
  message INTEGER NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  address BLOB NOT NULL
);
CREATE INDEX participants_message_idx ON participants (message);
CREATE TABLE body_cache (
  message INTEGER PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
  body BLOB NOT NULL,
  bytes INTEGER NOT NULL,
  fetched_at TEXT NOT NULL
);
CREATE TABLE attachment_cache (
  id INTEGER PRIMARY KEY,
  message INTEGER NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  part_id TEXT NOT NULL,
  content BLOB NOT NULL,
  bytes INTEGER NOT NULL,
  fetched_at TEXT NOT NULL,
  UNIQUE (message, part_id)
);
CREATE TABLE classifications (
  message INTEGER PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
  decision TEXT NOT NULL,
  score REAL NOT NULL,
  model_version TEXT NOT NULL,
  revision INTEGER NOT NULL
);
CREATE TABLE smart_boxes (
  box_id TEXT PRIMARY KEY,
  definition BLOB NOT NULL,
  revision INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE user_overrides (
  override_id TEXT PRIMARY KEY,
  message INTEGER REFERENCES messages (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  value BLOB NOT NULL,
  revision INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE sync_cursors (
  account_id TEXT PRIMARY KEY REFERENCES accounts (account_id) ON DELETE CASCADE,
  cursor TEXT NOT NULL,
  updated_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE pending_actions (
  action_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts (account_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  payload BLOB NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (account_id, seq)
) WITHOUT ROWID;
CREATE TABLE local_drafts (
  draft_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts (account_id) ON DELETE CASCADE,
  content BLOB NOT NULL,
  updated_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE VIRTUAL TABLE fts_messages USING fts5(
  sender, subject, body,
  content='', contentless_delete=1,
  tokenize='unicode61 remove_diacritics 0'
);`,
  },
  {
    version: 2,
    name: 'sync engine state (P6.04)',
    // sync_cursors gains the engine's per-account state: phase ('live' | 'snapshot' | 'resync'), the highest applied
    // change_seq, the snapshot generation and the resume token of an interrupted snapshot. messages/folders remember
    // the snapshot generation that last saw them, so the last snapshot page drops rows the backend no longer has.
    // sync_events keeps the most recent applied event IDs per account (duplicate events are ignored).
    sql: `
ALTER TABLE sync_cursors ADD COLUMN phase TEXT NOT NULL DEFAULT 'live';
ALTER TABLE sync_cursors ADD COLUMN last_seq INTEGER;
ALTER TABLE sync_cursors ADD COLUMN snapshot_gen INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sync_cursors ADD COLUMN snapshot_token TEXT;
ALTER TABLE messages ADD COLUMN snapshot_gen INTEGER NOT NULL DEFAULT 0;
ALTER TABLE folders ADD COLUMN snapshot_gen INTEGER NOT NULL DEFAULT 0;
CREATE TABLE sync_events (
  account_id TEXT NOT NULL REFERENCES accounts (account_id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (account_id, event_id)
) WITHOUT ROWID;
CREATE INDEX sync_events_seq_idx ON sync_events (account_id, seq);`,
  },
  {
    version: 3,
    name: 'outbox and optimistic projection (P6.05)',
    // pending_actions becomes the §8.4 outbox: `state` holds the local_action state, `seq` the per-account send
    // order, plus the desired value / move target (plain: flags and IDs), the idempotency key, retry bookkeeping and
    // the backend operation. pending_action_messages holds the message refs with their base revision.
    // message_overlay / overlay_locations hold the optimistic projection over the provider base (outboxApply.ts).
    sql: `
ALTER TABLE pending_actions ADD COLUMN value INTEGER;
ALTER TABLE pending_actions ADD COLUMN target_folder_id TEXT;
ALTER TABLE pending_actions ADD COLUMN idempotency_key TEXT NOT NULL DEFAULT '';
ALTER TABLE pending_actions ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pending_actions ADD COLUMN not_before TEXT;
ALTER TABLE pending_actions ADD COLUMN operation_id TEXT;
ALTER TABLE pending_actions ADD COLUMN error_code TEXT;
ALTER TABLE pending_actions ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';
CREATE INDEX pending_actions_state_idx ON pending_actions (account_id, state, seq);
CREATE TABLE pending_action_messages (
  action_id TEXT NOT NULL REFERENCES pending_actions (action_id) ON DELETE CASCADE,
  ord INTEGER NOT NULL,
  message_id TEXT NOT NULL,
  base_revision INTEGER NOT NULL,
  PRIMARY KEY (action_id, message_id)
) WITHOUT ROWID;
CREATE INDEX pending_action_messages_message_idx ON pending_action_messages (message_id);
CREATE TABLE message_overlay (
  message INTEGER PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
  seen INTEGER NOT NULL,
  flagged INTEGER NOT NULL,
  has_locations INTEGER NOT NULL
);
CREATE TABLE overlay_locations (
  message INTEGER NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  folder_id TEXT NOT NULL,
  PRIMARY KEY (folder_id, message)
) WITHOUT ROWID;
CREATE INDEX overlay_locations_message_idx ON overlay_locations (message);`,
  },
  {
    version: 4,
    name: 'importance reason codes (P11.01)',
    // classifications gains the short reason codes behind "Why important?" (a JSON array of machine codes such as
    // `action_required`, never text: importance.ts validates them). A NULL score means pending or uncalibrated.
    sql: `
ALTER TABLE classifications ADD COLUMN reasons TEXT NOT NULL DEFAULT '[]';
CREATE INDEX classifications_decision_idx ON classifications (decision);`,
  },
  {
    version: 5,
    name: 'search filters (P11.07)',
    // UX-05 filters: the FTS index gains a `recipients` column (To/Cc/Bcc addresses, keyed hashes like the rest) so
    // "to:" can be searched; messages gain a plain has_attachments flag (NULL = not known yet). A contentless FTS5
    // table cannot add a column, so it is rebuilt; `_fts_reindex` tells LocalStore.open to re-index every message
    // from its sealed rows (hashing needs the profile keys, which SQL does not have).
    sql: `
DROP TABLE fts_messages;
CREATE VIRTUAL TABLE fts_messages USING fts5(
  sender, recipients, subject, body,
  content='', contentless_delete=1,
  tokenize='unicode61 remove_diacritics 0'
);
ALTER TABLE messages ADD COLUMN has_attachments INTEGER;
INSERT INTO settings (k, v) VALUES ('_fts_reindex', X'01') ON CONFLICT (k) DO UPDATE SET v = excluded.v;`,
  },
  {
    version: 6,
    name: 'attachment explorer and correspondents (P11.08)',
    // UX-11: `attachments` lists each message's attachment metadata (no bytes): plain kind, size and inline flag for
    // filtering, the part ID / name / declared type sealed in `meta`, and `terms` = keyed hashes of the file name's
    // tokens (searched like fts_messages, never plain words). `correspondents` holds one row per address (`addr_key` =
    // keyed hash of the normalized address, name and address sealed in `info`, `terms` = hashed name/address tokens);
    // `message_correspondents` links them to messages by role. Rows of a removed message go with it (ON DELETE
    // CASCADE). `_fts_reindex` re-derives both from the sealed envelopes and participants on the next open.
    sql: `
CREATE TABLE attachments (
  id INTEGER PRIMARY KEY,
  message INTEGER NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  ord INTEGER NOT NULL,
  kind TEXT NOT NULL,
  size INTEGER NOT NULL,
  inline INTEGER NOT NULL,
  meta BLOB NOT NULL,
  terms TEXT NOT NULL,
  UNIQUE (message, ord)
);
CREATE INDEX attachments_kind_idx ON attachments (kind);
CREATE TABLE correspondents (
  id INTEGER PRIMARY KEY,
  addr_key TEXT NOT NULL UNIQUE,
  info BLOB NOT NULL,
  terms TEXT NOT NULL
);
CREATE TABLE message_correspondents (
  correspondent INTEGER NOT NULL REFERENCES correspondents (id) ON DELETE CASCADE,
  message INTEGER NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  PRIMARY KEY (correspondent, message, role)
) WITHOUT ROWID;
CREATE INDEX message_correspondents_message_idx ON message_correspondents (message);
INSERT INTO settings (k, v) VALUES ('_fts_reindex', X'01') ON CONFLICT (k) DO UPDATE SET v = excluded.v;`,
  },
  {
    version: 7,
    name: 'offline scope and sync health (P11.09)',
    // UX-13 / §6.4: `offline_scopes` holds a mailbox's chosen offline cache scope (days; NULL = full; no row = the
    // surface default, reserved setting `_offline_default`). `sync_health` holds the last sync attempt per mailbox
    // (time of the last run that read the change feed to its end, time and problem code of the last attempt). Both go
    // with their mailbox (ON DELETE CASCADE); neither holds mail content.
    sql: `
CREATE TABLE offline_scopes (
  account_id TEXT PRIMARY KEY REFERENCES accounts (account_id) ON DELETE CASCADE,
  days INTEGER
) WITHOUT ROWID;
CREATE TABLE sync_health (
  account_id TEXT PRIMARY KEY REFERENCES accounts (account_id) ON DELETE CASCADE,
  last_success_at TEXT,
  last_attempt_at TEXT NOT NULL,
  problem TEXT
) WITHOUT ROWID;`,
  },
  {
    version: 8,
    name: 'time-keyed message IDs for newest-first search (P11.11)',
    // A new message's ID is the Unix second of received_at × 2^20 plus a slot (syncApply.timeKey), so the FTS rowid
    // order is time order and a search reads the newest hits without sorting all of them. `key_stale` = 1 marks a row
    // whose ID says nothing about its time: every row from before this version, a row whose instant has no key, and
    // (trigger) a row whose received_at moved to another second; search re-checks those rows one by one, and over
    // MAX_STALE_KEYS of them LocalStore.open re-keys them (syncApply.rekeyStaleTx, P11 review r1). The partial
    // index on unindexed rows lets the search coverage count them without reading every row; the received_at index
    // lets the views across every mailbox (All Inbox, Important) read their newest page without sorting every row.
    sql: `
ALTER TABLE messages ADD COLUMN key_stale INTEGER NOT NULL DEFAULT 0;
UPDATE messages SET key_stale = 1;
CREATE INDEX messages_key_stale_idx ON messages (id) WHERE key_stale = 1;
CREATE INDEX messages_unindexed_idx ON messages (account_id) WHERE envelope IS NULL;
CREATE INDEX messages_received_idx ON messages (received_at DESC, message_id DESC);
CREATE TRIGGER messages_key_moved AFTER UPDATE OF received_at ON messages
WHEN new.key_stale = 0 AND (new.id / 1048576) IS NOT CAST(strftime('%s', new.received_at) AS INTEGER)
BEGIN
  UPDATE messages SET key_stale = 1 WHERE id = new.id;
END;`,
  },
  {
    version: 9,
    name: 'Screener sender choices (P10.06)',
    // UX-10: the user's Screener allow / deny per sender, as the backend's override answer recorded it. `addr_key` is
    // the sender's keyed address hash (correspondents.addr_key), so the table holds no address; the switch itself is
    // the sealed setting `screener` (screener.ts). Choices are view state only: nothing at the provider changes (I-07).
    sql: `
CREATE TABLE screener_senders (
  addr_key TEXT PRIMARY KEY,
  choice TEXT NOT NULL CHECK (choice IN ('allow', 'deny')),
  decided_at TEXT NOT NULL
) WITHOUT ROWID;`,
  },
  {
    version: 10,
    name: 'synced Screener state per classification (P10.10)',
    // The backend's classification of a message arrives through sync with the user's current Screener choice for its
    // From sender (allow / deny / none). It is kept beside the result so a choice made on another device also applies
    // once the sender becomes known here (the envelope arrives after the classification). NULL = not from sync.
    sql: `
ALTER TABLE classifications ADD COLUMN screener TEXT CHECK (screener IN ('allow', 'deny', 'none'));`,
  },
  {
    version: 11,
    name: 'unknown attachment flags in search coverage (P11.17)',
    // An envelope may arrive without saying whether the message has attachments (has_attachments stays NULL). The
    // search coverage counts those rows per mailbox so a has-attachment search is not reported complete while some
    // flags are unknown; the partial index lets it count them without reading every row.
    sql: `
CREATE INDEX messages_attachment_unknown_idx ON messages (account_id) WHERE has_attachments IS NULL;`,
  },
  {
    version: 12,
    name: 'categories per classification (P10.11)',
    // The Smart box group: the user's taxonomy categories of a message as sync delivers them (the user's category
    // correction, else the model's categories at the calibrated cut-off), a JSON array of labels. NULL = not decided.
    sql: `
ALTER TABLE classifications ADD COLUMN categories TEXT;`,
  },
  {
    version: 13,
    name: 'envelope steps (P20.08)',
    // ADR-0032: an envelope arrives in two steps. 0 = none, 1 = headers only (the preview is pending), 2 = complete,
    // 3 = the backend has no preview for it (header-only for good: attachments stay unknown). Envelopes from before
    // this version came in one step: complete, so nothing is asked for again.
    sql: `
ALTER TABLE messages ADD COLUMN envelope_state INTEGER NOT NULL DEFAULT 0;
UPDATE messages SET envelope_state = 2 WHERE envelope IS NOT NULL;
CREATE INDEX messages_preview_pending_idx ON messages (account_id, received_at DESC, id DESC) WHERE envelope_state = 1;`,
  },
  {
    version: 14,
    name: 'message size limit per mailbox (P21.06)',
    // The largest message the mailbox sends (octets, encoded) as the account list says; NULL = not known.
    sql: 'ALTER TABLE accounts ADD COLUMN message_limit INTEGER;',
  },
  {
    version: 15,
    name: 'HTML in the body cache (P21.08)',
    // ADR-0034: `body` stays the text; `html` is the backend's sanitized HTML and `parts` the inline part descriptors,
    // each sealed on its own; `bytes` counts text and HTML. A NULL kind is a row from before this version: it opens as
    // text and is fetched once more. kind 'html' with a NULL html was over the size limit.
    sql: `
ALTER TABLE body_cache ADD COLUMN kind TEXT CHECK (kind IN ('text', 'html'));
ALTER TABLE body_cache ADD COLUMN html BLOB;
ALTER TABLE body_cache ADD COLUMN parts BLOB;`,
  },
  {
    version: 16,
    name: 'new mail is announced from a point in time (P21.09)',
    // ADR-0030: only a message received after the mailbox was first complete on this device is new. NULL = its first
    // snapshot is not finished. A mailbox that was complete before this version starts now.
    sql: `
ALTER TABLE sync_cursors ADD COLUMN notify_since TEXT;
UPDATE sync_cursors SET notify_since = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE phase = 'live' OR snapshot_gen > 1;`,
  },
  {
    version: 17,
    name: 'header fields in the body cache (P21.12)',
    // ADR-0034: the bounded header fields of the message, sealed on their own, with the lifetime of the body; `bytes`
    // counts them. NULL = the server sent none, or a row from before this version.
    sql: 'ALTER TABLE body_cache ADD COLUMN headers BLOB;',
  },
  {
    version: 18,
    name: 'the end of an Undo Send window (P22.16)',
    // Written once the queued message is stored: a row of its own, because the sealed draft holds its files and takes
    // seconds to write. It counts until the draft is written again, which then holds the time itself.
    sql: `
CREATE TABLE send_holds (
  draft_id TEXT PRIMARY KEY REFERENCES local_drafts (draft_id) ON DELETE CASCADE,
  send_after TEXT NOT NULL
) WITHOUT ROWID;`,
  },
  {
    version: 19,
    name: 'further folders of a move (P20.26)',
    // On JMAP a message is in a set of folders and a move replaces it: the undo names every folder it had. A JSON array of
    // folder IDs besides target_folder_id (plain, like it); NULL = none.
    sql: 'ALTER TABLE pending_actions ADD COLUMN also_folder_ids TEXT;',
  },
  {
    version: 20,
    name: 'the folder a move leaves (P22.33)',
    // On Gmail a move adds a label and keeps the others: the undo names the label the move had added. NULL = none.
    sql: 'ALTER TABLE pending_actions ADD COLUMN from_folder_id TEXT;',
  },
  {
    version: 21,
    name: 'what an action waits for (P22.34)',
    // confirmed_at: the provider has it, but the synced base does not show it yet. throttled: the pause until not_before
    // was asked for by the server (429), so a connection that is back does not end it.
    sql: `
ALTER TABLE pending_actions ADD COLUMN confirmed_at TEXT;
ALTER TABLE pending_actions ADD COLUMN throttled INTEGER NOT NULL DEFAULT 0 CHECK (throttled IN (0, 1));`,
  },
  {
    version: 22,
    name: 'how long the server asked an action to wait (P22.39)',
    // pause_until: Retry-After of any answer, or the pause after 429; NULL = the wait until not_before is only the backoff,
    // which a connection that is back ends. Replaces throttled.
    sql: `
ALTER TABLE pending_actions ADD COLUMN pause_until TEXT;
UPDATE pending_actions SET pause_until = not_before WHERE throttled = 1;
ALTER TABLE pending_actions DROP COLUMN throttled;`,
  },
  {
    version: 23,
    name: 'a draft save on its way to the provider (P23.18)',
    // What the next save must know if the app ends before the answer: sealed, without file bytes. A row of its own, like
    // send_holds, because the sealed draft holds its files. It counts until the draft is written again, which then holds it.
    sql: `
CREATE TABLE draft_saves (
  draft_id TEXT PRIMARY KEY REFERENCES local_drafts (draft_id) ON DELETE CASCADE,
  note BLOB NOT NULL
) WITHOUT ROWID;`,
  },
  {
    version: 24,
    name: 'the path of a folder (P24.02)',
    // The names from the root to the folder's own, a sealed JSON array; NULL = not known. An older app ignored the field
    // and no event says it again, so every mailbox takes one new snapshot. Folders come with its first page only: a
    // snapshot in progress begins again.
    sql: `
ALTER TABLE folders ADD COLUMN path BLOB;
UPDATE sync_cursors SET snapshot_token = NULL, phase = CASE phase WHEN 'snapshot' THEN 'snapshot' ELSE 'resync' END;`,
  },
  {
    version: 25,
    name: 'the folders of the user (P25.05)',
    // ADR-0037, userFolders.ts. The plain columns hold what the user sees, the server's state with the queue on top, because
    // the lists read them in SQL; the server's own state stands beside it. user_folders: shown = 0 is a folder that a waiting
    // operation deleted; body = name and filter, server_body = the folder as the server gave it (NULL = it has none), both
    // sealed. folder_placements: folder_id NULL = Primary; placed = 0 is a message that a waiting operation gave back to the
    // filters. No foreign key to user_folders: a place can arrive before its folder. pending_folder_ops: op is sealed;
    // pause_until as in pending_actions. An older app ignored the places in the feed: every mailbox takes one new snapshot.
    sql: `
CREATE TABLE user_folders (
  folder_id TEXT PRIMARY KEY,
  shown INTEGER NOT NULL,
  body BLOB NOT NULL,
  icon TEXT NOT NULL,
  color INTEGER NOT NULL,
  position INTEGER NOT NULL,
  pin_position INTEGER,
  paused_at TEXT,
  notify INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  server_body BLOB
) WITHOUT ROWID;
CREATE TABLE folder_placements (
  message INTEGER PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
  folder_id TEXT,
  placed INTEGER NOT NULL,
  server_folder_id TEXT,
  server_placed INTEGER NOT NULL
);
CREATE INDEX folder_placements_folder_idx ON folder_placements (folder_id, message) WHERE placed = 1;
CREATE TABLE pending_folder_ops (
  seq INTEGER PRIMARY KEY,
  op_key TEXT NOT NULL UNIQUE,
  op BLOB NOT NULL,
  conflict INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  not_before TEXT,
  pause_until TEXT
);
UPDATE sync_cursors SET snapshot_token = NULL, phase = CASE phase WHEN 'snapshot' THEN 'snapshot' ELSE 'resync' END;`,
  },
  {
    version: 26,
    name: 'what the filters of the folders match (P25.06)',
    // folderMembers.ts. folder_matches: the plain result of a filter, whatever the place or the provider folder of the message.
    // folder_scans: the folders with a filter; next = the scan has seen every row ID from here up (NULL = none yet). folder_dirty:
    // messages whose facts changed since they were tested; the trigger writes them in the transaction of the change.
    sql: `
CREATE TABLE folder_matches (
  folder_id TEXT NOT NULL,
  message INTEGER NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  PRIMARY KEY (folder_id, message)
) WITHOUT ROWID;
CREATE INDEX folder_matches_message_idx ON folder_matches (message);
CREATE TABLE folder_scans (
  folder_id TEXT PRIMARY KEY,
  next INTEGER,
  done INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE folder_dirty (message INTEGER PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE);
CREATE TRIGGER messages_facts_changed AFTER UPDATE OF received_at, size ON messages
WHEN new.envelope IS NOT NULL AND (new.received_at IS NOT old.received_at OR new.size IS NOT old.size) AND EXISTS (SELECT 1 FROM folder_scans)
BEGIN
  INSERT OR IGNORE INTO folder_dirty (message) VALUES (new.id);
END;
INSERT INTO folder_scans (folder_id, next, done) SELECT folder_id, NULL, 0 FROM user_folders WHERE shown = 1;`,
  },
  {
    version: 27,
    name: 'the state of an operation on folders (P26.05)',
    // userFolders.ts `FolderOpState`: held, queued or sending. An older app did not write down whether a request had left, so what
    // waits counts as one that may have.
    sql: `
ALTER TABLE pending_folder_ops ADD COLUMN state TEXT NOT NULL DEFAULT 'queued';
UPDATE pending_folder_ops SET state = 'sending';`,
  },
];

/** Every table of the client schema, in an order that deletes children before parents. */
export const DATA_TABLES = [
  'fts_messages', 'body_cache', 'attachment_cache', 'attachments', 'message_correspondents', 'correspondents',
  'classifications', 'user_overrides', 'participants',
  'folder_matches', 'folder_dirty', 'folder_scans', 'folder_placements', 'user_folders', 'pending_folder_ops',
  'overlay_locations', 'message_overlay', 'message_locations', 'messages', 'threads', 'pending_action_messages', 'pending_actions', 'send_holds', 'draft_saves', 'local_drafts', 'sync_events', 'sync_cursors', 'smart_boxes', 'offline_scopes', 'sync_health', 'screener_senders',
  'folders', 'accounts', 'settings',
] as const;

export class StoreSchemaTooNewError extends Error {
  constructor(readonly found: number, readonly supported: number) {
    super(`local store schema v${found} is newer than this build supports (v${supported})`);
    this.name = 'StoreSchemaTooNewError';
  }
}

export function schemaVersion(db: SqlDb): number {
  return Number(db.selectValue('PRAGMA user_version') ?? 0);
}

function checkOrder(list: readonly Migration[]): void {
  list.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error(`migration list is not contiguous at index ${i} (v${m.version})`);
  });
}

/**
 * Brings `db` to the newest version in `list`. Each step runs with its version bump in one transaction, so a failing
 * step leaves the database at the previous version. A database newer than the build is refused (the caller rebuilds
 * the cache from the backend: it is always rebuildable).
 */
export function migrate(db: SqlDb, list: readonly Migration[] = MIGRATIONS): { from: number; to: number } {
  checkOrder(list);
  db.exec('PRAGMA foreign_keys = ON');
  const from = schemaVersion(db);
  const latest = list.length;
  if (from > latest) throw new StoreSchemaTooNewError(from, latest);
  for (const m of list.slice(from)) {
    transaction(db, () => {
      db.exec(m.sql);
      db.exec(`PRAGMA user_version = ${m.version}`);
    });
  }
  return { from, to: latest };
}
