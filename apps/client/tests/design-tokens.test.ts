// SPDX-License-Identifier: AGPL-3.0-only
// P4.09 acceptance (blueprint §3.1): one design system — light/dark/system themes, system contrast, type scale with
// user text scaling, compact/comfortable density, 8-point spacing, one accent, semantic colours, 100–200 ms motion
// with reduced motion and reduced transparency. Values come from §3.1 and WCAG 2.2 (1.4.3, 1.4.6, 1.4.11, 2.5.8).
import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_COLORS,
  AVATAR_COLORS,
  CONTRASTS,
  DENSITIES,
  type Palette,
  THEMES,
  applyAppearance,
  avatarColors,
  buildStylesheet,
  contrastRatio,
  palettes,
  resolveAppearance,
  tokens,
} from '../src/design';

const AA_TEXT = 4.5;
const AAA_TEXT = 7;
const NON_TEXT = 3;

describe('contrastRatio (WCAG 2.2 relative luminance)', () => {
  it('matches the reference values', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#FFFFFF', '#FFFFFF')).toBeCloseTo(1, 5);
    // #767676 on white is the well-known AA boundary (4.54:1).
    expect(contrastRatio('#767676', '#ffffff')).toBeCloseTo(4.54, 2);
    expect(contrastRatio('#fff', '#000')).toBeCloseTo(21, 5);
  });

  it('rejects malformed colours instead of guessing', () => {
    expect(() => contrastRatio('', '#fff')).toThrow();
    expect(() => contrastRatio('#12', '#fff')).toThrow();
    expect(() => contrastRatio('rgb(0,0,0)', '#fff')).toThrow();
  });
});

describe('palettes: themes × system contrast', () => {
  it('covers light and dark, each in standard and more contrast', () => {
    expect([...THEMES]).toEqual(['light', 'dark']);
    expect([...CONTRASTS]).toEqual(['standard', 'more']);
    for (const t of THEMES) for (const c of CONTRASTS) expect(palettes[t][c]).toBeDefined();
  });

  it('every palette has the same colour roles', () => {
    const roles = Object.keys(palettes.light.standard).sort();
    for (const t of THEMES) for (const c of CONTRASTS) expect(Object.keys(palettes[t][c]).sort()).toEqual(roles);
  });

  for (const t of THEMES) {
    for (const c of CONTRASTS) {
      const p = palettes[t][c];
      const textMin = c === 'more' ? AAA_TEXT : AA_TEXT;
      describe(`${t}/${c}`, () => {
        // P22.01: every ground a text or a control can stand on
        const grounds = (['bg', 'app', 'surface', 'surfaceRaised', 'hover', 'current', 'selected'] as const).map((k) => [k, p[k]] as const);
        const onEvery = (names: readonly (keyof Palette)[], min: number) => {
          for (const [ground, bg] of grounds) {
            for (const n of names) expect(contrastRatio(p[n], bg), `${n} on ${ground}`).toBeGreaterThanOrEqual(min);
          }
        };

        it(`text roles reach ${textMin}:1 on all seven grounds`, () => {
          onEvery(['text', 'textMuted', 'accentText', 'info', 'success', 'warning', 'danger'], textMin);
        });

        it(`text on a coloured ground reaches ${textMin}:1`, () => {
          const pairs: [keyof Palette, keyof Palette][] = [
            ['onAccent', 'accent'], ['onAccent', 'accentHover'], ['warning', 'warningSoft'], ['danger', 'dangerSoft'],
            ['text', 'warningSoft'], ['text', 'dangerSoft'], ['onToast', 'toast'], ['toastAction', 'toast'],
          ];
          for (const [fg, bg] of pairs) expect(contrastRatio(p[fg], p[bg]), `${fg} on ${bg}`).toBeGreaterThanOrEqual(textMin);
        });

        it('focus ring, control edges, the star and account dots reach 3:1 on all seven grounds (non-text contrast)', () => {
          onEvery(['focusRing', 'borderStrong', 'star'], NON_TEXT);
          for (const bg of [p.bg, p.surface]) expect(contrastRatio(p.accent, bg)).toBeGreaterThanOrEqual(NON_TEXT);
          if (c === 'more') onEvery(['border'], NON_TEXT);
          expect(ACCOUNT_COLORS[t]).toHaveLength(6);
          for (const [ground, bg] of grounds) {
            for (const dot of ACCOUNT_COLORS[t]) expect(contrastRatio(dot, bg), `${dot} on ${ground}`).toBeGreaterThanOrEqual(NON_TEXT);
          }
        });

        it(`avatar letters reach ${textMin}:1 on their ground`, () => {
          expect(AVATAR_COLORS[t]).toHaveLength(6);
          for (const { ground, letters } of avatarColors(t, c)) expect(contrastRatio(letters, ground), `${letters} on ${ground}`).toBeGreaterThanOrEqual(textMin);
        });
      });
    }
  }

  it('uses exactly one accent hue across all palettes', () => {
    const hues = THEMES.flatMap((t) => CONTRASTS.map((c) => hue(palettes[t][c].accent)));
    const first = hues[0] ?? Number.NaN;
    for (const h of hues) expect(Math.abs(h - first)).toBeLessThanOrEqual(8);
    // Informational state uses the accent, not a second brand colour.
    for (const t of THEMES) for (const c of CONTRASTS) expect(palettes[t][c].info).toBe(palettes[t][c].accentText);
  });

  it('semantic colours are distinct from each other and from the accent', () => {
    for (const t of THEMES) {
      for (const c of CONTRASTS) {
        const p = palettes[t][c];
        const set = new Set([p.accent, p.success, p.warning, p.danger].map((x) => x.toLowerCase()));
        expect(set.size).toBe(4);
      }
    }
  });
});

