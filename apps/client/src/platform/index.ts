// SPDX-License-Identifier: AGPL-3.0-only
// The running surface's PlatformAdapter, chosen once: inside the Electron shell (its preload exposes the
// `towhomShell` bridge) the Electron adapter (P6.08), inside the Capacitor shell on iOS/Android (the native bridge's
// `Capacitor` global) the Capacitor adapter (P6.09), otherwise the web adapter.
// Tests and shells may install one explicitly. Code reads capabilities via platform().capabilities.
import type { PlatformAdapter } from './adapter';
import { capacitorRuntime, createCapacitorAdapter } from './capacitor';
import { createElectronAdapter, electronBridge } from './electron';
import { createWebAdapter, type WebScope } from './web';

export type * from './adapter';
export { createWebAdapter } from './web';
export { createElectronAdapter, electronBridge } from './electron';
export { capacitorRuntime, createCapacitorAdapter } from './capacitor';

let current: PlatformAdapter | null = null;

/** The adapter for the surface `scope` belongs to (globalThis by default). */
export function detectPlatform(scope: unknown = globalThis): PlatformAdapter {
  const bridge = electronBridge(scope);
  if (bridge) return createElectronAdapter(bridge, scope as WebScope);
  const runtime = capacitorRuntime(scope);
  if (runtime) return createCapacitorAdapter(runtime, undefined, scope as WebScope);
  return createWebAdapter(scope as WebScope);
}

export function platform(): PlatformAdapter {
  return (current ??= detectPlatform());
}

export function installPlatform(adapter: PlatformAdapter): void {
  current = adapter;
}

/** Tests only: forget the installed adapter so the next platform() builds the default again. */
export function resetPlatform(): void {
  current = null;
}
