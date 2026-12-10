// SPDX-License-Identifier: AGPL-3.0-only
// Real sender and Reply-To (P11.03, UX-03; .claude/rules/mime-reader.md "Headers can be spoofed"): the reader always
// shows the sender's actual address next to the display name, warns when the display name itself looks like a
// different address, and shows Reply-To whenever replies would go somewhere other than the sender. Values are untrusted
// mail data: they are parsed as text and rendered as React text, never as markup.

export interface Mailbox {
  /** Display name without quotes, or '' when the header has none. */
  name: string;
  /** The address as written in the header (trimmed), or '' when none was found. */
  address: string;
}

export interface SenderFacts {
  name: string;
  address: string;
  /** The display name contains an address that is not the sender's own (e.g. `"ceo@bank.example" <x@evil.example>`). */
  nameLooksLikeOtherAddress: boolean;
  /** Reply-To addresses that differ from the sender's address (empty when replies go to the sender). */
  replyTo: string[];
}

const ADDRESS = /[^\s<>"',;()]+@[^\s<>"',;()]+/u;
const MAX_HEADER = 4096;

const norm = (a: string) => a.trim().toLocaleLowerCase('en-US');

/** Parses one RFC 5322 mailbox ("Name <a@b>", "a@b", "\"Last, First\" <a@b>"). */
export function parseMailbox(raw: string): Mailbox {
  const s = raw.slice(0, MAX_HEADER).replace(/[\r\n\t]+/g, ' ').trim();
  const angle = s.lastIndexOf('<');
  const close = s.lastIndexOf('>');
  if (angle >= 0 && close > angle) {
    const address = s.slice(angle + 1, close).trim();
    let name = s.slice(0, angle).trim();
    if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) name = name.slice(1, -1).replace(/\\(.)/g, '$1');
    return { name: name.trim(), address };
  }
  const m = ADDRESS.exec(s);
  return m ? { name: '', address: m[0] } : { name: s, address: '' };
}

/** The facts the reader shows about who sent a message and where replies go. */
export function senderFacts(sender: string, participants: readonly { role: string; address: string }[] = []): SenderFacts {
  const from = parseMailbox(sender);
  const fromParticipant = participants.find((p) => p.role === 'from');
  const address = from.address || (fromParticipant ? parseMailbox(fromParticipant.address).address : '');
  const inName = ADDRESS.exec(from.name)?.[0] ?? '';
  const nameLooksLikeOtherAddress = inName !== '' && norm(inName) !== norm(address);
  const seen = new Set<string>([norm(address)]);
  const replyTo: string[] = [];
  for (const p of participants) {
    if (p.role !== 'reply_to') continue;
    const a = parseMailbox(p.address).address;
    if (a === '' || seen.has(norm(a))) continue;
    seen.add(norm(a));
    replyTo.push(a);
  }
  return { name: from.name, address, nameLooksLikeOtherAddress, replyTo };
}
