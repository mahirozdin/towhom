// SPDX-License-Identifier: AGPL-3.0-only
// The question after a move by hand (P26.07, docs/product/folders.md "Moving a message"): which lasting choices there are for the messages
// that were moved, the changes of the filters each one is, and the sentence that says what came of it. The panel only draws them. Pure; a
// lasting choice is an operation of ToWhom's own folders and no command to a provider (I-07). The address decides, never the name.
import type { MessageKey, Params } from '../../i18n';
import type { Translate } from '../../i18n/I18nProvider';
import { parseMailbox } from '../../reader/sender';
import { type FolderDefinition, type Sender, covers, holds, mailFacts, readFilter, sameSender, senderOf, takesSender, wholeSecond } from '../../store/folderFilter';
import { PRIMARY, edit } from '../../store/folderOperations';
import type { StoredMessage } from '../../store/localStore';
import { isPublicMailDomain, registrableDomain } from '../../store/mailDomains';
import type { SenderMail, SenderMailAsk, SenderQuestion } from '../../store/senderMail';
import type { FolderPatch, UserFolderView } from '../../store/userFolders';
import { amount } from './counts';

/** What stands when the question is asked. */
export interface MoveScene {
  readonly messages: readonly Pick<StoredMessage, 'messageId' | 'accountId' | 'receivedAt' | 'envelope'>[];
  /** The folder they went to, or Primary. */
  readonly target: string;
  /** The folder they came from; null = Primary, or a list that is no folder, from which nothing is taken by itself. */
  readonly source: string | null;
  /** The user's folders as they are now. */
  readonly folders: readonly Pick<UserFolderView, 'folderId' | 'name' | 'definition' | 'editable' | 'pausedAt' | 'pinPosition'>[];
  /** The user's own addresses, canonical. */
  readonly own: ReadonlySet<string>;
  /** The moment of the move: "only new mail" counts from here on. */
  readonly at: string;
}

export interface MovedSender {
  readonly address: string;
  /** As the message has it; anybody can write anything there. */
  readonly name: string;
  readonly messageIds: readonly string[];
}

export interface Choices {
  /** Whom a lasting choice can name, each once; never empty. */
  readonly senders: readonly MovedSender[];
  /** The registered domain all of them share; null = not offered. */
  readonly domain: string | null;
  /** Why it is not: they share one where anybody gets an address. */
  readonly publicDomain: string | null;
  /** Where the next ones go if nothing is chosen: a folder, or Primary; null = it is not one place. */
  readonly next: string | null;
}

export interface Answer {
  readonly kind: 'senders' | 'domain';
  /** The ticked ones of `Choices.senders`. */
  readonly senders: ReadonlySet<string>;
  readonly earlier: boolean;
  readonly pin: boolean;
  /** The ticked ones of `alsoIn`, by their key. */
  readonly notes: ReadonlySet<string>;
}

/** Another folder that takes a chosen sender too. */
export interface AlsoIn {
  readonly key: string;
  readonly folderId: string;
  readonly name: string;
  readonly sender: Sender;
  /** `out`: it takes everything chosen, and a tick takes it out of there. `keep`: it names one of the domain, and a tick keeps that one there only. */
  readonly offer: 'out' | 'keep';
}

/** A server takes 100 changes in one operation: with more senders than this the question is not asked. */
export const MAX_ASKED_SENDERS = 30;

const definitionOf = (s: MoveScene, id: string | null): FolderDefinition | null => {
  const text = s.folders.find((f) => f.folderId === id)?.definition;
  return text === undefined ? null : readFilter(text)?.definition ?? null;
};
const from = (s: MoveScene) => ({ after: wholeSecond(s.at) });
/** The list of senders alone takes them: a card with more rows does not take all of their mail. */
const lists = (s: MoveScene, d: FolderDefinition, who: Sender) => takesSender({ ...d, cards: [] }, who, from(s));
/** The filter names them, also in a card. A card without a sender takes mail from anybody, and says nothing about these. */
const names = (s: MoveScene, d: FolderDefinition, who: Sender) => takesSender({ ...d, cards: d.cards.filter((c) => c.rows.some((r) => r.field === 'from')) }, who, from(s));
/** The list of senders takes all mail of them from now on: no entry that ends, and nothing under "Except" that holds some of it back. */
const takesAll = (s: MoveScene, d: FolderDefinition, who: Sender) => {
  const now = wholeSecond(s.at);
  const later = (w: { readonly before?: string }) => w.before === undefined || w.before > now;
  const listed = d.senders.filter((e) => e.before === undefined && holds(e, now) && covers(e, who));
  return listed.length > 0 && !d.except.rows.some(later)
    && d.except.senders.filter((x) => later(x) && (covers(x, who) || covers(who, x))).every((x) => listed.some((e) => covers(x, e) && !sameSender(x, e)));
};
const address = (value: string): Sender => ({ kind: 'address', value });

