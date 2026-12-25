// SPDX-License-Identifier: AGPL-3.0-only
// Developer settings (P14.06, UX-15; docs/product/ux.md), reached from Settings (UX-12 slice, ADR-0020):
//   - agent tokens: every grant of the member with its audience (REST or MCP), scopes, mailboxes, expiry and state;
//     a new token takes a name, one audience, explicit scopes (nothing preselected; high-risk scopes in their own
//     group with the note that each such action still waits for approval, I-08), 1-50 mailboxes and an optional
//     expiry; the token is shown once and never again; Revoke is confirmed first and takes effect at once;
//   - MCP connection instructions: this server's `/mcp` and `/mcp/read-only` endpoints and how to use an MCP token;
//   - webhooks: endpoints with their events, state and signing-secret rotation; a new endpoint must answer the
//     validation challenge; its secret (and a rotated one) is shown once, the previous secret keeps signing for 24 h;
//     Delete is confirmed first; the delivery log lists event, state, attempts, HTTP status and error code — never a
//     payload — and a finished delivery can be replayed.
// Logic: developerSettings.ts.
import { type FormEvent, useEffect, useState } from 'react';
import { useLocale, useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import type { AgentAudience, AgentGrant, Webhook, WebhookDelivery } from '../../generated/api';
import { type ServerIdentity, offers } from '../../session/handshake';
import {
  AGENT_SCOPES, type DeveloperProblem, type DeveloperSource, GRANT_EXPIRY_DAYS, type GrantExpiry, HIGH_RISK_SCOPES,
  WEBHOOK_EVENTS, canReplay, developerProblem, expiryFrom, grantInvalid, grantState, mcpEndpoints, webhookInvalid,
} from './developerSettings';

export interface DeveloperSettingsProps {
  source: DeveloperSource;
  /** The server this device uses: the MCP endpoint addresses, and whether it offers AI (without it no AI scope, P21.11). */
  server: Pick<ServerIdentity, 'endpoint' | 'features'>;
  /** The member's mailboxes a grant or endpoint can be limited to. */
  accounts: readonly { readonly id: string; readonly label: string }[];
  now?: () => Date;
}

type Loadable<T> = { readonly step: 'loading' } | { readonly step: 'failed' } | { readonly step: 'ready'; readonly value: T };

const PROBLEM: Record<DeveloperProblem, MessageKey> = {
  invalid: 'developer.problem.invalid',
  gone: 'developer.problem.gone',
  conflict: 'developer.problem.conflict',
  forbidden: 'developer.problem.forbidden',
  unavailable: 'developer.problem.unavailable',
  failed: 'developer.problem.failed',
};

function useWhen() {
  const locale = useLocale();
  return (iso: string) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));
}

function Problem({ problem }: { problem: DeveloperProblem | null }) {
  const t = useT();
  return problem ? <p role="alert" data-developer="problem">{t(PROBLEM[problem])}</p> : null;
}

/** A token or secret shown once: selectable text, the once-only note and Done. */
function ShownOnce({ kind, value, note, onDone }: { kind: string; value: string; note: string; onDone(): void }) {
  const t = useT();
  return (
    <div role="status" data-developer={kind}>
      <p>{note}</p>
      <input type="text" readOnly value={value} aria-label={note} spellCheck={false} dir="ltr"
        onFocus={(e) => e.currentTarget.select()} />
      <button type="button" data-action={`${kind}-done`} onClick={onDone}>{t('developer.done')}</button>
    </div>
  );
}

export function DeveloperSettings({ source, server, accounts, now = () => new Date() }: DeveloperSettingsProps) {
  const t = useT();
  return (
    <div className="developer-settings" data-developer="root">
      <p>{t('developer.intro')}</p>
      <h3 id="developer-tokens-title">{t('developer.tokens.title')}</h3>
      <GrantsPanel source={source} ai={offers(server, 'ai')} accounts={accounts} now={now} />
      <h3 id="developer-mcp-title">{t('developer.mcp.title')}</h3>
      <McpHelp server={server} />
      <h3 id="developer-webhooks-title">{t('developer.webhooks.title')}</h3>
      <WebhooksPanel source={source} accounts={accounts} />
    </div>
  );
}

