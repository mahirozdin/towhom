// SPDX-License-Identifier: AGPL-3.0-only
// ToWhom's original design tokens (blueprint §3.1, P4.09): one design system for all six surfaces. Every value here
// is the single source; buildStylesheet() turns it into CSS custom properties and resolveAppearance() into resolved
// values for code that cannot read CSS. Contrast targets: WCAG 2.2 AA (standard) and AAA (more contrast), proven by
// tests/design-tokens.test.ts.

export const THEMES = ['light', 'dark'] as const;
export const CONTRASTS = ['standard', 'more'] as const;
export const DENSITIES = ['compact', 'comfortable'] as const;

export type Theme = (typeof THEMES)[number];
export type Contrast = (typeof CONTRASTS)[number];
export type Density = (typeof DENSITIES)[number];

/** Colour roles. One accent (`accent`, `accentText` for accent-coloured text/links); `info` reuses the accent. */
export interface Palette {
  bg: string;
  surface: string;
  surfaceRaised: string;
  border: string;
  text: string;
  textMuted: string;
  accent: string;
  accentText: string;
  onAccent: string;
  focusRing: string;
  info: string;
  success: string;
  warning: string;
  danger: string;
}

type PaletteInput = Omit<Palette, 'info'>;
const withInfo = (p: PaletteInput): Palette => ({ ...p, info: p.accentText });

export const palettes: Record<Theme, Record<Contrast, Palette>> = {
  light: {
    standard: withInfo({
      bg: '#FFFFFF',
      surface: '#F5F6F8',
      surfaceRaised: '#FFFFFF',
      border: '#D9DDE3',
      text: '#16181D',
      textMuted: '#555D6B',
      accent: '#2B50C8',
      accentText: '#2B50C8',
      onAccent: '#FFFFFF',
      focusRing: '#2B50C8',
      success: '#17703C',
      warning: '#8A5300',
      danger: '#BE2A2A',
    }),
    more: withInfo({
      bg: '#FFFFFF',
      surface: '#F5F6F8',
      surfaceRaised: '#FFFFFF',
      border: '#5B6270',
      text: '#000000',
      textMuted: '#2E333B',
      accent: '#1C3A9E',
      accentText: '#1C3A9E',
      onAccent: '#FFFFFF',
      focusRing: '#1C3A9E',
      success: '#0B5229',
      warning: '#5E3800',
      danger: '#8C1515',
    }),
  },
  dark: {
    standard: withInfo({
      bg: '#121418',
      surface: '#1A1D23',
      surfaceRaised: '#22262E',
      border: '#353B46',
      text: '#E9EBEF',
      textMuted: '#A6ADBA',
      accent: '#3F64DE',
      accentText: '#93AAFA',
      onAccent: '#FFFFFF',
      focusRing: '#93AAFA',
      success: '#5ECB8B',
      warning: '#E7AF4C',
      danger: '#FF8E85',
    }),
    more: withInfo({
      bg: '#000000',
      surface: '#0B0C0E',
      surfaceRaised: '#15171B',
      border: '#A4ABB8',
      text: '#FFFFFF',
      textMuted: '#D9DDE4',
      accent: '#B4C5FF',
      accentText: '#B4C5FF',
      onAccent: '#000000',
      focusRing: '#B4C5FF',
      success: '#8DE4B0',
      warning: '#FFD583',
      danger: '#FFB8B2',
    }),
  },
};

/** Non-colour tokens. Sizes are px at a 16 px root; CSS emits rem so OS/browser text size is honoured. */
export const tokens = {
  /** 8-point grid; 4 is the only half step. */
  space: { 0: 0, 1: 4, 2: 8, 3: 16, 4: 24, 5: 32, 6: 40, 7: 48, 8: 64 },
  radius: { sm: 4, md: 8, lg: 16 },
  font: {
    sans: 'system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", Ubuntu, sans-serif',
    mono: 'ui-monospace, "SF Mono", "Cascadia Mono", "Roboto Mono", Menlo, Consolas, monospace',
  },
  fontSize: { xs: 12, sm: 13, md: 15, lg: 17, xl: 20, '2xl': 24, '3xl': 30 },
  lineHeight: { tight: 1.25, normal: 1.5 },
  fontWeight: { regular: 400, medium: 500, semibold: 600 },
  /** User text scaling multiplies every font size; clamped to this range. */
  textScale: { min: 0.85, max: 2, default: 1 },
  density: {
    compact: { listRow: 48, control: 32, paneGap: 8, rowPaddingX: 8 },
    comfortable: { listRow: 72, control: 40, paneGap: 16, rowPaddingX: 16 },
  },
  /** Minimum hit area on coarse pointers (phones, tablets) regardless of density. */
  touchTarget: 48,
  motion: {
    duration: { fast: 100, base: 150, slow: 200 },
    easing: { standard: 'cubic-bezier(0.2, 0, 0, 1)', exit: 'cubic-bezier(0.3, 0, 1, 1)' },
  },
  /** Translucent materials (sheets, popovers); reduced transparency makes them opaque without blur. */
  translucency: { alpha: 0.88, blurPx: 16 },
} as const;
