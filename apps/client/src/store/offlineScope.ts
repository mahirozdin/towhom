// SPDX-License-Identifier: AGPL-3.0-only
// Offline cache scope and sync health records (P11.09, UX-13; blueprint §6.4, ADR-0002, docs/architecture/client.md
// "Local storage and offline"). The scope says how far back this device keeps mail it can read offline: message bodies
// and cached attachment bytes of messages received within the last 7 / 30 / 90 / 365 days, or everything ('full'), per
// mailbox. Mail metadata (the list, flags, folders, attachment names) stays for every message sync delivers, so lists
// and search still find older mail; opening an out-of-scope message reads its body through the backend and does not
// keep it. Narrowing the scope purges local copies only: nothing at the provider or on the server changes (I-07).
// Default **[PROPOSED]** 30 days on web and mobile, 90 days on desktop (open-items.md), user-changeable.
import type { PlatformCapabilities } from '../platform/adapter';

export const OFFLINE_SCOPES = [7, 30, 90, 365, 'full'] as const;
export type OfflineScope = (typeof OFFLINE_SCOPES)[number];

export const WEB_MOBILE_SCOPE: OfflineScope = 30;
export const DESKTOP_SCOPE: OfflineScope = 90;
/**
 * Scope of a store whose surface has not stated its default yet (`setOfflineScopeDefault`): keep everything, as before
 * P11.09, so nothing is dropped by a caller that never chose. The app states the surface default when it opens the
 * profile (`defaultOfflineScope(platform.capabilities)`).
 */
export const FALLBACK_SCOPE: OfflineScope = 'full';

const DAY_MS = 86_400_000;

export function isOfflineScope(v: unknown): v is OfflineScope {
  return (OFFLINE_SCOPES as readonly unknown[]).includes(v);
}

/** The surface's default: desktop (a tray process, Electron) keeps more than web and mobile. */
export function defaultOfflineScope(caps: Pick<PlatformCapabilities, 'tray'>): OfflineScope {
  return caps.tray ? DESKTOP_SCOPE : WEB_MOBILE_SCOPE;
}

/** Oldest kept receive time for `scope` at `now` (ISO), or null when everything is kept. */
export function scopeCutoff(scope: OfflineScope, now: Date): string | null {
  return scope === 'full' ? null : new Date(now.getTime() - scope * DAY_MS).toISOString();
}

/** True when `next` keeps less than `prev` (choosing it removes local copies). */
export function isNarrower(next: OfflineScope, prev: OfflineScope): boolean {
  if (next === prev || next === 'full') return false;
  return prev === 'full' || next < prev;
}

/** Stored form: days, or null for 'full'. */
export const scopeToDays = (s: OfflineScope): number | null => (s === 'full' ? null : s);
export function scopeFromDays(v: unknown, fallback: OfflineScope): OfflineScope {
  if (v === null) return 'full';
  const n = Number(v);
  return isOfflineScope(n) ? n : fallback;
}

/** One mailbox's scope and what this device holds of it. */
export interface MailboxScope {
  accountId: string;
  scope: OfflineScope;
  /** False when the mailbox follows the surface default. */
  explicit: boolean;
  /** Messages whose body this device keeps for offline reading. */
  cachedBodies: number;
  /** Bytes of cached bodies and attachment copies. */
  cachedBytes: number;
}

/** What a scope change removes (or would remove) from this device. */
export interface ScopeChange {
  accountId: string;
  scope: OfflineScope;
  purgedBodies: number;
  purgedBytes: number;
}

/** Why the last sync attempt of a mailbox did not finish. */
export type SyncProblem = 'offline' | 'server_unavailable' | 'signed_out' | 'error';
export const SYNC_PROBLEMS: readonly SyncProblem[] = ['offline', 'server_unavailable', 'signed_out', 'error'];

export interface SyncResult {
  ok: boolean;
  /** When the attempt ended (ISO). */
  at: string;
  problem?: SyncProblem;
}

/** The stored health of one mailbox's sync. */
export interface SyncHealthRecord {
  accountId: string;
  /** Last run that read the change feed to its end; null = never on this device. */
  lastSuccessAt: string | null;
  lastAttemptAt: string;
  /** Problem of the last attempt; null when it succeeded. */
  problem: SyncProblem | null;
}
