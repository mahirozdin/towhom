// SPDX-License-Identifier: AGPL-3.0-only
// ToWhom's design tokens (blueprint §3.1, P4.09; design direction B, P22.01: docs/development/live-mvp/p22-design.md): one design system for all six surfaces. Every value here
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
  /** List, reader, fields. */
  bg: string;
  /** The ground of the shell: sidebar, sign-in, onboarding, the page itself. */
  app: string;
  surface: string;
  surfaceRaised: string;
  hover: string;
  /** The open message, the active menu row, a disabled button. */
  current: string;
  /** A ticked message, a pressed filter. */
  selected: string;
  /** Dividing lines only. */
  border: string;
  /** The edge of a field, checkbox or secondary button. */
  borderStrong: string;
  text: string;
  textMuted: string;
  /** Fill only; lines, dots and links use `accentText`. */
  accent: string;
  accentHover: string;
  accentText: string;
  onAccent: string;
  focusRing: string;
  info: string;
  success: string;
  warning: string;
  danger: string;
  warningSoft: string;
  dangerSoft: string;
  /** Icon only. */
  star: string;
  toast: string;
  onToast: string;
  toastAction: string;
}

type PaletteInput = Omit<Palette, 'info'>;
const withInfo = (p: PaletteInput): Palette => ({ ...p, info: p.accentText });

export const palettes: Record<Theme, Record<Contrast, Palette>> = {
  light: {
    standard: withInfo({
      bg: '#FFFFFF',
      app: '#EFEFEC',
      surface: '#F6F6F4',
      surfaceRaised: '#FFFFFF',
      hover: '#F3F3F0',
      current: '#EAE9E4',
      selected: '#DFEFE7',
      border: '#E4E3DF',
      borderStrong: '#807D75',
      text: '#1F1E1B',
      textMuted: '#5F5C55',
      accent: '#1D6B52',
      accentHover: '#165642',
      accentText: '#1D6B52',
      onAccent: '#FFFFFF',
      focusRing: '#1D6B52',
      success: '#17703C',
      warning: '#8A5300',
      danger: '#BE2A2A',
      warningSoft: '#FBF1DF',
      dangerSoft: '#FBECEC',
      star: '#B87400',
      toast: '#23221F',
      onToast: '#F6F5F2',
      toastAction: '#93D9BE',
    }),
    more: withInfo({
      bg: '#FFFFFF',
      app: '#EFEFEC',
      surface: '#F6F6F4',
      surfaceRaised: '#FFFFFF',
      hover: '#F3F3F0',
      current: '#EAE9E4',
      selected: '#DFEFE7',
      border: '#66635C',
      borderStrong: '#66635C',
      text: '#000000',
      textMuted: '#33312C',
      accent: '#0F4A37',
      accentHover: '#0A3627',
      accentText: '#0F4A37',
      onAccent: '#FFFFFF',
      focusRing: '#0F4A37',
      success: '#0B5229',
      warning: '#5E3800',
      danger: '#8C1515',
      warningSoft: '#FBF1DF',
      dangerSoft: '#FBECEC',
      star: '#7A4D00',
      toast: '#000000',
      onToast: '#FFFFFF',
      toastAction: '#A9EBD2',
    }),
  },
  dark: {
    standard: withInfo({
      bg: '#1F1E1C',
      app: '#161513',
      surface: '#262522',
      surfaceRaised: '#2A2926',
      hover: '#282724',
      current: '#35332F',
      selected: '#203A30',
      border: '#383631',
      borderStrong: '#8F8B82',
      text: '#EEECE7',
      textMuted: '#B4AFA5',
      accent: '#2E8064',
      accentHover: '#286F57',
      accentText: '#86D1B3',
      onAccent: '#FFFFFF',
      focusRing: '#86D1B3',
      success: '#7CCB8F',
      warning: '#E7AF4C',
      danger: '#FF9C94',
      warningSoft: '#3A2E16',
      dangerSoft: '#432321',
      star: '#E7AF4C',
      toast: '#EEECE7',
      onToast: '#1F1E1B',
      toastAction: '#17573F',
    }),
    more: withInfo({
      bg: '#000000',
      app: '#000000',
      surface: '#0E0D0C',
      surfaceRaised: '#171614',
      hover: '#1B1A18',
      current: '#2B2926',
      selected: '#12382A',
      border: '#ABA79E',
      borderStrong: '#ABA79E',
      text: '#FFFFFF',
      textMuted: '#DEDBD4',
      accent: '#9BE3C8',
      accentHover: '#B8EFD9',
      accentText: '#9BE3C8',
      onAccent: '#000000',
      focusRing: '#9BE3C8',
      success: '#9BE6AC',
      warning: '#FFD583',
      danger: '#FFBDB7',
      warningSoft: '#3A2E16',
      dangerSoft: '#432321',
      star: '#FFD583',
      toast: '#FFFFFF',
      onToast: '#000000',
      toastAction: '#0F4A37',
    }),
  },
};

