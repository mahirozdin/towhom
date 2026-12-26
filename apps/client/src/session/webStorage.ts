// SPDX-License-Identifier: AGPL-3.0-only
import type { KeyValueStorage } from './serverAddress';

export function webStorage(kind: 'localStorage' | 'sessionStorage'): KeyValueStorage | undefined {
  try {
    return globalThis[kind] ?? undefined;
  } catch {
    return undefined;
  }
}
