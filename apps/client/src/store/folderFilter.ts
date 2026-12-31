// SPDX-License-Identifier: AGPL-3.0-only
// The filter of a user's folder on the client (P25.02; ADR-0037, contracts/folder-schema/, docs/product/folders.md): reading a
// definition, and whether it lets a message in. `backend/crates/domain/src/folder.rs` has the same functions, and both sides run
// the same example files; neither may differ from them. What operations change: folderOperations.ts. Pure: no DOM, no I/O, no clock;
// no model runs and no value is a pattern (I-02). Nothing here names a provider action (I-07).
//
// A definition is the plain JSON document in its canonical form, never changed in place. Times are `YYYY-MM-DDTHH:MM:SSZ`, so
// their order is that of the texts.
//
// A key or field this version does not know is kept as it came and makes the smallest part around it unknown: a value makes its
// row unknown, a row its card, and a key of the filter itself the whole filter. Unknown lets nothing in, and under "Except" it
// lets nothing through.
//
// A filter holds addresses and words of the user: errors carry a code and a path of keys and indices only.
import { parseMailbox } from '../reader/sender';
import { foldText } from './searchText';

export { nameKey } from './folderGroups';

/** `x-towhom-limits` of the schema (tests/folder-filter.test.ts compares them). */
export const FOLDER_LIMITS = {
  max_definition_bytes: 64 * 1024,
  max_json_depth: 16,
  max_senders: 500,
  max_cards: 16,
  max_rows: 8,
  max_values: 50,
  max_size_bytes: Number.MAX_SAFE_INTEGER,
  max_address_chars: 254,
  max_domain_chars: 253,
  max_folders: 200,
  max_name_chars: 80,
  max_pinned: 8,
} as const;

/** The codes of the server. `duplicate_key` and `json_too_deep` are never given here: `JSON.parse` does not tell them. */
export const DEFINITION_ERRORS = [
  'too_large', 'syntax', 'json_too_deep', 'duplicate_key', 'unknown_key', 'missing_key', 'wrong_type', 'unknown_field',
  'invalid_value', 'invalid_address', 'invalid_domain', 'invalid_text', 'empty_card', 'empty_row', 'duplicate_value',
  'duplicate_id', 'value_in_both', 'sender_only_card', 'too_many_senders', 'too_many_cards', 'too_many_rows',
  'too_many_values', 'account_not_granted',
] as const;
export type DefinitionErrorCode = (typeof DEFINITION_ERRORS)[number];

/** Where something is wrong: '' for the document, then `/key` and `/index` parts. */
export interface DefinitionProblem {
  code: DefinitionErrorCode;
  path: string;
}

export class DefinitionError extends Error implements DefinitionProblem {
  constructor(readonly code: DefinitionErrorCode, readonly path: string) {
    super(`invalid folder definition at '${path}': ${code}`);
    this.name = 'DefinitionError';
  }
}

/** From `after` (included) to `before` (not included); without both, always. */
export interface Window {
  readonly after?: string;
  readonly before?: string;
}
/** An address, or a domain with its subdomains, in canonical form. */
export interface Sender {
  readonly kind: 'address' | 'domain';
  readonly value: string;
}
export type SenderEntry = Sender & Window;
/** One condition; its values are joined by "or". */
export type Row =
  | { readonly field: 'from' | 'to_cc'; readonly any: readonly Sender[] }
  | { readonly field: 'subject'; readonly any: readonly string[] }
  | { readonly field: 'has_attachment'; readonly is: boolean }
  | { readonly field: 'size'; readonly larger_than: number }
  | { readonly field: 'account'; readonly any: readonly string[] };
/** Rows joined by "and"; cards are joined by "or else". */
export interface Card extends Window {
  readonly id: string;
  readonly rows: readonly Row[];
}
export type ExceptRow = Row & Window & { readonly id: string };
/** Known parts are as typed. Only a definition that is `editable` holds nothing else. */
export interface FolderDefinition {
  readonly version: 1;
  readonly senders: readonly SenderEntry[];
  readonly cards: readonly Card[];
  readonly except: { readonly senders: readonly SenderEntry[]; readonly rows: readonly ExceptRow[] };
}

/** The filter of a folder that holds only what the user moves there. */
export const EMPTY_DEFINITION: FolderDefinition = { version: 1, senders: [], cards: [], except: { senders: [], rows: [] } };

