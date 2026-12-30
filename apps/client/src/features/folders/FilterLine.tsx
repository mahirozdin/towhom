// SPDX-License-Identifier: AGPL-3.0-only
// The filter under the title of a folder's page (P25.09, docs/product/folders.md "States"): one sentence that is a button and opens
// the editor in its place, or what stands in the way: the filter is paused, a change waits for an answer, a newer app wrote it.
// While mail is still being tested the scanned part stands below. The editor itself is drawn into `slot` by useOwnFolders.
import { type ReactNode, type Ref, useEffect, useRef } from 'react';
import { Icon, type IconShape } from '../../design/Icon';
import { triangleAlert } from '../../design/icons/entry';
import { circlePause } from '../../design/icons/mail';
import { useLocale, useT } from '../../i18n/I18nProvider';
import { EMPTY_DEFINITION, definitionText } from '../../store/folderFilter';
import { type UserFolderView, readFilter } from '../../store/userFolders';
import { counted } from './counts';
import { Parts, partsText, sentenceParts } from './FilterSentence';

export interface FilterLineProps {
  folder: UserFolderView;
  accountName(id: string): string | undefined;
  /** All messages of the folder, where the line says so (a phone); null: not here, or not counted yet. */
  count: { readonly n: number; readonly partial: boolean } | null;
  /** How far the scan is, over a list that has rows already. */
  scan: ReactNode;
  onEdit(): void;
  /** Omitted: this server cannot. */
  onResume?: (() => void) | undefined;
  /** The editor stands here. */
  editing: boolean;
  slot: Ref<HTMLDivElement>;
  /** Another number: the editor closed, and the line has the focus. */
  turn: number;
}

function Warning({ icon, text, sentence, action }: { icon: IconShape; text: string; sentence: string; action: ReactNode }) {
  return (
    <div className="filter-line" data-tone="warning" role="note">
      <Icon of={icon} />
      <span className="filter-line-text"><span>{text}</span><small className="filter-line-sentence" title={sentence}>{sentence}</small></span>
      {action}
    </div>
  );
}

export function FilterLine({ folder, accountName, count, scan, onEdit, onResume, editing, slot, turn }: FilterLineProps) {
  const t = useT();
  const locale = useLocale();
  const root = useRef<HTMLDivElement>(null);
  const focusLine = () => root.current?.querySelector<HTMLElement>('button')?.focus();
  const turned = useRef(turn);
  useEffect(() => {
    if (turned.current === turn) return;
    turned.current = turn;
    focusLine();
  }, [turn]);
  /** What had the focus here: "Resume" goes with its press, and the line takes its place. */
  const focused = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!focused.current || focused.current.isConnected || editing) return;
    focused.current = null;
    if (document.activeElement === null || document.activeElement === document.body) focusLine();
  });
  const definition = readFilter(folder.definition)?.definition ?? EMPTY_DEFINITION;
  const has = definitionText(definition) !== definitionText(EMPTY_DEFINITION);
  const parts = sentenceParts({ t, locale, accountName }, definition);
  const sentence = partsText(parts);
  const numberText = count === null ? null : [counted(t, 'folders.suggest.count', count.n, count.partial), t('folders.preview.scope')].join(' · ');
  const number = numberText === null ? null : <small className="filter-line-count">{numberText}</small>;
  return (
    <div ref={root} className="folder-filter" data-editing={editing} onFocus={(e) => { focused.current = e.target; }}>
      {editing ? <div ref={slot} className="filter-slot" />
        : folder.conflicts.length > 0 ? <Warning icon={triangleAlert} text={t('folders.waits')} sentence={sentence} action={<button type="button" className="btn btn-secondary" data-action="open-filter" onClick={onEdit}>{t('folders.waits.open')}</button>} />
          : folder.pausedAt !== null && has ? <Warning icon={circlePause} text={t('folders.paused')} sentence={sentence} action={onResume ? <button type="button" className="btn btn-secondary" data-action="folder-resume" onClick={onResume}>{t('folders.filter.resume')}</button> : null} />
            : !folder.editable ? (
              <div className="filter-line" data-static="">
                <span className="filter-line-text"><span className="filter-line-sentence" title={sentence}><Parts of={parts} /></span><small>{t('folders.newer')}</small>{number}</span>
              </div>
            ) : (
              <button type="button" className="filter-line" data-action="filter-line" onClick={onEdit}>
                <span className="filter-line-text"><span className="filter-line-sentence" title={sentence}><Parts of={parts} /></span>{number}</span>
                {' '}<span className="filter-line-edit">{t(has ? 'folders.line.edit' : 'folders.filter.add')}</span>
              </button>
            )}
      {editing || !scan ? null : <p className="folder-scan">{scan}</p>}
    </div>
  );
}
