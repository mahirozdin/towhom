// SPDX-License-Identifier: AGPL-3.0-only
import type { ReactNode } from 'react';
import { Icon, type IconShape } from '../Icon';

export interface StateViewProps {
  icon: IconShape;
  /** What happened. */
  title: string;
  /** One sentence: what is safe, or what to do next. */
  children?: ReactNode;
  /** One button at most. */
  action?: ReactNode;
  /** A smaller sentence under the button. */
  foot?: ReactNode;
  /** `alert` for what went wrong; a list that is merely empty has none. */
  role?: 'alert' | 'status';
  /** Hooks for tests. */
  data?: Readonly<Record<`data-${string}`, string>>;
  /** One more class. */
  className?: string;
}

/** What stands in a pane that has nothing to show: empty, not readable, nothing found (P22.08). */
export function StateView({ icon, title, children, action, foot, role, data, className }: StateViewProps) {
  return (
    <div className={className ? `pane-empty ${className}` : 'pane-empty'} {...(role ? { role } : {})} {...data}>
      <Icon of={icon} />
      <h2>{title}</h2>
      {children ? <p>{children}</p> : null}
      {action}
      {foot ? <p className="pane-empty-foot">{foot}</p> : null}
    </div>
  );
}
