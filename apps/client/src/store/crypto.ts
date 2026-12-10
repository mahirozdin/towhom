// SPDX-License-Identifier: AGPL-3.0-only
// At-rest encryption of the local store (ADR-0002, decided in G-02 / P1.05), on the official SQLite WASM build:
//   - every text the cache holds (envelope, body, folder name, participant, draft, pending-action payload) is one
//     AES-GCM-256 blob with a random 96-bit IV; the additional data binds it to its table and row, so a blob copied
//     to another row or table does not decrypt;
//   - the FTS5 index only receives keyed hashes of the searchText.ts tokens (HMAC-SHA-256, 80 bits, hex);
//   - both keys are non-extractable WebCrypto keys, one pair per local profile (keyStore.ts). Dropping them is the
//     crypto-erase: nothing written under them decrypts or matches a query again.
import { tokens } from './searchText';

export interface LocalKeys {
  enc: CryptoKey;
  mac: CryptoKey;
}

const te = new TextEncoder();
const td = new TextDecoder();
const IV_BYTES = 12;

export async function generateLocalKeys(): Promise<LocalKeys> {
  const enc = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const mac = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return { enc, mac };
}

const aad = (scope: string) => te.encode(`towhom:local:v1:${scope}`);

/** Encrypts a UTF-8 text for one table row (`scope` = "<table>:<row key>"). */
export async function seal(keys: LocalKeys, scope: string, plain: string): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(scope) }, keys.enc, te.encode(plain)));
  const out = new Uint8Array(IV_BYTES + ct.length);
  out.set(iv);
  out.set(ct, IV_BYTES);
  return out;
}

/** Decrypts a blob written by `seal` for the same scope; throws when the key or the scope differs. */
export async function unseal(keys: LocalKeys, scope: string, sealed: Uint8Array): Promise<string> {
  const blob = new Uint8Array(sealed);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: blob.subarray(0, IV_BYTES), additionalData: aad(scope) },
    keys.enc,
    blob.subarray(IV_BYTES),
  );
  return td.decode(plain);
}

export async function sealJson(keys: LocalKeys, scope: string, value: unknown): Promise<Uint8Array> {
  return seal(keys, scope, JSON.stringify(value));
}

export async function unsealJson<T>(keys: LocalKeys, scope: string, blob: Uint8Array): Promise<T> {
  return JSON.parse(await unseal(keys, scope, blob)) as T;
}

/** Keyed token hashes with an in-memory cache (the cache never reaches storage). */
export class TokenHasher {
  private readonly cache = new Map<string, string>();
  constructor(private readonly mac: CryptoKey) {}

  private async sign(t: string): Promise<void> {
    const d = new Uint8Array(await crypto.subtle.sign('HMAC', this.mac, te.encode(t)));
    let hex = '';
    for (let i = 0; i < 10; i++) hex += (d[i] ?? 0).toString(16).padStart(2, '0');
    this.cache.set(t, hex);
  }

  async many(list: string[]): Promise<string[]> {
    const missing = [...new Set(list.filter((t) => !this.cache.has(t)))];
    await Promise.all(missing.map((t) => this.sign(t)));
    return list.map((t) => this.cache.get(t) ?? '');
  }

  /** What an FTS5 column receives for `text`: its hashed tokens joined by spaces. */
  async column(text: string): Promise<string> {
    return (await this.many(tokens(text))).join(' ');
  }
}