/** The address of a message as a filter compares it; null = there is none that can be read. */
function addressOf(m: MoveScene['messages'][number]): string | null {
  const [value] = m.envelope === null ? [] : mailFacts({ accountId: m.accountId, receivedAt: m.receivedAt, from: m.envelope.sender }).from ?? [];
  return value === undefined ? null : senderOf('address', value)?.value ?? null;
}

const hostOf = (value: string) => value.slice(value.lastIndexOf('@') + 1);
/** The domain that can be public: the registered one, or a part of the host under it that gives addresses to anybody. */
function publicPart(host: string, registered: string): string | null {
  for (let d = host; d.length >= registered.length; d = d.slice(d.indexOf('.') + 1)) if (isPublicMailDomain(d)) return d;
  return null;
}

/** The lasting choices for these messages; null = there is none, and nothing is asked. */
export function choicesOf(s: MoveScene): Choices | null {
  const target = s.folders.find((f) => f.folderId === s.target);
  const [into, source] = [definitionOf(s, s.target), definitionOf(s, s.source)];
  const toPrimary = s.target === PRIMARY;
  // a filter that is paused takes no new mail, and one of a newer version cannot be changed here
  if (toPrimary ? source === null : !target?.editable || target.pausedAt !== null || into === null) return null;
  const all = new Map<string, MovedSender>();
  for (const m of s.messages) {
    const value = addressOf(m);
    if (value === null || s.own.has(value)) continue;
    const was = all.get(value);
    all.set(value, { address: value, name: was?.name || parseMailbox(m.envelope?.sender ?? '').name, messageIds: [...was?.messageIds ?? [], m.messageId] });
  }
  const senders = [...all.values()].filter((x) => (toPrimary ? source !== null && takesSender(source, address(x.address), from(s)) : into !== null && !lists(s, into, address(x.address))));
  if (senders.length === 0 || senders.length > MAX_ASKED_SENDERS) return null;

  const registered = new Set([...all.keys()].map((a) => registrableDomain(hostOf(a))));
  const [one] = registered;
  const shared = toPrimary || registered.size !== 1 || !one ? null : one;
  const open = shared === null ? null : [...all.keys()].map((a) => publicPart(hostOf(a), shared)).find((d) => d !== null) ?? null;

  const next = new Set(senders.map(({ address: a }) => {
    if (s.source !== null && source !== null && takesSender(source, address(a), from(s))) return s.source;
    const others = s.folders.filter((f) => {
      const d = f.pausedAt === null && f.pinPosition !== null && f.folderId !== s.target ? readFilter(f.definition)?.definition : undefined;
      return d !== undefined && takesAll(s, d, address(a));
    });
    return others.length > 1 ? null : others[0]?.folderId ?? PRIMARY;
  }));
  return { senders, domain: open === null ? shared : null, publicDomain: open, next: next.size === 1 ? [...next][0] ?? null : null };
}

/** Whom the answer names. */
export const chosenOf = (c: Choices, a: Pick<Answer, 'kind' | 'senders'>): Sender[] =>
  (a.kind === 'domain' ? (c.domain === null ? [] : [{ kind: 'domain', value: c.domain }]) : c.senders.filter((x) => a.senders.has(x.address)).map((x) => address(x.address)));

