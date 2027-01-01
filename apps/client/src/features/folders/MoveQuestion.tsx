// SPDX-License-Identifier: AGPL-3.0-only
// The one panel after a move to a folder (P26.06, docs/product/folders.md "Moving a message"): what moved where, with Undo, and the question
// about the next ones (P26.07, MoveAnswers.tsx). A lasting choice makes the same panel longer and ends its time; then it says what came of it.
// It is no dialog: it takes no focus and every shortcut goes on. It stands over the lower end of the pane it is in, above the buttons there,
// and never grows out of the pane: what stands under the message scrolls, and the title, the close button and Undo stay in view.
// P26.09: on a phone it is a sheet at the lower edge, still no dialog: the list over it goes on. It covers the bar there, which is off meanwhile;
// over the bar of ticked rows it stands above it. Each touch in it starts its time again.
import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import { IconButton } from '../../design/controls/IconButton';
import { Icon } from '../../design/Icon';
import { circleCheck, x } from '../../design/icons/entry';
import { funnel, undo2 } from '../../design/icons/mail';
import { type Translate, useLocale, useT } from '../../i18n/I18nProvider';
import { FOLDER_LIMITS } from '../../store/folderFilter';
import { PRIMARY } from '../../store/folderOperations';
import type { MailStoreCaller } from '../../store/mailbox';
import { useLeaveAfter } from '../shell/useLeaveAfter';
import { type Chosen, MoveAnswers } from './MoveAnswers';
import { MovedCard } from './MovedCard';
import { type Answer, chosenOf, resultText, showsInPrimary, staysUnpinned } from './moveChoices';
import type { MoveAsk, MoveDone } from './useFolderMoves';

/** Between the panel and the edge of the pane, and above it. */
const EDGE_PX = 16;
const PANE_LESS_PX = 96;
/** The most a sheet takes of the height of the screen. */
const SHEET_PART = 0.92;

const titleOf = (t: Translate, { name, messages, outOfPrimary: left, result }: MoveDone): string => {
  // of the one message it is true; a lasting answer brings earlier and new mail that Primary shows too, until the folder is pinned
  const outOfPrimary = left && (result === null || !staysUnpinned(result.scene, result.answer, result.pinLate));
  const count = messages.length;
  if (name === null) return count === 1 ? t('folders.move.toPrimary') : t('folders.move.manyToPrimary', { count });
  return count > 1 ? t('folders.move.many', { count, target: name }) : t(outOfPrimary ? 'folders.move.outOfPrimary' : 'folders.move.done', { target: name });
};

