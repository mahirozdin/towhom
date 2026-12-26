// SPDX-License-Identifier: AGPL-3.0-only
// The public account-deletion page of the web client (P16.13, store checklist S-04: Play's account-deletion web link).
// Shown above the sign-in when the page path is ACCOUNT_DELETION_PATH and nobody is signed in: what deleting does (the
// ADR-0015 retention rule, the mail stays at the provider) and the steps — sign in below, Settings, Your data, Delete
// my account — the same in-app flow as the official apps (AccountData.tsx over `DELETE /v1/me`, step-up protected).
import { useT } from '../../i18n/I18nProvider';
import { DELETION_DEADLINE_DAYS } from './accountData';

export function AccountDeletionInfo() {
  const t = useT();
  return (
    <section className="page-text account-deletion-info" data-account-deletion="web" aria-labelledby="account-deletion-title">
      <h2 id="account-deletion-title">{t('accountDeletion.title')}</h2>
      <p>{t('accountDeletion.intro')}</p>
      <h3>{t('accountDeletion.stepsTitle')}</h3>
      <ol>
        <li>{t('accountDeletion.step.signIn')}</li>
        <li>{t('accountDeletion.step.settings')}</li>
        <li>{t('accountDeletion.step.delete')}</li>
      </ol>
      <p>{t('accountDeletion.apps')}</p>
      <h3>{t('accountDeletion.whatTitle')}</h3>
      <p>{t('accountDeletion.what')}</p>
      <p>{t('settings.data.delete.retention', { days: DELETION_DEADLINE_DAYS })}</p>
      <p>{t('settings.data.delete.provider')}</p>
    </section>
  );
}
