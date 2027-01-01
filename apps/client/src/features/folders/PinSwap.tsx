// SPDX-License-Identifier: AGPL-3.0-only
// The question for the ninth pin (P26.04, docs/development/folders/p26-primary-strip-drag.md): which of the pinned folders gives its place.
// It stands beside the pin that asked, inside the window; on a phone, and where that pin is not on the screen, it is a dialog as any other.
// It names the folder that wants the place (P26.19), and the arrow keys, Home and End go through the pinned ones.
// Nothing changes without an answer: Escape, Back, the close button and a press beside it only close it (Dialog.tsx).
import { type KeyboardEvent, useLayoutEffect, useRef } from 'react';
import { Dialog } from '../../design/controls/Dialog';
import { IconButton } from '../../design/controls/IconButton';
import { Icon } from '../../design/Icon';
import { x as cross } from '../../design/icons/entry';
import { useT } from '../../i18n/I18nProvider';
import { FOLDER_LIMITS } from '../../store/folderFilter';
import type { UserFolderView } from '../../store/userFolders';
import { folderShape } from './folderLook';

/** Between the pin and the question, and between it and the edge of the window, in px. */
const GAP = 4;
const EDGE = 8;

/** Stands in the text for the name, which is drawn as an element of its own: a name from right to left does not turn the sentence. */
const NAME = '\u0000';

export interface PinSwapProps {
  /** Of the folder that wants a place; empty: a new one without a name yet. */
  name: string;
  /** The pinned folders in the order of their pins. */
  pins: readonly UserFolderView[];
  /** What asked, as a selector. */
  beside: string;
  onChoose(folderId: string): void;
  onClose(): void;
}

export function PinSwap({ name, pins, beside, onChoose, onClose }: PinSwapProps) {
  const t = useT();
  const body = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => {
    const panel = body.current?.closest<HTMLElement>('.dialog');
    const stand = () => {
      const at = document.querySelector(beside)?.getBoundingClientRect();
      if (!panel) return;
      panel.toggleAttribute('data-beside', at !== undefined && at.width > 0);
      if (!at || at.width === 0) return;
      const rtl = getComputedStyle(panel).direction === 'rtl';
      const within = (from: number, size: number, room: number) => Math.max(EDGE, Math.min(from, room - size - EDGE));
      panel.style.setProperty('--swap-x', `${within((rtl ? window.innerWidth - at.left : at.right) + GAP, panel.offsetWidth, window.innerWidth)}px`);
      panel.style.setProperty('--swap-y', `${within(at.bottom - panel.offsetHeight, panel.offsetHeight, window.innerHeight)}px`);
    };
    stand();
    window.addEventListener('resize', stand);
    return () => window.removeEventListener('resize', stand);
  }, [beside, pins]);
  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const all = [...e.currentTarget.querySelectorAll('button')];
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    const to = e.key === 'ArrowDown' ? at + 1 : e.key === 'ArrowUp' ? at - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? -1 : null;
    if (to === null) return;
    e.preventDefault();
    all.at(to % all.length)?.focus();
  };
  const limit = FOLDER_LIMITS.max_pinned;
  const [before, after] = t('folders.pin.swapFor', { limit, folder: NAME }).split(NAME);
  return (
    <Dialog title={name === '' ? t('folders.pin.swap', { limit }) : <>{before}<bdi>{name}</bdi>{after}</>} className="pin-swap" described={false} onClose={onClose}>
      <ul ref={body} onKeyDown={onKeyDown}>
        {pins.map((f, i) => (
          <li key={f.folderId}>
            <button type="button" className="menu-item" data-replace={f.folderId} {...(i === 0 ? { 'data-autofocus': '' } : {})} onClick={() => onChoose(f.folderId)}>
              <span className="folder-ink" data-ink={f.color}><Icon of={folderShape(f.icon)} /></span>
              <span className="menu-text" dir="auto">{f.name}</span>
            </button>
          </li>
        ))}
      </ul>
      <IconButton icon={cross} className="pin-swap-close" data-action="pin-swap-close" label={t('folders.close')} tooltip="end" onClick={onClose} />
    </Dialog>
  );
}
