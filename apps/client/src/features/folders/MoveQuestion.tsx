// SPDX-License-Identifier: AGPL-3.0-only
// The one panel after a move to a folder (P26.06, docs/product/folders.md "Moving a message"), in its first form: what moved where, with Undo.
// It is no dialog: it takes no focus and every shortcut goes on. It stands over the lower end of the pane it is in, above the buttons there,
// and never grows out of the pane.
import { type KeyboardEvent, useEffect, useId, useRef } from 'react';
import { Avatar } from '../../design/controls/Avatar';
import { IconButton } from '../../design/controls/IconButton';
import { Icon } from '../../design/Icon';
import { circleCheck, x } from '../../design/icons/entry';
import { undo2 } from '../../design/icons/mail';
import { type Translate, useLocale, useT } from '../../i18n/I18nProvider';
import { parseMailbox } from '../../reader/sender';
import type { StoredMessage } from '../../store/localStore';
import { useLeaveAfter } from '../shell/useLeaveAfter';
import type { MoveDone } from './useFolderMoves';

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

export function MoveQuestion({ done, closeAfterMs = 10_000, onUndo, onClose }: {
  done: MoveDone;
  /** 0 = it stays until it is closed. */
  closeAfterMs?: number | undefined;
  onUndo(): void;
  onClose(): void;
}) {
  const t = useT();
  const locale = useLocale();
  const id = useId();
  const place = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useLeaveAfter(panel, closeAfterMs > 0 ? closeAfterMs : null, done.turn, onClose);
  useEffect(() => {
    const [at, el, pane] = [place.current, panel.current, place.current?.parentElement];
    if (!at || !el || !pane || typeof ResizeObserver === 'undefined') return undefined;
    const fit = () => {
      const box = pane.getBoundingClientRect();
      el.style.maxBlockSize = `${Math.max(Math.min(box.height - PANE_LESS_PX, at.getBoundingClientRect().top - box.top - 2 * EDGE_PX), 0)}px`;
    };
    fit();
    const seen = new ResizeObserver(fit);
    for (const x of [pane, ...pane.querySelectorAll('.reply-actions, .list-bar')]) seen.observe(x);
    return () => seen.disconnect();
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
  return (
    <div className="move-question-place" ref={place}>
      <div className="move-question" ref={panel} role="group" aria-labelledby={`${id}-title`} data-target={done.request.target} onKeyDown={(e: KeyboardEvent<HTMLElement>) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        e.preventDefault();
        onClose();
      }}>
        <div className="move-question-head">
          <Icon of={circleCheck} />
          <p id={`${id}-title`} role="status" className="move-question-title">{titleOf(t, done)}</p>
          <IconButton icon={x} data-action="move-question-close" label={t('mail.actions.dismiss')} tooltip="end" onClick={onClose} />
        </div>
        <div className="move-question-card">
          <span className="move-question-faces">{senders.slice(0, FACES).map((name, i) => <Avatar key={i} name={name} />)}</span>
          <span className="move-question-about">
            <strong dir="auto" title={names}>{names}</strong>
            <span dir="auto" title={about}>{about}</span>
          </span>
          <button type="button" className="btn btn-quiet" data-action="undo-move" onClick={onUndo}><Icon of={undo2} />{t('mail.actions.undo')}</button>
        </div>
        {done.also.length === 0 ? null : <p className="move-question-also">{t('folders.move.alsoLeft', { folder: list(done.also) })}</p>}
      </div>
    </div>
  );
}
