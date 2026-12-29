// SPDX-License-Identifier: AGPL-3.0-only
// The signed-in app shows one screen at a time (P22.02, docs/product/ux.md "Screens of the signed-in app"). The signed-in
// view decides which one; the mail area draws two of them and asks here for another.

export type ShellScreen = 'mail' | 'settings' | 'onboarding';

export interface Shell {
  /** The screen the user sees now. */
  screen: ShellScreen;
  show(screen: 'mail' | 'settings'): void;
  /** Another number: "Continue to your inbox" was pressed, so the mail shows its inbox and not where it stood (P22.19). */
  inbox?: number;
  /** Opens onboarding to connect one more mailbox; absent = this session cannot. */
  addAccount?(): void;
  /**
   * Where the mail stood when the app lock took it off the screen (P22.47): the mail area writes it when it goes and reads it when it
   * comes again. In memory only, as long as this sign-in shows.
   */
  stood?: { mail: object | null };
  signOut(): void;
  /** The app lock was turned on, changed or off. */
  lockChanged(): void;
}
