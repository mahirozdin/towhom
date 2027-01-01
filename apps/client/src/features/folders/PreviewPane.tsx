// SPDX-License-Identifier: AGPL-3.0-only
// What saving the filter does to the mail (P25.08): the number after it and now, what comes in and what goes out with the reason in
// words and a sign, and "Don't let in" for a sender. Sender, subject and address are untrusted text and drawn as such.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Avatar } from '../../design/controls/Avatar';
import { Icon } from '../../design/Icon';
import { minus, plus } from '../../design/icons/mail';
import type { MessageKey } from '../../i18n';
import { useLocale, useT } from '../../i18n/I18nProvider';
import { parseMailbox } from '../../reader/sender';
import { type FolderDefinition, type Row, type Sender, canonicalAddress } from '../../store/folderFilter';
import type { PreviewRow } from '../../store/folderMembers';
import { foldText } from '../../store/searchText';
import { RowAccountName, rowAccounts } from '../mail/rowAccount';
import { rowDate, useToday } from '../mail/rowDate';
import { amount, counted } from './counts';
import type { FilterAccount } from './FilterCards';
import { Parts, type SentencePart, type SentenceWords, conditionParts, fillParts } from './FilterSentence';
import type { Preview } from './folderPreview';

/** Rows shown before "more" is pressed, and with every press. */
const SHOWN = 20;

/** The value that let the message in or keeps it out: the word of the subject, else the sender. */
function whyParts(w: SentenceWords, d: FolderDefinition, r: PreviewRow): SentencePart[] {
  const [kind, key = ''] = (r.by ?? '').split(/:(.*)/s);
  const text = (s: string): SentencePart[] => [{ value: true, text: s }];
  const of = (rows: readonly Row[]): SentencePart[] => {
    const words = rows.flatMap((x) => (x.field === 'subject' ? x.any.filter((v) => foldText(r.subject).includes(foldText(v))) : []));
    if (words[0] !== undefined) return text(w.t('folders.sentence.word', { word: words[0] }));
    return rows[0] ? conditionParts(w, rows[0]) : [];
  };
  switch (kind) {
    case 'sender':
      return text(d.senders[Number(key)]?.value ?? '');
    case 'card':
      return of(d.cards.find((c) => c.id === key)?.rows ?? []);
    case 'except_sender':
      return fillParts(w.t('folders.preview.whyExcept'), { why: text(d.except.senders[Number(key)]?.value ?? '') });
    case 'except_row':
      return fillParts(w.t('folders.preview.whyExcept'), { why: of(d.except.rows.filter((x) => x.id === key)) });
    default:
      return [{ value: false, text: w.t('folders.preview.whyNothing') }];
  }
}

export function PreviewCount({ preview, isNew, className }: { preview: Preview; isNew: boolean; className: string }) {
  const t = useT();
  const { numbers, partial, failed } = preview;
  if (numbers === null) return <div className={className} data-preview="counting"><p>{t(failed ? 'folders.preview.failed' : 'folders.preview.counting')}</p><p>{t('folders.preview.scope')}</p></div>;
  const after = numbers.now + numbers.in - numbers.out;
  const key: MessageKey = isNew ? (after === 1 && !partial ? 'folders.preview.newOne' : 'folders.preview.new') : after === 1 && !partial ? 'folders.preview.afterOne' : 'folders.preview.after';
  const [number, now] = [amount(t, after, partial), amount(t, numbers.now, partial)];
  return (
    <div className={className} data-preview={partial ? 'partial' : 'complete'}>
      <p className="preview-number"><Parts whole of={fillParts(t(key), { count: [{ value: true, text: number }], now: [{ value: false, text: now }] })} /></p>
      <p>{t('folders.preview.scope')}</p>
    </div>
  );
}

export interface PreviewPaneProps {
  preview: Preview;
  /** The filter the preview was made for. */
  definition: FolderDefinition;
  isNew: boolean;
  accounts: readonly FilterAccount[];
  /** Null: the filter cannot be edited. `listed`: the message came by its address in the list. */
  onRefuse: ((sender: Sender, listed: boolean) => void) | null;
  /** P25.09: it stands in the place of the message list, so its rows are as high as those, and a row opens its message. */
  inPlace?: { readonly height: number; open(messageId: string): void } | undefined;
}

