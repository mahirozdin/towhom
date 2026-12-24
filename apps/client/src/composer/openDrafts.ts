// SPDX-License-Identifier: AGPL-3.0-only
// The composers open in this page (P20.03b): whoever is about to take the store away (another tab takes over) saves
// what they hold as local drafts first, and does not go on when a save failed: the text is then only in the page.
// A composer stays writable while its save is on its way, so one save is only a snapshot: they are saved again until
// none holds a change that no save has. Each composer registers its plain local save; nothing here sends (I-08).
import { createContext } from 'react';

export interface OpenDraft {
  /** Saves what the composer holds as a local draft; rejects when that failed. */
  save(): Promise<void>;
  /** Whether it holds a change no finished save has, up to this very moment. */
  unsaved(): boolean;
}

export class OpenDrafts {
  private readonly drafts = new Set<OpenDraft>();

  /** Registers a composer; returns the unregister function. */
  register(draft: OpenDraft): () => void {
    this.drafts.add(draft);
    return () => void this.drafts.delete(draft);
  }

  /**
   * Saves every open composer until nothing is unsaved. True = nothing is lost if they close now: the caller closes
   * them before it waits for anything else. False = one could not be saved. Never rejects.
   */
  async saveAll(): Promise<boolean> {
    do {
      const saved = await Promise.allSettled([...this.drafts].map(async (d) => d.save()));
      if (saved.some((s) => s.status === 'rejected')) return false;
    } while ([...this.drafts].some((d) => d.unsaved()));
    return true;
  }
}

/** The app's open composers; without a provider a composer registers with a list nobody asks. */
export const OpenDraftsContext = createContext(new OpenDrafts());
