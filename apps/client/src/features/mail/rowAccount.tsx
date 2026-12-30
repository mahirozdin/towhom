// SPDX-License-Identifier: AGPL-3.0-only
// The mailbox of a list row (P22.03): a dot in the mailbox's colour and a short name.
import { AccountDot } from '../../design/controls/Avatar';
import type { MailboxAccount } from '../../store/importance';

export interface RowAccount {
  /** The name of the mailbox everywhere else (its address, once that is known). */
  label: string;
  /** What stands before the @, or the whole label when another mailbox has the same. */
  short: string;
  /** Its place in the order in which the mailboxes were added: its colour. */
  index: number;
}

export function rowAccounts(accounts: readonly Pick<MailboxAccount, 'accountId' | 'providerPreset'>[], labels: ReadonlyMap<string, string>): Map<string, RowAccount> {
  const all = accounts.map((a, index) => {
    const label = labels.get(a.accountId) ?? a.providerPreset;
    return { id: a.accountId, label, index, before: /^(.+)@/.exec(label)?.[1] ?? label };
  });
  return new Map(all.map(({ id, label, index, before }) =>
    [id, { label, index, short: all.some((o) => o.id !== id && o.before === before) ? label : before }]));
}

export function RowAccountName({ account }: { account: RowAccount }) {
  return <span className="inbox-account" title={account.label}><AccountDot index={account.index} /><span>{account.short}</span></span>;
}