export function PreviewPane({ preview, definition, isNew, accounts, onRefuse, inPlace }: PreviewPaneProps) {
  const t = useT();
  const locale = useLocale();
  const today = useToday();
  const [only, setOnly] = useState<'all' | 'in' | 'out'>('all');
  const [most, setMost] = useState(SHOWN);
  /** Whose mail it is, while there is more than one mailbox. */
  const names = useMemo(() => (accounts.length > 1 ? rowAccounts(accounts.map((a) => ({ accountId: a.accountId, providerPreset: a.address })), new Map()) : null), [accounts]);
  const list = useRef<HTMLUListElement>(null);
  /** What has the focus in the list, and the place of its row: when the row goes, the one that took its place gets it. */
  const focused = useRef<{ el: HTMLElement; at: number } | null>(null);
  const { numbers, partial, rows } = preview;
  const kinds = numbers !== null && !isNew && numbers.in + numbers.out > 0;
  const shown = kinds && only !== 'all' ? rows.filter((r) => r.change === only) : rows;
  const visible = shown.slice(0, most);
  useEffect(() => {
    const was = focused.current;
    if (was === null || was.el.isConnected || !list.current) return;
    focused.current = null;
    if (document.activeElement !== document.body && document.activeElement !== null) return;
    const all = list.current.querySelectorAll<HTMLElement>('.preview-row');
    (all[Math.min(was.at, all.length - 1)] ?? list.current).focus();
  });
  const total = numbers === null ? null : kinds && only === 'in' ? numbers.in : kinds && only === 'out' ? numbers.out : numbers.now + numbers.in;
  const left = (total ?? 0) - visible.length;
  const words = { t, locale, accountName: (id: string) => accounts.find((a) => a.accountId === id)?.address };
  const says = numbers === null || partial ? '' : `${counted(t, isNew ? 'folders.preview.new' : 'folders.preview.after', numbers.now + numbers.in - numbers.out, false).replace('{now}', String(numbers.now))}`;
  return (
    <>
      {kinds ? (
        <div className="preview-kinds" role="group" aria-label={t('folders.preview')}>
          {(['all', 'in', 'out'] as const).map((kind) => (
            <button key={kind} type="button" className="filter-chip" data-preview-kind={kind} aria-pressed={only === kind} onClick={() => {
              setOnly(kind);
              setMost(SHOWN);
            }}>
              {kind === 'all' ? null : <Icon of={kind === 'in' ? plus : minus} small />}
              {kind === 'all' ? t('folders.preview.all') : counted(t, `folders.preview.${kind}`, numbers[kind], partial)}
            </button>
          ))}
        </div>
      ) : null}
      {numbers && numbers.blocked > 0 ? <p className="filter-hint" data-preview-note="blocked">{counted(t, 'folders.preview.blocked', numbers.blocked, partial)}</p> : null}
      {numbers && numbers.byHand > 0 ? <p className="filter-hint" data-preview-note="byHand">{counted(t, 'folders.preview.byHand', numbers.byHand, partial)}</p> : null}
      <ul ref={list} className="preview-list" tabIndex={-1} aria-label={t('folders.preview')} aria-busy={numbers === null || partial} onFocus={(e) => {
        const li = e.target.closest<HTMLElement>('.preview-row');
        focused.current = li ? { el: e.target, at: [...e.currentTarget.children].indexOf(li) } : null;
      }}>
        {visible.map((r) => {
          const { name, address } = parseMailbox(r.sender);
          const from = canonicalAddress(address);
          const mailbox = names?.get(r.accountId);
          const date = rowDate(r.receivedAt, today, locale, t);
          const changes = !isNew && r.change !== 'stay';
          return (
            <li key={r.messageId} className="preview-row" tabIndex={-1} data-message-id={r.messageId} data-change={r.change} {...(inPlace ? { style: { height: inPlace.height } } : {})}>
              <span className="preview-face"><Avatar name={name || address} small />{changes ? <span className="preview-mark"><Icon of={r.change === 'in' ? plus : minus} small /></span> : null}</span>
              <span className="preview-from" title={name && address ? `${name} <${address}>` : address}><span className="preview-name" dir="auto">{name || address || t('mail.message.noSender')}</span>{name && address ? <span className="preview-address" dir="ltr">{address}</span> : null}</span>
              <span className="preview-date" title={date?.full}>{date?.short}</span>
              <span className="preview-subject" dir="auto" title={r.subject}>{r.change === 'out' ? <s>{r.subject || t('mail.message.noSubject')}</s> : r.subject || t('mail.message.noSubject')}</span>
              {mailbox ? <RowAccountName account={mailbox} /> : null}
              {changes && inPlace ? <span className="preview-badge">{t(r.change === 'in' ? 'folders.preview.badgeIn' : 'folders.preview.badgeOut')}</span> : null}
              {changes ? <span className="preview-why"><Parts whole={inPlace !== undefined} of={inPlace ? whyParts(words, definition, r) : fillParts(t(r.change === 'in' ? 'folders.preview.comesIn' : 'folders.preview.goesOut'), { why: whyParts(words, definition, r) })} /></span> : null}
              {inPlace ? <button type="button" className="preview-open" data-action="preview-open" aria-label={[name || address || t('mail.message.noSender'), r.subject || t('mail.message.noSubject')].join(', ')} onClick={() => inPlace.open(r.messageId)} /> : null}
              {onRefuse && from !== null && r.change !== 'out' && r.by !== null ? (
                <button type="button" className="btn btn-secondary preview-refuse" data-action="refuse-sender" aria-label={t('folders.preview.refuseName', { sender: from })} onClick={(e) => {
                  e.currentTarget.closest<HTMLElement>('.preview-row')?.focus(); // the button goes with the next answer
                  onRefuse({ kind: 'address', value: from }, r.by?.startsWith('sender:') === true && definition.senders[Number(r.by.slice(7))]?.kind === 'address');
                }}>{t('folders.preview.refuse')}</button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {left > 0 ? (shown.length > visible.length ? <button type="button" className="filter-add" data-action="preview-more" onClick={() => setMost((n) => n + SHOWN)}>{counted(t, 'folders.preview.more', left, partial)}</button>
        : <p className="filter-hint">{counted(t, 'folders.preview.more', left, partial)}</p>) : null}
      {numbers !== null && !partial && rows.length === 0 ? <p className="filter-hint" data-preview-note="empty">{t(definition.senders.length + definition.cards.length > 0 ? 'folders.emptyFilter' : 'folders.empty.body')}</p> : null}
      <p className="visually-hidden" role="status">{says}</p>
    </>
  );
}
