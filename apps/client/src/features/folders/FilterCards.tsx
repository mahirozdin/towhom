// SPDX-License-Identifier: AGPL-3.0-only
// The conditions of a filter (P25.08; docs/product/folders.md "The filter"): values beside each other are "or", rows under each other
// "and", cards under each other "or else", and "Except" stands at the end. No sign, no bracket and no order. Every row and every
// card has a button that removes it, on a phone too: a bin for one condition, a text for the whole group (P26.17). Where both devices changed one condition the question stands in its place.
import { type ReactNode, use, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { newDraftId } from '../../composer/draftId';
import { IconButton } from '../../design/controls/IconButton';
import { Menu, type MenuEntry } from '../../design/controls/Menu';
import { Icon, type IconShape } from '../../design/Icon';
import { atSign, chevronDown, inbox, mail, paperclip, plus, trash2, type, weight } from '../../design/icons/mail';
import { useLocale, useT } from '../../i18n/I18nProvider';
import { FOLDER_LIMITS } from '../../store/folderFilter';
import type { MergeConflict } from '../../store/folderOperations';
import { isPublicMailDomain } from '../../store/mailDomains';
import { type DraftAction, type DraftCard, type DraftProblem, type DraftRow, type FilterDraft, type FilterField, type Taken, fieldsFor, isBlank, takeText } from './filterDraft';
import { Parts, entryParts, fillParts } from './FilterSentence';
import { TypedContext, ValueChip, ValueInput, useTime } from './ValueInput';

export interface FilterAccount {
  readonly accountId: string;
  readonly address: string;
}

export interface FilterCardsProps {
  draft: FilterDraft;
  change(action: DraftAction): void;
  /** The fields the server takes. */
  fields: readonly string[];
  accounts: readonly FilterAccount[];
  problem: DraftProblem | null;
  conflicts: readonly MergeConflict[];
  /** False: a text that is no value yet stands in the way, and has the focus. */
  onAnswer(conflict: MergeConflict, mine: boolean): boolean;
}

/** Where the text of a size field stands among the typed ones: never where a field of values looks for its own. */
export const sizeKey = (row: string) => `${row}/size`;
const FIELD_ICON: Readonly<Record<FilterField, IconShape>> = { from: atSign, to_cc: mail, subject: type, has_attachment: paperclip, size: weight, account: inbox };
const MEGABYTE = 1_000_000;
/** The size that was typed, with a point or a comma; null when it is none. */
function bytesOf(text: string): number | null {
  const bytes = /^\s*\d+(?:[.,]\d+)?\s*$/.test(text) ? Math.round(Number(text.replace(',', '.')) * MEGABYTE) : NaN;
  return Number.isSafeInteger(bytes) ? bytes : null;
}

/** A button that asks for a field: of a new condition, or of the row it stands in. */
function FieldMenu({ fields, current, label, className, action, disabled = false, onChoose, children }: {
  fields: readonly FilterField[]; current?: FilterField; label: string; className: string; action: string; disabled?: boolean; onChoose(field: FilterField): void; children: ReactNode;
}) {
  const t = useT();
  const opener = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const entries: MenuEntry[] = fields.map((field) => ({
    key: field, label: t(`folders.field.${field}`), detail: t(`folders.fieldHint.${field}`), icon: FIELD_ICON[field],
    ...(current === undefined ? {} : { checked: field === current }), onSelect: () => onChoose(field),
  }));
  return (
    <span className="menu-layer">
      <button ref={opener} type="button" className={className} data-action={action} disabled={disabled} aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>{children}</button>
      <Menu open={open} onClose={() => setOpen(false)} opener={opener} label={label} entries={entries} note={t('folders.hint.body')} />
    </span>
  );
}

function AccountValues({ row, accounts, except, change }: { row: DraftRow; accounts: readonly FilterAccount[]; except: boolean; change(action: DraftAction): void }) {
  const t = useT();
  const opener = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const left = accounts.filter((a) => !row.texts.includes(a.accountId));
  return (
    <>
      {row.texts.map((id, i) => (
        <ValueChip key={id} text={accounts.find((a) => a.accountId === id)?.address ?? t('folders.value.accountGone')} except={except} onRemove={() => change({ type: 'remove', row: row.key, index: i })} />
      ))}
      {left.length > 0 ? (
        <span className="menu-layer">
          <button ref={opener} type="button" className="filter-add" data-action="add-account-value" data-value-input={row.key} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            <Icon of={plus} small />{t(row.texts.length === 0 ? 'folders.value.chooseAccount' : 'folders.add.or')}
          </button>
          <Menu open={open} onClose={() => setOpen(false)} opener={opener} label={t('folders.value.chooseAccount')}
            entries={left.map((a) => ({ key: a.accountId, label: a.address, onSelect: () => change({ type: 'values', row: row.key, texts: [a.accountId] }) }))} />
        </span>
      ) : null}
    </>
  );
}

function SizeValue({ row, errorId, error, change }: { row: DraftRow; errorId: string; error: string | undefined; change(action: DraftAction): void }) {
  const t = useT();
  const locale = useLocale();
  const written = () => (row.bytes === null ? '' : new Intl.NumberFormat(locale, { maximumFractionDigits: 6, useGrouping: false }).format(row.bytes / MEGABYTE));
  const held = use(TypedContext);
  const [typed, setTyped] = useState(() => held?.get(sizeKey(row.key))?.typed ?? written());
  useLayoutEffect(() => {
    held?.set(sizeKey(row.key), { typed, adding: false, take: () => ({ senders: [], texts: [], left: '', why: null }) });
  }, [held, row.key, typed]);
  if (bytesOf(typed) !== row.bytes) setTyped(written()); // another filter took the place of this one
  return (
    <span className="size-value">
      <input type="text" inputMode="decimal" className="input value-input" data-value-input={row.key} aria-label={t('folders.value.size')} autoComplete="off" value={typed}
        {...(error ? { 'aria-invalid': true, 'aria-describedby': errorId } : {})}
        onChange={(e) => {
          const text = e.currentTarget.value;
          setTyped(text);
          change({ type: 'size', row: row.key, bytes: bytesOf(text) });
        }} />
      <span className="filter-word">{t('folders.value.megabytes')}</span>
    </span>
  );
}

function FilterRow({ row, siblings, except, blank, props }: { row: DraftRow; siblings: readonly DraftRow[]; except: boolean; blank: boolean; props: FilterCardsProps }) {
  const t = useT();
  const id = useId();
  const timeOf = useTime();
  const { draft, change, fields, accounts, problem } = props;
  const field = t(`folders.field.${row.field}`);
  const errorId = `${id}-error`;
  const about = problem === null ? false : problem.kind === 'both' ? problem.rows.includes(row.key) : 'row' in problem && problem.row === row.key;
  const error = !about || problem === null ? undefined
    : problem.kind === 'both' ? t('folders.wrong.both', { value: problem.value }) : problem.kind === 'values' ? t('folders.wrong.values', { limit: FOLDER_LIMITS.max_values })
      : problem.kind === 'account' ? t('folders.wrong.account') : t(row.field === 'size' ? 'folders.wrong.size' : 'folders.wrong.empty');
  const others = siblings.filter((r) => r !== row);
  const publicDomains = row.field === 'from' || row.field === 'to_cc' ? row.senders.filter((s) => s.kind === 'domain' && isPublicMailDomain(s.value)) : [];
  const onText = (text: string): Taken => {
    const taken = takeText(draft, row.key, text);
    if (taken.senders.length + taken.texts.length > 0) change({ type: 'values', row: row.key, senders: taken.senders, texts: taken.texts });
    return taken;
  };
  // the word stands before the values or after them, as the language wants it
  const [before = '', after = ''] = (row.field === 'subject' ? t('folders.row.subject') : row.field === 'size' ? t('folders.row.size') : '{values}').split('{values}').map((x) => x.trim());
  const values = row.field === 'has_attachment' ? (
    <select className="input value-select" data-value-input={row.key} aria-label={field} value={row.attachment ? 'yes' : 'no'} onChange={(e) => change({ type: 'attachment', row: row.key, is: e.currentTarget.value === 'yes' })}>
      <option value="yes">{t('folders.value.yes')}</option>
      <option value="no">{t('folders.value.no')}</option>
    </select>
  ) : row.field === 'size' ? <SizeValue row={row} error={error} errorId={errorId} change={change} />
    : row.field === 'account' ? <AccountValues row={row} accounts={accounts} except={except} change={change} />
      : <ValueInput key={row.field} row={row} except={except} added={(value) => !JSON.stringify(draft.base).includes(JSON.stringify(value))} after={after} error={error} errorId={errorId} onText={onText} onRemove={(index) => change({ type: 'remove', row: row.key, index })} />;
  const time = timeOf(row.window);
  return (
    <div className="filter-row" data-filter-row={row.key} data-field={row.field}>
      <FieldMenu fields={fieldsFor(others, fields, except)} current={row.field} label={t('folders.fieldChange', { field })} className="filter-field" action="filter-field" onChoose={(to) => {
        if (to !== row.field) change({ type: 'field', row: row.key, field: to });
      }}>{field}<Icon of={chevronDown} small /></FieldMenu>
      <div className="filter-values">
        {before ? <span className="filter-word">{before}</span> : null}
        {values}
        {after && row.field === 'size' ? <span className="filter-word">{after}</span> : null}
        {time ? <span className="filter-word">{time}</span> : null}
        {error && (row.field === 'size' || row.field === 'account') ? <p className="field-error filter-wrong" id={errorId} role="alert">{error}</p> : null}
        {(row.field === 'from' || row.field === 'to_cc') && row.senders.some((s) => s.kind === 'domain') ? <p className="filter-hint">{t('folders.hint.subdomains')}</p> : null}
        {publicDomains.map((s) => <p key={s.value} className="filter-hint" data-hint="public">{t('folders.hint.public', { domain: s.value })}</p>)}
      </div>
      {blank ? null : <IconButton icon={trash2} className="filter-remove" data-action="remove-row" label={t('folders.remove.row', { field })} tooltip="end" onClick={() => change({ type: 'drop', row: row.key })} />}
    </div>
  );
}

/** Both sides changed this condition; until the user says which one counts, the other one stands here. */
function Question({ conflict, accounts, onAnswer }: { conflict: MergeConflict; accounts: readonly FilterAccount[]; onAnswer(mine: boolean): void }) {
  const t = useT();
  const locale = useLocale();
  const words = { t, locale, accountName: (id: string) => accounts.find((a) => a.accountId === id)?.address };
  return (
    <div className="filter-question" role="group" aria-label={t('folders.conflict')} data-conflict={conflict.key.startsWith('card:') ? 'card' : conflict.key.startsWith('except_row:') ? 'except' : 'sender'}>
      <p><b>{t('folders.conflict')}</b></p>
      {([['here', conflict.mine, 'mine'], ['there', conflict.theirs, 'theirs']] as const).map(([where, entries, action]) => (
        <div key={where} className="filter-choice">
          <p><Parts of={fillParts(t(`folders.conflict.${where}`), { condition: entryParts(words, entries) })} /></p>
          <button type="button" className="btn btn-secondary" data-action={`use-${action}`} onClick={() => onAnswer(action === 'mine')}>{t(`folders.conflict.${action}`)}</button>
        </div>
      ))}
    </div>
  );
}

type Answer = (conflict: MergeConflict, mine: boolean) => void;
const Questions = ({ conflicts, accounts, onAnswer }: { conflicts: readonly MergeConflict[]; accounts: readonly FilterAccount[]; onAnswer: Answer }) =>
  conflicts.map((c) => <Question key={c.key} conflict={c} accounts={accounts} onAnswer={(mine) => onAnswer(c, mine)} />);

const AddField = ({ action, text, fields, onChoose }: { action: string; text: string; fields: readonly FilterField[]; onChoose(field: FilterField): void }) => (
  <FieldMenu fields={fields} label={text} className="filter-add" action={action} disabled={fields.length === 0} onChoose={onChoose}><Icon of={plus} small />{text}</FieldMenu>
);

function CardOf({ card: c, first, blank, props, onAnswer }: { card: DraftCard; first: boolean; blank: boolean; props: FilterCardsProps; onAnswer: Answer }) {
  const t = useT();
  const time = useTime()(c.window);
  const { change, fields, conflicts, accounts } = props;
  return (
    <div className="filter-part">
      {first ? null : <p className="filter-else"><span>{t('folders.join.orElse')}</span></p>}
      <div className="filter-card" data-filter-card={c.key}>
        {time ? <p className="filter-hint">{time}</p> : null}
        {c.rows.map((r, n) => (
          <div key={r.key} className="filter-part">
            {n > 0 ? <p className="filter-and">{t('folders.join.and')}</p> : null}
            <FilterRow row={r} siblings={c.rows} except={false} blank={blank} props={props} />
          </div>
        ))}
        <div className="filter-adds">
          {c.rows.length < FOLDER_LIMITS.max_rows ? <AddField action="add-condition" text={t('folders.add.and')} fields={fieldsFor(c.rows, fields, false)} onChoose={(field) => change({ type: 'row', card: c.key, field, id: newDraftId() })} /> : null}
          {c.rows.length > 1 ? <button type="button" className="filter-add filter-remove-card" data-action="remove-card" onClick={() => change({ type: 'dropCard', card: c.key })}>{t('folders.remove.card')}</button> : null}
        </div>
        <Questions conflicts={conflicts.filter((x) => x.key === `card:${c.key}`)} accounts={accounts} onAnswer={onAnswer} />
      </div>
    </div>
  );
}

export function FilterCards(props: FilterCardsProps) {
  const { draft, fields, accounts, conflicts } = props;
  const t = useT();
  const root = useRef<HTMLDivElement>(null);
  /** What takes the focus after the next change: the field of a new row, or what stands beside one that went. */
  const next = useRef<readonly string[]>([]);
  useEffect(() => {
    if (next.current.length === 0) return;
    const at = next.current.map((s) => root.current?.querySelector<HTMLElement>(s)).find((el) => el);
    next.current = [];
    at?.focus();
  }, [draft, conflicts]);
  const change = (a: DraftAction) => {
    const field = (key: string) => `[data-value-input="${key}"]`;
    if (a.type === 'row') next.current = [field(a.id)];
    else if (a.type === 'card') next.current = [field(`${a.id}/0`)];
    else if (a.type === 'field') next.current = [field(a.row), `[data-filter-row="${a.row}"] .filter-field`];
    else if (a.type === 'remove') next.current = [field(a.row)];
    else if (a.type === 'drop' || a.type === 'dropCard') {
      const of = a.type === 'drop' ? draft.cards.find((c) => c.rows.length > 1 && c.rows.some((r) => r.key === a.row)) : undefined;
      next.current = [...(of ? [`[data-filter-card="${of.key}"] [data-action="add-condition"]`, `[data-filter-card="${of.key}"] .filter-field`] : []), '[data-action="add-card"]', '.filter-field'];
    }
    props.change(a);
  };
  const inner = { ...props, change };
  const blank = isBlank(draft);
  const isPlaced = (c: MergeConflict) => draft.cards.some((x) => c.key === `card:${x.key}`) || draft.except.some((r) => c.key === `except_row:${r.key}`);
  const answer = (c: MergeConflict, mine: boolean) => {
    if (props.onAnswer(c, mine)) next.current = ['.filter-question button', '[data-action="add-card"]', '.filter-field'];
  };
  return (
    <div ref={root} className="filter-cards">
      <Questions conflicts={conflicts.filter((c) => !isPlaced(c))} accounts={accounts} onAnswer={answer} />
      {draft.cards.map((c, i) => <CardOf key={c.key} card={c} first={i === 0} blank={blank} props={inner} onAnswer={answer} />)}
      {draft.except.length > 0 ? (
        <div className="filter-card filter-except" data-filter-card="except" role="group" aria-label={t('folders.except')}>
          <p className="filter-and">{t('folders.except')}</p>
          {draft.except.map((r, n) => (
            <div key={r.key} className="filter-part">
              {n > 0 ? <p className="filter-and">{t('folders.join.or')}</p> : null}
              <FilterRow row={r} siblings={draft.except} except blank={false} props={inner} />
              <Questions conflicts={conflicts.filter((c) => c.key === `except_row:${r.key}`)} accounts={accounts} onAnswer={answer} />
            </div>
          ))}
        </div>
      ) : null}
      <div className="filter-adds">
        {draft.cards.length < FOLDER_LIMITS.max_cards && !blank ? <AddField action="add-card" text={t('folders.add.orElse')} fields={fieldsFor([], fields, false)} onChoose={(field) => change({ type: 'card', field, id: newDraftId() })} /> : null}
        {draft.except.length < FOLDER_LIMITS.max_rows ? <AddField action="add-except" text={t('folders.add.except')} fields={fieldsFor(draft.except, fields, true)} onChoose={(field) => change({ type: 'row', card: null, field, id: newDraftId() })} /> : null}
      </div>
    </div>
  );
}
