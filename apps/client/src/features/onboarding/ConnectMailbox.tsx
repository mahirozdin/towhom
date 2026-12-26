// SPDX-License-Identifier: AGPL-3.0-only
// Onboarding step 3 — connect a mailbox (P12.06, blueprint §3.2 step 3, §7.2–§7.3; docs/product/ux.md#onboarding-flow).
//   * a card per provider that says how its sign-in works, with a note on what the server keeps;
//   * Gmail / Workspace: the guided app-password flow (gmailFlow.ts; G-08), dead ends included;
//   * Outlook.com / Microsoft 365: "Sign in with Microsoft" opens the provider page outside the app; ToWhom never shows
//     a password field for them; the result is the account's connection state on the server;
//   * iCloud / Yahoo / Fastmail / Thundermail: where to create the password, then the field;
//   * Other: OtherGuide.tsx;
//   * directly above every password field: the plain-language note on what the backend stores and what it does not (I-10).
// What was typed is kept here over the way back, by provider; a password never is.
import { useRef, useState } from 'react';
import { Icon } from '../../design/Icon';
import { check, chevronRight, keyRound, logIn, x } from '../../design/icons/entry';
import { useT } from '../../i18n/I18nProvider';
import type { KeyValueStorage } from '../../session/serverAddress';
import { OtherGuide, type OtherState, initialOther } from './OtherGuide';
import { type Back, type Busy, Screen } from './Screen';
import { GmailGuide, MicrosoftGuide, PasswordGuide, type Waiting } from './guides';
import { type ConnectInput, type MailboxCallback, type OnboardingApi, connectMailbox, connectProblem } from './mailboxConnect';
import { PICKER, type PresetKey, type PresetOption, presetOption } from './presets';

export interface ConnectedMailbox {
  accountId: string;
  preset: PresetKey;
  /** As it was typed. */
  address: string;
}

export interface ConnectMailboxProps {
  api: OnboardingApi;
  /** Opens the provider's sign-in page outside the app (PlatformAdapter.openExternalLink); false = not opened. */
  openExternal(url: string): Promise<boolean>;
  /** Puts a text on the clipboard (PlatformAdapter.copyText); false = it could not. */
  copyText?: ((text: string) => Promise<boolean>) | undefined;
  /** The surface's exact redirect URI (PlatformAdapter.authRedirectUri). */
  redirectUri: string;
  /** Per-tab storage for the pending mailbox sign-in. */
  pending?: KeyValueStorage | undefined;
  /** The latest mailbox sign-in redirect this surface received (shells; the web gets it in another tab). */
  callback?: MailboxCallback | null;
  /** How often a Microsoft sign-in is checked on the server while waiting (ms). */
  pollMs?: number;
  onConnected(m: ConnectedMailbox): void;
}

/** The letter and the tint of a card, and the addresses it is for where a domain says it better than words. */
const CARDS: Readonly<Record<PresetKey, { mark: string; tint: number; domains?: string }>> = {
  gmail: { mark: 'G', tint: 5, domains: '@gmail.com' },
  google_workspace: { mark: 'W', tint: 1 },
  outlook_com: { mark: 'O', tint: 4, domains: '@outlook.com, @hotmail.com' },
  microsoft_365: { mark: 'M', tint: 2 },
  icloud: { mark: 'i', tint: 6, domains: '@icloud.com, @me.com' },
  yahoo: { mark: 'Y', tint: 3, domains: '@yahoo.com' },
  fastmail: { mark: 'F', tint: 1 },
  thundermail: { mark: 'T', tint: 4, domains: '@thundermail.com' },
  other: { mark: '@', tint: 0 },
};
const METHOD = { app_password: 'onboarding.method.appPassword', oauth2: 'onboarding.method.microsoft', password: 'onboarding.method.password' } as const;

function Keep() {
  const t = useT();
  const item = (yes: boolean, text: string) => <li className={yes ? 'yes' : ''}><Icon of={yes ? check : x} /><span>{text}</span></li>;
  return (
    <aside className="onboarding-note" aria-labelledby="onboarding-keep-title">
      <h2 id="onboarding-keep-title">{t('onboarding.keep.title')}</h2>
      <ul>{item(true, t('onboarding.keep.details'))}{item(true, t('onboarding.keep.password'))}</ul>
      <h2>{t('onboarding.keep.notTitle')}</h2>
      <ul>{item(false, t('onboarding.keep.not'))}</ul>
      <p className="muted">{t('onboarding.note.disconnect')}</p>
    </aside>
  );
}

