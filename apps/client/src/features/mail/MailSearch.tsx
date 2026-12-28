// SPDX-License-Identifier: AGPL-3.0-only
// Search form and coverage indicator of the mail workspace (P11.07, UX-05; flow in mailSearch.ts). The form builds a
// SearchQuery from free text and the filters (from, to, subject, date range, attachment, unread, mailbox, folder);
// dates are whole local days (start inclusive, end inclusive). The indicator states what the results cover: the
// mailboxes and messages searched on this device, mailboxes still syncing, and what the server search added.
// P22.03: the form stands in place of the list head while the search is open. Two filters are chips that switch at once, the
// other chips open the panel at their field; a new filter runs the search again when one is shown. Escape empties the
// form, then closes it. Of the coverage one line shows, the rest stands behind "Details".
import { type KeyboardEvent, type SubmitEvent, useEffect, useId, useRef, useState } from 'react';
import { Field, FieldError } from '../../design/controls/Field';
import { IconButton } from '../../design/controls/IconButton';
import { Icon } from '../../design/Icon';
import { check, loaderCircle, x } from '../../design/icons/entry';
import { listFilter, search as searchIcon, searchX } from '../../design/icons/mail';
import { useT } from '../../i18n/I18nProvider';
import type { MailboxAccount } from '../../store/importance';
import type { MailboxFolder } from '../../store/mailboxes';
import { checkSearchQuery, SearchQueryInvalid, type SearchQuery, type SearchQueryError } from '../../store/search';
import type { SearchView } from './mailSearch';

export interface SearchFields {
  text: string;
  from: string;
  to: string;
  subject: string;
  /** YYYY-MM-DD (local day), '' = open. */
  after: string;
  before: string;
  hasAttachment: boolean;
  unread: boolean;
  accountId: string;
  folderId: string;
}

