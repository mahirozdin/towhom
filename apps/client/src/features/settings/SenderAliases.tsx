// SPDX-License-Identifier: AGPL-3.0-only
// Settings → Sender addresses (P12.21, owner decision KR39, ADR-0027; senderAliases.ts). Per mailbox: its own address,
// a JMAP mailbox's provider identities, or an IMAP/SMTP mailbox's declared aliases with their state. An alias is added
// unverified; Verify is the member's own action and runs the one test submission (one short message From the alias
// To this mailbox); a refused alias says so and can be verified again. Only verified addresses reach the composer's
// From picker.
// P21.07: one name per mailbox, shown to recipients with every address that has none of its own; empty until the member
// writes one, with a preview of what recipients see.
import { type FormEvent, useEffect, useId, useState } from 'react';
import { IconButton } from '../../design/controls/IconButton';
import { Badge } from '../../design/controls/Notice';
import { trash2 } from '../../design/icons/mail';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import type { SenderAddress } from '../../generated/api';
import { Row } from './parts';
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
      <p className="settings-text">{t('settings.senders.intro')}</p>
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
      <h3 id={`${ids}-title`} className="visually-hidden">{label}</h3>
      {load.step === 'loading' ? <p>{t('settings.senders.loading')}</p> : null}
      {load.step === 'failed' ? <p role="alert" className="settings-problem">{t('settings.senders.loadFailed')}</p> : null}
      {load.step === 'ready' ? (
        <>
          <ul className="settings-senders-list settings-rows">
            {load.list.addresses.map((s) => (
              <li key={s.alias_id ?? `${s.source}-${s.address}`} data-sender={s.source} data-status={s.status}>
                <Row title={<><span dir="ltr">{s.address}</span>{s.name ? <> <span className="muted">{s.name}</span></> : null}</>} hint={t(SOURCE[s.source])}>
                  <span data-sender-status={s.status}><Badge tone={s.status === 'verified' ? 'success' : s.status === 'failed' ? 'danger' : 'warning'}>{t(STATUS[s.status])}</Badge></span>
                  {s.source === 'declared' && s.alias_id ? (
                    <>
                      {s.status !== 'verified' ? (
                        <button type="button" className="btn btn-secondary" data-action="sender-verify" disabled={busy !== null}
                          aria-label={t('settings.senders.verifyLabel', { address: s.address })} onClick={() => verify(s)}>
                          {busy === `verify-${s.alias_id}` ? t('settings.senders.verifying') : t('settings.senders.verify')}
                        </button>
                      ) : null}
                      <IconButton icon={trash2} tooltip="end" data-action="sender-remove" disabled={busy !== null}
                        label={t('settings.senders.removeLabel', { address: s.address })} onClick={() => remove(s)} />
                    </>
                  ) : null}
                </Row>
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
            <form className="settings-senders-add field" onSubmit={add} aria-label={t('settings.senders.add')}>
              <label htmlFor={`${ids}-address`}>{t('settings.senders.address')}</label>
              <div className="input-with-button">
              <input id={`${ids}-address`} className="input" name="sender-alias" type="email" autoComplete="off" spellCheck={false} dir="ltr"
                value={address} onChange={(e) => setAddress(e.target.value)} />
              <button type="submit" className="btn btn-secondary" data-action="sender-add" disabled={busy !== null || address.trim() === ''}>
                {t('settings.senders.save')}
              </button>
              </div>
            </form>
          ) : <p className="settings-text">{t('settings.senders.providerManaged')}</p>}
        </>
      ) : null}
      <div role="status" aria-live="polite">
        {notice ? <p data-sender-notice={notice.kind}>{t(`settings.senders.notice.${notice.kind}`, { address: notice.address })}</p> : null}
      </div>
      {problem ? <p role="alert" className="settings-problem" data-sender-problem={problem}>{t(`settings.senders.problem.${problem}`)}</p> : null}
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
    <form className="settings-senders-name field" onSubmit={(e) => {
      e.preventDefault();
      onSave(clean);
    }}>
      <label htmlFor={`${ids}-name`}>{t('settings.senders.name')}</label>
      <div className="input-with-button">
      <input id={`${ids}-name`} className="input" name="sender-name" type="text" autoComplete="name" dir="auto" maxLength={MAX_NAME}
        aria-describedby={`${ids}-preview`} value={name} onChange={(e) => setName(e.target.value)} />
      <button type="submit" className="btn btn-secondary" data-action="sender-name" disabled={busy || clean === (own.name ?? '')}>{t('settings.senders.name.save')}</button>
      </div>
      <p id={`${ids}-preview`} className="field-hint" data-part="sender-preview">{t('settings.senders.name.preview', { sender: shown })}</p>
    </form>
  );
}
