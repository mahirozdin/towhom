// SPDX-License-Identifier: AGPL-3.0-only
// The composers open in this page (P20.03b): whoever is about to take the store away (another tab takes over, a
// sign-out) saves what they hold as local drafts first, and does not go on when a save failed: the text is then only in
// the page. A composer stays writable while its save is on its way, so one save is only a snapshot: they are saved
// again until none holds a change that no save has. Each composer registers its plain local save; nothing here sends
// (I-08).
// P21.05: a composer that closed may still be saving (`track`), and that save counts too. A draft has one writer at the
// provider: an open composer owns its draft (`own`), the mail runtimes save only drafts nobody owns, and saves of one
// draft run one after the other (`exclusive`).
// P21.06: the runtimes also tell here that the provider accepted a send (`sent`): its local copy is gone by then, so the
// outgoing bar could not read it from the store.
// P22.16: and a composer tells of a send it holds for Undo (`held`): with a large file the store takes seconds to read its
// drafts again, and the time to undo runs.
// P22.22: the draft of an answer that closed before its original was read lacks it until then (`lacks`): whoever opens the
// draft meanwhile gets the original too (`lacking`), so its composer waits for it like the first one did.
import { createContext } from 'react';
import type { LocalDraft } from '../store/drafts';
import type { ReplyContext } from './reply';

/** The original an answer still waits for. */
export interface LateOriginal {
  /** What was known of it at once. */
  readonly reply: ReplyContext;
  /** All of it; never rejects. */
  readonly rest: Promise<ReplyContext>;
}

export interface OpenDraft {
  /** Saves what the composer holds as a local draft; rejects when that failed. */
  save(): Promise<void>;
  /** Whether it holds a change no finished save has, up to this very moment. */
  unsaved(): boolean;
}

export class OpenDrafts {
  private readonly drafts = new Set<OpenDraft>();
  private readonly closing = new Set<Promise<unknown>>();
  private readonly owners = new Map<string, number>();
  private readonly saving = new Map<string, Promise<unknown>>();
  private readonly late = new Map<string, LateOriginal & { readonly edit: number | undefined }>();
  private readonly listeners = new Set<() => void>();
  private readonly heldListeners = new Set<(draft: LocalDraft) => void>();
  private readonly sentListeners = new Set<(draft: LocalDraft) => void>();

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
      const saved = await Promise.allSettled([...this.closing, ...[...this.drafts].map(async (d) => d.save())]);
      if (saved.some((s) => s.status === 'rejected')) return false;
    } while (this.closing.size > 0 || this.unsaved());
    return true;
  }

  /** Whether an open composer holds a change that no finished save has. */
  unsaved(): boolean {
    return [...this.drafts].some((d) => d.unsaved());
  }

  /** The last save of a composer that closed: `saveAll` waits for it. Never rejects. */
  track(save: Promise<unknown>): Promise<void> {
    this.closing.add(save);
    return save.then(() => undefined, () => undefined).then(() => {
      this.closing.delete(save);
      this.changed();
    });
  }

  /** Whether a composer that closed is still saving. */
  closes(): boolean {
    return this.closing.size > 0;
  }

  /** Settles once no closed composer is saving any more. */
  async closed(): Promise<void> {
    while (this.closing.size > 0) await Promise.allSettled([...this.closing]);
  }

  /** The draft is in a composer: nobody else saves it. Returns the release function. */
  own(draftId: string): () => void {
    this.owners.set(draftId, (this.owners.get(draftId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.owners.get(draftId) ?? 1) - 1;
      if (left > 0) this.owners.set(draftId, left);
      else this.owners.delete(draftId);
    };
  }

  owned(draftId: string): boolean {
    return this.owners.has(draftId);
  }

  /** The stored draft, at this content number, lacks its original. Returns whether that still counts, and how to end it. */
  lacks(draftId: string, edit: number | undefined, original: LateOriginal): { current(): boolean; end(): void } {
    const mine = { ...original, edit };
    this.late.set(draftId, mine);
    const current = () => this.late.get(draftId) === mine;
    return { current, end: () => void (current() && this.late.delete(draftId)) };
  }

  /** The original this draft lacks. Ask in the turn it was read from the store: later it may have got it. */
  lacking(draft: LocalDraft): LateOriginal | undefined {
    const late = this.late.get(draft.draftId);
    return late && late.edit === draft.edit ? { reply: late.reply, rest: late.rest } : undefined;
  }

  /** Runs `save` (a provider save of this draft) after the ones before it. */
  exclusive<T>(draftId: string, save: () => Promise<T>): Promise<T> {
    const turn = (this.saving.get(draftId) ?? Promise.resolve()).then(save, save);
    this.saving.set(draftId, turn);
    const done = () => {
      if (this.saving.get(draftId) === turn) this.saving.delete(draftId);
    };
    turn.then(done, done);
    return turn;
  }

  /** The provider save of this draft on its way, if any. */
  busy(draftId: string): Promise<unknown> | undefined {
    return this.saving.get(draftId);
  }

  /** Settles once no provider save is on its way. */
  async idle(): Promise<void> {
    while (this.saving.size > 0) await Promise.allSettled([...this.saving.values()]);
  }

  /** Told whenever what a draft holds, or where it is kept, may have changed. Returns the unsubscribe function. */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  changed(): void {
    for (const fn of [...this.listeners]) fn();
  }

  /** Told about every send that starts its Undo Send hold. Returns the unsubscribe function. */
  onHeld(fn: (draft: LocalDraft) => void): () => void {
    this.heldListeners.add(fn);
    return () => void this.heldListeners.delete(fn);
  }

  held(draft: LocalDraft): void {
    for (const fn of [...this.heldListeners]) fn(draft);
  }

  /** Told about every send the provider accepted. Returns the unsubscribe function. */
  onSent(fn: (draft: LocalDraft) => void): () => void {
    this.sentListeners.add(fn);
    return () => void this.sentListeners.delete(fn);
  }

  sent(draft: LocalDraft): void {
    for (const fn of [...this.sentListeners]) fn(draft);
  }
}

/** The app's open composers; without a provider a composer registers with a list nobody asks. */
export const OpenDraftsContext = createContext(new OpenDrafts());
