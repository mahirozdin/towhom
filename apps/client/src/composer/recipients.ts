// SPDX-License-Identifier: AGPL-3.0-only
// Recipients (P21.12, P22.05; docs/product/ux.md UX-04): the recipients of a To, Cc or Bcc field, the part being typed, and which
// people of this device's mail it means. Display only: nothing is inserted by itself, and no address leaves the client.
import { parseMailbox, senderFacts } from '../reader/sender';
import { isAddress } from '../store/drafts';
import type { KnownRecipient } from '../store/attachments';
import { foldText } from '../store/searchText';

/** Rows shown at once [PROPOSED]. */
export const MAX_SUGGESTIONS = 8;

/**
 * The recipients of a field. A comma, a semicolon or a line break ends one, but not inside quotes or `<…>`. `closed`: a
 * quote or a bracket that never closes is a character like any other, so it does not swallow what comes after it.
 */
function split(field: string, closed: boolean): { done: string[]; at: number } {
  const done: string[] = [];
  let at = 0;
  let quoted = false;
  let bracket = false;
  for (let i = 0; i < field.length; i++) {
    const c = field[i] as string;
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (bracket) {
      if (c === '>') bracket = false;
    } else if (c === '"') quoted = !closed || field.includes('"', i + 1);
    else if (c === '<') bracket = !closed || field.includes('>', i + 1);
    else if (c === ',' || c === ';' || c === '\n' || c === '\r') {
      done.push(field.slice(at, i));
      at = i + 1;
    }
  }
  return { done: done.map((x) => x.trim()).filter((x) => x !== ''), at };
}

/** The finished recipients of a field, and what is being typed after them. */
export function splitRecipients(field: string): { done: string[]; rest: string } {
  const { done, at } = split(field, false);
  return { done, rest: field.slice(at) };
}

/** Every recipient of a field nobody is typing in. */
export function allRecipients(field: string): string[] {
  const { done, at } = split(field, true);
  const last = field.slice(at).trim();
  return last === '' ? done : [...done, last];
}

/** One recipient: the address a message can go to, or null when `text` is none. */
export interface TypedRecipient {
  /** What the field holds: the address alone, or the text as typed. */
  text: string;
  address: string | null;
  /** The name typed with it; display data only (P22.05). */
  name: string;
}

/** A name that shows an address of its own is not shown: the user has to see where the message goes. */
export function shownName(name: string, address: string): string {
  return senderFacts(`"${name.replace(/["\\]/g, '')}" <${address}>`).nameLooksLikeOtherAddress ? '' : name;
}

/** `ayse@example.com` or `Name <ayse@example.com>`. Anything else stays as typed: nothing is dropped unsaid. */
export function readRecipient(typed: string): TypedRecipient {
  const text = typed.trim();
  if (isAddress(text)) return { text, address: text, name: '' };
  const quoted = /^"(?:[^"\\]|\\.)*"\s*<[^<>]*>$/u.test(text);
  if (quoted || /^[^"<>]*<[^<>]*>$/u.test(text)) {
    const { name, address } = parseMailbox(text);
    // an address in front of the brackets, outside quotes, may be somebody else: it is not dropped
    const clear = quoted || !name.includes('@') || name.toLowerCase() === address.toLowerCase();
    if (clear && isAddress(address)) return { text: address, address, name: shownName(name, address) };
  }
  return { text, address: null, name: '' };
}

/** The field with every recipient as it is stored: `Name <address>` as the address alone. */
export function bareRecipients(field: string): string {
  const all = allRecipients(field);
  const bare = all.map((x) => readRecipient(x).text);
  return bare.every((x, i) => x === all[i]) ? field : bare.join(', ');
}

/** `field`, ready for one more recipient after it. */
export function openField(field: string): string {
  return field.trim() === '' || /[,;\n]\s*$/.test(field) ? field : `${field}, `;
}

/** The field up to the part being typed, and that part. */
export function typedPart(field: string): { head: string; part: string } {
  const { rest } = splitRecipients(field);
  return { head: field.slice(0, field.length - rest.length), part: rest.trim() };
}

/** The field with the typed part replaced by `address`, ready for the next one. */
export function withRecipient(field: string, address: string): string {
  const { head } = typedPart(field);
  return `${head}${head === '' || /\s$/.test(head) ? '' : ' '}${address}, `;
}

/** The people of the book as they are matched: folded once, for every key. */
export interface RecipientIndex {
  readonly person: KnownRecipient;
  /** The address, its domain, and the words of the name and of the part before the "@". */
  readonly starts: readonly string[];
}

export function indexRecipients(book: readonly KnownRecipient[]): RecipientIndex[] {
  return book.map((person) => {
    const address = foldText(person.address);
    const [local = '', domain = ''] = address.split('@');
    return { person, starts: [address, domain, ...`${foldText(person.name)} ${local}`.split(/[^\p{L}\p{N}\p{M}]+/u)].filter((w) => w !== '') };
  });
}

/** Who the typed part of `field` means, in the order of the book: every word starts a name, an address or a domain. */
export function suggestRecipients(index: readonly RecipientIndex[], field: string): KnownRecipient[] {
  const { head, part } = typedPart(field);
  const words = foldText(part).split(/[\s"'<>()]+/).filter((w) => w !== '');
  if (words.length === 0) return [];
  const taken = new Set(allRecipients(head).map((a) => a.toLowerCase()));
  const typed = part.toLowerCase();
  const out: KnownRecipient[] = [];
  for (const { person, starts } of index) {
    if (out.length === MAX_SUGGESTIONS) break;
    const address = person.address.toLowerCase();
    if (address === typed || taken.has(address)) continue;
    if (words.every((w) => starts.some((s) => s.startsWith(w)))) out.push(person);
  }
  return out;
}