export const EMPTY_FIELDS: SearchFields = {
  text: '', from: '', to: '', subject: '', after: '', before: '', hasAttachment: false, unread: false, accountId: '', folderId: '',
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Start of a local day as an RFC 3339 instant; `next` = start of the following day (an inclusive end date). */
export function localDayStart(day: string, next = false): string {
  if (!DAY.test(day)) throw new SearchQueryInvalid('bad_date');
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const t = new Date(y, m - 1, d);
  if (t.getFullYear() !== y || t.getMonth() !== m - 1 || t.getDate() !== d) throw new SearchQueryInvalid('bad_date');
  if (next) t.setDate(d + 1);
  return t.toISOString();
}

/** Form fields → checked SearchQuery (throws SearchQueryInvalid). */
export function fieldsToQuery(f: SearchFields): SearchQuery {
  const q: SearchQuery = {};
  for (const k of ['text', 'from', 'to', 'subject'] as const) if (f[k].trim() !== '') q[k] = f[k];
  if (f.after !== '') q.after = localDayStart(f.after);
  if (f.before !== '') q.before = localDayStart(f.before, true);
  if (f.hasAttachment) q.hasAttachment = true;
  if (f.unread) q.unread = true;
  if (f.accountId !== '') q.accountId = f.accountId;
  if (f.folderId !== '') q.folderId = f.folderId;
  return checkSearchQuery(q);
}

export interface SearchFormProps {
  accounts: readonly MailboxAccount[];
  labels: ReadonlyMap<string, string>;
  folders: readonly MailboxFolder[];
  /** Results are shown. */
  active: boolean;
  /** The fields it starts with (the search that is shown). */
  initial?: SearchFields;
  onSearch(query: SearchQuery, fields: SearchFields): void;
  /** The results go; the form stays, empty or with filters that no search needs. */
  onClear(fields: SearchFields): void;
  /** The arrow key in the text field asks for the results; says whether one took the focus. */
  onIntoResults?(): boolean;
  /** The text field has the focus, or lost it. */
  onTyping?(on: boolean): void;
  /** The list from before the search is wanted back. */
  onClose(): void;
}

const isEmpty = (f: SearchFields) => (Object.keys(EMPTY_FIELDS) as (keyof SearchFields)[]).every((k) => f[k] === EMPTY_FIELDS[k]);

export function SearchForm({ accounts, labels, folders, active, initial = EMPTY_FIELDS, onSearch, onClear, onIntoResults, onTyping, onClose }: SearchFormProps) {
  const t = useT();
  const [fields, setFields] = useState<SearchFields>(initial);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<SearchQueryError | null>(null);
  const text = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLFieldSetElement>(null);
  /** The field of the panel that takes the focus; a new `turn` asks for it again. */
  const [wanted, setWanted] = useState<{ name: string; turn: number } | null>(null);
  useEffect(() => {
    if (wanted) panel.current?.querySelector<HTMLElement>(`[name="${wanted.name}"]`)?.focus();
  }, [wanted]);
  /** Whether the search ran. */
  const run = (f: SearchFields): boolean => {
    try {
      const q = fieldsToQuery(f);
      setError(null);
      onSearch(q, f);
      return true;
    } catch (err) {
      if (!(err instanceof SearchQueryInvalid)) throw err;
      setError(err.code);
      return false;
    }
  };
  const typed = <K extends keyof SearchFields>(k: K, v: SearchFields[K]) => setFields((f) => ({ ...f, [k]: v }));
  /** A filter that is chosen, not typed: the results follow it at once; without anything left to search for they go. */
  const choose = <K extends keyof SearchFields>(k: K, v: SearchFields[K]) => {
    const next = { ...fields, [k]: v, ...(k === 'accountId' ? { folderId: '' } : {}) };
    setFields(next);
    if (!active) return;
    if (isEmpty(next)) onClear(next);
    else run(next);
  };
  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    const done = e.nativeEvent.submitter?.matches('.mail-search-done') === true;
    if (!run(fields) || !done) return;
    setOpen(false);
    text.current?.focus();
  };
  const clear = () => {
    setFields(EMPTY_FIELDS);
    setError(null);
    onClear(EMPTY_FIELDS);
    text.current?.focus();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.defaultPrevented || e.nativeEvent.isComposing) return;
    e.preventDefault();
    if (isEmpty(fields)) onClose();
    else clear();
  };
  const openAt = (name: string) => {
    setOpen(true);
    setWanted((w) => ({ name, turn: (w?.turn ?? 0) + 1 }));
  };
  const chip = (name: 'from' | 'date' | 'files' | 'unread' | 'account', pressed: boolean, onClick: () => void, panelToo = true) => (
    <button key={name} type="button" className="filter-chip" data-chip={name} aria-pressed={pressed} {...(panelToo && open ? { 'aria-controls': 'mail-search-filters' } : {})} onClick={onClick}>
      {pressed ? <Icon of={check} small /> : null}{t(`mail.search.chip.${name}`)}
    </button>
  );
  const mailboxFolders = folders.filter((f) => f.accountId === fields.accountId);
  return (
    <form className="mail-search" role="search" aria-label={t('mail.search.label')} onSubmit={submit} onKeyDown={onKeyDown} noValidate>
      <div className="mail-search-row">
        <div className="search-input">
          <button type="submit" className="search-go" data-action="search" aria-label={t('mail.search.submit')}><Icon of={searchIcon} /></button>
          <input type="search" className="input" id="mail-search-text" ref={text} aria-label={t('mail.search.text')} placeholder={t('mail.search.placeholder')}
            value={fields.text} onChange={(e) => typed('text', e.currentTarget.value)} dir="auto"
            onFocus={() => onTyping?.(true)} onBlur={() => onTyping?.(false)}
            onKeyDown={(e) => {
              if (e.key !== 'ArrowDown' || !active || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.nativeEvent.isComposing) return;
              if (onIntoResults?.()) e.preventDefault();
            }} />
          {active || !isEmpty(fields) ? <IconButton icon={searchX} data-action="search-clear" label={t('mail.search.clear')} tooltip="end" onClick={clear} /> : null}
        </div>
        <IconButton icon={listFilter} data-action="search-filters" label={t('mail.search.filters')} tooltip="end" aria-expanded={open} {...(open ? { 'aria-controls': 'mail-search-filters' } : {})}
          onClick={() => setOpen((o) => !o)} />
        <IconButton icon={x} data-action="search-close" label={t('mail.search.close')} tooltip="end" onClick={onClose} />
      </div>
      <div className="mail-search-chips">
        {chip('from', fields.from.trim() !== '', () => openAt('from'))}
        {chip('date', fields.after !== '' || fields.before !== '', () => openAt('after'))}
        {chip('files', fields.hasAttachment, () => choose('hasAttachment', !fields.hasAttachment), false)}
        {chip('unread', fields.unread, () => choose('unread', !fields.unread), false)}
        {accounts.length > 1 ? chip('account', fields.accountId !== '', () => openAt('accountId')) : null}
      </div>
      {open ? (
        <fieldset id="mail-search-filters" className="mail-search-filters" ref={panel}>
          <legend className="visually-hidden">{t('mail.search.filters')}</legend>
          {(['from', 'to', 'subject'] as const).map((k) => (
            <Field key={k} label={t(`mail.search.field.${k}`)}>
              {(input) => <input {...input} type="text" className="input" name={k} value={fields[k]} onChange={(e) => typed(k, e.currentTarget.value)} dir="auto" />}
            </Field>
          ))}
          {(['after', 'before'] as const).map((k) => (
            <Field key={k} label={t(`mail.search.field.${k}`)}>
              {(input) => <input {...input} type="date" className="input" name={k} value={fields[k]} onChange={(e) => typed(k, e.currentTarget.value)} />}
            </Field>
          ))}
          <Field label={t('mail.search.field.mailbox')}>
            {(input) => (
              <select {...input} className="input" name="accountId" value={fields.accountId} onChange={(e) => choose('accountId', e.currentTarget.value)}>
                <option value="">{t('mail.unified.allAccounts')}</option>
                {accounts.map((a) => <option key={a.accountId} value={a.accountId}>{labels.get(a.accountId) ?? a.providerPreset}</option>)}
              </select>
            )}
          </Field>
          <Field label={t('mail.search.field.folder')}>
            {(input) => (
              <select {...input} className="input" name="folderId" value={fields.folderId} disabled={fields.accountId === ''} onChange={(e) => choose('folderId', e.currentTarget.value)}>
                <option value="">{t('mail.search.allFolders')}</option>
                {mailboxFolders.map((f) => <option key={f.folderId} value={f.folderId}>{f.name}</option>)}
              </select>
            )}
          </Field>
          <label className="check-row">
            <input type="checkbox" className="checkbox" name="hasAttachment" checked={fields.hasAttachment} onChange={(e) => choose('hasAttachment', e.currentTarget.checked)} />
            <span>{t('mail.search.field.hasAttachment')}</span>
          </label>
          <label className="check-row">
            <input type="checkbox" className="checkbox" name="unread" checked={fields.unread} onChange={(e) => choose('unread', e.currentTarget.checked)} />
            <span>{t('mail.search.field.unread')}</span>
          </label>
        </fieldset>
      ) : null}
      {open ? <button type="submit" className="btn btn-primary mail-search-done">{t('mail.search.submit')}</button> : null}
      {error ? <div className="mail-search-error" data-error={error}><FieldError id="mail-search-error">{t(`mail.search.error.${error}`)}</FieldError></div> : null}
    </form>
  );
}