describe('scales', () => {
  it('spacing follows the 8-point grid (4 is the only half step)', () => {
    const steps = Object.values(tokens.space);
    expect(steps[0]).toBe(0);
    for (const s of steps) expect(s === 4 || s % 8 === 0, `${s}`).toBe(true);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
  });

  it('type scale grows monotonically and keeps body text legible', () => {
    const sizes = Object.values(tokens.fontSize);
    expect(sizes).toEqual([...sizes].sort((a, b) => a - b));
    expect(tokens.fontSize.md).toBeGreaterThanOrEqual(14);
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(12);
    expect(Object.keys(tokens.fontSize)).toEqual(['xs', 'sm', 'base', 'md', 'reading', 'lg', 'xl', '2xl', '3xl']);
  });

  it('density: compact is smaller than comfortable and both stay on the grid', () => {
    expect([...DENSITIES]).toEqual(['compact', 'comfortable']);
    const { compact, comfortable } = tokens.density;
    for (const k of Object.keys(compact) as (keyof typeof compact)[]) {
      expect(compact[k]).toBeLessThanOrEqual(comfortable[k]);
      expect(compact[k] % 4, `${k}`).toBe(0);
      expect(comfortable[k] % 4, `${k}`).toBe(0);
    }
    expect([comfortable.listRow, compact.listRow]).toEqual([76, 48]);
  });

  it('touch targets stay large on coarse pointers whatever the density', () => {
    expect(tokens.touchTarget).toBeGreaterThanOrEqual(44);
  });

  it('motion lasts 100–200 ms', () => {
    for (const d of Object.values(tokens.motion.duration)) {
      expect(d).toBeGreaterThanOrEqual(100);
      expect(d).toBeLessThanOrEqual(200);
    }
  });
});

describe('resolveAppearance', () => {
  const sys = { dark: true, moreContrast: false, reducedMotion: false, reducedTransparency: false };

  it('system theme follows the OS, explicit choice wins', () => {
    expect(resolveAppearance({}, sys).theme).toBe('dark');
    expect(resolveAppearance({ theme: 'light' }, sys).theme).toBe('light');
    expect(resolveAppearance({ theme: 'system' }, { ...sys, dark: false }).theme).toBe('light');
  });

  it('system contrast picks the high-contrast palette', () => {
    const r = resolveAppearance({}, { ...sys, moreContrast: true });
    expect(r.contrast).toBe('more');
    expect(r.colors).toBe(palettes.dark.more);
  });

  it('reduced motion collapses every duration to 0 ms', () => {
    const r = resolveAppearance({}, { ...sys, reducedMotion: true });
    expect(Object.values(r.motion)).toEqual([0, 0, 0]);
    expect(Object.values(resolveAppearance({ motion: 'reduced' }, sys).motion)).toEqual([0, 0, 0]);
    expect(resolveAppearance({ motion: 'full' }, { ...sys, reducedMotion: true }).motion.base).toBe(150);
  });

  it('reduced transparency makes translucent surfaces opaque and removes blur', () => {
    const r = resolveAppearance({}, { ...sys, reducedTransparency: true });
    expect(r.translucency).toEqual({ alpha: 1, blurPx: 0 });
    expect(resolveAppearance({}, sys).translucency.alpha).toBeLessThan(1);
  });

  it('clamps text scale to the supported range and defaults density to comfortable', () => {
    expect(resolveAppearance({ textScale: 9 }, sys).textScale).toBe(2);
    expect(resolveAppearance({ textScale: 0.1 }, sys).textScale).toBe(0.85);
    expect(resolveAppearance({ textScale: Number.NaN }, sys).textScale).toBe(1);
    expect(resolveAppearance({}, sys).density).toBe('comfortable');
  });
});

