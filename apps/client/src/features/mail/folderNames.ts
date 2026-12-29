// SPDX-License-Identifier: AGPL-3.0-only
// How a provider folder is named on screen (P21.12, docs/product/ux.md UX-02): a folder with a role by its localized
// name, any other by its path joined with "/" (P24.02; the provider's name while the path is not known), without Gmail's
// "[Gmail]/" and without an INBOX that is only the server's prefix. Names of one mailbox stay different from each other:
// two folders with the same role, or a folder that is already called like that, keep the provider's names. Display only:
// the stored name and the provider's folder do not change (I-07).
import type { Translate } from '../../i18n/I18nProvider';
import type { FolderRole } from '../../generated/api';
import type { MessageKey } from '../../i18n';
import { inboxIsPrefix, ownPath } from '../../store/folderGroups';
import { FOLDER_ROLE_ORDER, type MailboxFolder, sortFolders } from '../../store/mailboxes';
import { foldText } from '../commands/palette';

const plain = (name: string) => name.replace(/^\[(?:Gmail|Google Mail)\]\/(?=.)/, '');

const roleName = (role: FolderRole, t: Translate) => t(`mail.folder.role.${role}` as MessageKey);

/** How the screen calls the folders with a role (`groupFolders`, `moveTargets`). */
export const roleNames = (t: Translate): Partial<Record<FolderRole, string>> =>
  Object.fromEntries(FOLDER_ROLE_ORDER.map((role) => [role, roleName(role, t)]));

/** The folders with their names on screen, in `sortFolders` order inside each mailbox. */
export function displayFolders(folders: readonly MailboxFolder[], t: Translate): MailboxFolder[] {
  const count = (key: (f: MailboxFolder) => string | null) => {
    const n = new Map<string, number>();
    for (const f of folders) {
      const k = key(f);
      if (k !== null) n.set(`${f.accountId} ${k}`, (n.get(`${f.accountId} ${k}`) ?? 0) + 1);
    }
    return (f: MailboxFolder, k: string) => n.get(`${f.accountId} ${k}`) ?? 0;
  };
  const prefixed = inboxIsPrefix(folders);
  const short = (f: MailboxFolder) =>
    (f.role !== null || f.path === undefined ? plain(f.name) : ownPath(f.path, prefixed(f.accountId)).join('/'));
  const full = (f: MailboxFolder) => f.path?.join('/') ?? f.name;
  const roles = count((f) => f.role);
  const names = count((f) => foldText(short(f)));
  const wholes = count(full);
  const named = folders.map((f) => {
    const own = short(f);
    if (f.role !== null && roles(f, f.role) === 1) {
      const localized = roleName(f.role, t);
      const taken = names(f, foldText(localized)) - (foldText(own) === foldText(localized) ? 1 : 0);
      if (taken === 0) return { ...f, name: localized };
    }
    if (names(f, foldText(own)) === 1) return { ...f, name: own };
    return { ...f, name: f.role === null && wholes(f, full(f)) === 1 ? full(f) : f.name };
  });
  return [...new Set(named.map((f) => f.accountId))].flatMap((id) => sortFolders(named.filter((f) => f.accountId === id)));
}
