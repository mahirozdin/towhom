// SPDX-License-Identifier: AGPL-3.0-only
// The card beside the pointer while messages are dragged (P26.08): what is dragged, and under it what a drop here does, or why the target is
// off. It alone says it: a row of the sidebar shows its name, which is all it has room for (P26.14).
import { useLayoutEffect, useRef } from 'react';
import { Avatar } from '../../design/controls/Avatar';
import { type Translate, useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import { parseMailbox } from '../../reader/sender';
import { PRIMARY } from '../../store/folderOperations';
import { type MailDrag, useDrag, followPointer } from './dragStore';
import { type RealView, kindOf } from './dropTargets';

const GAP_PX = 12;
const EDGE_PX = 4;

const TO_VIEW: Record<RealView, MessageKey> = { archive: 'folders.drag.dropArchive', junk: 'folders.drag.dropSpam', trash: 'folders.drag.dropTrash' };

/** The names of the folders there are now; undefined = there is none like it (any more). */
export interface TargetNames {
  own(folderId: string): string | undefined;
  group(key: string): string | undefined;
}

/** What a drop on the target does; null = nobody can name it, because it just went away. */
function dropText(t: Translate, target: string, names: TargetNames): string | null {
  const kind = kindOf(target);
  if (kind === null) return null;
  if ('view' in kind) return t(TO_VIEW[kind.view]);
  if ('own' in kind && kind.own === PRIMARY) return t('folders.drag.dropPrimary');
  const name = 'own' in kind ? names.own(kind.own) : names.group(kind.group);
  return name === undefined ? null : t('own' in kind ? 'folders.drag.drop' : 'folders.drag.dropAccount', { target: name });
}

export function DragCard({ names }: { names: TargetNames }) {
  const t = useT();
  const { drag, over } = useDrag();
  if (drag?.kind !== 'mail') return null;
  const note = !over?.verdict ? null : over.verdict.state === 'off' ? over.verdict.reason : dropText(t, over.target, names);
  return <Card messages={drag.messages} note={note} />;
}

function Card({ messages, note }: { messages: MailDrag['messages']; note: string | null }) {
  const t = useT();
  const card = useRef<HTMLDivElement>(null);
  // beside the pointer, on the side where the line goes on, and always whole on the screen
  useLayoutEffect(() => followPointer((x, y) => {
    const el = card.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const rtl = getComputedStyle(el).direction === 'rtl';
    const left = Math.max(EDGE_PX, Math.min(rtl ? x - GAP_PX - width : x + GAP_PX, window.innerWidth - width - EDGE_PX));
    const top = Math.max(EDGE_PX, Math.min(y + GAP_PX, window.innerHeight - height - EDGE_PX));
    el.style.translate = `${rtl ? left + width - window.innerWidth : left}px ${top}px`; // from the corner where it stands
  }), [note]); // another sentence has another size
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
        {note === null ? null : <span className="drag-card-note">{note}</span>}
      </span>
    </div>
  );
}