describe('applyAppearance', () => {
  it('writes explicit choices as data attributes and removes "system" ones', () => {
    const attrs = new Map<string, string>([['data-theme', 'dark']]);
    const styles = new Map<string, string>();
    const root = {
      setAttribute: (k: string, v: string) => void attrs.set(k, v),
      removeAttribute: (k: string) => void attrs.delete(k),
      style: { setProperty: (k: string, v: string) => void styles.set(k, v) },
    };
    applyAppearance(root, { theme: 'system', contrast: 'more', density: 'compact', motion: 'reduced', textScale: 1.3 });
    expect(Object.fromEntries(attrs)).toEqual({ 'data-contrast': 'more', 'data-density': 'compact', 'data-motion': 'reduced' });
    expect(styles.get('--text-scale')).toBe('1.3');
  });
});

describe('stylesheet', () => {
  const css = buildStylesheet();

  it('honours OS preferences and explicit overrides', () => {
    for (const q of ['prefers-color-scheme: dark', 'prefers-contrast: more', 'prefers-reduced-motion: reduce', 'prefers-reduced-transparency: reduce']) {
      expect(css).toContain(`@media (${q})`);
    }
    expect(css).toContain(':root[data-theme="dark"][data-contrast="more"]');
    expect(css).toContain(':root[data-density="compact"]');
    expect(css).toContain(':root[data-motion="reduced"]');
  });

  it('keeps the coarse-pointer touch target even in compact density', () => {
    const coarse = css.slice(css.indexOf('@media (pointer: coarse)'));
    expect(coarse.startsWith('@media (pointer: coarse) {\n  :root, :root[data-density="compact"] {\n    --density-control: var(--touch-target);')).toBe(true);
    expect(css.indexOf('@media (pointer: coarse)')).toBeGreaterThan(css.indexOf(':root[data-density="compact"] {'));
  });

  it('scales type with rem and the user text scale', () => {
    expect(css).toMatch(/--font-size-md: calc\(0\.9375rem \* var\(--text-scale\)\);/);
  });

  it('the check mark, the edge of the mail frame, the scrim and the shadow are part of every palette block (P22.01, K2, K3)', () => {
    const blocks = css.split(/\n\s*color-scheme: /).slice(1).map((b) => b.slice(0, b.indexOf('}')));
    expect(blocks).toHaveLength(17); // the default and four per palette
    for (const b of blocks) {
      const check = /--check: url\("([^"]+)"\)/.exec(b)?.[1] ?? '';
      const onAccent = /--color-on-accent: (#\w+);/.exec(b)?.[1] ?? 'none';
      expect(decodeURIComponent(check)).toContain(`stroke='${onAccent}'`);
      expect(b).toContain(`--frame-line: ${b.startsWith('dark') ? 'transparent' : 'var(--color-border)'};`);
      for (const name of ['--color-scrim', '--shadow-pop', '--shade-scroll', '--chevron', '--account-6', '--tint-6', '--on-tint-6']) expect(b).toContain(`${name}: `);
    }
  });

  it('matches the snapshot', () => {
    expect(css).toMatchSnapshot();
  });

  it('resolved tokens match the snapshot', () => {
    expect({ tokens, palettes }).toMatchSnapshot();
  });
});

function hue(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d === 0) return 0;
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}
