// SPDX-License-Identifier: AGPL-3.0-only
// Plan and credit panel (P15.06, E14/E18; view model in planPanel.ts). Shows the plan the backend computed, its
// limits against what is in use, the managed AI credits (available and held), the AI trial length and, after a
// downgrade, the over-limit notice: the user picks which mailboxes stay active, the others stop syncing after a grace
// period, nothing is deleted and every mailbox can still be disconnected or exported. Top-ups are only ever an
// explicit purchase. Classification is shown as included on every plan.
// P21.11: what this server does not offer (sorting with its custom boxes, AI) has no row and no notice (ADR-0030).
import { useCallback, useEffect, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import { type LimitView, type PlanSource, type PlanView, buildPlanView, knownPlan } from './planPanel';

export interface PlanPanelProps {
  source: PlanSource;
  /** The server sorts mail (its `classification` flag). */
  classification: boolean;
  /** The server offers AI (its `ai` flag). */
  ai: boolean;
  /** Connected mailboxes now (the local store); omitted = not shown against the limit. */
  mailboxCount?: number;
  /** Custom smart boxes of this member now; omitted = not shown against the limit. */
  customBoxCount?: number;
}

type State = { readonly step: 'loading' } | { readonly step: 'failed' } | { readonly step: 'ready'; readonly view: PlanView };

export function PlanPanel({ source, classification, ai, mailboxCount, customBoxCount }: PlanPanelProps) {
  const t = useT();
  const [state, setState] = useState<State>({ step: 'loading' });
  const [attempt, setAttempt] = useState(0);

  const usage = useCallback(
    () => ({ ...(mailboxCount === undefined ? {} : { mailboxes: mailboxCount }), ...(customBoxCount === undefined ? {} : { customBoxes: customBoxCount }) }),
    [mailboxCount, customBoxCount],
  );

  useEffect(() => {
    const ctl = new AbortController();
    (async () => {
      const e = await source.entitlements(ctl.signal);
      // A failed credit read keeps the plan visible; the credits line then says it could not load.
      const credits = e.managed_ai_credits ? await source.credits(ctl.signal).catch(() => null) : null;
      return { e, credits };
    })().then(
      ({ e, credits }) => !ctl.signal.aborted && setState({ step: 'ready', view: buildPlanView(e, credits, usage()) }),
      () => !ctl.signal.aborted && setState({ step: 'failed' }),
    );
    return () => ctl.abort();
  }, [source, attempt, usage]);

  if (state.step === 'loading') return <section className="plan-panel settings-group" aria-busy="true"><p role="status">{t('plan.loading')}</p></section>;
  if (state.step === 'failed') {
    return (
      <section className="plan-panel settings-group">
        <p role="alert" className="settings-problem">{t('plan.loadFailed')}</p>
        <button type="button" className="btn btn-secondary" onClick={() => {
          setState({ step: 'loading' });
          setAttempt((n) => n + 1);
        }}>{t('plan.retry')}</button>
      </section>
    );
  }
  const v = state.view;
  const known = knownPlan(v.plan);
  const name = known ? t(`plan.name.${known}`) : v.plan;

  const limitText = (l: LimitView) => {
    if (l.max !== null) return l.used === null ? t('plan.limit.max', { max: l.max }) : t('plan.limit.usedOfMax', { used: l.used, max: l.max });
    if (l.softCap !== null) return l.used === null ? t('plan.limit.softCap', { cap: l.softCap }) : t('plan.limit.usedSoftCap', { used: l.used, cap: l.softCap });
    return l.used === null ? t('plan.limit.unlimited') : t('plan.limit.usedUnlimited', { used: l.used });
  };

  return (
    <section className="plan-panel settings-group" aria-labelledby="plan-panel-title">
      <h2 id="plan-panel-title">{t('plan.title')}</h2>
      <p data-plan={v.plan}>{t('plan.current', { plan: name })}</p>
      {v.isDefault ? <p>{t('plan.defaultPlan')}</p> : null}
      {v.grace ? <p role="status" data-notice="grace">{t('plan.grace')}</p> : null}
      {v.provisional ? <p data-notice="provisional">{t('plan.provisional')}</p> : null}
      <dl className="settings-facts">
        <dt>{t('plan.mailboxes')}</dt>
        <dd data-limit="mailboxes">{limitText(v.mailboxes)}</dd>
        {classification ? (
          <>
            <dt>{t('plan.customBoxes')}</dt>
            <dd data-limit="custom_boxes">{limitText(v.customBoxes)}</dd>
            <dt>{t('plan.classification')}</dt>
            <dd>{t('plan.classificationIncluded')}</dd>
          </>
        ) : null}
        {ai ? (
          <>
            <dt>{t('plan.byok')}</dt>
            <dd>{v.byok ? t('plan.yes') : t('plan.no')}</dd>
            <dt>{t('plan.credits')}</dt>
            <dd data-credits={v.managedCredits ? 'managed' : 'none'}>
              {!v.managedCredits
                ? t('plan.credits.none')
                : v.credits
                  ? t('plan.credits.balance', { available: v.credits.available, reserved: v.credits.reserved })
                  : t('plan.credits.failed')}
            </dd>
          </>
        ) : null}
      </dl>
      {v.mailboxes.over ? (
        <div role="alert" data-notice="over_limit">
          <p>{t('plan.overLimit', { used: v.mailboxes.used ?? 0, max: v.mailboxes.max ?? 0 })}</p>
          <p>{t('plan.overLimit.keep')}</p>
        </div>
      ) : v.mailboxes.full ? <p data-notice="full">{t('plan.full')}</p> : null}
      {ai && v.managedCredits ? <p data-notice="top_up">{t('plan.topUp')}</p> : null}
      {ai && v.credits && v.credits.available === 0 ? <p role="status" data-notice="no_credits">{t('plan.credits.empty')}</p> : null}
      {ai && v.trialDays !== null ? <p data-notice="trial">{t('plan.trial', { days: v.trialDays })}</p> : null}
    </section>
  );
}
