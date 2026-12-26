// SPDX-License-Identifier: AGPL-3.0-only
// React binding for the localization core (P4.08, I-14): components read text through useT(), never literals.
import { type ReactNode, createContext, useCallback, useContext, useEffect, useReducer } from 'react';
import { DEFAULT_LOCALE, type Locale, type MessageKey, type Params, hasLocale, loadLocale, translate } from './index';

const LocaleContext = createContext<Locale>(DEFAULT_LOCALE);

export function I18nProvider({ locale, children }: { locale: Locale; children: ReactNode }) {
  return <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>;
}

export function useLocale(): Locale {
  return useContext(LocaleContext);
}

/** `wanted` once its texts are here, English until then, so that the page never names a language it does not show. */
export function useLoadedLocale(wanted: Locale): Locale {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const ready = hasLocale(wanted);
  useEffect(() => {
    if (!ready) loadLocale(wanted).then(redraw, () => undefined);
  }, [wanted, ready]);
  return ready ? wanted : DEFAULT_LOCALE;
}

export type Translate = (key: MessageKey, params?: Params) => string;

export function useT(): Translate {
  const locale = useContext(LocaleContext);
  return useCallback<Translate>((key, params) => translate(locale, key, params), [locale]);
}
