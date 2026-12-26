// SPDX-License-Identifier: AGPL-3.0-only
// The shortcuts of this device (P12.03): the defaults with the user's remaps, for the workspace and for Settings (P22.07).
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DevicePlatform } from '../../platform/adapter';
import type { MailStoreCaller } from '../../store/mailbox';
import { type Bindings, SHORTCUTS_SETTING, type ShortcutEnv, remapsToStore, resolveBindings, shortcutEnv } from './shortcuts';

export function useShortcutBindings(store: MailStoreCaller, config: { device: DevicePlatform; web?: boolean } | undefined): {
  env: ShortcutEnv; bindings: Bindings; change(next: Bindings): void;
} {
  const env = useMemo(() => shortcutEnv(config?.device ?? 'web', config?.web), [config?.device, config?.web]);
  // the stored remaps as read (or last written); resolved for this surface on every change
  const [stored, setStored] = useState<unknown>(null);
  const bindings = useMemo(() => resolveBindings(stored, env), [stored, env]);
  const enabled = config !== undefined;
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    store.call('getSetting', SHORTCUTS_SETTING).then((v) => live && setStored(v), () => undefined);
    return () => {
      live = false;
    };
  }, [store, enabled]);
  const change = useCallback((next: Bindings) => {
    const remaps = remapsToStore(next, env);
    setStored(remaps);
    void store.call('setSetting', SHORTCUTS_SETTING, remaps).catch(() => undefined);
  }, [store, env]);
  return { env, bindings, change };
}
