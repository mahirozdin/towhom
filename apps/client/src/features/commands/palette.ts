// SPDX-License-Identifier: AGPL-3.0-only
// Command palette matching (P12.03, UX-06). The palette lists the commands available right now (an unavailable
// command — no open message to archive, snooze not offered — is left out rather than shown dead) and narrows them as
// the user types: every word of the query must occur in the label or a keyword, compared without case and accents and
// with Turkish dotted/dotless i folded together ("arsiv" finds "Arşivle", "İMPORTANT" finds "Important"). A label that
// starts with the query ranks first, then a word that starts with it, then any other match; ties keep the list order.
import { filterByText, foldText } from '../../i18n/match';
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

export { filterByText as filterCommands, foldText };
