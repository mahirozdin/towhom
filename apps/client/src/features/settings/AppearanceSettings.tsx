// SPDX-License-Identifier: AGPL-3.0-only
// Settings › Appearance and language (P22.07b): theme, density of the list, text size and language. A choice applies in the
// same frame and is kept on this device by `saveAppearance`; on a public computer it holds until the page is closed.
import { type ReactNode, useSyncExternalStore } from 'react';
import { type AppearanceChange, type CurrentAppearance, currentAppearance, saveAppearance, subscribeAppearance } from '../../design/appearance';
import { LOCALES, type Locale, type MessageKey, resolveLocale } from '../../i18n';
import { useLocale, useT } from '../../i18n/I18nProvider';
import { Row } from './parts';

/** Where the choices are kept; null = nowhere (a public computer). */
export type AppearanceStorage = Pick<Storage, 'setItem'> | null;

const TEXT_SIZES: readonly (readonly [scale: number, label: MessageKey])[] = [
  [0.9, 'settings.textSize.small'], [1, 'settings.textSize.normal'], [1.2, 'settings.textSize.large'], [1.5, 'settings.textSize.xlarge'],
];

function Cards<T extends string>({ name, title, value, options, onChoose }: {
  name: string; title: string; value: T; options: readonly { value: T; label: string; preview: ReactNode }[]; onChoose(value: T): void;
}) {
  return (
    <fieldset className="settings-group">
      <legend><h2>{title}</h2></legend>
      <div className="choice-cards" data-count={options.length}>
        {options.map((o) => (
          <label key={o.value} className="choice-card">
            <span className="choice-preview" aria-hidden="true">{o.preview}</span>
            <span><input type="radio" className="radio" name={name} value={o.value} checked={value === o.value} onChange={() => onChoose(o.value)} />{o.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

const page = (of: 'light' | 'dark') => <span key={of} className="preview-theme" data-preview={of}><i /></span>;
const rows = (of: CurrentAppearance['density'], count: number) => (
  <span className="preview-rows" data-preview={of}>{Array.from({ length: count }, (_, i) => <i key={i} />)}</span>
);

export function AppearanceSettings({ storage }: { storage: AppearanceStorage }) {
  const t = useT();
  const now = useSyncExternalStore(subscribeAppearance, currentAppearance, currentAppearance);
  const change = (c: AppearanceChange) => saveAppearance(storage, c);
  const known = TEXT_SIZES.some(([scale]) => scale === now.textScale);
  const percent = new Intl.NumberFormat(useLocale(), { style: 'percent' });
  const system = resolveLocale(globalThis.navigator?.languages ?? []);
  return (
    <div className="settings-page-body" data-section="appearance">
      <Cards name="theme" title={t('settings.theme')} value={now.theme} onChoose={(theme) => change({ theme })} options={[
        { value: 'system', label: t('settings.theme.system'), preview: <span className="preview-both">{page('light')}{page('dark')}</span> },
        { value: 'light', label: t('settings.theme.light'), preview: page('light') },
        { value: 'dark', label: t('settings.theme.dark'), preview: page('dark') },
      ]} />
      <Cards name="density" title={t('settings.list')} value={now.density} onChoose={(density) => change({ density })} options={[
        { value: 'comfortable', label: t('settings.list.comfortable'), preview: rows('comfortable', 3) },
        { value: 'compact', label: t('settings.list.compact'), preview: rows('compact', 5) },
      ]} />
      <div className="settings-rows">
        <Row title={t('settings.textSize')} hint={t('settings.textSize.hint')} htmlFor="settings-text-size" hintId="settings-text-size-hint">
          <select id="settings-text-size" className="input" aria-describedby="settings-text-size-hint" value={now.textScale}
            onChange={(e) => change({ textScale: Number(e.currentTarget.value) })}>
            {TEXT_SIZES.map(([scale, label]) => <option key={scale} value={scale}>{t(label)}</option>)}
            {known ? null : <option value={now.textScale}>{percent.format(now.textScale)}</option>}
          </select>
        </Row>
        <Row title={t('settings.language')} htmlFor="settings-language">
          <select id="settings-language" className="input" value={now.locale ?? 'system'} onChange={(e) => change({ locale: e.currentTarget.value as Locale | 'system' })}>
            <option value="system">{t('settings.language.system', { language: t(`settings.language.${system}`) })}</option>
            {LOCALES.map((l) => <option key={l} value={l} lang={l}>{t(`settings.language.${l}`)}</option>)}
          </select>
        </Row>
      </div>
    </div>
  );
}