export interface ParsedDefinition {
  definition: FolderDefinition;
  /** False when a newer version wrote something in it that this one does not know. */
  editable: boolean;
  /** What is written back: the canonical text, or the text as it came when it is not editable. */
  text: string;
}

type Obj = Readonly<Record<string, unknown>>;

const ROOT_KEYS = ['version', 'senders', 'cards', 'except'];
const EXCEPT_KEYS = ['senders', 'rows'];
const WINDOW_KEYS = ['after', 'before'];
const SENDER_KEYS = ['kind', 'value'];
const ENTRY_KEYS = [...SENDER_KEYS, ...WINDOW_KEYS];
const CARD_KEYS = ['id', ...WINDOW_KEYS, 'rows'];
const EXCEPT_ROW_KEYS = ['id', ...WINDOW_KEYS];
/** The fields of a row in the order of the schema, and the key that holds the value. */
const VALUE_KEY = new Map([
  ['from', 'any'], ['to_cc', 'any'], ['subject', 'any'], ['has_attachment', 'is'], ['size', 'larger_than'], ['account', 'any'],
]);
export const FILTER_FIELDS: readonly string[] = [...VALUE_KEY.keys()];

const knows = (o: object, keys: readonly string[]) => Object.keys(o).every((k) => keys.includes(k));
/** Whether every part of the row is known. `more`: the keys it may have beside field and value. */
function knowsRow(row: Row, more: readonly string[] = []): boolean {
  const key = VALUE_KEY.get(row.field);
  return key !== undefined && knows(row, ['field', key, ...more])
    && ((row.field !== 'from' && row.field !== 'to_cc') || row.any.every((s) => knows(s, SENDER_KEYS)));
}
/** Whether the entry of a sender list has only known keys. */
export const knowsEntry = (e: SenderEntry) => knows(e, ENTRY_KEYS);

// ── Text rules, the same on the server ─────────────────────────────────────────────────────────────────────────────

/** White space of a filter value: that of `trim()` and U+0085, which only the server's language counts. */
const SPACE = /[\s\u0085]/;
function trimmed(s: string): string {
  let [from, to] = [0, s.length];
  while (from < to && SPACE.test(s.charAt(from))) from += 1;
  while (from < to && SPACE.test(s.charAt(to - 1))) to -= 1;
  return s.slice(from, to);
}
const DOMAIN_TEXT = /^[\p{L}\p{M}0-9.-]+$/u;
const NOT_IN_LOCAL_PART = /[\s\p{Cc}"\\<>,;*()]/u;
const NOT_IN_MAIL_ADDRESS = /[\s\u0085@<>]/;

/** At least two labels, none empty, and a last one that `URL` does not take for a part of an IPv4 address. */
function labelsOk(s: string): boolean {
  const labels = s.split('.');
  return labels.length > 1 && !labels.includes('') && !/^(?:\d+|0x[\da-f]*)$/i.test(labels.at(-1) ?? '');
}

/** RFC 3492: the text behind the part of a label after "xn--", or null. */
function punycodeDecode(label: string): string | null {
  const cut = label.lastIndexOf('-');
  const out = [...label.slice(0, Math.max(cut, 0))].map((c) => c.charCodeAt(0));
  let [n, i, bias] = [128, 0, 72];
  for (let at = cut + 1; at < label.length;) {
    const from = i;
    for (let [weight, k] = [1, 36]; ; k += 36) {
      const digit = 'abcdefghijklmnopqrstuvwxyz0123456789'.indexOf(label.charAt(at) || '?');
      at += 1;
      if (digit < 0) return null;
      i += digit * weight;
      const threshold = Math.min(Math.max(k - bias, 1), 26);
      if (digit < threshold) break;
      weight *= 36 - threshold;
    }
    const count = out.length + 1;
    let delta = Math.floor((i - from) / (from === 0 ? 700 : 2));
    delta += Math.floor(delta / count);
    let k = 0;
    for (; delta > 455; k += 36) delta = Math.floor(delta / 35);
    bias = k + Math.floor((36 * delta) / (delta + 38));
    n += Math.floor(i / count);
    i %= count;
    if (n > 0x10ffff) return null;
    out.splice(i, 0, n);
    i += 1;
  }
  return String.fromCodePoint(...out);
}

/** `URL` of some engines lets any "xn--" label through, the server only one that its own text gives back. */
function realPunycode(label: string): boolean {
  if (!label.startsWith('xn--')) return true;
  const decoded = punycodeDecode(label.slice(4));
  return decoded !== null && asciiHost(`${decoded}.a`) === `${label}.a`;
}

/** A label of a canonical domain as people write it. */
export const writtenLabel = (label: string): string => (label.startsWith('xn--') ? punycodeDecode(label.slice(4)) ?? label : label);

function asciiHost(host: string): string | null {
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return null;
  }
}