export interface SearchCoverageProps {
  view: SearchView;
  labels: ReadonlyMap<string, string>;
}

/** What the result set covers (UX-05 coverage indicator): how the server search stands, the rest on request. */
export function SearchCoverageBar({ view, labels }: SearchCoverageProps) {
  const t = useT();
  const { coverage } = view;
  const messages = coverage.mailboxes.reduce((n, m) => n + m.messages, 0);
  const bodies = coverage.mailboxes.reduce((n, m) => n + m.bodies, 0);
  // The server answers for all of them at once: which one it could not finish is not known.
  const partial = ['done', 'unavailable', 'failed'].includes(view.serverPhase) && !view.serverComplete
    ? view.serverAccounts.map((id) => labels.get(id) ?? id) : [];
  const syncing = coverage.mailboxes.filter((m) => m.sync !== 'live');
  const [details, setDetails] = useState(false);
  const id = useId();
  return (
    <div className="mail-search-coverage" role="status" data-coverage={coverage.complete ? 'complete' : 'partial'} data-server={view.serverPhase}>
      <div className="coverage-line">
        {view.serverPhase === 'searching' ? <Icon of={loaderCircle} small className="spin" /> : null}
        <p data-part="server">
          {view.serverPhase === 'done'
            ? t(view.serverComplete ? 'mail.search.server.doneComplete' : 'mail.search.server.done', { count: view.server.length })
            : t(`mail.search.server.${view.serverPhase}`)}
        </p>
        <button type="button" className="btn btn-link" data-action="coverage-details" aria-expanded={details} aria-controls={id} onClick={() => setDetails((d) => !d)}>{t('mail.reader.details')}</button>
      </div>
      <div id={id} hidden={!details}>
        <p data-part="local">
          {t('mail.search.coverage.local', {
            count: view.local.length, mailboxes: t('mail.search.coverage.mailboxes', { count: coverage.mailboxes.length }),
            messages: t('mail.tree.entries', { count: messages }),
          })}
          {coverage.needsBodies ? ` ${t('mail.search.coverage.bodies', { bodies, count: messages })}` : ''}
        </p>
        {syncing.length > 0 ? (
          <p data-part="syncing">{t('mail.search.coverage.syncing', { mailboxes: syncing.map((m) => labels.get(m.accountId) ?? m.accountId).join(', ') })}</p>
        ) : null}
        {view.truncated ? <p data-part="truncated">{t('mail.search.coverage.truncated', { count: view.local.length })}</p> : null}
        {partial.length > 0 ? <p data-part="partial">{t('mail.search.coverage.partial', { mailboxes: partial.join(', ') })}</p> : null}
      </div>
    </div>
  );
}
