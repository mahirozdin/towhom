// SPDX-License-Identifier: AGPL-3.0-only
// Search form and coverage indicator of the mail workspace (P11.07, UX-05; flow in mailSearch.ts). The form builds a
// SearchQuery from free text and the filters (from, to, subject, date range, attachment, unread, mailbox, folder);
// dates are whole local days (start inclusive, end inclusive). The indicator states what the results cover: the
// mailboxes and messages searched on this device, mailboxes still syncing, and what the server search added.
import { type FormEvent, useState } from 'react';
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
  active: boolean;
  /** The fields it starts with (the search that is shown). */
  initial?: SearchFields;
  onSearch(query: SearchQuery, fields: SearchFields): void;
  onClear(): void;
}

export function SearchForm({ accounts, labels, folders, active, initial = EMPTY_FIELDS, onSearch, onClear }: SearchFormProps) {
  const t = useT();
  const [fields, setFields] = useState<SearchFields>(initial);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<SearchQueryError | null>(null);
  const set = <K extends keyof SearchFields>(k: K, v: SearchFields[K]) => setFields((f) => ({
    ...f, [k]: v, ...(k === 'accountId' ? { folderId: '' } : {}),
  }));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    try {
      const q = fieldsToQuery(fields);
      setError(null);
      onSearch(q, fields);
    } catch (err) {
      if (!(err instanceof SearchQueryInvalid)) throw err;
      setError(err.code);
    }
  };
  const clear = () => {
    setFields(EMPTY_FIELDS);
    setError(null);
    onClear();
  };
  const mailboxFolders = folders.filter((f) => f.accountId === fields.accountId);
  return (
    <form className="mail-search" role="search" aria-label={t('mail.search.label')} onSubmit={submit} noValidate>
      <div className="mail-search-row">
        <input type="search" id="mail-search-text" aria-label={t('mail.search.text')} placeholder={t('mail.search.placeholder')}
          value={fields.text} onChange={(e) => set('text', e.currentTarget.value)} dir="auto" />
        <button type="submit" data-action="search">{t('mail.search.submit')}</button>
        <button type="button" data-action="search-filters" aria-expanded={open} aria-controls="mail-search-filters"
          onClick={() => setOpen((o) => !o)}>{t('mail.search.filters')}</button>
        {active ? <button type="button" data-action="search-clear" onClick={clear}>{t('mail.search.clear')}</button> : null}
      </div>
      {open ? (
        <fieldset id="mail-search-filters" className="mail-search-filters">
          <legend>{t('mail.search.filters')}</legend>
          {(['from', 'to', 'subject'] as const).map((k) => (
            <label key={k}>
              <span>{t(`mail.search.field.${k}`)}</span>
              <input type="text" name={k} value={fields[k]} onChange={(e) => set(k, e.currentTarget.value)} dir="auto" />
            </label>
          ))}
          <label>
            <span>{t('mail.search.field.after')}</span>
            <input type="date" name="after" value={fields.after} onChange={(e) => set('after', e.currentTarget.value)} />
          </label>
          <label>
            <span>{t('mail.search.field.before')}</span>
            <input type="date" name="before" value={fields.before} onChange={(e) => set('before', e.currentTarget.value)} />
          </label>
          <label className="mail-search-check">
            <input type="checkbox" name="hasAttachment" checked={fields.hasAttachment} onChange={(e) => set('hasAttachment', e.currentTarget.checked)} />
            <span>{t('mail.search.field.hasAttachment')}</span>
          </label>
          <label className="mail-search-check">
            <input type="checkbox" name="unread" checked={fields.unread} onChange={(e) => set('unread', e.currentTarget.checked)} />
            <span>{t('mail.search.field.unread')}</span>
          </label>
          <label>
            <span>{t('mail.search.field.mailbox')}</span>
            <select name="accountId" value={fields.accountId} onChange={(e) => set('accountId', e.currentTarget.value)}>
              <option value="">{t('mail.unified.allAccounts')}</option>
              {accounts.map((a) => <option key={a.accountId} value={a.accountId}>{labels.get(a.accountId) ?? a.providerPreset}</option>)}
            </select>
          </label>
          <label>
            <span>{t('mail.search.field.folder')}</span>
            <select name="folderId" value={fields.folderId} disabled={fields.accountId === ''} onChange={(e) => set('folderId', e.currentTarget.value)}>
              <option value="">{t('mail.search.allFolders')}</option>
              {mailboxFolders.map((f) => <option key={f.folderId} value={f.folderId}>{f.name}</option>)}
            </select>
          </label>
        </fieldset>
      ) : null}
      {error ? <p role="alert" className="mail-search-error" data-error={error}>{t(`mail.search.error.${error}`)}</p> : null}
    </form>
  );
}

export interface SearchCoverageProps {
  view: SearchView;
  labels: ReadonlyMap<string, string>;
}

/** What the result set covers (UX-05 coverage indicator). */
export function SearchCoverageBar({ view, labels }: SearchCoverageProps) {
  const t = useT();
  const { coverage } = view;
  const messages = coverage.mailboxes.reduce((n, m) => n + m.messages, 0);
  const bodies = coverage.mailboxes.reduce((n, m) => n + m.bodies, 0);
  // The server answers for all of them at once: which one it could not finish is not known.
  const partial = ['done', 'unavailable', 'failed'].includes(view.serverPhase) && !view.serverComplete
    ? view.serverAccounts.map((id) => labels.get(id) ?? id) : [];
  const syncing = coverage.mailboxes.filter((m) => m.sync !== 'live');
  return (
    <div className="mail-search-coverage" role="status" data-coverage={coverage.complete ? 'complete' : 'partial'} data-server={view.serverPhase}>
      <p data-part="local">
        {t('mail.search.coverage.local', { count: view.local.length, mailboxes: coverage.mailboxes.length, messages })}
        {coverage.needsBodies ? ` ${t('mail.search.coverage.bodies', { bodies, messages })}` : ''}
      </p>
      {syncing.length > 0 ? (
        <p data-part="syncing">{t('mail.search.coverage.syncing', { mailboxes: syncing.map((m) => labels.get(m.accountId) ?? m.accountId).join(', ') })}</p>
      ) : null}
      {view.truncated ? <p data-part="truncated">{t('mail.search.coverage.truncated', { count: view.local.length })}</p> : null}
      <p data-part="server">
        {view.serverPhase === 'done'
          ? t(view.serverComplete ? 'mail.search.server.doneComplete' : 'mail.search.server.done', { count: view.server.length })
          : t(`mail.search.server.${view.serverPhase}`)}
      </p>
      {partial.length > 0 ? <p data-part="partial">{t('mail.search.coverage.partial', { mailboxes: partial.join(', ') })}</p> : null}
    </div>
  );
}
