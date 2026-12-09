// SPDX-License-Identifier: AGPL-3.0-only
// The running surface's PlatformAdapter. The web adapter is the default; a shell installs its own adapter at start-up
// (Electron P6.08, Capacitor P6.09) before the app renders. Code reads capabilities via platform().capabilities.
import type { PlatformAdapter } from './adapter';
import { createWebAdapter } from './web';

export type * from './adapter';
export { createWebAdapter } from './web';

let current: PlatformAdapter | null = null;

export function platform(): PlatformAdapter {
  return (current ??= createWebAdapter());
}

export function installPlatform(adapter: PlatformAdapter): void {
  current = adapter;
}

/** Tests only: forget the installed adapter so the next platform() builds the default again. */
export function resetPlatform(): void {
  current = null;
}
