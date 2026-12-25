// SPDX-License-Identifier: AGPL-3.0-only
// Recipient suggestions (P21.12, docs/product/ux.md UX-04): the part of a To, Cc or Bcc field being typed, and which
// people of this device's mail it means. Display only: nothing is inserted by itself, and no address leaves the client.
import type { KnownRecipient } from '../store/attachments';
import { foldText } from '../store/searchText';

/** Rows shown at once [PROPOSED]. */
export const MAX_SUGGESTIONS = 8;

/** The field up to its last comma or semicolon, and the part after it. */
export function typedPart(field: string): { head: string; part: string } {
  const at = Math.max(field.lastIndexOf(','), field.lastIndexOf(';')) + 1;
  return { head: field.slice(0, at), part: field.slice(at).trim() };
}

/** The field with the typed part replaced by `address`, ready for the next one. */
export function withRecipient(field: string, address: string): string {
  const { head } = typedPart(field);
  return `${head}${head === '' ? '' : ' '}${address}, `;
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
  const taken = new Set(head.split(/[,;]/).map((a) => a.trim().toLowerCase()));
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
