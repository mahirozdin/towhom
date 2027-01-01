// SPDX-License-Identifier: AGPL-3.0-only
import { type ReactNode, useId, useLayoutEffect, useRef } from 'react';
import { useBack } from '../back';
import { trapTab } from '../focusTrap';
import { useFocusReturn } from './layer';

export interface DialogProps {
  title: ReactNode;
  /** Escape, Back or a press beside the dialog; not while it is busy. */
  onClose(): void;
  children?: ReactNode;
  /** The buttons. Mark the harmless one with `data-autofocus` when the dialog has no field. */
  actions?: ReactNode;
  /** Something it started is running: it cannot be closed. */
  busy?: boolean;
  wide?: boolean;
  /** One more class for the panel. */
  className?: string;
  /** False when the body is a table or form that nobody wants read out as a description. */
  described?: boolean;
  /** What takes the focus when it opens, in the place of the first field; null: the title. */
  start?: ((panel: HTMLElement) => HTMLElement | null) | undefined;
  /** `alertdialog` for a question that must be answered. */
  role?: 'dialog' | 'alertdialog';
}

/**
 * A modal dialog. The focus starts on the element marked `data-autofocus`, else in the first field, else on the title: a
 * dialog never opens with the focus on a button nobody called harmless.
 */
export function Dialog({ title, onClose, children, actions, busy = false, wide = false, className, described = true, start, role = 'dialog' }: DialogProps) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useFocusReturn(panel);
  useBack(true, () => {
    if (!busy) onClose();
  });
  const first = useRef(start);
  useLayoutEffect(() => {
    if (first.current && panel.current) return void (first.current(panel.current) ?? heading.current)?.focus();
    const find = (selector: string) => panel.current?.querySelector<HTMLElement>(selector);
    (find('[data-autofocus]') ?? find('input:not(:disabled), select:not(:disabled), textarea:not(:disabled)') ?? heading.current)?.focus();
    return undefined;
  }, []);
  return (
    <div className="dialog-backdrop" onMouseDown={(e) => {
      if (e.target !== e.currentTarget) return;
      e.preventDefault(); // the focus stays in the dialog, or goes to the opener
      if (!busy) onClose();
    }}>
      <div ref={panel} className={['dialog', wide ? 'dialog-wide' : '', className ?? ''].filter(Boolean).join(' ')} role={role} aria-modal="true" aria-labelledby={`${id}-title`} {...(children && described ? { 'aria-describedby': `${id}-body` } : {})}
        aria-busy={busy} onKeyDown={(e) => {
          if (trapTab(e, e.currentTarget) || e.key !== 'Escape') return;
          e.preventDefault();
          e.stopPropagation();
          if (!busy) onClose();
        }}>
        <h2 id={`${id}-title`} ref={heading} tabIndex={-1}>{title}</h2>
        {children ? <div id={`${id}-body`} className="dialog-body">{children}</div> : null}
        {actions ? <div className="dialog-actions">{actions}</div> : null}
      </div>
    </div>
  );
}
