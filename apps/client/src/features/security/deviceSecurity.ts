// SPDX-License-Identifier: AGPL-3.0-only
// Device security (P12.07; threat model "device theft / shared browser", ADR-0002):
//   - sessions: the member's signed-in devices from `GET /v1/sessions`, each revocable with
//     `DELETE /v1/sessions/{id}` (`current` signs this device out at the backend, so a copied token dies too);
//   - app lock (optional): a passcode this device checks before showing the signed-in app again after the member
//     was idle. Only a salted PBKDF2-SHA-256 hash is kept, per server, in this device's storage; the passcode
//     itself is never stored or sent. After MAX_UNLOCK_ATTEMPTS wrong tries the app signs out instead. It guards an
//     unattended open app; it is not encryption (the local cache keys are ADR-0002's);
//   - "public computer" mode: chosen on the sign-in screen and carried through the redirect in the pending-login
//     (session) storage; the sign-in uses a one-off device ID that is never stored, the local store opens in memory
//     only (`openSessionStore` in src/store/client.ts; the app shell mounts the store in P12.13, ADR-0022), the
//     app lock is not offered (it would leave a record), and nothing survives sign-out or closing the tab.
import type { ApiClient, DeviceSession, SessionRevoked } from '../../generated/api';
import type { DevicePlatform } from '../../platform/adapter';
import type { KeyValueStorage } from '../../session/serverAddress';
import { sessionStoreOptions } from '../../store/client';
import type { Device } from '../../session/signIn';

// ---------------------------------------------------------------------------------------------------- sessions

export type SessionsApi = Pick<ApiClient, 'listSessions' | 'revokeSession'>;

export interface SessionsSource {
  /** The member's live sessions, newest first; `current` marks this device's. */
  list(signal?: AbortSignal): Promise<DeviceSession[]>;
  /** Revokes a session by ID, or this device's with `current`. */
  revoke(sessionId: string): Promise<SessionRevoked>;
}

export interface SessionsSourceOptions {
  /** Idempotency-Key source (default: a random UUID per call). */
  newKey?: () => string;
}

export function createSessionsSource(api: SessionsApi, o: SessionsSourceOptions = {}): SessionsSource {
  const newKey = o.newKey ?? (() => crypto.randomUUID());
  return {
    list: async (signal) => (await api.listSessions(signal ? { signal } : {})).sessions,
    revoke: (sessionId) => api.revokeSession({ sessionId, idempotencyKey: newKey() }),
  };
}

/** How a revoke ended: `not_found` means the session is already gone, which is what the member wanted. */
export function revokeOutcome(e: unknown): 'revoked' | 'failed' {
  return (e as { code?: unknown } | null)?.code === 'not_found' ? 'revoked' : 'failed';
}

// ---------------------------------------------------------------------------------------------------- app lock

/** Wrong passcodes before the app signs out instead of asking again. */
export const MAX_UNLOCK_ATTEMPTS = 5;
/** Shortest passcode accepted. */
export const MIN_PASSCODE_LENGTH = 4;
/** Idle minutes the member can choose before the app locks. */
export const IDLE_CHOICES = [1, 5, 15, 60] as const;
export type IdleMinutes = (typeof IDLE_CHOICES)[number];
export const DEFAULT_IDLE_MINUTES: IdleMinutes = 5;
/** PBKDF2-SHA-256 iterations (OWASP password storage guidance). */
export const PBKDF2_ITERATIONS = 600_000;

const LOCK_KEY_PREFIX = 'towhom.appLock.';
/** Beside the record: wrong codes since the last right one (P20.03), so a reload never gives new tries. */
const WRONG_KEY_PREFIX = 'towhom.appLockWrong.';

/** What this device keeps for the app lock of one server: a salted hash, never the passcode. */
export interface AppLockRecord {
  readonly v: 1;
  readonly salt: string;
  readonly hash: string;
  readonly iterations: number;
  readonly idleMinutes: IdleMinutes;
}

/** P20.18: `unreadable` is a record that is there (or may be) but cannot be used; it never counts as no lock. */
export type AppLockState = 'off' | 'on' | 'unreadable';

const HASH_BYTES = 32;

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function derive(passcode: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(passcode.normalize('NFC')), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations }, key, 256);
  return new Uint8Array(bits);
}

/** Constant-time comparison of two equal-length byte strings. */
function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

/** The bytes of a stored value; none when it is not base64. */
function decoded(v: unknown): Uint8Array {
  try {
    return typeof v === 'string' ? unb64(v) : new Uint8Array(0);
  } catch {
    return new Uint8Array(0);
  }
}

function isIdle(v: unknown): v is IdleMinutes {
  return (IDLE_CHOICES as readonly unknown[]).includes(v);
}

export type PasscodeProblem = 'too_short' | 'mismatch';

/** Why a new passcode (typed twice) is refused, or null. */
export function passcodeProblem(passcode: string, repeat: string): PasscodeProblem | null {
  if ([...passcode].length < MIN_PASSCODE_LENGTH) return 'too_short';
  if (passcode !== repeat) return 'mismatch';
  return null;
}

/** The app lock settings of one server on this device (`instanceId` keeps servers apart, ADR-0002). */
export class AppLockStore {
  private readonly key: string;
  private readonly wrongKey: string;