function ProviderCard({ preset, onChoose }: { preset: PresetOption; onChoose(): void }) {
  const t = useT();
  const { mark, tint, domains } = CARDS[preset.key];
  return (
    <button type="button" className="preset" data-preset={preset.key} onClick={onChoose}>
      <span className="preset-mark" data-tint={tint} aria-hidden="true">{mark}</span>
      <span className="preset-text">
        <b>{t(`onboarding.preset.${preset.key}`)}</b>
        <small>{domains ?? t(`onboarding.presetHint.${preset.key as 'fastmail'}`)}</small>
        <span className="preset-method"><Icon of={preset.method === 'oauth2' ? logIn : keyRound} small />{t(METHOD[preset.method])}</span>
      </span>
      <Icon of={chevronRight} />
    </button>
  );
}

export function ConnectMailbox(props: ConnectMailboxProps & {
  /** Where the way back leads from the choice of the provider; omitted = there is nothing before it. */
  back?: Back | undefined;
}) {
  const t = useT();
  const { api, onConnected, back, copyText } = props;
  const [choice, setChoice] = useState<{ preset: PresetOption; from: 'pick' | 'other' } | null>(null);
  const [busy, setBusy] = useState<Busy>({ kind: 'idle' });
  const [emails, setEmails] = useState<Partial<Record<PresetKey, string>>>({});
  const [waiting, setWaiting] = useState<Partial<Record<PresetKey, Waiting>>>({});
  const [other, setOther] = useState<OtherState>(initialOther);
  // The answer to a try the user has left says nothing on another screen; a mailbox that was connected still counts.
  const attempt = useRef(0);
  const quiet = () => {
    attempt.current += 1;
    setBusy({ kind: 'idle' });
  };
  const choose = (next: typeof choice) => {
    quiet();
    setChoice(next);
  };

  const submitSecret = async (preset: PresetOption, email: string, secret: string, servers?: ConnectInput['servers']) => {
    const mine = ++attempt.current;
    setBusy({ kind: 'busy' });
    try {
      const r = await connectMailbox(api, { preset, email, secret, ...(servers ? { servers } : {}) });
      if (mine === attempt.current) setBusy({ kind: 'idle' });
      onConnected({ accountId: r.account.account_id, preset: preset.key, address: email.trim() });
    } catch (e) {
      if (mine === attempt.current) setBusy({ kind: 'error', problem: connectProblem(e) });
    }
  };

  if (!choice) {
    return (
      <Screen title={t('onboarding.connect.title')} lead={t('onboarding.connect.body')} back={back} aside={<Keep />} data={{ 'data-connect': 'pick' }}>
        <ul className="onboarding-presets">
          {PICKER.map((p) => <li key={p.key}><ProviderCard preset={p} onChoose={() => choose({ preset: p, from: 'pick' })} /></li>)}
        </ul>
      </Screen>
    );
  }
  const { preset } = choice;
  const guide = {
    preset,
    email: emails[preset.key] ?? '',
    onEmail: (v: string) => setEmails((m) => ({ ...m, [preset.key]: v })),
    onBack: () => choose(choice.from === 'other' ? { preset: presetOption('other'), from: 'pick' } : null),
    busy,
    onQuiet: quiet,
    onSubmit: (e: string, s: string) => void submitSecret(preset, e, s),
  };
  switch (preset.guide) {
    case 'gmail':
      return <GmailGuide key={preset.key} {...guide} copyText={copyText} />;
    case 'app_password':
      return <PasswordGuide key={preset.key} {...guide} />;
    case 'microsoft':
      return (
        <MicrosoftGuide key={preset.key} {...guide} props={props} waiting={waiting[preset.key] ?? null}
          onWaiting={(w) => setWaiting((m) => ({ ...m, [preset.key]: w }))} />
      );
    case 'other':
      return (
        <OtherGuide api={api} state={other} onState={setOther} busy={busy} onQuiet={quiet} onBack={guide.onBack}
          onPreset={(k, e) => {
            setEmails((m) => ({ ...m, [k]: e }));
            choose({ preset: presetOption(k), from: 'other' });
          }}
          onSubmit={(e, s, protocol, servers) => void submitSecret(preset, e, s, { protocol, servers })} />
      );
  }
}
