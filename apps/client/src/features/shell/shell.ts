// SPDX-License-Identifier: AGPL-3.0-only
// The signed-in app shows one screen at a time (P22.02, docs/product/ux.md "Screens of the signed-in app"). The signed-in
// view decides which one; the mail area draws two of them and asks here for another.

export type ShellScreen = 'mail' | 'settings' | 'onboarding';

export interface Shell {
  /** The screen the user sees now. */
  screen: ShellScreen;
  show(screen: 'mail' | 'settings'): void;
  /** Opens onboarding to connect one more mailbox; absent = this session cannot. */
  addAccount?(): void;
  signOut(): void;
  /** The app lock was turned on, changed or off. */
  lockChanged(): void;
}
