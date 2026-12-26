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
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { Dialog } from '../../design/controls/Dialog';
import { Field } from '../../design/controls/Field';
import { IconButton } from '../../design/controls/IconButton';
import { Badge, Notice } from '../../design/controls/Notice';
import { Icon } from '../../design/Icon';
import { check, copy } from '../../design/icons/entry';
import { plus } from '../../design/icons/mail';
import { useLocale, useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import type { AgentAudience, AgentGrant, Webhook, WebhookDelivery } from '../../generated/api';
import { type ServerIdentity, offers } from '../../session/handshake';
import { type Loadable, Row } from '../settings/parts';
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
  /** Puts a text on the clipboard; omitted or false = the text is selected for the member to copy. */
  copyText?(text: string): Promise<boolean>;
}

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
  return problem ? <p role="alert" className="settings-problem" data-developer="problem">{t(PROBLEM[problem])}</p> : null;
}

type CopyText = DeveloperSettingsProps['copyText'];

/** Copies `value`; where the surface cannot, `select` marks it for the member. */
function useCopy(copyText: CopyText, value: string, select: () => void): readonly [boolean, () => void] {
  const [copied, setCopied] = useState(false);
  const take = () => {
    void (copyText?.(value) ?? Promise.resolve(false)).catch(() => false).then((done) => {
      setCopied(done);
      if (!done) select();
    });
  };
  return [copied, take];
}

/** A token or secret shown once, in the dialog that made it: only Done closes it, so that a stray key does not lose it. */
function ShownOnce({ kind, title, value, note, after, copyText, onDone }: {
  kind: string; title: string; value: string; note: string; after?: string | null; copyText: CopyText; onDone(): void;
}) {
  const t = useT();
  const field = useRef<HTMLInputElement>(null);
  const [copied, copyIt] = useCopy(copyText, value, () => field.current?.select());
  return (
    <Dialog title={title} wide onClose={() => undefined} actions={<button type="button" className="btn btn-primary" data-action={`${kind}-done`} onClick={onDone}>{t('developer.done')}</button>}>
      <div className="settings-form" data-developer={kind}>
        <p>{note}</p>
        <div className="input-with-button">
          <input ref={field} className="input" type="text" readOnly value={value} aria-label={note} spellCheck={false} dir="ltr" onFocus={(e) => e.currentTarget.select()} />
          <button type="button" className="btn btn-secondary" data-action={`${kind}-copy`} onClick={copyIt}><Icon of={copied ? check : copy} />{t('developer.copy')}</button>
        </div>
        <p role="status" className="field-hint">{copied ? t('onboarding.copied') : ''}</p>
        {after ? <p data-developer="rotation-note">{after}</p> : null}
      </div>
    </Dialog>
  );
}

/** A question about one entry, with what happens and the button that does it. */
function Confirm({ title, text, yes, action, cancel, busy, onYes, onNo }: {
  title: string; text: string; yes: string; action: string; cancel: string; busy: boolean; onYes(): void; onNo(): void;
}) {
  const t = useT();
  return (
    <Dialog role="alertdialog" title={title} busy={busy} onClose={onNo} actions={
      <>
        <button type="button" className="btn btn-secondary" data-autofocus="" data-action={cancel} disabled={busy} onClick={onNo}>{t('developer.cancel')}</button>
        <button type="button" className="btn btn-danger" data-action={action} disabled={busy} onClick={onYes}>{yes}</button>
      </>
    }><p>{text}</p></Dialog>
  );
}

function CheckRow({ name, value, checked, onChange, children }: { name: string; value: string; checked: boolean; onChange(on: boolean): void; children: ReactNode }) {
  return (
    <label className="check-row" {...(name === 'grant-scope' ? { 'data-scope': value } : {})}>
      <input type="checkbox" className="checkbox" name={name} value={value} checked={checked} onChange={(e) => onChange(e.currentTarget.checked)} />
      <span>{children}</span>
    </label>
  );
}

