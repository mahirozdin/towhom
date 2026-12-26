// SPDX-License-Identifier: AGPL-3.0-only
// The one place that says what became of things (P22.02, docs/product/ux.md "Notices"): the newest mail action or deleted
// draft and the outgoing sends, at most two cards. It stands beside the workspace, so it is there on every screen, and in a
// row of the grid of its own, so it covers nothing. The question about notifications waits until no card is there.
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { restFocus } from '../../design/controls/layer';
import { DraftNoticeBar } from '../mail/DraftsView';
import { ActionNoticeBar, noticeRequest } from '../mail/MailActions';
import type { MailNotices } from './useMailNotices';

export interface NoticesProps {
  notices: MailNotices;
  /** How long a settled notice stays (default 10 s; 0 = until dismissed). */
  closeAfterMs?: number | undefined;
  /** The outgoing sends; told whether it shows any. */
  outgoing?(onShown: (shown: boolean) => void): ReactNode;
  /** The question about notifications. */
  prompt?: ReactNode;
}

export function Notices({ notices, closeAfterMs, outgoing, prompt }: NoticesProps) {
  const [sends, setSends] = useState(false);
  const { action, deleted, undoFailed } = notices;
  // the notice on screen may be older than the last action: its Undo names its own (P22-R0-1)
  const card = action ? (
    <ActionNoticeBar notice={action} folders={notices.folders} onUndo={() => notices.undo(noticeRequest(action))} onDismiss={notices.dismissAction}
      {...(closeAfterMs === undefined ? {} : { closeAfterMs })} />
  ) : deleted.length > 0 || undoFailed ? (
    <DraftNoticeBar deleted={deleted} failed={undoFailed} onUndo={notices.undoDrafts} onDismiss={notices.dismissDrafts} />
  ) : null;

  // The focus stays in the page when the button or card that had it goes: on the card, else where the user reads.
  const region = useRef<HTMLDivElement>(null);
  const focused = useRef<Element | null>(null);
  useEffect(() => {
    const last = focused.current;
    if (!last || last.isConnected) return;
    focused.current = null;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    const next = region.current?.querySelector<HTMLElement>('button');
    if (next) next.focus();
    else restFocus();
  });
  return (
    <div className="shell-notices" ref={region} onFocus={(e) => { focused.current = e.target; }}>
      {outgoing?.(setSends)}
      {card}
      {card || sends ? null : prompt}
    </div>
  );
}