/**
 * A domain in lower-case ASCII, or null. Checked before the mapping, because `URL` accepts and drops too much ("1.2" is
 * "1.0.0.2", a port is lost), and again after it, because a mark can vanish and leave an empty label.
 */
export function canonicalDomain(text: string): string | null {
  const s = trimmed(text);
  if (s.length > FOLDER_LIMITS.max_definition_bytes || !DOMAIN_TEXT.test(s) || !labelsOk(s)) return null;
  const host = asciiHost(s);
  return host !== null && labelsOk(host) && host.length <= FOLDER_LIMITS.max_domain_chars
    && host.split('.').every((l) => l.length <= 63 && realPunycode(l)) ? host : null;
}

/** Composed again after lower case, because some capitals have a composed form only in lower case. */
const localPart = (s: string) => s.normalize('NFC').toLowerCase().normalize('NFC');

/** An address in canonical form, or null. `normalizeAddress` keys correspondents and lets more through. */
export function canonicalAddress(text: string): string | null {
  const s = trimmed(text);
  const at = s.indexOf('@');
  if (at < 0 || trimmed(s.slice(at + 1)) !== s.slice(at + 1)) return null;
  const local = localPart(s.slice(0, at));
  const chars = [...local].length;
  const host = canonicalDomain(s.slice(at + 1));
  if (chars < 1 || chars > 64 || NOT_IN_LOCAL_PART.test(local) || host === null) return null;
  return chars + 1 + host.length <= FOLDER_LIMITS.max_address_chars ? `${local}@${host}` : null;
}

/** What the user typed as a value of a filter, or null when it is none. */
export function senderOf(kind: Sender['kind'], text: string): Sender | null {
  const value = kind === 'address' ? canonicalAddress(text) : canonicalDomain(text);
  return value === null ? null : { kind, value };
}

/** A time cut to whole seconds: the store keeps no more of `received_at`. */
export const wholeSecond = (time: string) => `${time.slice(0, 19)}Z`;

function isInstant(s: string): boolean {
  const ms = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(s) ? Date.parse(s) : NaN;
  return ms >= 0 && new Date(ms).toISOString() === s.replace('Z', '.000Z'); // a day that does not exist comes back as another
}

// ── Times ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const start = (w: Window) => w.after ?? '';
const end = (w: Window) => w.before ?? '~'; // after every digit
export const holds = (w: Window, t: string) => start(w) <= t && t < end(w);
export const overlaps = (a: Window, b: Window) => start(a) < end(b) && start(b) < end(a);
/** Overlapping, or one starts where the other ends. */
export const touches = (a: Window, b: Window) => start(a) <= end(b) && start(b) <= end(a);
export const windowOf = (after: string | undefined, before: string | undefined): Window =>
  ({ ...(after === undefined ? {} : { after }), ...(before === undefined ? {} : { before }) });
/** Nothing is in it. */
export const isEmpty = (w: Window) => start(w) >= end(w);

export const sameSender = (a: Sender, b: Sender) => a.kind === b.kind && a.value === b.value;
const sameAtATime = (list: readonly SenderEntry[], e: SenderEntry) => list.some((o) => sameSender(o, e) && overlaps(o, e));

// ── Reading ────────────────────────────────────────────────────────────────────────────────────────────────────────

const ID = /^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const LONE_SURROGATE = /\p{Cs}/u;

