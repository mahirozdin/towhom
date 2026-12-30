// SPDX-License-Identifier: AGPL-3.0-only
// The one panel after a move to a folder (P26.06, docs/product/folders.md "Moving a message"): what moved where, with Undo, and the question
// about the next ones (P26.07, MoveAnswers.tsx). A lasting choice makes the same panel longer and ends its time; then it says what came of it.
// It is no dialog: it takes no focus and every shortcut goes on. It stands over the lower end of the pane it is in, above the buttons there,
// and never grows out of the pane: what stands under the message scrolls, and the title, the close button and Undo stay in view.
import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import { Avatar } from '../../design/controls/Avatar';
import { IconButton } from '../../design/controls/IconButton';
import { Icon } from '../../design/Icon';
import { circleCheck, x } from '../../design/icons/entry';
import { funnel, undo2 } from '../../design/icons/mail';
import { type Translate, useLocale, useT } from '../../i18n/I18nProvider';
import { parseMailbox } from '../../reader/sender';
import { FOLDER_LIMITS } from '../../store/folderFilter';
import type { StoredMessage } from '../../store/localStore';
import { PRIMARY } from '../../store/folderOperations';
import type { MailStoreCaller } from '../../store/mailbox';
import { useLeaveAfter } from '../shell/useLeaveAfter';
import { MoveAnswers } from './MoveAnswers';
import { type Answer, resultText } from './moveChoices';
import type { MoveAsk, MoveDone } from './useFolderMoves';

/** Avatars of several senders. */
const FACES = 3;
/** Between the panel and the edge of the pane, and above it. */
const EDGE_PX = 16;
const PANE_LESS_PX = 96;

/** The name of the sender, and what says that two messages have the same one. */
function senderOf(m: StoredMessage, t: Translate): { key: string; name: string } {
  const { name, address } = parseMailbox(m.envelope?.sender ?? '');
  return { key: address.toLowerCase() || name, name: name || address || t('mail.message.noSender') };
}

const titleOf = (t: Translate, { name, messages, outOfPrimary }: MoveDone): string => {
  const count = messages.length;
  if (name === null) return count === 1 ? t('folders.move.toPrimary') : t('folders.move.manyToPrimary', { count });
  return count > 1 ? t('folders.move.many', { count, target: name }) : t(outOfPrimary ? 'folders.move.outOfPrimary' : 'folders.move.done', { target: name });
};

export function MoveQuestion({ done, ask, store, version, closeAfterMs = 10_000, onUndo, onDecide, onFilter, onClose }: {
  done: MoveDone;
  /** Null: nothing is asked. */
  ask: MoveAsk | null;
  store: MailStoreCaller;
  /** Another value: the mail changed, so it is counted again. */
  version: string;
  /** 0 = it stays until it is closed. */
  closeAfterMs?: number | undefined;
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
  const [waits, setWaits] = useState(false);
  const { result } = done;
  useLeaveAfter(panel, closeAfterMs > 0 && (result !== null || !waits || ask === null) ? closeAfterMs : null, `${done.turn} ${result !== null}`, onClose);
  useEffect(() => {
    const [at, el, pane] = [place.current, panel.current, place.current?.parentElement];
    if (!at || !el || !pane || typeof ResizeObserver === 'undefined') return undefined;
    const mid = middle.current;
    const fit = () => { // reads first, then writes: it runs in the frame of the move
      const box = pane.getBoundingClientRect();
      const most = Math.max(Math.min(box.height - PANE_LESS_PX, at.getBoundingClientRect().top - box.top - 2 * EDGE_PX), 0);
      const text = mid?.firstElementChild?.scrollHeight ?? 0;
      el.style.maxBlockSize = `${most}px`;
      // three lines of the middle are always seen; only when even they have no room does a very long title scroll too
      if (mid) mid.style.minBlockSize = `min(${text}px, 3lh)`;
    };
    fit();
    const seen = new ResizeObserver(fit);
    for (const x of [pane, ...pane.querySelectorAll('.reply-actions, .list-bar')]) seen.observe(x);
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
  const [first] = done.messages;
  if (!first) return null;
  const senders = [...new Map(done.messages.map((m) => senderOf(m, t)).map((s) => [s.key, s.name])).values()];
  const list = (names: readonly string[]) => new Intl.ListFormat(locale, { type: 'conjunction' }).format(names);
  const names = list(senders);
  const loading = first.envelope === null && !first.envelopeMissing;
  const about = done.messages.length > 1
    ? senders.length > 1 ? t('folders.move.ofSenders', { count: done.messages.length, senders: senders.length }) : t('folders.suggest.count', { count: done.messages.length })
    : loading ? t('mail.message.loading') : first.envelope?.subject || t('mail.message.noSubject');
  const undo = <button type="button" className="btn btn-quiet" data-action="undo-move" onClick={onUndo}><Icon of={undo2} />{t('mail.actions.undo')}</button>;
  const filtered = result === null ? null : result.scene.target === PRIMARY ? result.scene.source : result.scene.target;
  return (
    <div className="move-question-place" ref={place}>
      <div className="move-question" ref={panel} role="group" aria-labelledby={`${id}-title`} data-target={done.request.target} onKeyDown={(e: KeyboardEvent<HTMLElement>) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        e.preventDefault();
        onClose();
      }}>
        <div className="move-question-head">
          <Icon of={circleCheck} />
          <p id={`${id}-title`} ref={title} role="status" className="move-question-title">{titleOf(t, done)}</p>
          <IconButton icon={x} data-action="move-question-close" label={t('mail.actions.dismiss')} tooltip="end" onClick={onClose} />
        </div>
        {result !== null ? null : <div className="move-question-card">
          <span className="move-question-faces">{senders.slice(0, FACES).map((name, i) => <Avatar key={i} name={name} />)}</span>
          <span className="move-question-about">
            <strong dir="auto" title={names}>{names}</strong>
            <span dir="auto" title={about}>{about}</span>
          </span>
          {undo}
        </div>}
        <div role="status" className="move-question-result">
          {result === null ? null : <p>{resultText(t, result.scene, result.choices, result.answer, result)}</p>}
          {result?.pinLate ? <p>{t('folders.move.pinLate', { folder: done.name ?? '', limit: FOLDER_LIMITS.max_pinned })}</p> : null}
        </div>
        {result === null ? null : (
          <>
            <div className="move-question-after">
              {filtered === null ? null : <button type="button" className="btn btn-secondary" data-action="move-filter" onClick={() => onFilter(filtered)}><Icon of={funnel} />{t('folders.waits.open')}</button>}
              {undo}
            </div>
            <p className="move-question-both">{t('folders.move.undoBoth')}</p>
          </>
        )}
        {result !== null || (ask === null && done.also.length === 0) ? null : (
          <div className="move-question-middle" ref={middle} role="group" aria-labelledby={`${id}-title`}>
            <div>
              {done.also.length === 0 ? null : <p className="move-question-also">{t('folders.move.alsoLeft', { folder: list(done.also) })}</p>}
              {ask === null ? null : <MoveAnswers ask={ask} store={store} version={version} onLasting={() => setWaits(true)} onDone={onClose} onDecide={onDecide} />}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
