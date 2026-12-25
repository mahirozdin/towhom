// SPDX-License-Identifier: AGPL-3.0-only
// Settings → Sender addresses (P12.21, owner decision KR39, ADR-0027; senderAliases.ts). Per mailbox: its own address,
// a JMAP mailbox's provider identities, or an IMAP/SMTP mailbox's declared aliases with their state. An alias is added
// unverified; Verify is the member's own action and runs the one test submission (one short message From the alias
// To this mailbox); a refused alias says so and can be verified again. Only verified addresses reach the composer's
// From picker.
// P21.07: one name per mailbox, shown to recipients with every address that has none of its own; empty until the member
// writes one, with a preview of what recipients see.
import { type FormEvent, useEffect, useId, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import type { SenderAddress } from '../../generated/api';
import { type SenderAliasSource, type SenderList, type SenderProblem, senderProblem, senderText } from './senderAliases';

export interface SenderAliasesProps {
  source: SenderAliasSource;
  /** The mailboxes, with the label the screen shows for each. */
  accounts: readonly { accountId: string; label: string }[];
}

export function SenderAliases({ source, accounts }: SenderAliasesProps) {
  const t = useT();
  return (
    <div className="settings-senders">
      <p>{t('settings.senders.intro')}</p>
      {accounts.map((a) => <SenderAccount key={a.accountId} source={source} accountId={a.accountId} label={a.label} />)}
    </div>
  );
}

type Load = { readonly step: 'loading' } | { readonly step: 'failed' } | { readonly step: 'ready'; readonly list: SenderList };
type Notice = { readonly kind: 'added' | 'verified' | 'failed' | 'removed' | 'named' | 'unnamed'; readonly address: string };

const SOURCE: Record<SenderAddress['source'], MessageKey> = {
  account: 'settings.senders.source.account',
  provider: 'settings.senders.source.provider',
  declared: 'settings.senders.source.declared',
};
const STATUS: Record<SenderAddress['status'], MessageKey> = {
  verified: 'settings.senders.status.verified',
  unverified: 'settings.senders.status.unverified',
  failed: 'settings.senders.status.failed',
};

function SenderAccount({ source, accountId, label }: { source: SenderAliasSource; accountId: string; label: string }) {
  const t = useT();
  const ids = useId();
  const [load, setLoad] = useState<Load>({ step: 'loading' });
  const [reload, setReload] = useState(0);
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [problem, setProblem] = useState<SenderProblem | 'bad_name' | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    source.list(accountId, ctl.signal).then(
      (list) => setLoad({ step: 'ready', list }),
      () => !ctl.signal.aborted && setLoad({ step: 'failed' }),
    );
    return () => ctl.abort();
  }, [source, accountId, reload]);

  const run = (key: string, work: () => Promise<Notice | null>, invalid: SenderProblem | 'bad_name' = 'invalid') => {
    setNotice(null);
    setProblem(null);
    setBusy(key);
    work().then(
      (n) => {
        setNotice(n);
        setReload((x) => x + 1);
      },
      (e: unknown) => {
        const p = senderProblem(e);
        setProblem(p === 'invalid' ? invalid : p);
      },
    ).finally(() => setBusy(null));
  };
  const add = (e: FormEvent) => {
    e.preventDefault();
    const a = address.trim();
    if (!a) return;
    run('add', async () => {
      const added = await source.add(accountId, a);
      setAddress('');
      return { kind: 'added', address: added.address };
    });
  };
  const verify = (s: SenderAddress) => run(`verify-${s.alias_id ?? ''}`, async () => {
    const r = await source.verify(accountId, s.alias_id ?? '');
    return { kind: r.status === 'verified' ? 'verified' : 'failed', address: r.address };
  });
  const remove = (s: SenderAddress) => run(`remove-${s.alias_id ?? ''}`, async () => {
    await source.remove(accountId, s.alias_id ?? '');
    return { kind: 'removed', address: s.address };
  });

  const ownAddress = load.step === 'ready' ? load.list.addresses.find((a) => a.source === 'account') : undefined;
  return (
    <section className="settings-senders-account" data-account={accountId} aria-labelledby={`${ids}-title`}>
      <h3 id={`${ids}-title`}>{label}</h3>
      {load.step === 'loading' ? <p>{t('settings.senders.loading')}</p> : null}
      {load.step === 'failed' ? <p role="alert">{t('settings.senders.loadFailed')}</p> : null}
      {load.step === 'ready' ? (
        <>
          <ul className="settings-senders-list">
            {load.list.addresses.map((s) => (
              <li key={s.alias_id ?? `${s.source}-${s.address}`} data-sender={s.source} data-status={s.status}>
                <span dir="ltr">{s.address}</span>{s.name ? <> <span>{s.name}</span></> : null}{' '}
                <span>{t(SOURCE[s.source])}</span>{' '}
                <span data-sender-status={s.status}>{t(STATUS[s.status])}</span>
                {s.source === 'declared' && s.alias_id ? (
                  <>
                    {' '}
                    {s.status !== 'verified' ? (
                      <button type="button" data-action="sender-verify" disabled={busy !== null}
                        aria-label={t('settings.senders.verifyLabel', { address: s.address })} onClick={() => verify(s)}>
                        {busy === `verify-${s.alias_id}` ? t('settings.senders.verifying') : t('settings.senders.verify')}
                      </button>
                    ) : null}{' '}
                    <button type="button" data-action="sender-remove" disabled={busy !== null}
                      aria-label={t('settings.senders.removeLabel', { address: s.address })} onClick={() => remove(s)}>
                      {t('settings.senders.remove')}
                    </button>
                  </>
                ) : null}
              </li>
            ))}
          </ul>
          {ownAddress ? (
            <SenderName key={ownAddress.name ?? ''} own={ownAddress} busy={busy !== null} onSave={(name) => run('name', async () => {
              const set = await source.setName(accountId, name);
              return { kind: set.name ? 'named' : 'unnamed', address: set.address };
            }, 'bad_name')} />
          ) : null}
          {load.list.declarable ? (
            <form className="settings-senders-add" onSubmit={add} aria-labelledby={`${ids}-add`}>
              <h4 id={`${ids}-add`}>{t('settings.senders.add')}</h4>
              <label htmlFor={`${ids}-address`}>{t('settings.senders.address')}</label>
              <input id={`${ids}-address`} name="sender-alias" type="email" autoComplete="off" spellCheck={false} dir="ltr"
                value={address} onChange={(e) => setAddress(e.target.value)} />
              <button type="submit" data-action="sender-add" disabled={busy !== null || address.trim() === ''}>
                {t('settings.senders.save')}
              </button>
            </form>
          ) : <p>{t('settings.senders.providerManaged')}</p>}
        </>
      ) : null}
      <div role="status" aria-live="polite">
        {notice ? <p data-sender-notice={notice.kind}>{t(`settings.senders.notice.${notice.kind}`, { address: notice.address })}</p> : null}
      </div>
      {problem ? <p role="alert" data-sender-problem={problem}>{t(`settings.senders.problem.${problem}`)}</p> : null}
    </section>
  );
}

/** Longest name (characters, the contract's limit). */
const MAX_NAME = 256;

/** The name recipients see with this mailbox's address (P21.07). */
function SenderName({ own, busy, onSave }: { own: SenderAddress; busy: boolean; onSave(name: string): void }) {
  const t = useT();
  const ids = useId();
  const [name, setName] = useState(own.name ?? '');
  const clean = name.trim();
  const shown = senderText({ address: own.address, ...(clean ? { name: clean } : {}) });
  return (
    <form className="settings-senders-name" onSubmit={(e) => {
      e.preventDefault();
      onSave(clean);
    }}>
      <label htmlFor={`${ids}-name`}>{t('settings.senders.name')}</label>
      <input id={`${ids}-name`} name="sender-name" type="text" autoComplete="name" dir="auto" maxLength={MAX_NAME}
        aria-describedby={`${ids}-preview`} value={name} onChange={(e) => setName(e.target.value)} />
      <p id={`${ids}-preview`} data-part="sender-preview">{t('settings.senders.name.preview', { sender: shown })}</p>
      <button type="submit" data-action="sender-name" disabled={busy || clean === (own.name ?? '')}>{t('settings.senders.name.save')}</button>
    </form>
  );
}