function fail(code: DefinitionErrorCode, path: string): never {
  throw new DefinitionError(code, path);
}
const need = (o: Obj, key: string, path: string) => (Object.hasOwn(o, key) ? o[key] : fail('missing_key', `${path}/${key}`));
const list = (v: unknown, path: string): readonly unknown[] => (Array.isArray(v) ? v : fail('wrong_type', path));
function text(v: unknown, path: string): string {
  if (typeof v !== 'string') fail('wrong_type', path);
  return LONE_SURROGATE.test(v) ? fail('syntax', '') : v; // the server cannot read such a document
}
/** `known` in the place of what was read; keys that are not known stay where they were. */
function whole(raw: Obj, known: Obj): Obj {
  if (Object.keys(raw).every((k) => Object.hasOwn(known, k))) return known;
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Object.hasOwn(known, k) ? known[k] : v]));
}

/**
 * One reading. With `accounts` as the server reads what a client sends: grants and limits count, and an unknown part is refused.
 * With null as it reads what it stored: an undo may have left more than a user can save, and a grant may have ended.
 */
class Reader {
  /** Something in it was not known. */
  unknown = false;
  private readonly ids = new Set<string>();

  constructor(private readonly accounts: ReadonlySet<string> | null) {}

  definition(v: unknown): Obj {
    const o = this.object(v, ROOT_KEYS, '');
    const version = need(o, 'version', '');
    if (version !== 1) fail(typeof version === 'number' ? 'invalid_value' : 'wrong_type', '/version');
    const senders = list(need(o, 'senders', ''), '/senders');
    this.atMost(senders.length, FOLDER_LIMITS.max_senders, 'too_many_senders', '/senders');
    const cards = list(need(o, 'cards', ''), '/cards');
    this.atMost(cards.length, FOLDER_LIMITS.max_cards, 'too_many_cards', '/cards');
    const except = this.object(need(o, 'except', ''), EXCEPT_KEYS, '/except');
    const out = list(need(except, 'senders', '/except'), '/except/senders');
    this.atMost(senders.length + out.length, FOLDER_LIMITS.max_senders, 'too_many_senders', '/except/senders');
    const rows = list(need(except, 'rows', '/except'), '/except/rows');
    this.atMost(rows.length, FOLDER_LIMITS.max_rows, 'too_many_rows', '/except/rows');

    const readSenders = this.senderList(senders, '/senders');
    const readCards = cards.map((c, i) => this.card(c, `/cards/${i}`));
    const readOut = this.senderList(out, '/except/senders');
    readOut.forEach((e, i) => {
      if (sameAtATime(readSenders, e)) fail('value_in_both', `/except/senders/${i}`);
    });
    const readRows = rows.map((r, i) => this.exceptRow(r, `/except/rows/${i}`));
    return whole(o, { version, senders: readSenders, cards: readCards, except: whole(except, { senders: readOut, rows: readRows }) });
  }

