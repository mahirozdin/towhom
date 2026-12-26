// SPDX-License-Identifier: AGPL-3.0-only
import { createElement } from 'react';

/** One icon as data: the shapes on a 24 × 24 grid, drawn as strokes in the text colour (`.icon`, css/base.ts). */
export interface IconShape {
  readonly shapes: readonly (readonly [tag: string, attributes: Readonly<Record<string, string>>])[];
  /** It points in reading direction: mirrored on a right-to-left page. */
  readonly dir?: true;
}

export interface IconProps {
  of: IconShape;
  /** 14 px instead of 18. */
  small?: boolean;
  filled?: boolean;
  className?: string;
}

/** An icon beside a text or inside a named control; screen readers do not see it. */
export function Icon({ of, small, filled, className }: IconProps) {
  const classes = ['icon', of.dir && 'icon-dir', small && 'icon-sm', filled && 'icon-filled', className].filter(Boolean).join(' ');
  return (
    <svg className={classes} viewBox="0 0 24 24" aria-hidden="true">
      {of.shapes.map(([tag, attributes], i) => createElement(tag, { key: i, ...attributes }))}
    </svg>
  );
}
