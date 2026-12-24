// SPDX-License-Identifier: AGPL-3.0-only
// The composers open in this page (P20.03b): whoever is about to take the store away (another tab takes over) saves
// what they hold as local drafts first, and does not go on when a save failed: the text is then only in the page.
// Each composer registers its plain local save; nothing here sends (I-08).
import { createContext } from 'react';

export class OpenDrafts {
  private readonly saves = new Set<() => Promise<void>>();

  /** Registers a composer's save; returns the unregister function. */
  register(save: () => Promise<void>): () => void {
    this.saves.add(save);
    return () => void this.saves.delete(save);
  }

  /** Saves every open composer; false = one could not be saved, and closing it would lose its text. Never rejects. */
  async saveAll(): Promise<boolean> {
    const saved = await Promise.allSettled([...this.saves].map(async (save) => save()));
    return saved.every((s) => s.status === 'fulfilled');
  }
}

/** The app's open composers; without a provider a composer registers with a list nobody asks. */
export const OpenDraftsContext = createContext(new OpenDrafts());