  private object(v: unknown, keys: readonly string[], path: string): Obj {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) fail('wrong_type', path);
    if (!knows(v, keys)) this.notKnown('unknown_key', path);
    return v as Obj;
  }

  private notKnown(code: DefinitionErrorCode, path: string): void {
    if (this.accounts !== null) fail(code, path);
    this.unknown = true;
  }

  private atMost(n: number, max: number, code: DefinitionErrorCode, path: string): void {
    if (this.accounts !== null && n > max) fail(code, path);
  }

  private senderList(items: readonly unknown[], path: string): SenderEntry[] {
    const out: SenderEntry[] = [];
    items.forEach((item, i) => {
      const p = `${path}/${i}`;
      const o = this.object(item, ENTRY_KEYS, p);
      const entry = whole(o, { ...this.sender(o, p), ...this.window(o, p) }) as unknown as SenderEntry;
      if (sameAtATime(out, entry)) fail('duplicate_value', p);
      out.push(entry);
    });
    return out;
  }

  private sender(o: Obj, path: string): Sender {
    const kind = text(need(o, 'kind', path), `${path}/kind`);
    const value = text(need(o, 'value', path), `${path}/value`);
    if (kind !== 'address' && kind !== 'domain') fail('invalid_value', `${path}/kind`);
    return senderOf(kind, value) ?? fail(kind === 'address' ? 'invalid_address' : 'invalid_domain', `${path}/value`);
  }

  private window(o: Obj, path: string): Window {
    const time = (key: string) => {
      if (!Object.hasOwn(o, key)) return undefined;
      const s = text(o[key], `${path}/${key}`);
      return isInstant(s) ? s : fail('invalid_value', `${path}/${key}`);
    };
    const w = windowOf(time('after'), time('before'));
    return isEmpty(w) ? fail('invalid_value', `${path}/before`) : w;
  }

  private id(o: Obj, path: string): string {
    const id = text(need(o, 'id', path), `${path}/id`).toLowerCase();
    if (!ID.test(id)) fail('invalid_value', `${path}/id`);
    if (this.ids.has(id)) fail('duplicate_id', `${path}/id`);
    this.ids.add(id);
    return id;
  }

  private card(v: unknown, path: string): Obj {
    const o = this.object(v, CARD_KEYS, path);
    const id = this.id(o, path);
    const window = this.window(o, path);
    const items = list(need(o, 'rows', path), `${path}/rows`);
    const known = knows(o, CARD_KEYS); // what a new key says can stand for the rows
    if (known && items.length === 0) fail('empty_card', `${path}/rows`);
    this.atMost(items.length, FOLDER_LIMITS.max_rows, 'too_many_rows', `${path}/rows`);
    const rows = items.map((r, i) => {
      const raw = this.plain(r, `${path}/rows/${i}`);
      return whole(raw, this.row(raw, [], `${path}/rows/${i}`)) as unknown as Row;
    });
    if (known && rows.every((r) => r.field === 'from' && knowsRow(r))) fail('sender_only_card', `${path}/rows`);
    return whole(o, { id, ...window, rows });
  }

  private exceptRow(v: unknown, path: string): Obj {
    const o = this.plain(v, path);
    const row = this.row(o, EXCEPT_ROW_KEYS, path);
    if (row.field === 'from') fail('sender_only_card', `${path}/field`);
    return whole(o, { id: this.id(o, path), ...this.window(o, path), ...row });
  }

  private plain(v: unknown, path: string): Obj {
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : fail('wrong_type', path);
  }

  /** Field and value; nothing when the row holds something unknown, for then its value can be of another kind. */
  private row(o: Obj, more: readonly string[], path: string): Obj {
    const field = text(need(o, 'field', path), `${path}/field`);
    const key = VALUE_KEY.get(field);
    if (key === undefined) {
      this.notKnown('unknown_field', `${path}/field`);
      return {};
    }
    this.object(o, [...more, 'field', key], path);
    if (!knows(o, [...more, 'field', key])) return {};
    return { field, [key]: this.value(field, need(o, key, path), `${path}/${key}`) };
  }

  private value(field: string, v: unknown, path: string): unknown {
    switch (field) {
      case 'has_attachment':
        return typeof v === 'boolean' ? v : fail('wrong_type', path);
      case 'size':
        if (typeof v !== 'number') fail('wrong_type', path);
        return Number.isSafeInteger(v) && v >= 0 ? v : fail('invalid_value', path);
      case 'subject':
        return this.values(v, path, (t, p) => subjectText(text(t, p)) ?? fail('invalid_text', p), foldText);
      case 'account':
        return this.values(v, path, (t, p) => {
          // A malformed ID and one that is not granted fail alike, as on the server.
          const id = text(t, p).toLowerCase();
          return ID.test(id) && (this.accounts?.has(id) ?? true) ? id : fail('account_not_granted', p);
        }, (id) => id);
      default:
        return this.values(v, path, (t, p) => {
          const o = this.object(t, SENDER_KEYS, p);
          return whole(o, { ...this.sender(o, p) }) as unknown as Sender;
        }, (s) => `${s.kind}:${s.value}`);
    }
  }

  /** The values of a row, each once; two are the same when their keys are. */
  private values<T>(v: unknown, path: string, one: (v: unknown, path: string) => T, keyOf: (value: T) => string): T[] {
    const items = list(v, path);
    if (items.length === 0) fail('empty_row', path);
    this.atMost(items.length, FOLDER_LIMITS.max_values, 'too_many_values', path);
    const seen = new Set<string>();
    return items.map((item, i) => {
      const value = one(item, `${path}/${i}`);
      const key = keyOf(value);
      if (seen.has(key)) fail('duplicate_value', `${path}/${i}`);
      seen.add(key);
      return value;
    });
  }
}

/** A text that folds to nothing (a lone accent) would be in every subject. */
function subjectText(s: string): string | null {
  const t = trimmed(s);
  return foldText(t) === '' || /\p{Cc}/u.test(t) ? null : t;
}

