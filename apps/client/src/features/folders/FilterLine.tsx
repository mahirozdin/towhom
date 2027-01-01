// SPDX-License-Identifier: AGPL-3.0-only
// The filter under the title of a folder's page (P25.09, docs/product/folders.md "States"): one line that is a button and opens
// the editor in its place, or what stands in the way: the filter is paused, a change waits for an answer, a newer app wrote it.
// While mail is still being tested the scanned part stands below. The editor itself is drawn into `slot` by useOwnFolders.
// The line leaves out whole parts until it has at most three lines (P26.16; `lineParts`). It is measured in an element beside it that nobody
// sees, before the screen is drawn; the whole sentence is its tooltip and what a screen reader reads.
import { type ReactNode, type Ref, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { Icon, type IconShape } from '../../design/Icon';
import { triangleAlert } from '../../design/icons/entry';
import { circlePause } from '../../design/icons/mail';
import { useLocale, useT } from '../../i18n/I18nProvider';
import { EMPTY_DEFINITION, type FolderDefinition, definitionText } from '../../store/folderFilter';
import { type UserFolderView, readFilter } from '../../store/userFolders';
import { counted } from './counts';
import { type SentencePart, type SentenceWords, lineParts, lineSteps, partsText, sentenceParts } from './FilterSentence';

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

const LINES = 3;

/** Draws the parts as `Parts` does; a value wider than `room` is marked, and cut at its end. */
function draw(into: HTMLElement, parts: readonly SentencePart[], room: number): void {
  const all = parts.map((p) => {
    const el = document.createElement(p.value ? 'b' : 'span');
    if (p.value) el.dir = 'auto';
    el.textContent = p.text;
    return el;
  });
  into.replaceChildren(...all);
  for (const el of all.filter((x) => x.tagName === 'B' && x.getBoundingClientRect().width > room)) el.dataset['cut'] = '';
}

/** Draws the first step that has room in three lines; on no screen the shortest. */
function fit(into: HTMLElement, words: SentenceWords, definition: FolderDefinition): void {
  const room = into.getBoundingClientRect().width;
  const last = lineSteps(definition) - 1;
  let found = last;
  if (room > 0) {
    into.textContent = 'x';
    const most = into.scrollHeight * (LINES + 0.5);
    const em = Number.parseFloat(getComputedStyle(into).fontSize) || 16;
    const fits = (step: number) => {
      const parts = lineParts(words, definition, step);
      // no text has letters of a tenth of its size on average: one that is far too long needs no measure
      if (partsText(parts).length * em * 0.1 > room * LINES) return false;
      draw(into, parts, room);
      return into.scrollHeight <= most;
    };
    // most filters fit whole; else half of the steps each time, so that 500 senders are nine measures
    if (fits(0)) found = 0;
    else for (let from = 1, to = last - 1; from <= to;) {
      const step = (from + to) >> 1;
      if (fits(step)) {
        found = step;
        to = step - 1;
      } else from = step + 1;
    }
  }
  draw(into, lineParts(words, definition, found), room || Number.POSITIVE_INFINITY);
}

/** The filter in at most three lines. `small`: under the text of a notice. */
function Shortened({ as: Box, definition, sentence, words }: { as: 'span' | 'small'; definition: FolderDefinition; sentence: string; words: SentenceWords }) {
  const shown = useRef<HTMLElement>(null);
  const unseen = useRef<HTMLElement>(null);
  const now = useRef({ words, definition });
  // React draws nothing into the line: in a ResizeObserver it would draw everything that waits, and that belongs to the next frame
  const measure = useCallback(() => {
    if (!shown.current || !unseen.current) return;
    fit(unseen.current, now.current.words, now.current.definition);
    shown.current.replaceChildren(...unseen.current.childNodes);
  }, []);
  const text = definitionText(definition);
  // the sentence changes with the filter, the language and the name of an account
  useLayoutEffect(() => {
    now.current = { words, definition };
    measure();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `words` and `definition` are new objects at every render
  }, [text, sentence, measure]);
  // The room: the pane is observed and not the line, because the list beside the line gets another height with it, and in one frame a
  // ResizeObserver still tells only what lies deeper. The size of the text is a style of the root.
  useEffect(() => {
    const pane = shown.current?.closest('.folder-filter')?.parentElement;
    if (!pane) return undefined;
    const size = new MutationObserver(measure);
    size.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
    const seen = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    seen?.observe(pane);
    return () => {
      size.disconnect();
      seen?.disconnect();
    };
  }, [measure]);
  return (
    <>
      <span className="visually-hidden">{sentence}</span>
      <Box ref={shown as Ref<HTMLElement>} className="filter-line-sentence" title={sentence} aria-hidden="true" />
      <Box ref={unseen as Ref<HTMLElement>} className="filter-line-sentence filter-line-measure" aria-hidden="true" />
    </>
  );
}

function Warning({ icon, text, sentence, action }: { icon: IconShape; text: string; sentence: ReactNode; action: ReactNode }) {
  return (
    <div className="filter-line" data-tone="warning" role="note">
      <Icon of={icon} />
      <span className="filter-line-text"><span>{text}</span>{sentence}</span>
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
  const words = { t, locale, accountName };
  const sentence = partsText(sentenceParts(words, definition));
  // that there is no filter is never cut, whatever the size of the text
  const line = (Box: 'span' | 'small') => (has ? <Shortened as={Box} definition={definition} sentence={sentence} words={words} /> : <Box>{sentence}</Box>);
  const numberText = count === null ? null : [counted(t, 'folders.suggest.count', count.n, count.partial), t('folders.preview.scope')].join(' · ');
  const number = numberText === null ? null : <small className="filter-line-count">{numberText}</small>;
  return (
    <div ref={root} className="folder-filter" data-editing={editing} onFocus={(e) => { focused.current = e.target; }}>
      {editing ? <div ref={slot} className="filter-slot" />
        : folder.conflicts.length > 0 ? <Warning icon={triangleAlert} text={t('folders.waits')} sentence={line('small')} action={<button type="button" className="btn btn-secondary" data-action="open-filter" onClick={onEdit}>{t('folders.waits.open')}</button>} />
          : folder.pausedAt !== null && has ? <Warning icon={circlePause} text={t('folders.paused')} sentence={line('small')} action={onResume ? <button type="button" className="btn btn-secondary" data-action="folder-resume" onClick={onResume}>{t('folders.filter.resume')}</button> : null} />
            : !folder.editable ? (
              <div className="filter-line" data-static="">
                <span className="filter-line-text">{line('span')}<small>{t('folders.newer')}</small>{number}</span>
              </div>
            ) : (
              <button type="button" className="filter-line" data-action="filter-line" onClick={onEdit}>
                <span className="filter-line-text">{line('span')}{number}</span>
                {' '}<span className="filter-line-edit">{t(has ? 'folders.line.edit' : 'folders.filter.add')}</span>
              </button>
            )}
      {editing || !scan ? null : <p className="folder-scan">{scan}</p>}
    </div>
  );
}
