// SPDX-License-Identifier: AGPL-3.0-only
// Command palette matching (P12.03, UX-06). The palette lists the commands available right now (an unavailable
// command — no open message to archive, snooze not offered — is left out rather than shown dead) and narrows them as
// the user types: every word of the query must occur in the label or a keyword, compared without case and accents and
// with Turkish dotted/dotless i folded together ("arsiv" finds "Arşivle", "İMPORTANT" finds "Important"). A label that
// starts with the query ranks first, then a word that starts with it, then any other match; ties keep the list order.
import { filterByText, foldText } from '../../i18n/match';
import type { IconShape } from '../../design/Icon';
import type { CommandId } from './shortcuts';

/** Where an entry stands (P22.02): it acts on the open message (or the ticked ones), it goes somewhere, or neither. */
export type PaletteGroup = 'message' | 'go' | 'other';
const GROUPS: readonly PaletteGroup[] = ['message', 'go', 'other'];

export interface PaletteCommand {
  /** Unique per entry (a command id, or `account:<id>` for one entry per mailbox and `folder:<id>` for one per folder of the user). */
  key: string;
  /** The shortcut command this entry runs, when it has one (its chord is shown). */
  command?: CommandId;
  label: string;
  /** Instead of the icon of its command. */
  icon?: IconShape;
  /** Extra words that find the entry (the other language's term, synonyms, the mailbox address). */
  keywords?: readonly string[];
  run(): void;
}

export function groupOf(c: PaletteCommand): PaletteGroup {
  if (c.command === undefined) return 'go'; // a mailbox or a folder
  if (c.command === 'mail.undo') return 'other';
  if (c.command.startsWith('mail.') || c.command === 'folders.makePermanent') return 'message';
  return /^(nav|filter|settings)\./.test(c.command) ? 'go' : 'other';
}

/**
 * The entries in their groups, each in the order given. While the user types (then the order is the closeness of the match)
 * the group of the best match comes first, so Enter always runs it.
 */
export function groupCommands(commands: readonly PaletteCommand[], typing: boolean): { group: PaletteGroup; commands: PaletteCommand[] }[] {
  const order = typing ? [...new Set(commands.map(groupOf))] : GROUPS;
  return order.map((group) => ({ group, commands: commands.filter((c) => groupOf(c) === group) })).filter((g) => g.commands.length > 0);
}

export { filterByText as filterCommands, foldText };
