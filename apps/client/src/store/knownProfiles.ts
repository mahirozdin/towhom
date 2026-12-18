// SPDX-License-Identifier: AGPL-3.0-only
// The persistent local profiles this device holds (P8.35): every (server instance, organization) whose persistent
// store a session opened here. A session that never learned its organization (`GET /v1/me` failed: offline after a
// reload) still has to wipe on sign-out (ADR-0002 sign-out default); the record names the profiles of its server, so
// each one is opened by its stored key and deleted. Only the two identifiers are kept (no mail, no keys); a "public
// computer" session records nothing (its store is in memory). Broken or unavailable storage reads as empty and never
// throws: the record is a hint for the wipe, never a gate for the session.
import type { LocalProfile } from './profile';

const KEY = 'towhom.localProfiles';

/** The slice of `localStorage` the record needs. */
export interface ProfileRecordStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface KnownProfiles {
  /** Records a persistent profile opened on this device (no duplicates). */
  remember(p: LocalProfile): void;
  /** Drops a profile's record (after its wipe). */
  forget(p: LocalProfile): void;
  /** The organizations recorded for a server instance, oldest first. */
  organizations(instanceId: string): string[];
  /** Every recorded profile, of every server (P8.36: what an offline sign-out keeps besides its own server's). */
  all(): LocalProfile[];
}

const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

export function knownProfiles(storage: ProfileRecordStorage | undefined): KnownProfiles {
  const read = (): LocalProfile[] => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(storage?.getItem(KEY) ?? '[]');
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    const out: LocalProfile[] = [];
    for (const e of parsed as unknown[]) {
      const r = e as Partial<LocalProfile> | null;
      if (r && isStr(r.instanceId) && isStr(r.organizationId)) out.push({ instanceId: r.instanceId, organizationId: r.organizationId });
    }
    return out;
  };
  const write = (list: LocalProfile[]): void => {
    try {
      if (list.length === 0) storage?.removeItem(KEY);
      else storage?.setItem(KEY, JSON.stringify(list));
    } catch {
      // Storage full or denied: the record is best effort.
    }
  };
  const same = (a: LocalProfile, b: LocalProfile) => a.instanceId === b.instanceId && a.organizationId === b.organizationId;
  return {
    remember(p) {
      const list = read();
      if (!list.some((x) => same(x, p))) write([...list, { instanceId: p.instanceId, organizationId: p.organizationId }]);
    },
    forget(p) {
      const list = read();
      if (list.some((x) => same(x, p))) write(list.filter((x) => !same(x, p)));
    },
    organizations(instanceId) {
      return read().filter((x) => x.instanceId === instanceId).map((x) => x.organizationId);
    },
    all() {
      return read();
    },
  };
}
