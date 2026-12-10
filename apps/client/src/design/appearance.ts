// SPDX-License-Identifier: AGPL-3.0-only
// User appearance preferences → resolved tokens and root attributes. "system" (or an absent value) defers to the OS
// through the media queries in buildStylesheet(); an explicit choice is written as a data attribute on <html>.
import { type Contrast, type Density, type Palette, type Theme, palettes, tokens } from './tokens';

export interface AppearancePrefs {
  theme?: Theme | 'system';
  contrast?: Contrast | 'system';
  density?: Density;
  motion?: 'full' | 'reduced' | 'system';
  transparency?: 'full' | 'reduced' | 'system';
  textScale?: number;
}

export interface SystemAppearance {
  dark: boolean;
  moreContrast: boolean;
  reducedMotion: boolean;
  reducedTransparency: boolean;
}

export interface ResolvedAppearance {
  theme: Theme;
  contrast: Contrast;
  density: Density;
  colors: Palette;
  textScale: number;
  motion: { fast: number; base: number; slow: number };
  translucency: { alpha: number; blurPx: number };
}

export function clampTextScale(v: number | undefined): number {
  const { min, max, default: d } = tokens.textScale;
  if (v === undefined || !Number.isFinite(v)) return d;
  return Math.min(max, Math.max(min, v));
}

export function resolveAppearance(prefs: AppearancePrefs, sys: SystemAppearance): ResolvedAppearance {
  const theme: Theme = !prefs.theme || prefs.theme === 'system' ? (sys.dark ? 'dark' : 'light') : prefs.theme;
  const contrast: Contrast =
    !prefs.contrast || prefs.contrast === 'system' ? (sys.moreContrast ? 'more' : 'standard') : prefs.contrast;
  const reducedMotion = !prefs.motion || prefs.motion === 'system' ? sys.reducedMotion : prefs.motion === 'reduced';
  const reducedTransparency =
    !prefs.transparency || prefs.transparency === 'system' ? sys.reducedTransparency : prefs.transparency === 'reduced';
  const d = tokens.motion.duration;
  return {
    theme,
    contrast,
    density: prefs.density ?? 'comfortable',
    colors: palettes[theme][contrast],
    textScale: clampTextScale(prefs.textScale),
    motion: reducedMotion ? { fast: 0, base: 0, slow: 0 } : { fast: d.fast, base: d.base, slow: d.slow },
    translucency: reducedTransparency ? { alpha: 1, blurPx: 0 } : { ...tokens.translucency },
  };
}

/** Minimal root element surface, so the function works on document.documentElement and in tests. */
export interface AppearanceRoot {
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  style: { setProperty(name: string, value: string): void };
}

export function applyAppearance(root: AppearanceRoot, prefs: AppearancePrefs): void {
  const attr = (name: string, value: string | undefined) => {
    if (value === undefined || value === 'system') root.removeAttribute(name);
    else root.setAttribute(name, value);
  };
  attr('data-theme', prefs.theme);
  attr('data-contrast', prefs.contrast);
  attr('data-density', prefs.density);
  attr('data-motion', prefs.motion);
  attr('data-transparency', prefs.transparency);
  root.style.setProperty('--text-scale', String(clampTextScale(prefs.textScale)));
}
