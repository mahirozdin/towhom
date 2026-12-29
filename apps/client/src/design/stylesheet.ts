// SPDX-License-Identifier: AGPL-3.0-only
// Tokens → one CSS stylesheet of custom properties. OS preferences (colour scheme, contrast, reduced motion,
// reduced transparency) apply through media queries unless <html> carries an explicit data-* override
// (applyAppearance). Transitions using var(--motion-*) stay interruptible because CSS transitions retarget mid-flight.
import { ACCOUNT_COLORS, CONTRASTS, type Contrast, THEMES, type Theme, avatarColors, palettes, tokens } from './tokens';

const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const rem = (px: number) => `${px / 16}rem`;
const block = (selector: string, decls: string[]) => `${selector} {\n${decls.map((d) => `  ${d}`).join('\n')}\n}`;
const media = (query: string, body: string) => `@media (${query}) {\n${body.replace(/^/gm, '  ')}\n}`;

/** Values beside the colour roles: what lies over the page, and what a menu, dialog or window throws on it. */
const SCRIM: Record<Theme, Record<Contrast, string>> = {
  light: { standard: 'rgba(40,38,33,.36)', more: 'rgba(0,0,0,.6)' },
  dark: { standard: 'rgba(0,0,0,.6)', more: 'rgba(0,0,0,.75)' },
};
const SHADOW_POP: Record<Theme, string> = {
  light: '0 2px 4px rgba(40,38,33,.06), 0 16px 40px rgba(40,38,33,.18)',
  dark: '0 0 0 1px #45423C, 0 16px 40px rgba(0,0,0,.5)',
};

/** The shade at an edge under which a scrolled list goes on (P24.07). */
const SHADE_SCROLL: Record<Theme, string> = { light: 'rgba(40,38,33,.13)', dark: 'rgba(0,0,0,.6)' };

/** A stroked path as a CSS image: a background cannot use `currentColor`, so its colour is part of the palette. */
const image = (path: string, color: string, width: number) =>
  `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='${encodeURIComponent(color)}' stroke-width='${width}' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='${path}'/%3E%3C/svg%3E")`;

function colorDecls(theme: Theme, contrast: Contrast): string[] {
  const p = palettes[theme][contrast];
  return [
    `color-scheme: ${theme};`,
    ...Object.entries(p).map(([k, v]) => `--color-${kebab(k)}: ${v};`),
    `--color-scrim: ${SCRIM[theme][contrast]};`,
    `--shadow-pop: ${SHADOW_POP[theme]};`,
    `--shade-scroll: ${SHADE_SCROLL[theme]};`,
    // HTML mail is white in both themes; only on a white page does its frame need an edge
    `--frame-line: ${theme === 'dark' ? 'transparent' : 'var(--color-border)'};`,
    `--check: ${image('M20 6 9 17l-5-5', p.onAccent, 3.5)};`,
    `--chevron: ${image('m6 9 6 6 6-6', p.textMuted, 2)};`,
    ...ACCOUNT_COLORS[theme].map((v, i) => `--account-${i + 1}: ${v};`),
    ...avatarColors(theme, contrast).flatMap((a, i) => [`--tint-${i + 1}: ${a.ground};`, `--on-tint-${i + 1}: ${a.letters};`]),
  ];
}

function staticDecls(): string[] {
  const t = tokens;
  return [
    '--text-scale: 1;',
    ...Object.entries(t.space).map(([k, v]) => `--space-${k}: ${v === 0 ? '0' : rem(v)};`),
    ...Object.entries(t.radius).map(([k, v]) => `--radius-${k}: ${rem(v)};`),
    `--font-sans: ${t.font.sans};`,
    `--font-mono: ${t.font.mono};`,
    ...Object.entries(t.fontSize).map(([k, v]) => `--font-size-${k}: calc(${rem(v)} * var(--text-scale));`),
    ...Object.entries(t.lineHeight).map(([k, v]) => `--line-height-${k}: ${v};`),
    ...Object.entries(t.fontWeight).map(([k, v]) => `--font-weight-${k}: ${v};`),
    `--touch-target: ${rem(t.touchTarget)};`,
    ...Object.entries(t.motion.easing).map(([k, v]) => `--easing-${k}: ${v};`),
  ];
}

const densityDecls = (d: 'compact' | 'comfortable') =>
  Object.entries(tokens.density[d]).map(([k, v]) => `--density-${kebab(k)}: ${rem(v)};`);
const motionDecls = (reduced: boolean) =>
  Object.entries(tokens.motion.duration).map(([k, v]) => `--motion-${k}: ${reduced ? 0 : v}ms;`);
const translucencyDecls = (reduced: boolean) => [
  `--translucent-alpha: ${reduced ? 1 : tokens.translucency.alpha};`,
  `--backdrop-blur: ${reduced ? 0 : tokens.translucency.blurPx}px;`,
];

/** Every (theme, contrast) palette under each combination of explicit attribute and OS media query. */
function paletteRules(): string[] {
  const out: string[] = [];
  const schemeQ = (t: Theme) => `prefers-color-scheme: ${t}`;
  const contrastQ = (c: Contrast) => (c === 'more' ? 'prefers-contrast: more' : 'not (prefers-contrast: more)');
  for (const t of THEMES) {
    for (const c of CONTRASTS) {
      const decls = colorDecls(t, c);
      out.push(block(`:root[data-theme="${t}"][data-contrast="${c}"]`, decls));
      out.push(media(schemeQ(t), block(`:root:not([data-theme])[data-contrast="${c}"]`, decls)));
      out.push(media(contrastQ(c), block(`:root[data-theme="${t}"]:not([data-contrast])`, decls)));
      out.push(media(`${schemeQ(t)}) and (${contrastQ(c)}`, block(':root:not([data-theme]):not([data-contrast])', decls)));
    }
  }
  return out;
}

export function buildStylesheet(): string {
  return [
    block(':root', [...staticDecls(), ...colorDecls('light', 'standard'), ...densityDecls('comfortable'), ...motionDecls(false), ...translucencyDecls(false)]),
    ...paletteRules(),
    block(':root[data-density="compact"]', densityDecls('compact')),
    media('pointer: coarse', block(':root, :root[data-density="compact"]', ['--density-control: var(--touch-target);'])),
    media('prefers-reduced-motion: reduce', block(':root:not([data-motion="full"])', motionDecls(true))),
    block(':root[data-motion="reduced"]', motionDecls(true)),
    media('prefers-reduced-transparency: reduce', block(':root:not([data-transparency="full"])', translucencyDecls(true))),
    block(':root[data-transparency="reduced"]', translucencyDecls(true)),
    block('body', [
      'margin: 0;',
      'min-block-size: 100%;',
      'background: var(--color-app);',
      'color: var(--color-text);',
      'font-family: var(--font-sans);',
      'font-size: var(--font-size-base);',
      'line-height: var(--line-height-body);',
    ]),
    block(':focus-visible', ['outline: 2px solid var(--color-focus-ring);', 'outline-offset: 2px;']),
  ].join('\n\n') + '\n';
}
