// SPDX-License-Identifier: AGPL-3.0-only
// From in the composer (P21.07, UX-04): always shown, with the usable addresses of every active mailbox. A mailbox whose
// addresses are not known (yet) is listed under its label, so the user still sees and chooses where the message leaves
// from. Only the composer's own mailbox is offered while the message keeps files of its original.
import { useT } from '../../i18n/I18nProvider';
import type { SenderAddress } from '../../generated/api';
import { senderText } from '../settings/senderAliases';

export interface FromMailbox {
  accountId: string;
  label: string;
  /** Its usable addresses, its own first; empty = not known. */
  senders: readonly SenderAddress[];
}

export interface FromFieldProps {
  mailboxes: readonly FromMailbox[];
  /** The composer's mailbox. */
  accountId: string;
  /** The address picked in it; absent = its own. */
  from?: string | undefined;
  disabled: boolean;
  /** The message keeps files of its original: it cannot leave from another mailbox. */
  pinned: boolean;
  /** `from` absent = the mailbox's own address. */
  onChoose(accountId: string, from?: string): void;
}

interface Choice {
  value: string;
  text: string;
  from?: string;
}

/** The choices of a mailbox. The values of the composer's own mailbox are the address, or empty for its own. */
function choicesOf(m: FromMailbox, current: boolean, picked: string | undefined): Choice[] {
  const value = (from: string) => (current ? from : `${m.accountId} ${from}`);
  const known = m.senders.map((s, i) => ({ value: value(i === 0 ? '' : s.address), text: senderText(s), ...(i === 0 ? {} : { from: s.address }) }));
  const out: Choice[] = known.length ? known : [{ value: value(''), text: m.label }];
  // A saved pick stays visible, also when the list no longer has it or could not be loaded.
  if (picked && !m.senders.some((s) => s.address.toLowerCase() === picked.toLowerCase())) out.push({ value: value(picked), text: picked, from: picked });
  return out;
}

export function FromField({ mailboxes, accountId, from, disabled, pinned, onChoose }: FromFieldProps) {
  const t = useT();
  const groups = mailboxes.map((m) => ({ ...m, choices: choicesOf(m, m.accountId === accountId, m.accountId === accountId ? from : undefined) }));
  const options = (choices: readonly Choice[], off: boolean) =>
    choices.map((c) => <option key={c.value} value={c.value} disabled={off}>{c.text}</option>);
  const only = groups.length === 1 ? groups[0] : undefined;
  const picked = groups.find((g) => g.accountId === accountId)?.choices.find((c) => c.from?.toLowerCase() === from?.toLowerCase());
  const hint = pinned && !only;
  return (
    <div className="composer-row" data-field="from">
      <label htmlFor="composer-from">{t('mail.compose.from')}</label>
      <select id="composer-from" disabled={disabled} value={picked?.value ?? ''} {...(hint ? { 'aria-describedby': 'composer-from-hint' } : {})}
        onChange={(e) => {
          const v = e.currentTarget.value;
          for (const g of groups) {
            const c = g.choices.find((x) => x.value === v);
            if (c) onChoose(g.accountId, c.from);
          }
        }}>
        {only ? options(only.choices, false) : groups.map((g) => (
          <optgroup key={g.accountId} label={g.label}>{options(g.choices, pinned && g.accountId !== accountId)}</optgroup>
        ))}
      </select>
      {hint ? <p id="composer-from-hint" className="field-hint">{t('mail.compose.from.pinned')}</p> : null}
    </div>
  );
}
