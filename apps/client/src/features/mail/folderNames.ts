// SPDX-License-Identifier: AGPL-3.0-only
// How a provider folder is named on screen (P21.12, docs/product/ux.md UX-02): a folder with a role by its localized
// name, any other by its path joined with "/" (P24.02; the provider's name while the path is not known), without Gmail's
// "[Gmail]/" and without an INBOX that is only the server's prefix. Names of one mailbox stay different from each other:
// two folders with the same role, or a folder that is already called like that, keep the provider's names. Display only:
// the stored name and the provider's folder do not change (I-07).
import type { Translate } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import { type MailboxFolder, sortFolders } from '../../store/mailboxes';
import { foldText } from '../commands/palette';

const plain = (name: string) => name.replace(/^\[(?:Gmail|Google Mail)\]\/(?=.)/, '');

const isInbox = (part: string | undefined) => part?.toUpperCase() === 'INBOX';

/** The mailboxes whose INBOX is only the server's prefix: every folder but INBOX itself stands under it. */
function inboxIsPrefix(folders: readonly MailboxFolder[]): (accountId: string) => boolean {
  const not = new Set(folders.filter((f) => !isInbox(f.path?.[0])).map((f) => f.accountId));
  return (accountId) => !not.has(accountId);
}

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
  const short = (f: MailboxFolder) => {
    if (f.role !== null || f.path === undefined) return plain(f.name);
    const [first, ...rest] = f.path;
    const drop = rest.length > 0 && (/^\[(?:Gmail|Google Mail)\]$/.test(first ?? '') || (isInbox(first) && prefixed(f.accountId)));
    return (drop ? rest : f.path).join('/');
  };
  const full = (f: MailboxFolder) => f.path?.join('/') ?? f.name;
  const roles = count((f) => f.role);
  const names = count((f) => foldText(short(f)));
  const wholes = count(full);
  const named = folders.map((f) => {
    const own = short(f);
    if (f.role !== null && roles(f, f.role) === 1) {
      const localized = t(`mail.folder.role.${f.role}` as MessageKey);
      const taken = names(f, foldText(localized)) - (foldText(own) === foldText(localized) ? 1 : 0);
      if (taken === 0) return { ...f, name: localized };
    }
    if (names(f, foldText(own)) === 1) return { ...f, name: own };
    return { ...f, name: f.role === null && wholes(f, full(f)) === 1 ? full(f) : f.name };
  });
  return [...new Set(named.map((f) => f.accountId))].flatMap((id) => sortFolders(named.filter((f) => f.accountId === id)));
}