function read(source: string, reader: Reader): FolderDefinition {
  let json: unknown;
  try {
    json = JSON.parse(source);
  } catch {
    fail('syntax', '');
  }
  return reader.definition(json) as unknown as FolderDefinition;
}

export const definitionText = (d: FolderDefinition) => JSON.stringify(d);
export const byteLength = (s: string) => new TextEncoder().encode(s).length;

/** Reads a definition of the server. Throws a `DefinitionError` for one that no version could have written. */
export function parseDefinition(source: string): ParsedDefinition {
  const reader = new Reader(null);
  const definition = read(source, reader);
  return { definition, editable: !reader.unknown, text: reader.unknown ? source : definitionText(definition) };
}

/** Whether the server would take the text from this user, whose accounts are `accounts`; else its code and where. */
export function validateDefinition(source: string, accounts: ReadonlySet<string>): DefinitionProblem | null {
  try {
    if (byteLength(source) > FOLDER_LIMITS.max_definition_bytes) fail('too_large', '');
    // An international domain is longer in ASCII: what is accepted must be accepted again.
    if (byteLength(definitionText(read(source, new Reader(accounts)))) > FOLDER_LIMITS.max_definition_bytes) fail('too_large', '');
    return null;
  } catch (e) {
    if (e instanceof DefinitionError) return { code: e.code, path: e.path };
    throw e;
  }
}

// ── Evaluation ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** What the store has of a message. What is absent is unknown; '' and [] are known and empty. */
export interface MessageFacts {
  accountId: string;
  receivedAt: string;
  /** The From header, with or without a name. */
  from?: string | undefined;
  toCc?: readonly string[] | undefined;
  subject?: string | undefined;
  hasAttachment?: boolean | undefined;
  size?: number | undefined;
}

/** The facts of one message, read once for all filters. An address stands as every value that takes it, the closest first. */
export interface MailFacts {
  readonly accountId: string;
  readonly receivedAt: string;
  readonly from: readonly string[] | undefined;
  readonly toCc: ReadonlySet<string> | undefined;
  readonly subject: string | undefined;
  readonly hasAttachment: boolean | undefined;
  readonly size: number | undefined;
}

/** The domain and those it lies in, longest first; what is longer than a domain can be is in no filter. */
function domainsOf(host: string): string[] {
  const out: string[] = [];
  for (let at = 0; at >= 0; at = host.indexOf('.', at) + 1 || -1) {
    if (host.length - at <= FOLDER_LIMITS.max_domain_chars) out.push(host.slice(at));
  }
  return out;
}

/** The host is as good as it came: `a@x_y.firma.example` is no value of a filter and still belongs to its domain. */
function mailAddress(raw: string): string[] | null {
  const s = trimmed(raw);
  const at = s.indexOf('@');
  const local = s.slice(0, at);
  const host = s.slice(at + 1);
  if (at < 1 || host === '' || NOT_IN_MAIL_ADDRESS.test(local) || NOT_IN_MAIL_ADDRESS.test(host)) return null;
  const ascii = /^\p{ASCII}+$/u.test(host) ? host.toLowerCase() : canonicalDomain(host);
  return ascii === null ? null : [`${localPart(local)}@${ascii}`, ...domainsOf(ascii)];
}
/** A bare address is read first as it is: `parseMailbox` looks for an address in a text and cuts `o'brien@` short. */
const headerAddress = (raw: string) => mailAddress(raw) ?? mailAddress(parseMailbox(raw).address) ?? [];
/** The address of a From as a filter compares it; null = there is none that can be read. */
export const senderAddress = (raw: string): string | null => canonicalAddress(headerAddress(raw)[0] ?? '');

export function mailFacts(m: MessageFacts): MailFacts {
  return {
    accountId: m.accountId,
    receivedAt: wholeSecond(m.receivedAt),
    from: m.from === undefined ? undefined : headerAddress(m.from),
    toCc: m.toCc === undefined ? undefined : new Set(m.toCc.flatMap(headerAddress)),
    subject: m.subject === undefined ? undefined : foldText(m.subject),
    hasAttachment: m.hasAttachment,
    size: m.size,
  };
}

/** The entry that decided, as the example files write it; `unknown`: a part of the filter itself is not known here. */
export type Decider = `sender:${number}` | `card:${string}` | `except_sender:${number}` | `except_row:${string}` | 'paused' | 'unknown';
export interface Verdict {
  in: boolean;
  /** Null when nothing lets the message in. */
  by: Decider | null;
}

