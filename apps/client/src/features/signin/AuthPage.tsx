// SPDX-License-Identifier: AGPL-3.0-only
// The page around the screens that fill the window without a mailbox (P22.06): sign-in, the consent page, the tab a mailbox
// sign-in ended in, and onboarding, which puts its way back, its server and its way out into the head.
import type { ReactNode } from 'react';
import { useT } from '../../i18n/I18nProvider';

export function AuthPage({ start, end, children }: { start?: ReactNode; end?: ReactNode; children: ReactNode }) {
  const t = useT();
  return (
    <div className="auth-shell">
      <header className="auth-top">
        {start ?? <span className="wordmark">{t('app.name')}</span>}
        <span className="spacer" />
        {end}
      </header>
      {children}
    </div>
  );
}
