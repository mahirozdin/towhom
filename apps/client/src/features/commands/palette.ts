// SPDX-License-Identifier: AGPL-3.0-only
// Command palette matching (P12.03, UX-06). The palette lists the commands available right now (an unavailable
// command — no open message to archive, snooze not offered — is left out rather than shown dead) and narrows them as
// the user types: every word of the query must occur in the label or a keyword, compared without case and accents and
// with Turkish dotted/dotless i folded together ("arsiv" finds "Arşivle", "İMPORTANT" finds "Important"). A label that
// starts with the query ranks first, then a word that starts with it, then any other match; ties keep the list order.
import type { CommandId } from './shortcuts';

export interface PaletteCommand {
  /** Unique per entry (a command id, or `account:<id>` for one entry per mailbox). */
  key: string;
  /** The shortcut command this entry runs, when it has one (its chord is shown). */
  command?: CommandId;
  label: string;
  /** Extra words that find the entry (the other language's term, synonyms, the mailbox address). */
  keywords?: readonly string[];
  run(): void;
}

/** Lowercase, accents removed, ı/İ folded to i: the form both the query and the labels are compared in. */
export function foldText(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').replace(/[ıİI]/g, 'i').toLowerCase().replace(/\s+/g, ' ').trim();
}

function rank(label: string, words: readonly string[], query: string): number {
  if (label.startsWith(query)) return 0;
  if (words.some((w) => w.startsWith(query))) return 1;
  return 2;
}

export function filterCommands<T extends PaletteCommand>(commands: readonly T[], query: string): T[] {
  const q = foldText(query);
  if (q === '') return [...commands];
  const terms = q.split(' ');
  const hits: { c: T; r: number; i: number }[] = [];
  commands.forEach((c, i) => {
    const label = foldText(c.label);
    const hay = [label, ...(c.keywords ?? []).map(foldText)].join(' ');
    if (!terms.every((t) => hay.includes(t))) return;
    hits.push({ c, r: rank(label, hay.split(' '), q), i });
  });
  return hits.sort((a, b) => a.r - b.r || a.i - b.i).map((h) => h.c);
}
