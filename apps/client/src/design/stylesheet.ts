// SPDX-License-Identifier: AGPL-3.0-only
// Tokens → one CSS stylesheet of custom properties. OS preferences (colour scheme, contrast, reduced motion,
// reduced transparency) apply through media queries unless <html> carries an explicit data-* override
// (applyAppearance). Transitions using var(--motion-*) stay interruptible because CSS transitions retarget mid-flight.
import { CONTRASTS, type Contrast, type Palette, THEMES, type Theme, palettes, tokens } from './tokens';

const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const rem = (px: number) => `${px / 16}rem`;
const block = (selector: string, decls: string[]) => `${selector} {\n${decls.map((d) => `  ${d}`).join('\n')}\n}`;
const media = (query: string, body: string) => `@media (${query}) {\n${body.replace(/^/gm, '  ')}\n}`;

function colorDecls(theme: Theme, p: Palette): string[] {
  return [`color-scheme: ${theme};`, ...Object.entries(p).map(([k, v]) => `--color-${kebab(k)}: ${v};`)];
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
      const decls = colorDecls(t, palettes[t][c]);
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
    block(':root', [...staticDecls(), ...colorDecls('light', palettes.light.standard), ...densityDecls('comfortable'), ...motionDecls(false), ...translucencyDecls(false)]),
    ...paletteRules(),
    block(':root[data-density="compact"]', densityDecls('compact')),
    media('pointer: coarse', block(':root, :root[data-density="compact"]', ['--density-control: var(--touch-target);'])),
    media('prefers-reduced-motion: reduce', block(':root:not([data-motion="full"])', motionDecls(true))),
    block(':root[data-motion="reduced"]', motionDecls(true)),
    media('prefers-reduced-transparency: reduce', block(':root:not([data-transparency="full"])', translucencyDecls(true))),
    block(':root[data-transparency="reduced"]', translucencyDecls(true)),
    block('body', [
      'margin: 0;',
      'background: var(--color-bg);',
      'color: var(--color-text);',
      'font-family: var(--font-sans);',
      'font-size: var(--font-size-md);',
      'line-height: var(--line-height-normal);',
    ]),
    block(':focus-visible', ['outline: 2px solid var(--color-focus-ring);', 'outline-offset: 2px;']),
  ].join('\n\n') + '\n';
}