/** Yes, no, or undefined = unknown. */
type Answer = boolean | undefined;
type Test = (m: MailFacts) => Answer;
type Index = ReadonlyMap<string, readonly { i: number; window: Window }[]>;
interface Compiled {
  unknown: boolean;
  senders: Index;
  cards: readonly { id: string; window: Window; rows: readonly Test[] }[];
  exceptSenders: Index;
  exceptRows: readonly { id: string; window: Window; test: Test }[];
  /** Entries under "Except" with something unknown in them. */
  exceptUnknown: readonly { i: number; window: Window }[];
}

const UNKNOWN: Test = () => undefined;

function rowTest(row: Row): Test {
  switch (row.field) {
    case 'from': {
      const values = new Set(row.any.map((s) => s.value)); // an address has an "@", a domain has none
      return (m) => m.from?.some((v) => values.has(v));
    }
    case 'to_cc':
      return (m) => m.toCc && row.any.some((s) => m.toCc?.has(s.value));
    case 'subject': {
      const texts = row.any.map(foldText);
      return (m) => m.subject === undefined ? undefined : texts.some((t) => m.subject?.includes(t));
    }
    case 'has_attachment':
      return (m) => m.hasAttachment === undefined ? undefined : m.hasAttachment === row.is;
    case 'size':
      return (m) => m.size === undefined ? undefined : m.size > row.larger_than;
    case 'account':
      return (m) => row.any.includes(m.accountId);
  }
}

function index(entries: readonly SenderEntry[]): Index {
  const out = new Map<string, { i: number; window: Window }[]>();
  entries.forEach((e, i) => {
    if (knowsEntry(e)) out.set(e.value, [...(out.get(e.value) ?? []), { i, window: e }]);
  });
  return out;
}

/** Texts and domains are prepared once per definition, not once per message. */
const compiled = new WeakMap<FolderDefinition, Compiled>();
function compile(d: FolderDefinition): Compiled {
  let c = compiled.get(d);
  if (c === undefined) {
    c = {
      unknown: !knows(d, ROOT_KEYS) || !knows(d.except, EXCEPT_KEYS),
      senders: index(d.senders),
      cards: d.cards.map((card) => ({
        id: card.id, window: card, rows: knows(card, CARD_KEYS) ? card.rows.map((r) => (knowsRow(r) ? rowTest(r) : UNKNOWN)) : [UNKNOWN],
      })),
      exceptSenders: index(d.except.senders),
      exceptRows: d.except.rows.map((r) => ({ id: r.id, window: r, test: knowsRow(r, EXCEPT_ROW_KEYS) ? rowTest(r) : UNKNOWN })),
      exceptUnknown: d.except.senders.flatMap((e, i) => (knowsEntry(e) ? [] : [{ i, window: e }])),
    };
    compiled.set(d, c);
  }
  return c;
}

/** The closest entry that counts at `t`: the address before its domain, the longer domain first. `rank` 0 is the closest. */
function closest(list: Index, address: readonly string[], t: string): { i: number; rank: number } | null {
  for (const [rank, value] of address.entries()) {
    const entry = list.get(value)?.find((e) => holds(e.window, t));
    if (entry) return { i: entry.i, rank };
  }
  return null;
}

/**
 * Whether the filter lets the message in, and the entry that decided. `pausedAt`: the filter counts only mail received before it.
 * It says nothing about Spam, Trash, Sent or placements; those belong to the query.
 */
export function evaluate(definition: FolderDefinition, m: MailFacts, pausedAt: string | null = null): Verdict {
  const t = m.receivedAt;
  if (pausedAt !== null && t >= wholeSecond(pausedAt)) return { in: false, by: 'paused' };
  const d = compile(definition);
  if (d.unknown) return { in: false, by: 'unknown' };

  const listed = closest(d.senders, m.from ?? [], t);
  const card = listed ? undefined : d.cards.find((c) => holds(c.window, t) && c.rows.every((test) => test(m) === true));
  if (!listed && !card) return { in: false, by: null };

  // A row under "Except" wins over everything, also over an address in the list.
  let unknown: string | undefined;
  for (const r of d.exceptRows) {
    if (!holds(r.window, t)) continue;
    const answer = r.test(m);
    if (answer === true) return { in: false, by: `except_row:${r.id}` };
    if (answer === undefined) unknown ??= r.id;
  }
  // Sender against sender: the closer one wins. A card never wins over a sender under "Except".
  let except: number | undefined;
  if (m.from === undefined) except = definition.except.senders.findIndex((e) => holds(e, t));
  else {
    const e = closest(d.exceptSenders, m.from, t);
    except = e && (!listed || e.rank <= listed.rank) ? e.i : d.exceptUnknown.find((u) => holds(u.window, t))?.i;
  }
  if (except !== undefined && except >= 0) return { in: false, by: `except_sender:${except}` };
  if (unknown !== undefined) return { in: false, by: `except_row:${unknown}` };
  return { in: true, by: listed ? `sender:${listed.i}` : `card:${card?.id ?? ''}` };
}

