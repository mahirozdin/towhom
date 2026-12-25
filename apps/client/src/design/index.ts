// SPDX-License-Identifier: AGPL-3.0-only
// Design system entry point (blueprint §3.1, P4.09).
export * from './tokens';
export { contrastRatio } from './contrast';
export { buildStylesheet } from './stylesheet';
export { buildLayoutStylesheet } from './layout';
export { type TabKey, tabStops, trapTab } from './focusTrap';
export { installStyles } from './install';
export {
  APPEARANCE_KEY,
  type AppearanceChange,
  type AppearancePrefs,
  type AppearanceRoot,
  type CurrentAppearance,
  type ResolvedAppearance,
  type StoredAppearance,
  type SystemAppearance,
  applyAppearance,
  clampTextScale,
  currentAppearance,
  readAppearance,
  resolveAppearance,
  rowHeight,
  saveAppearance,
  subscribeAppearance,
} from './appearance';