/** The other folders that take a chosen sender from now on. Nothing is taken out of them by itself. */
export function alsoIn(s: MoveScene, chosen: readonly Sender[]): AlsoIn[] {
  const into = definitionOf(s, s.target);
  if (into === null) return []; // to Primary: only the folder it came from is asked about
  return s.folders.flatMap(({ folderId, name, definition, pausedAt }): AlsoIn[] => {
    const d = folderId === s.target || folderId === s.source || pausedAt !== null ? undefined : readFilter(definition)?.definition;
    if (d === undefined) return [];
    return chosen.flatMap((who): AlsoIn[] => {
      const row = (sender: Sender, offer: AlsoIn['offer']): AlsoIn => ({ key: `${folderId} ${sender.value}`, folderId, name, sender, offer });
      const now = d.senders.filter((e) => holds(e, wholeSecond(s.at)));
      const parts = now.some((e) => covers(e, who)) ? [] : now.filter((e) => covers(who, e));
      if (parts.length > 0) return parts.filter((e) => names(s, d, e) && !lists(s, into, e)).map(({ kind, value }) => row({ kind, value }, 'keep'));
      return names(s, d, who) ? [row(who, 'out')] : [];
    });
  });
}

/** The moved messages these senders wrote. */
export const messagesOf = (s: MoveScene, chosen: readonly Sender[]): string[] => s.messages.filter((m) => {
  const value = addressOf(m);
  return value !== null && chosen.some((who) => covers(who, address(value)));
}).map((m) => m.messageId);

const kept = (s: MoveScene, a: Answer, chosen: readonly Sender[]) => alsoIn(s, chosen).filter((x) => a.notes.has(x.key));

/** What to ask the store about each of these: the filter of the target as it would be with it. */
export function questionsOf(s: MoveScene, chosen: readonly Sender[], a: Pick<Answer, 'notes'>): SenderQuestion[] {
  const into = definitionOf(s, s.target);
  return chosen.map((sender) => {
    const out = alsoIn(s, [sender]).filter((x) => x.offer === 'keep' && a.notes.has(x.key)).map((x) => ({ except_sender: x.sender }));
    return { sender, definition: into === null ? null : JSON.stringify(edit(into, [], [{ sender }, ...out])) };
  });
}

/** The changes of the answer, beside the move itself. `release`: the messages of a sender that lie in the source by hand. */
export function changesOf(s: MoveScene, c: Choices, a: Answer, release: (sender: Sender) => readonly string[]): FolderPatch[] {
  const chosen = chosenOf(c, a);
  const at = wholeSecond(s.at);
  const close = (folder: string, sender: Sender, messages: readonly string[] = []): FolderPatch => ({ close: { folder, sender, ...(a.earlier ? {} : { at }), release: a.earlier ? messages : [] } });
  const notes = kept(s, a, chosen);
  const source = definitionOf(s, s.source);
  return [
    ...(s.target === PRIMARY ? [] : chosen.map((sender): FolderPatch => ({ add: { folder: s.target, sender, ...(a.earlier ? {} : { after: at }) } }))),
    ...notes.map((x) => close(x.offer === 'keep' ? s.target : x.folderId, x.sender)),
    ...(s.source === null || source === null ? [] : chosen.flatMap((sender) => {
      const messages = release(sender);
      return takesSender(source, sender, a.earlier ? {} : from(s)) || (a.earlier && messages.length > 0) ? [close(s.source ?? '', sender, messages)] : [];
    })),
    ...(a.pin && s.target !== PRIMARY ? [{ pin: { folder: s.target } } satisfies FolderPatch] : []),
  ];
}

/** The folders a ticked note takes a sender out of; the source is not among them. */
export const takenOut = (s: MoveScene, chosen: readonly Sender[], a: Pick<Answer, 'notes'>): NonNullable<SenderMailAsk['takenOut']> =>
  alsoIn(s, chosen).filter((x) => x.offer === 'out' && a.notes.has(x.key)).map(({ folderId, sender }) => ({ folder: folderId, sender }));

/** The target is not pinned, so new mail of the chosen ones is in Primary too, unless a pinned folder has all of it anyway. */
export function showsInPrimary(s: MoveScene, chosen: readonly Sender[], a: Pick<Answer, 'notes'>): boolean {
  if (s.folders.find((f) => f.folderId === s.target)?.pinPosition !== null) return false;
  const out = takenOut(s, chosen, a);
  return chosen.some((who) => !s.folders.some((f) => {
    if (f.pinPosition === null || f.pausedAt !== null || f.folderId === s.source || out.some((x) => x.folder === f.folderId && sameSender(x.sender, who))) return false;
    const d = readFilter(f.definition)?.definition;
    return d !== undefined && takesAll(s, d, who);
  }));
}