/**
 * Whether the filter can still take a message that has no headers yet, once they are there (P26.21). What needs more than the headers
 * (`has_attachment`) or is unknown here does not count: it takes nothing at that moment.
 */
export function couldTake(definition: FolderDefinition, m: Pick<MessageFacts, 'accountId' | 'receivedAt' | 'size'>, pausedAt: string | null = null): boolean {
  const facts = mailFacts(m);
  const t = facts.receivedAt;
  const d = compile(definition);
  if (d.unknown || (pausedAt !== null && t >= wholeSecond(pausedAt)) || d.exceptUnknown.some((e) => holds(e.window, t))) return false;
  const later = (r: Row, keys?: Parameters<typeof knowsRow>[1]) => r.field === 'has_attachment' || !knowsRow(r, keys);
  if (definition.except.rows.some((r) => holds(r, t) && (later(r, EXCEPT_ROW_KEYS) || rowTest(r)(facts) === true))) return false;
  return definition.senders.some((e) => holds(e, t) && knowsEntry(e))
    || definition.cards.some((c) => holds(c, t) && knows(c, CARD_KEYS) && c.rows.every((r) => !later(r) && rowTest(r)(facts) !== false));
}

// ── Can it take a sender ───────────────────────────────────────────────────────────────────────────────────────────

const hostOf = (s: Sender) => (s.kind === 'domain' ? s.value : s.value.slice(s.value.lastIndexOf('@') + 1));
/** Whether every mail address `other` stands for is also one of `s`. */
export const covers = (s: Sender, other: Sender) =>
  s.kind === 'address' ? sameSender(s, other) : hostOf(other) === s.value || hostOf(other).endsWith(`.${s.value}`);
const rankOf = (s: Sender) => (s.kind === 'address' ? Infinity : s.value.length);
const highest = (entries: readonly SenderEntry[]) => entries.reduce((max, e) => Math.max(max, rankOf(e)), -1);

/**
 * Whether the filter can let in a message of this sender (for a domain: of somebody there) received inside `during`, also through
 * a card with more rows. Rows without a sender are not looked at, and what is unknown here can match: both count as "can".
 */
export function takesSender(d: FolderDefinition, who: Sender, during: Window = {}): boolean {
  // The answer changes only where an entry starts or ends.
  const edges = [...d.senders, ...d.except.senders, ...d.cards].flatMap((w) => [w.after, w.before]);
  return [start(during), ...edges].some((t) => t !== undefined && holds(during, t) && takesSenderAt(d, who, t));
}

function takesSenderAt(d: FolderDefinition, who: Sender, t: string): boolean {
  const senders = d.senders.filter((e) => holds(e, t));
  // An entry for a part of the domain is closer than every exception for the whole of it.
  if (senders.some((e) => !sameSender(e, who) && covers(who, e))) return true;
  const listed = highest(senders.filter((e) => covers(e, who)));
  const except = highest(d.except.senders.filter((e) => holds(e, t) && knowsEntry(e) && covers(e, who)));
  if (listed >= 0 || except >= 0) return listed > except;
  return d.cards.some((c) => holds(c, t) && (!knows(c, CARD_KEYS)
    || c.rows.every((r) => r.field !== 'from' || !knowsRow(r) || r.any.some((s) => covers(s, who) || covers(who, s)))));
}

/** The filter, or null for a text that no version can have written: one broken folder never stops the others. */
export function readFilter(text: string): ParsedDefinition | null {
  try {
    return parseDefinition(text);
  } catch {
    return null;
  }
}
