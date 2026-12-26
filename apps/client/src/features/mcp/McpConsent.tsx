// SPDX-License-Identifier: AGPL-3.0-only
// MCP consent screen (P14.19; docs/api/mcp.md, docs/product/ux.md UX-15). Shown to a signed-in member when the tab
// holds a pending MCP authorization request (MCP_CONSENT_PATH, kept across the sign-in): the client's own name marked
// as unverified, the host the code goes back to, the MCP endpoint it named, the scopes it may get (high-risk ones in
// their own group, never preselected, each action still waiting for approval, I-08), the mailboxes (1-50, chosen by
// the member), the grant's expiry and when this request expires. Approve or Deny sends the browser back to the client
// (`redirect_to`); a used or expired request says so and offers to continue to ToWhom. An approval refused with
// not_found while the request still loads was a mailbox the member can no longer read (the server keeps the request
// pending): the form stays with the mailboxes reloaded (P14 review r1). P14.28: a member of several organizations
// chooses the one the grant is issued in (opening on the first holding a mailbox, personal first); the mailboxes and
// the decision are that organization's. P14.32: an organization whose mailbox lookup fails is left out. P21.12: a
// mailbox is named by its own address, asked for once the form shows; the form does not wait for it. Logic: mcpConsent.ts.
import { type FormEvent, useEffect, useState } from 'react';
import { FieldError } from '../../design/controls/Field';
import { Notice } from '../../design/controls/Notice';
import { keyRound } from '../../design/icons/entry';
import { useLocale, useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import type { AccountSummary, McpAuthorization, OrganizationMembership } from '../../generated/api';
import { consentCss } from '../../design/css/consent';
import { installStyles } from '../../design/install';
import { AuthPage } from '../signin/AuthPage';
import { GRANT_EXPIRY_DAYS, type GrantExpiry, expiryFrom } from '../developer/developerSettings';
import {
  type ConsentProblem, type McpConsentSource, approveInvalid, consentProblem, initialScopes, isHighRisk, mailboxLabels,
  redirectHost,
} from './mcpConsent';

installStyles('consent', consentCss);

export interface McpConsentProps {
  source: McpConsentSource;
  /** Sends the browser to the client redirect after a decision. */
  navigate(url: string): void;
  /** The member leaves the screen without a decision being possible (request gone): continue to ToWhom. */
  onClose(): void;
  now?: () => Date;
}

type Screen =
  | { readonly step: 'loading' }
  | { readonly step: 'failed'; readonly problem: ConsentProblem }
  | { readonly step: 'ready'; readonly auth: McpAuthorization; readonly orgs: OrgMailboxes[] }
  | { readonly step: 'leaving' };

/** One organization of the member with its mailboxes a grant there can use. */
interface OrgMailboxes {
  readonly org: OrganizationMembership;
  readonly accounts: AccountSummary[];
}

// P14.32: one organization's mailbox lookup failing (a company membership revoked meanwhile answers 404) leaves that
// organization out instead of blocking the screen, so the others can still approve and the request can still be
// denied; only when every lookup fails does the load fail (with the first error, retryable when transient).
async function loadOrgs(source: McpConsentSource, signal: AbortSignal): Promise<OrgMailboxes[]> {
  const orgs = await source.organizations(signal);
  const looked = await Promise.allSettled(
    orgs.map(async (org) => ({ org, accounts: await source.accounts(org.organization_id, signal) })),
  );
  const usable = looked.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  const failed = looked.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (usable.length === 0 && failed) throw failed.reason;
  return usable;
}

const PROBLEM: Record<ConsentProblem, MessageKey> = {
  gone: 'mcpConsent.problem.gone',
  mailbox: 'mcpConsent.problem.mailbox',
  invalid: 'mcpConsent.problem.invalid',
  forbidden: 'mcpConsent.problem.forbidden',
  failed: 'mcpConsent.problem.failed',
};

export function McpConsent({ source, navigate, onClose, now = () => new Date() }: McpConsentProps) {
  const t = useT();
  const [screen, setScreen] = useState<Screen>({ step: 'loading' });
  const [round, setRound] = useState(0);

  useEffect(() => {
    const ctl = new AbortController();
    Promise.all([source.load(ctl.signal), loadOrgs(source, ctl.signal)]).then(
      ([auth, orgs]) => !ctl.signal.aborted && setScreen({ step: 'ready', auth, orgs }),
      (e: unknown) => !ctl.signal.aborted && setScreen({ step: 'failed', problem: consentProblem(e) }),
    );
    return () => ctl.abort();
  }, [source, round]);

  return (
    <AuthPage>
    <section className="page-text mcp-consent" data-mcp-consent="root" aria-labelledby="mcp-consent-title">
      <h1 id="mcp-consent-title">{t('mcpConsent.title')}</h1>
      {screen.step === 'loading' ? <p>{t('mcpConsent.loading')}</p> : null}
      {screen.step === 'leaving' ? <p role="status">{t('mcpConsent.leaving')}</p> : null}
      {screen.step === 'failed' ? (
        <div role="alert" data-mcp-consent="problem" data-problem={screen.problem}>
          <p>{t(PROBLEM[screen.problem])}</p>
          <div className="page-actions">
          {screen.problem === 'failed' ? (
            <button type="button" className="btn btn-secondary" data-action="consent-retry" onClick={() => { setScreen({ step: 'loading' }); setRound((r) => r + 1); }}>
              {t('mcpConsent.retry')}
            </button>
          ) : null}
          <button type="button" className="btn btn-primary" data-action="consent-close" onClick={onClose}>{t('mcpConsent.close')}</button>
          </div>
        </div>
      ) : null}
      {screen.step === 'ready' ? (
        <ConsentForm auth={screen.auth} orgs={screen.orgs} source={source} now={now}
          onDecided={(url) => { setScreen({ step: 'leaving' }); navigate(url); }}
          onGone={(problem) => setScreen({ step: 'failed', problem })} />
      ) : null}
    </section>
    </AuthPage>
  );
}

const onlyOne = (accounts: readonly AccountSummary[]): readonly string[] =>
  (accounts.length === 1 ? accounts.map((a) => a.account_id) : []);

function ConsentForm({ auth, orgs, source, now, onDecided, onGone }: {
  auth: McpAuthorization;
  orgs: OrgMailboxes[];
  source: McpConsentSource;
  now: () => Date;
  onDecided(url: string): void;
  onGone(problem: ConsentProblem): void;
}) {
  const t = useT();
  const locale = useLocale();
  const when = (iso: string) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));
  const [scopes, setScopes] = useState<readonly string[]>(() => initialScopes(auth));
  // The organization the grant is issued in: the first one holding a mailbox (personal first), else the first.
  const first = orgs.find((o) => o.accounts.length > 0) ?? orgs[0];
  const [orgId, setOrgId] = useState<string | undefined>(first?.org.organization_id);
  const [lists, setLists] = useState<ReadonlyMap<string, AccountSummary[]>>(
    () => new Map(orgs.map((o) => [o.org.organization_id, o.accounts])),
  );
  const accounts = (orgId === undefined ? undefined : lists.get(orgId)) ?? [];
  const [chosen, setChosen] = useState<readonly string[]>(() => onlyOne(first?.accounts ?? []));
  const [expiry, setExpiry] = useState<GrantExpiry>(30);
  const [invalid, setInvalid] = useState<MessageKey | null>(null);
  const [problem, setProblem] = useState<ConsentProblem | null>(null);
  const [busy, setBusy] = useState(false);
  const [addresses, setAddresses] = useState<ReadonlyMap<string, string>>(new Map());
  const labels = mailboxLabels(accounts, addresses);
  const normal = auth.grantable_scopes.filter((s) => !isHighRisk(s));
  const highRisk = auth.grantable_scopes.filter(isHighRisk);

  useEffect(() => {
    const ctl = new AbortController();
    for (const { account_id: id } of (orgId === undefined ? undefined : lists.get(orgId)) ?? []) {
      // Without an answer the provider keeps naming the mailbox.
      source.address(id, orgId, ctl.signal).then((address) => {
        if (address && !ctl.signal.aborted) setAddresses((m) => new Map(m).set(id, address));
      }, () => undefined);
    }
    return () => ctl.abort();
  }, [source, orgId, lists]);

  const toggle = (set: (f: (l: readonly string[]) => readonly string[]) => void, v: string, on: boolean) =>
    set((l) => (on ? [...l.filter((x) => x !== v), v] : l.filter((x) => x !== v)));

  // not_found on an approval is either the request (used or expired) or a chosen mailbox the member lost meanwhile,
  // which leaves the request pending: whether the request still loads tells them apart.
  const recheck = (): Promise<void> =>
    Promise.all([source.load(), source.accounts(orgId)]).then(([, fresh]) => {
      if (orgId !== undefined) setLists((m) => new Map(m).set(orgId, fresh));
      setChosen((c) => c.filter((id) => fresh.some((a) => a.account_id === id)));
      setProblem('mailbox');
    }, (e: unknown) => {
      const why = consentProblem(e);
      if (why === 'gone') onGone(why);
      else setProblem(why);
    });

  const decided = (p: Promise<string>, approving: boolean) => {
    setBusy(true);
    setProblem(null);
    p.then(onDecided, (e: unknown) => {
      const why = consentProblem(e);
      if (why === 'gone' && approving) return recheck();
      if (why === 'gone') onGone(why);
      else setProblem(why);
      return undefined;
    }).finally(() => setBusy(false));
  };

  const approve = (e: FormEvent) => {
    e.preventDefault();
    const input = { ...(orgId === undefined ? {} : { organizationId: orgId }), scopes, accountIds: chosen, ...(expiry === null ? {} : { expiresAt: expiryFrom(now(), expiry) as string }) };
    const bad = approveInvalid(input);
    setInvalid(bad ? (`mcpConsent.invalid.${bad}` as MessageKey) : null);
    if (bad) return;
    decided(source.approve(input), true);
  };

  const scopeBox = (s: string) => (
    <label key={s} className="check-row" data-scope={s} data-high-risk={isHighRisk(s) ? 'true' : undefined}>
      <input type="checkbox" className="checkbox" name="consent-scope" value={s} checked={scopes.includes(s)}
        onChange={(e) => toggle(setScopes, s, e.currentTarget.checked)} />
      <span>
        <span>{t(`developer.scope.${s}` as MessageKey)}</span>
        <code dir="ltr">{s}</code>
        {isHighRisk(s) ? <strong data-mcp-consent="high-risk-mark">{t('mcpConsent.highRiskMark')}</strong> : null}
      </span>
    </label>
  );

  return (
    <form data-mcp-consent="form" onSubmit={approve} aria-label={t('mcpConsent.title')}>
      <p>
        {t('mcpConsent.client')}{' '}
        <strong dir="auto" data-mcp-consent="client">{auth.client_name}</strong>{' '}
        <span data-mcp-consent="unverified">{t('mcpConsent.unverified')}</span>
      </p>
      <p>{t('mcpConsent.unverifiedNote')}</p>
      <dl>
        <dt>{t('mcpConsent.redirect')}</dt>
        <dd><code dir="ltr" data-mcp-consent="redirect-host">{redirectHost(auth.redirect_uri)}</code></dd>
        {auth.resource ? (
          <>
            <dt>{t('mcpConsent.resource')}</dt>
            <dd><code dir="ltr" data-mcp-consent="resource">{auth.resource}</code></dd>
          </>
        ) : null}
        <dt>{t('mcpConsent.requestExpires')}</dt>
        <dd data-mcp-consent="request-expires">{when(auth.expires_at)}</dd>
      </dl>
      <fieldset data-mcp-consent="scopes">
        <legend>{t('mcpConsent.scopes')}</legend>
        {normal.map(scopeBox)}
      </fieldset>
      {highRisk.length > 0 ? (
        <fieldset data-mcp-consent="high-risk">
          <legend>{t('developer.tokens.highRisk')}</legend>
          <p>{t('developer.tokens.highRiskNote')}</p>
          {highRisk.map(scopeBox)}
        </fieldset>
      ) : null}
      {orgs.length > 1 ? (
        <div className="field">
          <label htmlFor="mcp-consent-organization">{t('mcpConsent.organization')}</label>
          <select id="mcp-consent-organization" className="input" aria-describedby="mcp-consent-organization-note" data-mcp-consent="organization" value={orgId} disabled={busy}
            onChange={(e) => {
              const id = e.target.value;
              setOrgId(id);
              setChosen(onlyOne(lists.get(id) ?? []));
              setProblem(null);
              setInvalid(null);
            }}>
            {orgs.map(({ org }) => (
              <option key={org.organization_id} value={org.organization_id} dir="auto">{org.name}</option>
            ))}
          </select>
          <p id="mcp-consent-organization-note" className="field-hint">{t('mcpConsent.organizationNote')}</p>
        </div>
      ) : null}
      <fieldset data-mcp-consent="accounts">
        <legend>{t('mcpConsent.mailboxes')}</legend>
        {accounts.length === 0 ? <p>{t('developer.noMailboxes')}</p> : null}
        {accounts.map((a) => (
          <label key={a.account_id} className="check-row">
            <input type="checkbox" className="checkbox" name="consent-account" value={a.account_id} checked={chosen.includes(a.account_id)}
              onChange={(e) => toggle(setChosen, a.account_id, e.currentTarget.checked)} />
            <span dir="auto">{labels.get(a.account_id)}</span>
          </label>
        ))}
      </fieldset>
      <div className="field">
      <label htmlFor="mcp-consent-expiry">{t('mcpConsent.expiry')}</label>
      <select id="mcp-consent-expiry" className="input" aria-describedby="mcp-consent-expiry-note" value={expiry === null ? 'never' : String(expiry)}
        onChange={(e) => setExpiry(e.target.value === 'never' ? null : (Number(e.target.value) as GrantExpiry))}>
        {GRANT_EXPIRY_DAYS.map((d) => (
          <option key={String(d)} value={d === null ? 'never' : String(d)}>
            {d === null ? t('developer.tokens.expiryNever') : t('developer.tokens.expiryDays', { days: d })}
          </option>
        ))}
      </select>
      <p id="mcp-consent-expiry-note" className="field-hint">{t('mcpConsent.revokeNote')}</p>
      </div>
      {invalid ? <div data-mcp-consent="invalid"><FieldError id="mcp-consent-invalid">{t(invalid)}</FieldError></div> : null}
      {problem ? <div data-mcp-consent="problem" data-problem={problem}><Notice tone="danger">{t(PROBLEM[problem])}</Notice></div> : null}
      <div className="page-actions">
      <button type="submit" className="btn btn-primary" data-action="consent-approve" disabled={busy}>{t('mcpConsent.approve')}</button>
      <button type="button" className="btn btn-secondary" data-action="consent-deny" disabled={busy} onClick={() => decided(source.deny(), false)}>
        {t('mcpConsent.deny')}
      </button>
      </div>
    </form>
  );
}

/** Above the sign-in while a consent request waits for a signed-in member. */
export function McpConsentSignIn() {
  const t = useT();
  return <div className="page-text" data-mcp-consent="sign-in"><Notice icon={keyRound}>{t('mcpConsent.signInFirst')}</Notice></div>;
}
