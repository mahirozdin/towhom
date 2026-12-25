// SPDX-License-Identifier: AGPL-3.0-only
import type { ReactNode } from 'react';
import { Icon, type IconShape } from '../Icon';
import { circleAlert, triangleAlert } from '../icons/entry';

export interface NoticeProps {
  tone?: 'neutral' | 'warning' | 'danger';
  /** Default: a sign that fits the tone. */
  icon?: IconShape;
  children: ReactNode;
  /** One button at most. */
  action?: ReactNode;
}

/** A notice inside the page. The tone never stands alone: there is always an icon and a text. */
export function Notice({ tone = 'neutral', icon = tone === 'warning' ? triangleAlert : circleAlert, children, action }: NoticeProps) {
  return (
    <div className="notice" data-tone={tone} role={tone === 'danger' ? 'alert' : 'status'}>
      <Icon of={icon} />
      <div>{children}</div>
      {action}
    </div>
  );
}

export interface BadgeProps {
  tone?: 'neutral' | 'warning' | 'danger' | 'success';
  icon?: IconShape;
  children: ReactNode;
}

/** A short state beside a name. */
export function Badge({ tone = 'neutral', icon, children }: BadgeProps) {
  return <span className="badge" data-tone={tone}>{icon ? <Icon of={icon} small /> : null}{children}</span>;
}
