// SPDX-License-Identifier: AGPL-3.0-only
// What the list pane says when it has no rows (P22.08, docs/product/ux.md "States"): one icon, what happened, one sentence and
// at most one action.
import { StateView } from '../../design/controls/StateView';
import { Icon } from '../../design/Icon';
import { circleAlert } from '../../design/icons/entry';
import { refreshCw, searchX } from '../../design/icons/mail';
import { useT } from '../../i18n/I18nProvider';
import type { SearchFields } from './MailSearch';

function Retry({ onRetry }: { onRetry(): void }) {
  const t = useT();
  return <button type="button" className="btn btn-secondary" data-action="list-retry" onClick={onRetry}><Icon of={refreshCw} />{t('mail.reader.retry')}</button>;
}

/** The list could not be read; `text` when it is not this device's copy that failed. */
export function ListError({ text, onRetry }: { text?: string; onRetry?: (() => void) | undefined }) {
  const t = useT();
  return (
    <StateView icon={circleAlert} title={t('mail.listError.title')} role="alert" className="inbox-error" action={onRetry ? <Retry onRetry={onRetry} /> : null}>
      {text ?? t('mail.listError.body')}
    </StateView>
  );
}

/** The filters of a search in the words of the form. */
function useFilterNames(f: SearchFields): string[] {
  const t = useT();
  return [
    f.from.trim() === '' ? null : t('mail.search.chip.from'), f.to.trim() === '' ? null : t('mail.search.field.to'),
    f.subject.trim() === '' ? null : t('mail.search.field.subject'), f.after === '' && f.before === '' ? null : t('mail.search.chip.date'),
    f.hasAttachment ? t('mail.search.chip.files') : null, f.unread ? t('mail.search.chip.unread') : null,
    f.accountId === '' ? null : t('mail.search.chip.account'), f.folderId === '' ? null : t('mail.search.field.folder'),
  ].filter((x) => x !== null);
}

/** No result: the filters that may be in the way, and one button that takes them off. */
export function NothingFound({ fields, onRemoveFilters }: { fields: SearchFields; onRemoveFilters(): void }) {
  const t = useT();
  const names = useFilterNames(fields);
  return (
    <StateView icon={searchX} title={t('mail.search.empty')} className="inbox-empty" data={{ 'data-inbox': 'empty' }}
      action={names.length > 0 ? <button type="button" className="btn btn-secondary" data-action="remove-filters" onClick={onRemoveFilters}>{t('mail.search.removeFilters')}</button> : null}>
      {names.length === 0 ? t('mail.search.tryWords') : names.length === 1 ? t('mail.search.tryRemoving', { filter: names[0] as string }) : t('mail.search.tryRemovingMany', { filters: names.join(', ') })}
    </StateView>
  );
}
