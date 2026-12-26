// SPDX-License-Identifier: AGPL-3.0-only
// One screen of onboarding (P22.06b): the head with the way back, the server and the way out, "Step n of 4", the question and
// what answers it. The way back is at the same place on every screen; every screen has a way back or "Sign out".
import { type ReactNode, createContext, useContext, useEffect, useRef, useState } from 'react';
import { Icon } from '../../design/Icon';
import { Field, type FieldInput } from '../../design/controls/Field';
import { Notice } from '../../design/controls/Notice';
import { arrowLeft, check, eye, eyeOff, server as serverIcon } from '../../design/icons/entry';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import { AuthPage } from '../signin/AuthPage';
import type { ConnectProblem, OAuthError } from './mailboxConnect';
import type { PresetKey } from './presets';

/** 1 server, 2 sign-in (the sign-in screen), 3 mailbox, 4 first sync (ADR-0035). */
export const STEPS = 4;

export interface OnboardingHead {
  /** The server the member is signed in to. */
  server?: string | undefined;
  onSignOut?: (() => void) | undefined;
}
export const HeadContext = createContext<OnboardingHead>({});

export interface Back {
  go(): void;
  label?: MessageKey;
}

export interface ScreenProps {
  step?: 3 | 4;
  title: string;
  lead?: ReactNode;
  back?: Back | null | undefined;
  /** Beside the screen when there is room, else under it. */
  aside?: ReactNode;
  /** The focus goes to the title when this changes; default the title itself. */
  screen?: string;
  /** The `data-` hooks of the screen. */
  data?: Readonly<Record<`data-${string}`, string | undefined>>;
  children: ReactNode;
}

export function Screen({ step = 3, title, lead, back, aside, screen = title, data, children }: ScreenProps) {
  const t = useT();
  const head = useContext(HeadContext);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), [screen]);
  return (
    <AuthPage
      start={back ? (
        <button type="button" className="btn btn-quiet" data-action="onboarding-back" onClick={back.go}>
          <Icon of={arrowLeft} />{t(back.label ?? 'onboarding.back')}
        </button>
      ) : undefined}
      end={
        <>
          {head.server ? <span className="server-id" title={head.server}><Icon of={serverIcon} /><span dir="auto">{head.server}</span></span> : null}
          {head.onSignOut ? <button type="button" className="btn btn-quiet" data-action="sign-out" onClick={head.onSignOut}>{t('session.signOut')}</button> : null}
        </>
      }
    >
      <div className="onboarding" data-onboarding-step={step} {...(aside ? { 'data-aside': 'true' } : {})}>
        <section className="onboarding-main" aria-labelledby="onboarding-title" {...data}>
          <div>
            <p className="onboarding-progress">
              <span className="bar" aria-hidden="true">{Array.from({ length: STEPS }, (_, i) => <i key={i} {...(i < step ? { 'data-on': '' } : {})} />)}</span>
              {t('onboarding.step', { n: step, total: STEPS })}
            </p>
            <h1 id="onboarding-title" ref={heading} tabIndex={-1}>{title}</h1>
            {lead ? <p className="lead">{lead}</p> : null}
          </div>
          {children}
        </section>
        {aside}
      </div>
    </AuthPage>
  );
}

export type Busy = { kind: 'idle' } | { kind: 'busy' } | { kind: 'error'; problem: ConnectProblem | OAuthError | 'not_opened' };

/** What went wrong with the last try, above the fields. */
export function Problem({ busy, action }: { busy: Busy; action?: ReactNode }) {
  const t = useT();
  return busy.kind === 'error' ? <Notice tone="danger">{t(`onboarding.connect.problem.${busy.problem}`)}{action ? <> {action}</> : null}</Notice> : null;
}

/** The button that sends the password, and what the server does with it. */
export function ConnectButton({ busy }: { busy: Busy }) {
  const t = useT();
  const working = busy.kind === 'busy';
  return (
    <>
      <div className="page-actions">
        <button type="submit" className="btn btn-primary" aria-disabled={working}>{t(working ? 'onboarding.connect.connecting' : 'onboarding.connect.submit')}</button>
      </div>
      <p role="status" className="field-hint">{working ? t('onboarding.first.state.pending') : null}</p>
    </>
  );
}

/** A password that can be shown. It is hidden again as soon as it was sent, and the field takes the focus when it was refused. */
export function SecretField({ id, label, hint, error, value, onChange, busy }: {
  id: string;
  label: string;
  hint?: string;
  error?: string | null;
  value: string;
  onChange(value: string): void;
  busy: Busy;
}) {
  const t = useT();
  const field = useRef<HTMLInputElement>(null);
  const [asked, setAsked] = useState(false);
  const shown = asked && value !== '';
  useEffect(() => {
    if (busy.kind === 'error') field.current?.focus();
  }, [busy]);
  return (
    <Field id={id} label={label} hint={hint} error={error}>
      {(input: FieldInput) => (
        <div className="secret-field">
          <input {...input} ref={field} className="input" type={shown ? 'text' : 'password'} autoComplete="off" autoCapitalize="off" spellCheck={false}
            readOnly={busy.kind === 'busy'} value={value} onChange={(e) => onChange(e.target.value)} />
          <button type="button" className="btn-icon" aria-label={t(shown ? 'onboarding.secret.hide' : 'onboarding.secret.show')}
            onClick={() => setAsked(!shown)}><Icon of={shown ? eyeOff : eye} /></button>
        </div>
      )}
    </Field>
  );
}

/** What happens to the password: directly above its field (I-10, ADR-0035). */
export function StorageNote({ preset }: { preset: PresetKey }) {
  const t = useT();
  const google = preset === 'gmail' || preset === 'google_workspace';
  return (
    <aside className="onboarding-note" aria-labelledby="onboarding-note-title" data-note="credential">
      <h2 id="onboarding-note-title">{t('onboarding.note.title')}</h2>
      <p>{t('onboarding.note.body')}</p>
      <ul>
        {(['device', 'logs', 'decrypt', google ? 'revokeGoogle' : 'revoke', 'disconnect'] as const).map((k) => (
          <li key={k} className="yes"><Icon of={check} /><span>{t(`onboarding.note.${k}`)}</span></li>
        ))}
      </ul>
    </aside>
  );
}