function McpHelp({ server }: { server: Pick<ServerIdentity, 'endpoint'> }) {
  const t = useT();
  const mcp = mcpEndpoints(server);
  return (
    <div data-developer="mcp">
      <p>{t('developer.mcp.intro')}</p>
      <dl>
        <dt>{t('developer.mcp.full')}</dt>
        <dd><code dir="ltr" data-mcp="full">{mcp.full}</code></dd>
        <dt>{t('developer.mcp.readOnly')}</dt>
        <dd><code dir="ltr" data-mcp="read-only">{mcp.readOnly}</code></dd>
      </dl>
      <ol>
        <li>{t('developer.mcp.step1')}</li>
        <li>{t('developer.mcp.step2')}</li>
        <li>{t('developer.mcp.step3')}</li>
      </ol>
      <p>{t('developer.mcp.note')}</p>
    </div>
  );
}

function GrantsPanel({ source, ai, accounts, now }: {
  ai: boolean;
  source: DeveloperSource;
  accounts: DeveloperSettingsProps['accounts'];
  now: () => Date;
}) {
  const t = useT();
  const when = useWhen();
  const [list, setList] = useState<Loadable<AgentGrant[]>>({ step: 'loading' });
  const [round, setRound] = useState(0);
  const [token, setToken] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [audience, setAudience] = useState<AgentAudience>('mcp');
  const [scopes, setScopes] = useState<readonly string[]>([]);
  const [chosen, setChosen] = useState<readonly string[]>([]);
  const [expiry, setExpiry] = useState<GrantExpiry>(30);
  const [invalid, setInvalid] = useState<MessageKey | null>(null);
  const [problem, setProblem] = useState<DeveloperProblem | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [rowProblem, setRowProblem] = useState<{ id: string; problem: DeveloperProblem } | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    source.listGrants(ctl.signal).then(
      (l) => !ctl.signal.aborted && setList({ step: 'ready', value: l }),
      () => !ctl.signal.aborted && setList({ step: 'failed' }),
    );
    return () => ctl.abort();
  }, [source, round]);

  const toggle = (set: (f: (l: readonly string[]) => readonly string[]) => void, v: string, on: boolean) =>
    set((l) => (on ? [...l.filter((x) => x !== v), v] : l.filter((x) => x !== v)));
  const label = (id: string) => accounts.find((a) => a.id === id)?.label ?? id;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const input = { name, audience, scopes, accountIds: chosen, ...(expiry === null ? {} : { expiresAt: expiryFrom(now(), expiry) as string }) };
    const bad = grantInvalid(input);
    setInvalid(bad ? (`developer.tokens.invalid.${bad}` as MessageKey) : null);
    if (bad) return;
    setBusy(true);
    setProblem(null);
    source.issueGrant(input).then((issued) => {
      setToken(issued.token);
      setName('');
      setScopes([]);
      setChosen([]);
      setList((l) => (l.step === 'ready' ? { step: 'ready', value: [issued.grant, ...l.value] } : l));
    }, (err: unknown) => setProblem(developerProblem(err))).finally(() => setBusy(false));
  };

  const revoke = (id: string) => {
    setBusy(true);
    setRowProblem(null);
    source.revokeGrant(id).then((g) => {
      setConfirm(null);
      setList((l) => (l.step === 'ready' ? { step: 'ready', value: l.value.map((x) => (x.grant_id === g.grant_id ? g : x)) } : l));
    }, (err: unknown) => {
      setConfirm(null);
      setRowProblem({ id, problem: developerProblem(err) });
    }).finally(() => setBusy(false));
  };

  const scopeBox = (s: string) => (
    <label key={s} data-scope={s}>
      <input type="checkbox" name="grant-scope" value={s} checked={scopes.includes(s)}
        onChange={(e) => toggle(setScopes, s, e.currentTarget.checked)} />
      <code dir="ltr">{s}</code>{' '}<span>{t(`developer.scope.${s}` as MessageKey)}</span>
    </label>
  );

  return (
    <div data-developer="tokens" aria-labelledby="developer-tokens-title">
      <p>{t('developer.tokens.intro')}</p>
      {token !== null ? (
        <ShownOnce kind="token" value={token} note={t('developer.tokens.shownOnce')} onDone={() => setToken(null)} />
      ) : null}
      {list.step === 'failed' ? (
        <p role="alert">
          {t('developer.loadFailed')}{' '}
          <button type="button" onClick={() => { setList({ step: 'loading' }); setRound((r) => r + 1); }}>{t('developer.retry')}</button>
        </p>
      ) : null}
      {list.step === 'loading' ? <p>{t('developer.loading')}</p> : null}
      {list.step === 'ready' && list.value.length === 0 ? <p data-developer="no-tokens">{t('developer.tokens.none')}</p> : null}
      {list.step === 'ready' && list.value.length > 0 ? (
        <ul aria-label={t('developer.tokens.title')}>
          {list.value.map((g) => {
            const state = grantState(g, now().getTime());
            return (
              <li key={g.grant_id} data-grant-id={g.grant_id} data-state={state}>
                <strong dir="auto">{g.principal_id}</strong>{' '}
                <span>{t(`developer.audience.${g.audience}`)}</span>{' '}
                <span data-grant="state">{t(`developer.tokens.state.${state}`)}</span>
                <p>{t('developer.tokens.scopes', { scopes: g.scopes.join(', ') })}</p>
                <p>{t('developer.tokens.mailboxes', { mailboxes: g.account_ids.map(label).join(', ') })}</p>
                <p>{g.expires_at ? t('developer.tokens.expires', { time: when(g.expires_at) }) : t('developer.tokens.noExpiry')}</p>
                {state === 'live' && confirm !== g.grant_id ? (
                  <button type="button" data-action="grant-revoke" onClick={() => setConfirm(g.grant_id)}>{t('developer.tokens.revoke')}</button>
                ) : null}
                {confirm === g.grant_id ? (
                  <div role="alertdialog" aria-label={t('developer.tokens.revokeTitle', { name: g.principal_id })}>
                    <p>{t('developer.tokens.revokeConfirm')}</p>
                    <button type="button" data-action="grant-revoke-confirm" disabled={busy} onClick={() => revoke(g.grant_id)}>
                      {t('developer.tokens.revokeYes')}
                    </button>
                    <button type="button" data-action="grant-revoke-cancel" disabled={busy} onClick={() => setConfirm(null)}>
                      {t('developer.cancel')}
                    </button>
                  </div>
                ) : null}
                {rowProblem?.id === g.grant_id ? <Problem problem={rowProblem.problem} /> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      <form className="developer-grant" data-developer="grant-form" onSubmit={submit} aria-label={t('developer.tokens.create')}>
        <h4>{t('developer.tokens.create')}</h4>
        <label htmlFor="developer-grant-name">{t('developer.tokens.name')}</label>
        <input id="developer-grant-name" type="text" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
        <fieldset>
          <legend>{t('developer.tokens.audience')}</legend>
          {(['mcp', 'rest'] as const).map((a) => (
            <label key={a}>
              <input type="radio" name="grant-audience" value={a} checked={audience === a} onChange={() => setAudience(a)} />
              {t(`developer.audience.${a}`)}
            </label>
          ))}
          <p>{t('developer.tokens.audienceNote')}</p>
        </fieldset>
        <fieldset data-developer="scopes">
          <legend>{t('developer.tokens.scopesLegend')}</legend>
          {AGENT_SCOPES.filter((s) => ai || !s.startsWith('ai:')).map(scopeBox)}
        </fieldset>
        <fieldset data-developer="high-risk">
          <legend>{t('developer.tokens.highRisk')}</legend>
          <p>{t('developer.tokens.highRiskNote')}</p>
          {HIGH_RISK_SCOPES.map(scopeBox)}
        </fieldset>
        <fieldset data-developer="grant-accounts">
          <legend>{t('developer.tokens.mailboxesLegend')}</legend>
          {accounts.length === 0 ? <p>{t('developer.noMailboxes')}</p> : null}
          {accounts.map((a) => (
            <label key={a.id}>
              <input type="checkbox" name="grant-account" value={a.id} checked={chosen.includes(a.id)}
                onChange={(e) => toggle(setChosen, a.id, e.currentTarget.checked)} />
              <span dir="auto">{a.label}</span>
            </label>
          ))}
        </fieldset>
        <label htmlFor="developer-grant-expiry">{t('developer.tokens.expiry')}</label>
        <select id="developer-grant-expiry" value={expiry === null ? 'never' : String(expiry)}
          onChange={(e) => setExpiry(e.target.value === 'never' ? null : (Number(e.target.value) as GrantExpiry))}>
          {GRANT_EXPIRY_DAYS.map((d) => (
            <option key={String(d)} value={d === null ? 'never' : String(d)}>
              {d === null ? t('developer.tokens.expiryNever') : t('developer.tokens.expiryDays', { days: d })}
            </option>
          ))}
        </select>
        {invalid ? <p role="alert" data-developer="invalid">{t(invalid)}</p> : null}
        <Problem problem={problem} />
        <button type="submit" data-action="grant-create" disabled={busy}>{t('developer.tokens.createButton')}</button>
      </form>
    </div>
  );
}

function WebhooksPanel({ source, accounts }: { source: DeveloperSource; accounts: DeveloperSettingsProps['accounts'] }) {
  const t = useT();
  const when = useWhen();
  const [list, setList] = useState<Loadable<Webhook[]>>({ step: 'loading' });
  const [round, setRound] = useState(0);
  const [secret, setSecret] = useState<{ value: string; rotated: boolean; previousUntil?: string } | null>(null);
  const [url, setUrl] = useState('');
  const [events, setEvents] = useState<readonly string[]>([]);
  const [chosen, setChosen] = useState<readonly string[]>([]);
  const [invalid, setInvalid] = useState<MessageKey | null>(null);
  const [problem, setProblem] = useState<DeveloperProblem | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<{ id: string; action: 'rotate' | 'delete' } | null>(null);
  const [rowProblem, setRowProblem] = useState<{ id: string; problem: DeveloperProblem } | null>(null);
  const [log, setLog] = useState<string | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    source.listWebhooks(ctl.signal).then(
      (l) => !ctl.signal.aborted && setList({ step: 'ready', value: l }),
      () => !ctl.signal.aborted && setList({ step: 'failed' }),
    );
    return () => ctl.abort();
  }, [source, round]);

  const toggle = (set: (f: (l: readonly string[]) => readonly string[]) => void, v: string, on: boolean) =>
    set((l) => (on ? [...l.filter((x) => x !== v), v] : l.filter((x) => x !== v)));
  const label = (id: string) => accounts.find((a) => a.id === id)?.label ?? id;
  const replace = (w: Webhook) =>
    setList((l) => (l.step === 'ready' ? { step: 'ready', value: l.value.map((x) => (x.webhook_id === w.webhook_id ? w : x)) } : l));

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const input = { url, eventTypes: events, accountIds: chosen };
    const bad = webhookInvalid(input);
    setInvalid(bad ? (`developer.webhooks.invalid.${bad}` as MessageKey) : null);
    if (bad) return;
    setBusy(true);
    setProblem(null);
    source.createWebhook(input).then((r) => {
      setSecret({ value: r.secret, rotated: false });
      setUrl('');
      setEvents([]);
      setChosen([]);
      setList((l) => (l.step === 'ready' ? { step: 'ready', value: [r.webhook, ...l.value] } : l));
    }, (err: unknown) => setProblem(developerProblem(err))).finally(() => setBusy(false));
  };

  const runAction = (id: string, action: 'rotate' | 'delete') => {
    setBusy(true);
    setRowProblem(null);
    const done = action === 'rotate'
      ? source.rotateSecret(id).then((r) => {
        replace(r.webhook);
        setSecret({ value: r.secret, rotated: true, ...(r.webhook.previous_secret_expires_at ? { previousUntil: r.webhook.previous_secret_expires_at } : {}) });
      })
      : source.deleteWebhook(id).then(() => {
        if (log === id) setLog(null);
        setList((l) => (l.step === 'ready' ? { step: 'ready', value: l.value.filter((x) => x.webhook_id !== id) } : l));
      });
    done.then(() => setConfirm(null), (err: unknown) => {
      setConfirm(null);
      setRowProblem({ id, problem: developerProblem(err) });
    }).finally(() => setBusy(false));
  };

  return (
    <div data-developer="webhooks" aria-labelledby="developer-webhooks-title">
      <p>{t('developer.webhooks.intro')}</p>
      {secret !== null ? (
        <>
          <ShownOnce kind="secret" value={secret.value} note={t('developer.webhooks.secretShownOnce')} onDone={() => setSecret(null)} />
          {secret.rotated ? (
            <p data-developer="rotation-note">
              {secret.previousUntil
                ? t('developer.webhooks.previousUntil', { time: when(secret.previousUntil) })
                : t('developer.webhooks.rotatedNote')}
            </p>
          ) : null}
        </>
      ) : null}
      {list.step === 'failed' ? (
        <p role="alert">
          {t('developer.loadFailed')}{' '}
          <button type="button" onClick={() => { setList({ step: 'loading' }); setRound((r) => r + 1); }}>{t('developer.retry')}</button>
        </p>
      ) : null}
      {list.step === 'loading' ? <p>{t('developer.loading')}</p> : null}
      {list.step === 'ready' && list.value.length === 0 ? <p data-developer="no-webhooks">{t('developer.webhooks.none')}</p> : null}
      {list.step === 'ready' && list.value.length > 0 ? (
        <ul aria-label={t('developer.webhooks.title')}>
          {list.value.map((w) => (
            <li key={w.webhook_id} data-webhook-id={w.webhook_id} data-enabled={w.enabled ? 'true' : 'false'}>
              <code dir="ltr">{w.url}</code>{' '}
              <span>{w.enabled ? t('developer.webhooks.enabled') : t('developer.webhooks.disabled')}</span>
              <p>{t('developer.webhooks.events', { events: w.event_types.join(', ') })}</p>
              <p>{w.account_ids ? t('developer.webhooks.mailboxes', { mailboxes: w.account_ids.map(label).join(', ') }) : t('developer.webhooks.allMailboxes')}</p>
              {w.agent_grant_id ? <p>{t('developer.webhooks.byAgent')}</p> : null}
              {w.secret_rotated_at ? <p>{t('developer.webhooks.rotatedAt', { time: when(w.secret_rotated_at) })}</p> : null}
              {confirm?.id !== w.webhook_id ? (
                <>
                  <button type="button" data-action="webhook-rotate" onClick={() => setConfirm({ id: w.webhook_id, action: 'rotate' })}>
                    {t('developer.webhooks.rotate')}
                  </button>
                  <button type="button" data-action="webhook-delete" onClick={() => setConfirm({ id: w.webhook_id, action: 'delete' })}>
                    {t('developer.webhooks.delete')}
                  </button>
                  <button type="button" data-action="webhook-log" aria-expanded={log === w.webhook_id}
                    onClick={() => setLog((l) => (l === w.webhook_id ? null : w.webhook_id))}>
                    {t('developer.webhooks.log')}
                  </button>
                </>
              ) : (
                <div role="alertdialog" aria-label={t(confirm.action === 'rotate' ? 'developer.webhooks.rotate' : 'developer.webhooks.delete')}>
                  <p>{t(confirm.action === 'rotate' ? 'developer.webhooks.rotateConfirm' : 'developer.webhooks.deleteConfirm')}</p>
                  <button type="button" data-action={`webhook-${confirm.action}-confirm`} disabled={busy} onClick={() => runAction(w.webhook_id, confirm.action)}>
                    {t(confirm.action === 'rotate' ? 'developer.webhooks.rotateYes' : 'developer.webhooks.deleteYes')}
                  </button>
                  <button type="button" data-action="webhook-cancel" disabled={busy} onClick={() => setConfirm(null)}>{t('developer.cancel')}</button>
                </div>
              )}
              {rowProblem?.id === w.webhook_id ? <Problem problem={rowProblem.problem} /> : null}
              {log === w.webhook_id ? <DeliveryLog source={source} webhookId={w.webhook_id} /> : null}
            </li>
          ))}
        </ul>
      ) : null}
      <form className="developer-webhook" data-developer="webhook-form" onSubmit={submit} aria-label={t('developer.webhooks.create')}>
        <h4>{t('developer.webhooks.create')}</h4>
        <label htmlFor="developer-webhook-url">{t('developer.webhooks.url')}</label>
        <input id="developer-webhook-url" type="url" inputMode="url" spellCheck={false} dir="ltr" value={url}
          aria-describedby="developer-webhook-url-hint" onChange={(e) => setUrl(e.target.value)} />
        <p id="developer-webhook-url-hint">{t('developer.webhooks.urlHint')}</p>
        <fieldset data-developer="events">
          <legend>{t('developer.webhooks.eventsLegend')}</legend>
          {WEBHOOK_EVENTS.map((ev) => (
            <label key={ev}>
              <input type="checkbox" name="webhook-event" value={ev} checked={events.includes(ev)}
                onChange={(e) => toggle(setEvents, ev, e.currentTarget.checked)} />
              <code dir="ltr">{ev}</code>
            </label>
          ))}
        </fieldset>
        <fieldset data-developer="webhook-accounts">
          <legend>{t('developer.webhooks.mailboxesLegend')}</legend>
          {accounts.map((a) => (
            <label key={a.id}>
              <input type="checkbox" name="webhook-account" value={a.id} checked={chosen.includes(a.id)}
                onChange={(e) => toggle(setChosen, a.id, e.currentTarget.checked)} />
              <span dir="auto">{a.label}</span>
            </label>
          ))}
        </fieldset>
        {invalid ? <p role="alert" data-developer="invalid">{t(invalid)}</p> : null}
        <Problem problem={problem} />
        <button type="submit" data-action="webhook-create" disabled={busy}>
          {busy ? t('developer.webhooks.verifying') : t('developer.webhooks.createButton')}
        </button>
      </form>
    </div>
  );
}

function DeliveryLog({ source, webhookId }: { source: DeveloperSource; webhookId: string }) {
  const t = useT();
  const when = useWhen();
  const [list, setList] = useState<Loadable<WebhookDelivery[]>>({ step: 'loading' });
  const [round, setRound] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<DeveloperProblem | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    source.deliveries(webhookId, ctl.signal).then(
      (l) => !ctl.signal.aborted && setList({ step: 'ready', value: l }),
      () => !ctl.signal.aborted && setList({ step: 'failed' }),
    );
    return () => ctl.abort();
  }, [source, webhookId, round]);

  const replay = (d: WebhookDelivery) => {
    setBusy(d.delivery_id);
    setProblem(null);
    source.replay(webhookId, d.delivery_id).then((n) => {
      setList((l) => (l.step === 'ready' ? { step: 'ready', value: l.value.map((x) => (x.delivery_id === n.delivery_id ? n : x)) } : l));
    }, (err: unknown) => setProblem(developerProblem(err))).finally(() => setBusy(null));
  };

  return (
    <div role="region" data-developer="deliveries" aria-label={t('developer.webhooks.log')}>
      <p>{t('developer.deliveries.note')}</p>
      <button type="button" data-action="deliveries-refresh" onClick={() => setRound((r) => r + 1)}>{t('developer.refresh')}</button>
      {list.step === 'failed' ? <p role="alert">{t('developer.loadFailed')}</p> : null}
      {list.step === 'loading' ? <p>{t('developer.loading')}</p> : null}
      {list.step === 'ready' && list.value.length === 0 ? <p data-developer="no-deliveries">{t('developer.deliveries.none')}</p> : null}
      {list.step === 'ready' && list.value.length > 0 ? (
        <table>
          <thead>
            <tr>
              <th scope="col">{t('developer.deliveries.event')}</th>
              <th scope="col">{t('developer.deliveries.status')}</th>
              <th scope="col">{t('developer.deliveries.attempts')}</th>
              <th scope="col">{t('developer.deliveries.http')}</th>
              <th scope="col">{t('developer.deliveries.error')}</th>
              <th scope="col">{t('developer.deliveries.when')}</th>
              <th scope="col">{t('developer.deliveries.action')}</th>
            </tr>
          </thead>
          <tbody>
            {list.value.map((d) => (
              <tr key={d.delivery_id} data-delivery-id={d.delivery_id} data-status={d.status}>
                <td><code dir="ltr">{d.event_type}</code></td>
                <td>{t(`developer.deliveries.state.${d.status}`)}</td>
                <td>{d.attempt}</td>
                <td>{d.last_status_code ?? t('developer.none')}</td>
                <td>{d.error_code ? <code dir="ltr">{d.error_code}</code> : t('developer.none')}</td>
                <td>
                  {d.next_attempt_at && (d.status === 'pending' || d.status === 'failed')
                    ? t('developer.deliveries.next', { time: when(d.next_attempt_at) })
                    : when(d.delivered_at ?? d.updated_at)}
                </td>
                <td>
                  {canReplay(d.status) ? (
                    <button type="button" data-action="delivery-replay" disabled={busy !== null} onClick={() => replay(d)}>
                      {t('developer.deliveries.replay')}
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <Problem problem={problem} />
    </div>
  );
}