export function MoveQuestion({ done, ask, store, version, closeAfterMs = 10_000, sheet = false, kept, onUndo, onDecide, onFilter, onClose }: {
  done: MoveDone;
  /** Null: nothing is asked. */
  ask: MoveAsk | null;
  store: MailStoreCaller;
  /** Another value: the mail changed, so it is counted again. */
  version: string;
  /** 0 = it stays until it is closed. */
  closeAfterMs?: number | undefined;
  /** On a phone: over the full width at the lower edge. */
  sheet?: boolean;
  /** The answer as far as it was given, by the turn of the move: the panel goes from one pane to another with it. */
  kept: Map<number, Chosen>;
  onUndo(): void;
  onDecide(answer: Answer): void;
  /** Opens the filter of this folder. */
  onFilter(folderId: string): void;
  onClose(): void;
}) {
  const t = useT();
  const locale = useLocale();
  const id = useId();
  const place = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLParagraphElement>(null);
  const middle = useRef<HTMLDivElement>(null);
  /** A lasting choice was looked at: the panel waits for the answer, however long it takes. */
  const [waits, setWaits] = useState(() => kept.has(done.turn));
  const { result } = done;
  // a question that comes later, with the headers of the message, has its whole time
  useLeaveAfter(panel, closeAfterMs > 0 && (result !== null || !waits || ask === null) ? closeAfterMs : null, `${done.turn} ${result !== null} ${ask !== null}`, onClose, true);
  useEffect(() => {
    const [at, el, pane] = [place.current, panel.current, place.current?.parentElement];
    if (!at || !el || !pane || typeof ResizeObserver === 'undefined') return undefined;
    const mid = middle.current;
    const fit = () => { // reads first, then writes: it runs in the frame of the move
      const box = pane.getBoundingClientRect();
      const room = at.getBoundingClientRect().top - box.top;
      const most = Math.max(sheet ? Math.min((pane.closest('.workspace')?.getBoundingClientRect().height ?? box.height) * SHEET_PART, room) : Math.min(box.height - PANE_LESS_PX, room - 2 * EDGE_PX), 0);
      const text = mid?.firstElementChild?.scrollHeight ?? 0;
      el.style.maxBlockSize = `${most}px`;
      // three lines of the middle are always seen, over its button; only when even they have no room does a very long title scroll too
      if (mid) mid.style.minBlockSize = `min(${text}px, ${mid.querySelector('.move-apply') ? '3lh + 4rem' : '3lh'})`;
    };
    fit();
    const seen = new ResizeObserver(fit);
    for (const x of [pane, ...pane.querySelectorAll('.reply-actions, .list-bar, .selection-bar')]) seen.observe(x);
    // the keyboard reaches what scrolls, and only while it scrolls
    const scrolls = new ResizeObserver((all) => {
      for (const { target } of all) {
        if (target.scrollHeight > target.clientHeight + 1) target.setAttribute('tabindex', '0');
        else target.removeAttribute('tabindex');
      }
    });
    for (const x of [title.current, mid]) if (x) scrolls.observe(x);
    return () => {
      seen.disconnect();
      scrolls.disconnect();
    };
  }); // the buttons under it come and go with the open message
  if (done.messages.length === 0) return null;
  const list = (names: readonly string[]) => new Intl.ListFormat(locale, { type: 'conjunction' }).format(names);
  const undo = <button type="button" className={sheet && result !== null ? 'btn btn-secondary' : 'btn btn-quiet'} data-action="undo-move" onClick={onUndo}><Icon of={undo2} />{t('mail.actions.undo')}</button>;
  const filtered = result === null ? null : result.scene.target === PRIMARY ? result.scene.source : result.scene.target;
  return (
    <div className="move-question-place" ref={place}>
      <div className="move-question" ref={panel} role="group" aria-labelledby={`${id}-title`} {...(sheet ? { 'data-sheet': '' } : {})} data-target={done.request.target} onKeyDown={(e: KeyboardEvent<HTMLElement>) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        e.preventDefault();
        onClose();
      }}>
        <div className="move-question-head">
          <Icon of={circleCheck} />
          <p id={`${id}-title`} ref={title} role="status" className="move-question-title">{titleOf(t, done)}</p>
          <IconButton icon={x} data-action="move-question-close" label={t('mail.actions.dismiss')} tooltip="end" onClick={onClose} />
        </div>
        {result !== null ? null : <MovedCard messages={done.messages}>{undo}</MovedCard>}
        <div role="status" className="move-question-result">
          {result === null ? null : <p>{resultText(t, result.scene, result.choices, result.answer, result)}</p>}
          {result?.pinLate ? <p>{t(showsInPrimary(result.scene, chosenOf(result.choices, result.answer), result.answer) ? 'folders.move.pinLate' : 'folders.move.pinLateOnly', { folder: done.name ?? '', limit: FOLDER_LIMITS.max_pinned })}</p> : null}
        </div>
        {result === null ? null : (
          <>
            <div className="move-question-after">
              {sheet ? undo : null}
              {filtered === null ? null : <button type="button" className="btn btn-secondary" data-action="move-filter" onClick={() => onFilter(filtered)}><Icon of={funnel} />{t('folders.waits.open')}</button>}
              {sheet ? null : undo}
            </div>
            <p className="move-question-both">{t('folders.move.undoBoth')}</p>
            {sheet ? <button type="button" className="btn btn-primary move-question-finish" data-action="move-finish" onClick={onClose}>{t('folders.move.finish')}</button> : null}
          </>
        )}
        {result !== null || (ask === null && done.also.length === 0) ? null : (
          <div className="move-question-middle" ref={middle} role="group" aria-labelledby={`${id}-title`}>
            <div>
              {done.also.length === 0 ? null : <p className="move-question-also">{t('folders.move.alsoLeft', { folder: list(done.also) })}</p>}
              {ask === null ? null : <MoveAnswers ask={ask} store={store} version={version} start={kept.get(done.turn)} onChosen={(chosen) => {
                kept.clear();
                kept.set(done.turn, chosen);
                if (chosen.kind !== 'once') setWaits(true);
              }} onDone={onClose} onDecide={onDecide} />}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
