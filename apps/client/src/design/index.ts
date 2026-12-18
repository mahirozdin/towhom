// SPDX-License-Identifier: AGPL-3.0-only
// Design system entry point (blueprint §3.1, P4.09).
export * from './tokens';
export { contrastRatio } from './contrast';
export { buildStylesheet } from './stylesheet';
export { buildLayoutStylesheet } from './layout';
export { type TabKey, tabStops, trapTab } from './focusTrap';
export {
  type AppearancePrefs,
  type AppearanceRoot,
  type ResolvedAppearance,
  type SystemAppearance,
  applyAppearance,
  clampTextScale,
  resolveAppearance,
} from './appearance';
