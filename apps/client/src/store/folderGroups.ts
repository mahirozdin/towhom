// SPDX-License-Identifier: AGPL-3.0-only
// Provider folders of several mailboxes as one row (P24.03; the rule and its table: docs/development/folders/p24-shared-boxes.md,
// "Merge key"). The sidebar, the Move menu and the actions use this one rule. A row is a set of provider folders with at most
// one per mailbox, so a message counts once in it. A wrong merge hides which mailbox mail is in: what is not known for
// sure stands alone. Pure and read-only: no folder is changed or created (I-07).
import type { FolderRole } from '../generated/api';
import { FOLDER_ROLE_ORDER, type FolderRef, type MailboxFolder, compareNames } from './mailboxes';

export interface FolderGroup {
  /** Stable while the folders are: it depends neither on the order of the mailboxes nor on that of the folders. */
  key: string;
  /** What the row reads; plain text. */
  name: string;
  role: FolderRole | null;
  /** In the order of the mailboxes. */
  members: FolderRef[];
  unread: number;
}

/** The roles that All Inbox, Starred, Sent and the shared boxes show: they have no row. */
const SHOWN_ELSEWHERE: ReadonlySet<FolderRole> = new Set(['inbox', 'flagged', 'sent', 'archive', 'junk', 'trash']);

/**
 * How a part of a provider path is compared: without case, white space and Unicode form, the Turkish i forms as one.
 * Accents stay ("Ödeme" is not "Odeme"), unlike in the two `foldText` of the search, which must not be used here.
 */
const fold = (s: string) => s.normalize('NFC').replace(/[İIı]/g, 'i').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * How the names of the user's own folders are compared, here and on the server (`domain::folder::name_key`): as `fold`,
 * and U+0085 is white space, which only the server's language counts. It also says which rows read the same, but never
 * which provider folders are one row.
 */
export const nameKey = (s: string) => fold(s.replace(/\u0085/g, ' '));

/** Something of it can be read: not only blanks and control signs. */
const readable = (s: string) => /[^\s\p{Cc}\p{Cf}]/u.test(s);

const isInbox = (part: string | undefined) => part?.toUpperCase() === 'INBOX';

/** The mailboxes whose INBOX is only the server's prefix: every folder but INBOX itself stands under it. */
export function inboxIsPrefix(folders: readonly MailboxFolder[]): (accountId: string) => boolean {
  const not = new Set(folders.filter((f) => !isInbox(f.path?.[0])).map((f) => f.accountId));
  return (accountId) => !not.has(accountId);
}

/** A path without Gmail's "[Gmail]" and, when it is only the server's prefix, without INBOX. */
export function ownPath(path: readonly string[], inboxPrefix: boolean): readonly string[] {
  const [first, ...rest] = path;
  return rest.length > 0 && (/^\[(?:Gmail|Google Mail)\]$/.test(first ?? '') || (inboxPrefix && isInbox(first))) ? rest : path;
}

const standsAlone = (f: MailboxFolder) => `id:${f.folderId}`;

/**
 * The key folders of different mailboxes share when they are one row: the role, else the whole path. Without a known path
 * the folder stands alone. `inboxPrefix`: what `inboxIsPrefix` says of its mailbox.
 */
export function folderKey(f: MailboxFolder, inboxPrefix = false): string {
  if (f.role !== null) return `role:${f.role}`;
  if (f.path === undefined || f.path.length === 0 || !f.path.every(readable)) return standsAlone(f);
  return `path:${JSON.stringify(ownPath(f.path, inboxPrefix).map(fold))}`;
}

const rank = (role: FolderRole | null) => (role === null ? FOLDER_ROLE_ORDER.length : FOLDER_ROLE_ORDER.indexOf(role));

/**
 * The rows of the provider folders: roles first, then by name. `accounts` are the mailboxes to show, in their order; a folder
 * of any other is left out. `roleNames`: how the screen calls a role; a merged role row reads so, and a folder that reads
 * like one of the shared boxes gets the addresses of its mailboxes, as rows that read the same do.
 */
export function groupFolders(
  folders: readonly MailboxFolder[], accounts: readonly { accountId: string; address: string }[], roleNames: Partial<Record<FolderRole, string>> = {},
): FolderGroup[] {
  const prefixed = inboxIsPrefix(folders);
  const own = new Map<string, MailboxFolder[]>();
  for (const f of folders) {
    if (f.role === null || !SHOWN_ELSEWHERE.has(f.role)) own.set(f.accountId, [...(own.get(f.accountId) ?? []), f]);
  }
  const groups = new Map<string, FolderGroup>();
  for (const { accountId } of accounts) {
    const keyed = (own.get(accountId) ?? []).map((f) => ({ f, key: folderKey(f, prefixed(accountId)) }));
    const taken = new Map<string, number>();
    for (const { key } of keyed) taken.set(key, (taken.get(key) ?? 0) + 1);
    for (const { f, key: shared } of keyed) {
      const twice = (taken.get(shared) ?? 0) > 1; // the mailbox has two of them: neither merges, both keep the provider's name
      const key = twice ? standsAlone(f) : shared;
      const group = groups.get(key);
      if (group) {
        group.members.push({ accountId, folderId: f.folderId });
        group.unread += f.unread;
        continue;
      }
      const path = f.path === undefined || f.path.length === 0 ? null : (twice ? f.path : ownPath(f.path, prefixed(accountId))).join('/');
      const provider = path ?? f.name;
      const name = (f.role !== null && !twice ? roleNames[f.role] : undefined) ?? (readable(provider) ? provider : f.folderId);
      groups.set(key, { key, name, role: f.role, members: [{ accountId, folderId: f.folderId }], unread: f.unread });
    }
  }
  const rows = [...groups.values()];
  const reads = new Map<string, number>();
  for (const role of SHOWN_ELSEWHERE) if (roleNames[role] !== undefined) reads.set(nameKey(roleNames[role]), 1);
  for (const g of rows) reads.set(nameKey(g.name), (reads.get(nameKey(g.name)) ?? 0) + 1);
  const address = new Map(accounts.map((a) => [a.accountId, a.address]));
  return rows
    .map((g) => ((reads.get(nameKey(g.name)) ?? 0) > 1 ? { ...g, name: `${g.name} · ${g.members.map((m) => address.get(m.accountId)).join(', ')}` } : g))
    .sort((a, b) => rank(a.role) - rank(b.role) || compareNames(a.name, b.name) || (a.key < b.key ? -1 : 1));
}
