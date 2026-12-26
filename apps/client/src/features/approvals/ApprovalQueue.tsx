// SPDX-License-Identifier: AGPL-3.0-only
// Approval queue panel (P14.03, UX-16): the agent requests waiting for the member, each with "Review", which opens
// the exact preview (from, to, cc, bcc when the draft has blind recipients (P12.01), subject and the plain-text body exactly as they would be sent, shown as text —
// never rendered as HTML, never with links or images loaded) and "Approve" / "Deny". A draft that changed after the
// request cannot be approved (the backend refuses; the panel says so and offers Deny). Decided, expired and used
// approvals stay listed with their state. Logic: approvalQueue.ts.
import { useEffect, useState } from 'react';
import { Badge } from '../../design/controls/Notice';
import { useLocale, useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import type { Approval, ApprovalPreview, ApprovalVerdict } from '../../generated/api';
import { type ApprovalProblem, type ApprovalsSource, approvalProblem, isDecidable, shownStatus, waitingCount } from './approvalQueue';

export interface ApprovalQueueProps {
  approvals: ApprovalsSource;
  /** Told how many wait whenever the list was read or one was decided (P22.07). */
  onWaiting?(count: number): void;
  /** Clock (tests). */
  now?: () => number;
}

const PROBLEM: Record<ApprovalProblem, MessageKey> = {
  changed: 'approvals.problem.changed',
  gone: 'approvals.problem.gone',
  forbidden: 'approvals.problem.forbidden',
  failed: 'approvals.problem.failed',
};

function Preview({ p }: { p: ApprovalPreview }) {
  const t = useT();
  const list = (a: string[]) => (a.length ? a.join(', ') : t('approvals.preview.none'));
  return (
    <dl className="settings-facts" data-approvals="preview">
      <dt>{t('approvals.preview.from')}</dt>
      <dd>{p.from}</dd>
      <dt>{t('approvals.preview.to')}</dt>
      <dd data-field="to">{list(p.content.to)}</dd>
      <dt>{t('approvals.preview.cc')}</dt>
      <dd data-field="cc">{list(p.content.cc)}</dd>
      {p.content.bcc?.length ? (
        <>
          <dt>{t('approvals.preview.bcc')}</dt>
          <dd data-field="bcc">{list(p.content.bcc)}</dd>
        </>
      ) : null}
      <dt>{t('approvals.preview.subject')}</dt>
      <dd data-field="subject">{p.content.subject}</dd>
      <dt>{t('approvals.preview.body')}</dt>
      <dd>
        <pre className="approval-body" data-field="body">{p.content.body_text}</pre>
      </dd>
    </dl>
  );
}

function Row({ a, approvals, now, onDecided }: {
  a: Approval;
  approvals: ApprovalsSource;
  now: () => number;
  onDecided(a: Approval): void;
}) {
  const t = useT();
  const locale = useLocale();
  const when = (iso: string) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<ApprovalPreview | null>(null);
  const [problem, setProblem] = useState<ApprovalProblem | null>(null);
  const [busy, setBusy] = useState(false);
  const decidable = isDecidable(a, now());
  const status = shownStatus(a, now());

  useEffect(() => {
    if (!open) return undefined;
    const ctrl = new AbortController();
    approvals.preview(a.approval_id, ctrl.signal).then((p) => {
      if (!ctrl.signal.aborted) setPreview(p);
    }, (e: unknown) => { if (!ctrl.signal.aborted) setProblem(approvalProblem(e)); });
    return () => ctrl.abort();
  }, [open, approvals, a.approval_id]);

  const decide = (verdict: ApprovalVerdict) => {
    // Approving names the hash of the preview on screen; denying needs no preview (the listed hash).
    const hash = verdict === 'approve' ? preview?.approval.payload_hash : a.payload_hash;
    if (!hash) return;
    setBusy(true);
    setProblem(null);
    approvals.decide(a.approval_id, verdict, hash).then((d) => {
      setBusy(false);
      setOpen(false);
      onDecided(d);
    }, (e: unknown) => { setBusy(false); setProblem(approvalProblem(e)); });
  };

  const titleId = `approval-${a.approval_id}`;
  return (
    <li className="approval" data-approval-id={a.approval_id} data-status={status} aria-labelledby={titleId}>
      <div className="approval-head">
        <div>
          <b id={titleId}>{t('approvals.item.send', { agent: a.requester_name })}</b>
          {decidable && <p className="settings-row-hint">{t('approvals.item.expires', { time: when(a.expires_at) })}</p>}
        </div>
        <span data-approvals="status"><Badge tone={decidable ? 'warning' : 'neutral'}>{t(`approvals.status.${status}` as MessageKey)}</Badge></span>
        {decidable && !open && (
          <button type="button" className="btn btn-secondary" onClick={() => { setPreview(null); setProblem(null); setOpen(true); }}>
            {t('approvals.review')}
          </button>
        )}
      </div>
      {open && (
        <div className="approval-preview" role="group" aria-label={t('approvals.preview.title')}>
          <h3>{t('approvals.preview.title')}</h3>
          <p className="settings-row-hint">{t('approvals.preview.note')}</p>
          {preview ? <Preview p={preview} /> : !problem && <p>{t('approvals.preview.loading')}</p>}
          {problem && <p role="alert" className="settings-problem" data-approvals="problem">{t(PROBLEM[problem])}</p>}
          <div className="dialog-actions">
            <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => setOpen(false)}>{t('approvals.close')}</button>
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => decide('deny')}>{t('approvals.deny')}</button>
            <button type="button" className="btn btn-primary" disabled={busy || !preview} onClick={() => decide('approve')}>
              {t('approvals.approve')}
            </button>
          </div>
        </div>
      )}
    </li>
  );
}