  constructor(
    private readonly storage: KeyValueStorage | undefined,
    instanceId: string,
    private readonly iterations: number = PBKDF2_ITERATIONS,
  ) {
    this.key = LOCK_KEY_PREFIX + instanceId;
    this.wrongKey = WRONG_KEY_PREFIX + instanceId;
  }

  private read(): AppLockRecord | 'off' | 'unreadable' {
    try {
      const raw = this.storage?.getItem(this.key) ?? null;
      if (raw === null) return 'off';
      const r = JSON.parse(raw) as Partial<AppLockRecord>;
      if (r.v !== 1 || decoded(r.salt).length === 0 || decoded(r.hash).length !== HASH_BYTES || !Number.isInteger(r.iterations)
        || (r.iterations ?? 0) < 1 || !isIdle(r.idleMinutes)) return 'unreadable';
      return r as AppLockRecord;
    } catch {
      return 'unreadable';
    }
  }

  /** The stored record; null without a usable one (`state` says which: no lock, or one that cannot be read). */
  load(): AppLockRecord | null {
    const r = this.read();
    return typeof r === 'string' ? null : r;
  }

  state(): AppLockState {
    const r = this.read();
    return typeof r === 'string' ? r : 'on';
  }

  enabled(): boolean {
    return this.state() === 'on';
  }

  /** Turns the lock on (or changes the passcode, or replaces an unreadable record); false when this device cannot keep it (blocked storage). */
  async enable(passcode: string, idleMinutes: IdleMinutes = DEFAULT_IDLE_MINUTES): Promise<boolean> {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const hash = await derive(passcode, salt, this.iterations);
    const record: AppLockRecord = { v: 1, salt: b64(salt), hash: b64(hash), iterations: this.iterations, idleMinutes };
    try {
      this.storage?.setItem(this.key, JSON.stringify(record));
    } catch {
      return false;
    }
    this.clearWrong();
    return this.storage !== undefined;
  }

  /** Changes how long the app waits before locking. */
  setIdleMinutes(idleMinutes: IdleMinutes): void {
    const r = this.load();
    if (!r) return;
    try {
      this.storage?.setItem(this.key, JSON.stringify({ ...r, idleMinutes }));
    } catch {
      // Blocked storage: the old value stays.
    }
  }

  disable(): void {
    try {
      this.storage?.removeItem(this.key);
    } catch {
      // Blocked storage held nothing to remove.
    }
    this.clearWrong();
  }

  /** Wrong codes since the last right one, a sign-in or a change of the lock. */
  wrongCodes(): number {
    try {
      const n = Number(this.storage?.getItem(this.wrongKey) ?? 0);
      return Number.isInteger(n) && n > 0 ? n : 0;
    } catch {
      return 0;
    }
  }

  /** Uses up one try and returns how many are used; counted before the check, so closing the page saves none. */
  countWrong(): number {
    const n = this.wrongCodes() + 1;
    try {
      this.storage?.setItem(this.wrongKey, String(n));
    } catch {
      // Blocked storage: the lock screen counts in memory.
    }
    return n;
  }

  clearWrong(): void {
    try {
      this.storage?.removeItem(this.wrongKey);
    } catch {
      // Blocked storage held no count.
    }
  }

  /** Whether `passcode` unlocks; false without a lock. */
  async verify(passcode: string): Promise<boolean> {
    const r = this.load();
    if (!r) return false;
    return same(await derive(passcode, unb64(r.salt), r.iterations), unb64(r.hash));
  }
}

/** Whether an app idle since `lastActivity` (ms) must be locked at `now` (ms). */
export function idleExpired(lastActivity: number, now: number, idleMinutes: IdleMinutes): boolean {
  return now - lastActivity >= idleMinutes * 60_000;
}

// ---------------------------------------------------------------------------------------------- public computer

/** Pending-login (session storage) key carrying the "public computer" choice through the sign-in redirect. */
export const PUBLIC_COMPUTER_KEY = 'towhom.publicComputer';

/** Remembers the choice for the sign-in about to start (session storage only; gone when the tab closes). */
export function rememberPublicComputer(pending: KeyValueStorage, on: boolean): void {
  try {
    if (on) pending.setItem(PUBLIC_COMPUTER_KEY, '1');
    else pending.removeItem(PUBLIC_COMPUTER_KEY);
  } catch {
    // Blocked storage: the sign-in continues as a normal one.
  }
}

/** Whether the sign-in being completed was started in "public computer" mode. */
export function publicComputerChosen(pending: KeyValueStorage | undefined): boolean {
  try {
    return pending?.getItem(PUBLIC_COMPUTER_KEY) === '1';
  } catch {
    return false;
  }
}

/** A one-off device for a "public computer" sign-in: a fresh ID that is never written to storage. */
export function publicDeviceIdentity(platform: DevicePlatform, newId: () => string = () => crypto.randomUUID()): Device {
  return { id: newId(), platform };
}

/**
 * How the local store opens for this session: in memory only on a public computer (ADR-0002). The store layer's
 * `openSessionStore` applies it; the app shell's store open (P12.13, ADR-0022) goes through that function.
 */
export function localStoreOptions(publicComputer: boolean): { persistent: boolean } {
  return sessionStoreOptions(publicComputer);
}
