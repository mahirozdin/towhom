// SPDX-License-Identifier: AGPL-3.0-only
// Provider folders of the active mailboxes (P11.02, UX-02; docs/product/smart-boxes.md "Physical mailbox ≠ virtual
// box"). A folder row is the provider's own folder as sync delivered it: its name, its role and how many messages it
// holds, counted on the optimistic projection (pending moves and mark-read included) so the counts match what the
// provider will hold once the outbox has run. Read-only: listing folders never changes provider state (I-07).
import type { FolderRole } from '../generated/api';

/** Device setting holding a mailbox's own address and name (P21.07, sync/accountIdentity.ts); it goes with the mailbox. */
export function identitySetting(accountId: string): string {
  return `identity.${accountId}`;
}

/** Device setting: the user was asked for the name recipients see with this mailbox (P22.36); it goes with the mailbox. */
export function nameAskedSetting(accountId: string): string {
  return `identity.asked.${accountId}`;
}

/** One provider folder of one mailbox. */
export interface FolderRef {
  accountId: string;
  folderId: string;
}

export interface MailboxFolder extends FolderRef {
  /** The provider's folder name, unchanged. */
  name: string;
  /** The names from the root to this folder's own (P24.02). Absent = not known: an older server, or not listed since. */
  path?: string[];
  role: FolderRole | null;
  unread: number;
  total: number;
  /** The mailbox's folders are labels (Gmail): one message can be in several of them (`foldersAreLabels`). */
  labels?: true;
}

/** System roles first in this order (docs/product/smart-boxes.md, System group), then provider-specific folders. */
export const FOLDER_ROLE_ORDER: readonly FolderRole[] = [
  'inbox', 'flagged', 'important', 'drafts', 'sent', 'archive', 'all', 'junk', 'trash',
];

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
/** The order of folder names on every screen. */
export const compareNames = (a: string, b: string): number => collator.compare(a, b);

const rank = (f: MailboxFolder) => {
  const i = f.role === null ? -1 : FOLDER_ROLE_ORDER.indexOf(f.role);
  return i < 0 ? FOLDER_ROLE_ORDER.length : i;
};

/** Folder order inside one mailbox: role rank, then name (locale-aware), then folder ID (stable). */
export function sortFolders(folders: readonly MailboxFolder[]): MailboxFolder[] {
  return [...folders].sort((a, b) => rank(a) - rank(b) || compareNames(a.name, b.name)
    || (a.folderId < b.folderId ? -1 : a.folderId > b.folderId ? 1 : 0));
}

// Messages in folder `f.folder_id` on the optimistic projection (overlay locations when a pending action moved them).
export const IN_FOLDER = `(CASE WHEN o.has_locations = 1
  THEN EXISTS (SELECT 1 FROM overlay_locations l WHERE l.message = m.id AND l.folder_id = f.folder_id)
  ELSE EXISTS (SELECT 1 FROM message_locations l WHERE l.message = m.id AND l.folder_id = f.folder_id) END)`;