export function ApprovalQueue({ approvals, onWaiting, now = Date.now }: ApprovalQueueProps) {
  const t = useT();
  const [list, setList] = useState<Approval[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);

  useEffect(() => {
    const ctrl = new AbortController();
    approvals.list(ctrl.signal).then((l) => {
      if (!ctrl.signal.aborted) { setList(l); setFailed(false); }
    }, () => { if (!ctrl.signal.aborted) setFailed(true); });
    return () => ctrl.abort();
  }, [approvals, round]);

  const pending = list === null ? null : waitingCount(list, now());
  useEffect(() => {
    if (pending !== null) onWaiting?.(pending);
  }, [pending, onWaiting]);
  return (
    <section className="approval-queue settings-group" aria-labelledby="approval-queue-title" data-approvals="queue">
      <div className="settings-group-head">
        <h2 id="approval-queue-title">{t('approvals.title')}</h2>
        {pending ? <span aria-hidden="true" data-waiting={pending}><Badge tone="warning">{pending}</Badge></span> : null}
        <span className="spacer" />
        <button type="button" className="btn btn-link" onClick={() => setRound((r) => r + 1)}>{t('approvals.refresh')}</button>
      </div>
      <p className="settings-text">{t('approvals.body')}</p>
      {failed ? (
        <p role="status" data-approvals="load-failed">
          {t('approvals.loadFailed')}{' '}
          <button type="button" className="btn btn-link" onClick={() => setRound((r) => r + 1)}>{t('approvals.retry')}</button>
        </p>
      ) : list === null ? (
        <p>{t('approvals.loading')}</p>
      ) : list.length === 0 ? (
        <p data-approvals="empty">{t('approvals.empty')}</p>
      ) : (
        <>
          <p role="status" className="visually-hidden">{t('approvals.pendingCount', { count: pending ?? 0 })}</p>
          <ul className="approvals" aria-label={t('approvals.title')}>
            {list.map((a) => (
              <Row
                key={a.approval_id}
                a={a}
                approvals={approvals}
                now={now}
                onDecided={(d) => setList((l) => l?.map((x) => (x.approval_id === d.approval_id ? d : x)) ?? null)}
              />
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
