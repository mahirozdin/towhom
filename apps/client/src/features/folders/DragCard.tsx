// SPDX-License-Identifier: AGPL-3.0-only
// The card beside the pointer while messages are dragged (P26.08): what is dragged, and under it what a drop here does, or why the target is
// off. A row of the sidebar says it too, but cuts a longer name.
import { useLayoutEffect, useRef } from 'react';
import { Avatar } from '../../design/controls/Avatar';
import { type Translate, useT } from '../../i18n/I18nProvider';
import { parseMailbox } from '../../reader/sender';
import { type MailDrag, useDrag, followPointer } from './dragStore';

const GAP_PX = 12;
const EDGE_PX = 4;

/** "Drop in {target}"; `name` null = Primary. */
export const dropText = (t: Translate, name: string | null) => (name === null ? t('folders.drag.dropPrimary') : t('folders.drag.drop', { target: name }));

/** `nameOf`: the name of a target; null = Primary. */
export function DragCard({ nameOf }: { nameOf(target: string): string | null }) {
  const { drag, over } = useDrag();
  if (drag?.kind !== 'mail') return null;
  const note = !over?.verdict ? null : over.verdict.state === 'off' ? over.verdict.reason : { target: over.target };
  return <Card messages={drag.messages} note={note} nameOf={nameOf} />;
}

function Card({ messages, note, nameOf }: { messages: MailDrag['messages']; note: string | { target: string } | null; nameOf(target: string): string | null }) {
  const t = useT();
  const card = useRef<HTMLDivElement>(null);
  const noted = note !== null;
  // beside the pointer, on the side where the line goes on, and always whole on the screen
  useLayoutEffect(() => followPointer((x, y) => {
    const el = card.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const rtl = getComputedStyle(el).direction === 'rtl';
    const left = Math.max(EDGE_PX, Math.min(rtl ? x - GAP_PX - width : x + GAP_PX, window.innerWidth - width - EDGE_PX));
    const top = Math.max(EDGE_PX, Math.min(y + GAP_PX, window.innerHeight - height - EDGE_PX));
    el.style.translate = `${rtl ? left + width - window.innerWidth : left}px ${top}px`; // from the corner where it stands
  }), [noted]);
  const [first] = messages;
  if (!first) return null;
  const { name, address } = parseMailbox(first.envelope?.sender ?? '');
  const several = messages.length > 1;
  const text = several ? t('folders.suggest.count', { count: messages.length })
    : first.envelope ? first.envelope.subject || t('mail.message.noSubject') : t('mail.message.loading');
  return (
    <div ref={card} className="drag-card">
      {several ? null : <Avatar small name={name || address || '?'} />}
      <span className="drag-card-text">
        <span className="drag-card-name" dir="auto">{text}</span>
        {note === null ? null : <span className="drag-card-note">{typeof note === 'string' ? note : dropText(t, nameOf(note.target))}</span>}
      </span>
    </div>
  );
}
