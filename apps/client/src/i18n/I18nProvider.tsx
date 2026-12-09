// SPDX-License-Identifier: AGPL-3.0-only
// React binding for the localization core (P4.08, I-14): components read text through useT(), never literals.
import { type ReactNode, createContext, useCallback, useContext } from 'react';
import { DEFAULT_LOCALE, type Locale, type MessageKey, type Params, translate } from './index';

const LocaleContext = createContext<Locale>(DEFAULT_LOCALE);

export function I18nProvider({ locale, children }: { locale: Locale; children: ReactNode }) {
  return <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>;
}

export function useLocale(): Locale {
  return useContext(LocaleContext);
}

export type Translate = (key: MessageKey, params?: Params) => string;

export function useT(): Translate {
  const locale = useContext(LocaleContext);
  return useCallback<Translate>((key, params) => translate(locale, key, params), [locale]);
}