/** After the answer the target is still not pinned. */
export const staysUnpinned = (s: MoveScene, a: Pick<Answer, 'pin'>, pinLate: boolean): boolean =>
  (!a.pin || pinLate) && s.folders.find((f) => f.folderId === s.target)?.pinPosition === null;

/** What the store said about the chosen ones, together. */
export function sumOf(mail: readonly SenderMail[]): Pick<SenderMail, 'messages' | 'placed' | 'elsewhere' | 'latest'> {
  const add = (of: (m: SenderMail) => number) => mail.reduce((n, m) => n + of(m), 0);
  return {
    messages: add((m) => m.messages), placed: add((m) => m.placed), elsewhere: add((m) => m.elsewhere),
    latest: mail.flatMap((m) => m.latest).sort((a, b) => (a.receivedAt < b.receivedAt ? 1 : a.receivedAt > b.receivedAt ? -1 : 0)).slice(0, 3),
  };
}

/** A text with a number of messages in it and other words; "at least" until all mail was read. */
export const numbered = (t: Translate, key: MessageKey, n: number, partial: boolean, params: Params = {}): string =>
  t(n === 1 ? `${key}One` as MessageKey : key, { ...params, count: amount(t, n, partial) });

/** What came of the answer, in the words of its scenario. `s`: as it was before. While the target is not pinned it says what Primary shows too. */
export function resultText(t: Translate, s: MoveScene, c: Choices, a: Answer, mail: { messages: number; partial: boolean; inPrimary: number; pinLate: boolean }): string {
  const chosen = chosenOf(c, a);
  if (!staysUnpinned(s, a, mail.pinLate)) return caseText(t, s, chosen, a, a.earlier ? `${numbered(t, 'folders.move.result.moved', mail.messages, mail.partial)} ` : '');
  const text = caseText(t, s, chosen, a, '');
  // when the pin came too late, the sentence about it says the same
  if (mail.pinLate || !showsInPrimary(s, chosen, a)) return text;
  if (!a.earlier || mail.inPrimary === 0) return `${text} ${t('folders.move.result.newInPrimary')}`;
  const also = numbered(t, 'folders.move.result.inPrimary', mail.inPrimary, mail.partial);
  return `${text} ${also.charAt(0).toUpperCase()}${also.slice(1)}`; // "at least" begins the sentence
}

/** `moved`: how many messages went, where the case says it. */
function caseText(t: Translate, s: MoveScene, chosen: readonly Sender[], a: Answer, moved: string): string {
  const [who] = chosen;
  const nameOf = (id: string | null) => s.folders.find((f) => f.folderId === id)?.name ?? '';
  const [target, source] = [nameOf(s.target), nameOf(s.source)];
  if (!who) return '';
  const { value: sender } = who;
  const senders = chosen.length;
  if (s.target === PRIMARY) return senders > 1 ? t('folders.move.result.outMany', { senders, source }) : t('folders.move.result.out', { sender, source });
  if (!a.earlier) return t('folders.move.result.newOnly', { target });
  if (senders > 1) return `${moved}${t('folders.move.result.toMany', { senders, target })}`;
  const plain = `${moved}${t('folders.move.result.to', { sender, target })}`;
  const d = definitionOf(s, s.source);
  if (d === null || !takesSender(d, who, from(s))) return plain;
  const removed = d.senders.filter((e) => covers(who, e)).length;
  if (who.kind === 'domain' && removed > 0) return t('folders.move.result.domain', { domain: sender, target, source, count: removed });
  const wider = d.senders.find((e) => holds(e, wholeSecond(s.at)) && covers(e, who) && !sameSender(e, who));
  if (wider) return t('folders.move.result.others', { sender, target, source, domain: wider.value });
  // only a card with more conditions took it
  return removed === 0 ? t('folders.move.result.all', { sender, target, source }) : t('folders.move.result.notSource', { sender, target, source });
}