/** The dots of accounts 1 to 6. They carry no meaning: the account's name always stands beside the dot. */
export const ACCOUNT_COLORS: Record<Theme, readonly string[]> = {
  light: ['#2F66AC', '#B4552D', '#7A4FB5', '#8A6A12', '#A33D6B', '#2B7A78'],
  dark: ['#7FAEE6', '#E08A62', '#B18CE6', '#D3AE52', '#E58BB3', '#6FC2BF'],
};

export interface AvatarColor {
  ground: string;
  letters: string;
}

/** The grounds and letters of avatars 1 to 6; the sender's name always stands beside the avatar. */
export const AVATAR_COLORS: Record<Theme, readonly AvatarColor[]> = {
  light: [
    { ground: '#DDE8F8', letters: '#1F4C86' },
    { ground: '#E6E1F6', letters: '#54399A' },
    { ground: '#F7DDEA', letters: '#8A2A5B' },
    { ground: '#DDEBEC', letters: '#1C5A62' },
    { ground: '#F9E0D9', letters: '#8F3620' },
    { ground: '#F3E7C9', letters: '#6B4C0B' },
  ],
  dark: [
    { ground: '#22344D', letters: '#B4D0F5' },
    { ground: '#332C50', letters: '#CFC2F7' },
    { ground: '#48263A', letters: '#F3BBD6' },
    { ground: '#1E3B40', letters: '#A6D6DD' },
    { ground: '#4A2A21', letters: '#F5BDAB' },
    { ground: '#42361A', letters: '#EBD08E' },
  ],
};

/** The avatar colours of one palette: with more contrast the letters take the text colour. */
export function avatarColors(theme: Theme, contrast: Contrast): readonly AvatarColor[] {
  const all = AVATAR_COLORS[theme];
  return contrast === 'more' ? all.map((a) => ({ ...a, letters: palettes[theme].more.text })) : all;
}

/** Non-colour tokens. Sizes are px at a 16 px root; CSS emits rem so OS/browser text size is honoured. */
export const tokens = {
  /** 8-point grid; 4 is the only half step. */
  space: { 0: 0, 1: 4, 2: 8, 3: 16, 4: 24, 5: 32, 6: 40, 7: 48, 8: 64 },
  radius: { sm: 6, md: 12, lg: 16 },
  font: {
    sans: 'system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", Ubuntu, sans-serif',
    mono: 'ui-monospace, "SF Mono", "Cascadia Mono", "Roboto Mono", Menlo, Consolas, monospace',
  },
  fontSize: { xs: 12, sm: 13, base: 14, md: 15, reading: 16, lg: 17, xl: 20, '2xl': 24, '3xl': 30 },
  lineHeight: { tight: 1.25, body: 1.43, normal: 1.5, composer: 1.6, reading: 1.625 },
  fontWeight: { regular: 400, medium: 500, semibold: 600 },
  /** User text scaling multiplies every font size; clamped to this range. */
  textScale: { min: 0.85, max: 2, default: 1 },
  density: {
    compact: { listRow: 48, control: 32, paneGap: 8, rowPaddingX: 8 },
    comfortable: { listRow: 76, control: 40, paneGap: 12, rowPaddingX: 12 },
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