export function DeveloperSettings({ source, server, accounts, now = () => new Date(), copyText }: DeveloperSettingsProps) {
  const t = useT();
  return (
    <div className="developer-settings settings-page-body" data-developer="root">
      <p className="settings-text">{t('developer.intro')}</p>
      <h3 id="developer-tokens-title">{t('developer.tokens.title')}</h3>
      <GrantsPanel source={source} ai={offers(server, 'ai')} accounts={accounts} now={now} copyText={copyText} />
      <h3 id="developer-mcp-title">{t('developer.mcp.title')}</h3>
      <McpHelp server={server} copyText={copyText} />
      <h3 id="developer-webhooks-title">{t('developer.webhooks.title')}</h3>
      <WebhooksPanel source={source} accounts={accounts} copyText={copyText} />
    </div>
  );
}

function Endpoint({ kind, title, address, copyText }: { kind: string; title: string; address: string; copyText: CopyText }) {
  const t = useT();
  const text = useRef<HTMLElement>(null);
  const [copied, copyIt] = useCopy(copyText, address, () => {
    if (text.current) globalThis.getSelection()?.selectAllChildren(text.current);
  });
  return (
    <Row title={title} hint={<code ref={text} className="code" dir="ltr" data-mcp={kind}>{address}</code>}>
      <span role="status" className="field-hint">{copied ? t('onboarding.copied') : ''}</span>
      <IconButton icon={copied ? check : copy} tooltip="end" data-action={`mcp-copy-${kind}`} label={t('developer.mcp.copy', { name: title })} onClick={copyIt} />
    </Row>
  );
}

function McpHelp({ server, copyText }: { server: Pick<ServerIdentity, 'endpoint'>; copyText: CopyText }) {
  const t = useT();
  const mcp = mcpEndpoints(server);
  return (
    <div className="settings-page-body" data-developer="mcp">
      <p className="settings-text">{t('developer.mcp.intro')}</p>
      <div className="settings-rows">
        <Endpoint kind="full" title={t('developer.mcp.full')} address={mcp.full} copyText={copyText} />
        <Endpoint kind="read-only" title={t('developer.mcp.readOnly')} address={mcp.readOnly} copyText={copyText} />
      </div>
      <ol className="settings-steps">
        <li>{t('developer.mcp.step1')}</li>
        <li>{t('developer.mcp.step2')}</li>
        <li>{t('developer.mcp.step3')}</li>
      </ol>
      <p className="settings-text">{t('developer.mcp.note')}</p>
    </div>
  );
}

