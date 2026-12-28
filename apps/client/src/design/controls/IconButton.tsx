// SPDX-License-Identifier: AGPL-3.0-only
import { type ComponentPropsWithRef, useEffect, useId, useRef, useState } from 'react';
import { Icon, type IconShape } from '../Icon';
import { loaderCircle } from '../icons/entry';

const TOOLTIP_DELAY_MS = 500;
const TOOLTIP = { start: 'tooltip', end: 'tooltip tooltip-end', up: 'tooltip tooltip-up', 'up-end': 'tooltip tooltip-end tooltip-up' } as const;

export interface IconButtonProps extends Omit<ComponentPropsWithRef<'button'>, 'children' | 'aria-label' | 'aria-pressed' | 'type'> {
  icon: IconShape;
  /** The name of the button; the tooltip repeats it for the eye. */
  label: string;
  /** The shortcut that does the same, as text. */
  keys?: string;
  /** Present = the button stays pressed (a star). */
  pressed?: boolean;
  /** What it started is running: it shows a spinner and does nothing. */
  busy?: boolean;
  /** The side of the button its tooltip starts from; `end` near the end of the page, `up` and `up-end` above it, at the foot. */
  tooltip?: keyof typeof TOOLTIP;
}

export function IconButton({ icon, label, keys, pressed, busy = false, tooltip = 'start', className, onClick, ...rest }: IconButtonProps) {
  const id = useId();
  const [shown, setShown] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const hide = () => {
    clearTimeout(timer.current);
    setShown(false);
  };
  const soon = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setShown(true), TOOLTIP_DELAY_MS);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!shown) return undefined;
    // on the page: the pointer may rest on this button while the focus is elsewhere
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShown(false);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [shown]);
  return (
    <span className="tooltip-anchor" onMouseEnter={soon} onMouseLeave={hide} onFocus={(e) => {
      // a finger or a restored focus after it asks for no explanation (P22.46)
      if (e.target.matches(':focus-visible')) soon();
    }} onBlur={hide}>
      <button {...rest} type="button" className={className ? `btn-icon ${className}` : 'btn-icon'} aria-label={label}
        {...(pressed === undefined ? {} : { 'aria-pressed': pressed })} {...(busy ? { 'aria-busy': true, 'aria-disabled': true } : {})}
        {...(shown && keys ? { 'aria-describedby': `${id}-keys` } : {})}
        onClick={(e) => {
          hide();
          if (!busy) onClick?.(e);
        }}>
        <Icon of={busy ? loaderCircle : icon} {...(busy ? { className: 'spin' } : {})} />
      </button>
      {shown ? <span className={TOOLTIP[tooltip]} role="tooltip">{label}{keys ? <kbd id={`${id}-keys`}>{keys}</kbd> : null}</span> : null}
    </span>
  );
}
