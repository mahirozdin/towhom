// SPDX-License-Identifier: AGPL-3.0-only
// Surface detection for the spike. In the real client this lives behind PlatformAdapter (ADR-0001);
// feature code never branches on the shell directly.
import { Capacitor } from '@capacitor/core';

declare global {
  interface Window {
    towhomShell?: { kind: 'electron'; versions: Record<string, string> };
  }
}

export type Surface = 'browser' | 'electron' | 'capacitor-android' | 'capacitor-ios';

export function detectSurface(): Surface {
  if (Capacitor.isNativePlatform()) {
    return Capacitor.getPlatform() === 'ios' ? 'capacitor-ios' : 'capacitor-android';
  }
  if (window.towhomShell?.kind === 'electron') return 'electron';
  return 'browser';
}