function GrantsPanel({ source, ai, accounts, now, copyText }: {
  copyText: CopyText;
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
  const [creating, setCreating] = useState(false);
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
      setCreating(false);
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

  const open = () => {
    setName('');
    setScopes([]);
    setChosen([]);
    setInvalid(null);
    setProblem(null);
    setCreating(true);
  };
  const scopeBox = (s: string) => (
    <CheckRow key={s} name="grant-scope" value={s} checked={scopes.includes(s)} onChange={(on) => toggle(setScopes, s, on)}>
      <span>{t(`developer.scope.${s}` as MessageKey)}</span><code dir="ltr" className="field-hint">{s}</code>
    </CheckRow>
  );

  return (
    <div className="settings-page-body" role="group" data-developer="tokens" aria-labelledby="developer-tokens-title">
      <p className="settings-text">{t('developer.tokens.intro')}</p>
      <LoadState list={list} onRetry={() => { setList({ step: 'loading' }); setRound((r) => r + 1); }} />
      {list.step === 'ready' && list.value.length === 0 ? <p data-developer="no-tokens">{t('developer.tokens.none')}</p> : null}
      {list.step === 'ready' && list.value.length > 0 ? (
        <ul className="settings-rows" aria-label={t('developer.tokens.title')}>
          {list.value.map((g) => {
            const state = grantState(g, now().getTime());
            return (
              <li key={g.grant_id} data-grant-id={g.grant_id} data-state={state}>
                <Row title={<strong dir="auto">{g.principal_id}</strong>} hint={
                  <>
                    <p>{[t(`developer.audience.${g.audience}`), g.expires_at ? t('developer.tokens.expires', { time: when(g.expires_at) }) : t('developer.tokens.noExpiry')].join(' · ')}</p>
                    <p>{t('developer.tokens.mailboxes', { mailboxes: g.account_ids.map(label).join(', ') })}</p>
                    <p>{t('developer.tokens.scopes', { scopes: g.scopes.join(', ') })}</p>
                  </>
                } after={rowProblem?.id === g.grant_id ? <Problem problem={rowProblem.problem} /> : null}>
                  <span data-grant="state"><Badge tone={state === 'live' ? 'success' : 'neutral'}>{t(`developer.tokens.state.${state}`)}</Badge></span>
                  {state === 'live' ? (
                    <button type="button" className="btn btn-secondary" data-action="grant-revoke" onClick={() => setConfirm(g.grant_id)}>{t('developer.tokens.revoke')}</button>
                  ) : null}
                </Row>
                {confirm === g.grant_id ? (
                  <Confirm title={t('developer.tokens.revokeTitle', { name: g.principal_id })} text={t('developer.tokens.revokeConfirm')} yes={t('developer.tokens.revokeYes')}
                    action="grant-revoke-confirm" cancel="grant-revoke-cancel" busy={busy} onYes={() => revoke(g.grant_id)} onNo={() => setConfirm(null)} />
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      <div><button type="button" className="btn btn-secondary" data-action="grant-new" onClick={open}><Icon of={plus} />{t('developer.tokens.create')}</button></div>
      {creating ? (
        <Dialog title={t('developer.tokens.create')} wide described={false} busy={busy} onClose={() => setCreating(false)} actions={
          <>
            <button type="button" className="btn btn-secondary" data-action="grant-close" disabled={busy} onClick={() => setCreating(false)}>{t('developer.cancel')}</button>
            <button type="submit" form="developer-grant" className="btn btn-primary" data-action="grant-create" disabled={busy}>{t('developer.tokens.createButton')}</button>
          </>
        }>
          <form id="developer-grant" className="settings-form" data-developer="grant-form" onSubmit={submit} aria-label={t('developer.tokens.create')}>
            <Field label={t('developer.tokens.name')} id="developer-grant-name">
              {(input) => <input {...input} className="input" type="text" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />}
            </Field>
            <Field label={t('developer.tokens.audience')} id="developer-grant-audience" hint={t('developer.tokens.audienceNote')}>
              {(input) => (
                <select {...input} className="input" value={audience} onChange={(e) => setAudience(e.target.value === 'rest' ? 'rest' : 'mcp')}>
                  {(['mcp', 'rest'] as const).map((a) => <option key={a} value={a}>{t(`developer.audience.${a}`)}</option>)}
                </select>
              )}
            </Field>
            <fieldset data-developer="scopes">
              <legend className="field-legend">{t('developer.tokens.scopesLegend')}</legend>
              {AGENT_SCOPES.filter((s) => ai || !s.startsWith('ai:')).map(scopeBox)}
            </fieldset>
            <fieldset data-developer="high-risk">
              <legend className="field-legend">{t('developer.tokens.highRisk')}</legend>
              <Notice tone="warning" role="note">{t('developer.tokens.highRiskNote')}</Notice>
              {HIGH_RISK_SCOPES.map(scopeBox)}
            </fieldset>
            <fieldset data-developer="grant-accounts">
              <legend className="field-legend">{t('developer.tokens.mailboxesLegend')}</legend>
              {accounts.length === 0 ? <p>{t('developer.noMailboxes')}</p> : null}
              {accounts.map((a) => (
                <CheckRow key={a.id} name="grant-account" value={a.id} checked={chosen.includes(a.id)} onChange={(on) => toggle(setChosen, a.id, on)}><span dir="auto">{a.label}</span></CheckRow>
              ))}
            </fieldset>
            <Field label={t('developer.tokens.expiry')} id="developer-grant-expiry">
              {(input) => (
                <select {...input} className="input" value={expiry === null ? 'never' : String(expiry)}
                  onChange={(e) => setExpiry(e.target.value === 'never' ? null : (Number(e.target.value) as GrantExpiry))}>
                  {GRANT_EXPIRY_DAYS.map((d) => (
                    <option key={String(d)} value={d === null ? 'never' : String(d)}>
                      {d === null ? t('developer.tokens.expiryNever') : t('developer.tokens.expiryDays', { days: d })}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            {invalid ? <p role="alert" className="settings-problem" data-developer="invalid">{t(invalid)}</p> : null}
            <Problem problem={problem} />
          </form>
        </Dialog>
      ) : null}
      {token !== null ? (
        <ShownOnce kind="token" title={t('developer.tokens.create')} value={token} note={t('developer.tokens.shownOnce')} copyText={copyText} onDone={() => setToken(null)} />
      ) : null}
    </div>
  );
}

function WebhooksPanel({ source, accounts, copyText }: { source: DeveloperSource; accounts: DeveloperSettingsProps['accounts']; copyText: CopyText }) {
  const t = useT();
  const when = useWhen();
  const [list, setList] = useState<Loadable<Webhook[]>>({ step: 'loading' });
  const [round, setRound] = useState(0);
  const [secret, setSecret] = useState<{ value: string; rotated: boolean; previousUntil?: string } | null>(null);
  const [creating, setCreating] = useState(false);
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
      setCreating(false);
      setUrl('');
      setEvents([]);
      setChosen([]);
      setList((l) => (l.step === 'ready' ? { step: 'ready', value: [r.webhook, ...l.value] } : l));
    }, (err: unknown) => setProblem(developerProblem(err))).finally(() => setBusy(false));
  };

  const open = () => {
    setUrl('');
    setEvents([]);
    setChosen([]);
    setInvalid(null);
    setProblem(null);
    setCreating(true);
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
    <div className="settings-page-body" role="group" data-developer="webhooks" aria-labelledby="developer-webhooks-title">
      <p className="settings-text">{t('developer.webhooks.intro')}</p>
      <LoadState list={list} onRetry={() => { setList({ step: 'loading' }); setRound((r) => r + 1); }} />
      {list.step === 'ready' && list.value.length === 0 ? <p data-developer="no-webhooks">{t('developer.webhooks.none')}</p> : null}
      {list.step === 'ready' && list.value.length > 0 ? (
        <ul className="settings-rows" aria-label={t('developer.webhooks.title')}>
          {list.value.map((w) => (
            <li key={w.webhook_id} data-webhook-id={w.webhook_id} data-enabled={w.enabled ? 'true' : 'false'}>
              <Row title={<code dir="ltr">{w.url}</code>} hint={
                <>
                  <p>{w.account_ids ? t('developer.webhooks.mailboxes', { mailboxes: w.account_ids.map(label).join(', ') }) : t('developer.webhooks.allMailboxes')}</p>
                  <p>{t('developer.webhooks.events', { events: w.event_types.join(', ') })}</p>
                  {w.agent_grant_id ? <p>{t('developer.webhooks.byAgent')}</p> : null}
                  {w.secret_rotated_at ? <p>{t('developer.webhooks.rotatedAt', { time: when(w.secret_rotated_at) })}</p> : null}
                </>
              } after={
                <>
                  <div className="settings-next">
                    <button type="button" className="btn btn-secondary" data-action="webhook-rotate" onClick={() => setConfirm({ id: w.webhook_id, action: 'rotate' })}>
                      {t('developer.webhooks.rotate')}
                    </button>
                    <button type="button" className="btn btn-secondary" data-action="webhook-log" aria-expanded={log === w.webhook_id}
                      onClick={() => setLog((l) => (l === w.webhook_id ? null : w.webhook_id))}>
                      {t('developer.webhooks.log')}
                    </button>
                    <button type="button" className="btn btn-danger" data-action="webhook-delete" onClick={() => setConfirm({ id: w.webhook_id, action: 'delete' })}>
                      {t('developer.webhooks.delete')}
                    </button>
                  </div>
                  {rowProblem?.id === w.webhook_id ? <Problem problem={rowProblem.problem} /> : null}
                  {log === w.webhook_id ? <DeliveryLog source={source} webhookId={w.webhook_id} /> : null}
                </>
              }>
                <Badge tone={w.enabled ? 'success' : 'neutral'}>{w.enabled ? t('developer.webhooks.enabled') : t('developer.webhooks.disabled')}</Badge>
              </Row>
              {confirm?.id === w.webhook_id ? (
                <Confirm title={t(confirm.action === 'rotate' ? 'developer.webhooks.rotate' : 'developer.webhooks.delete')} cancel="webhook-cancel" action={`webhook-${confirm.action}-confirm`}
                  text={t(confirm.action === 'rotate' ? 'developer.webhooks.rotateConfirm' : 'developer.webhooks.deleteConfirm')}
                  yes={t(confirm.action === 'rotate' ? 'developer.webhooks.rotateYes' : 'developer.webhooks.deleteYes')}
                  busy={busy} onYes={() => runAction(w.webhook_id, confirm.action)} onNo={() => setConfirm(null)} />
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      <div><button type="button" className="btn btn-secondary" data-action="webhook-new" onClick={open}><Icon of={plus} />{t('developer.webhooks.create')}</button></div>
      {creating ? (
        <Dialog title={t('developer.webhooks.create')} wide described={false} busy={busy} onClose={() => setCreating(false)} actions={
          <>
            <button type="button" className="btn btn-secondary" data-action="webhook-close" disabled={busy} onClick={() => setCreating(false)}>{t('developer.cancel')}</button>
            <button type="submit" form="developer-webhook" className="btn btn-primary" data-action="webhook-create" disabled={busy}>
              {busy ? t('developer.webhooks.verifying') : t('developer.webhooks.createButton')}
            </button>
          </>
        }>
          <form id="developer-webhook" className="settings-form" data-developer="webhook-form" onSubmit={submit} aria-label={t('developer.webhooks.create')}>
            <Field label={t('developer.webhooks.url')} id="developer-webhook-url" hint={t('developer.webhooks.urlHint')}>
              {(input) => <input {...input} className="input" type="url" inputMode="url" spellCheck={false} dir="ltr" value={url} onChange={(e) => setUrl(e.target.value)} />}
            </Field>
            <fieldset data-developer="events">
              <legend className="field-legend">{t('developer.webhooks.eventsLegend')}</legend>
              {WEBHOOK_EVENTS.map((ev) => (
                <CheckRow key={ev} name="webhook-event" value={ev} checked={events.includes(ev)} onChange={(on) => toggle(setEvents, ev, on)}><code dir="ltr">{ev}</code></CheckRow>
              ))}
            </fieldset>
            <fieldset data-developer="webhook-accounts">
              <legend className="field-legend">{t('developer.webhooks.mailboxesLegend')}</legend>
              {accounts.map((a) => (
                <CheckRow key={a.id} name="webhook-account" value={a.id} checked={chosen.includes(a.id)} onChange={(on) => toggle(setChosen, a.id, on)}><span dir="auto">{a.label}</span></CheckRow>
              ))}
            </fieldset>
            {invalid ? <p role="alert" className="settings-problem" data-developer="invalid">{t(invalid)}</p> : null}
            <Problem problem={problem} />
          </form>
        </Dialog>
      ) : null}
      {secret !== null ? (
        <ShownOnce kind="secret" title={t(secret.rotated ? 'developer.webhooks.rotate' : 'developer.webhooks.create')} value={secret.value} note={t('developer.webhooks.secretShownOnce')} copyText={copyText} onDone={() => setSecret(null)}
          after={!secret.rotated ? null : secret.previousUntil ? t('developer.webhooks.previousUntil', { time: when(secret.previousUntil) }) : t('developer.webhooks.rotatedNote')} />
      ) : null}
    </div>
  );
}

/** A list that is on its way, or could not be loaded. */
function LoadState({ list, onRetry }: { list: Loadable<unknown>; onRetry(): void }) {
  const t = useT();
  if (list.step === 'loading') return <p>{t('developer.loading')}</p>;
  return list.step === 'failed' ? <p role="alert">{t('developer.loadFailed')}{' '}<button type="button" className="btn btn-link" onClick={onRetry}>{t('developer.retry')}</button></p> : null;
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
    <div className="deliveries" role="region" tabIndex={0} data-developer="deliveries" aria-label={t('developer.webhooks.log')}>
      <p>{t('developer.deliveries.note')}</p>
      <button type="button" className="btn btn-link" data-action="deliveries-refresh" onClick={() => setRound((r) => r + 1)}>{t('developer.refresh')}</button>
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
                    <button type="button" className="btn btn-link" data-action="delivery-replay" disabled={busy !== null} onClick={() => replay(d)}>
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
