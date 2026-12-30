// SPDX-License-Identifier: AGPL-3.0-only
// The run of a preview (P25.08): asks the store step by step, the newest mail first, what saving a filter would do, 150 ms after the
// last change of the filter. A change ends the run on its way, and what an older filter gave is never shown as a number of the
// new one. When only the mail changed (headers arrive), the same question is asked again beside what is shown and takes its
// place at the end, so nothing under the user's hand moves back. `after = now + in - out` holds at every moment.
import { useEffect, useState, useSyncExternalStore } from 'react';
import { PREVIEW_ROWS, type PreviewChunk, type PreviewRow } from '../../store/folderMembers';
import type { MailStoreCaller } from '../../store/mailbox';
import { NO_FILTER } from './filterDraft';

export const PREVIEW_WAIT_MS = 150;
/** Messages of one step. */
export const PREVIEW_CHUNK = 500;
/** While mail arrives, the same filter is asked again at most this often. */
export const PREVIEW_AGAIN_MS = 2000;

export interface PreviewNumbers {
  readonly now: number;
  readonly in: number;
  readonly out: number;
  readonly blocked: number;
  readonly byHand: number;
}
export interface Preview {
  /** Null: not known yet for this filter, or the store did not answer (`failed`). */
  readonly numbers: PreviewNumbers | null;
  readonly failed: boolean;
  /** Not all mail was seen: every number is "at least". */
  readonly partial: boolean;
  /** The newest first; until the first step of a changed filter those of the one before. */
  readonly rows: readonly PreviewRow[];
}
/** `folder` null: a new one. */
export interface PreviewQuestion {
  readonly definition: string;
  readonly folder: string | null;
}

const NOTHING: PreviewNumbers = { now: 0, in: 0, out: 0, blocked: 0, byHand: 0 };
const START: Preview = { numbers: null, failed: false, partial: true, rows: [] };
const EMPTY: Preview = { numbers: NOTHING, failed: false, partial: false, rows: [] };

/** At most `PREVIEW_ROWS` of each kind, so that each of the three lists has its newest. */
function withRows(rows: readonly PreviewRow[], more: readonly PreviewRow[]): readonly PreviewRow[] {
  const n = { in: 0, out: 0, stay: 0 };
  for (const r of rows) n[r.change]++;
  return [...rows, ...more.filter((r) => ++n[r.change] <= PREVIEW_ROWS)];
}

export class FolderPreview {
  private state: Preview = START;
  private readonly fns = new Set<() => void>();
  private question: PreviewQuestion | null = null;
  /** The run that counts; an older one ends after its step. */
  private run = 0;
  private running = false;
  private again = false;
  private ended = -Infinity;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly store: MailStoreCaller) {}

  readonly subscribe = (fn: () => void): (() => void) => {
    this.fns.add(fn);
    return () => this.fns.delete(fn);
  };
  readonly snapshot = (): Preview => this.state;

  /** What to show from now on; the same question changes nothing. Null: nothing. */
  ask(q: PreviewQuestion | null): void {
    if (q?.definition === this.question?.definition && q?.folder === this.question?.folder) return;
    this.question = q;
    this.stop();
    if (q === null || (q.folder === null && q.definition === NO_FILTER)) {
      this.show(EMPTY);
      return;
    }
    this.show({ ...this.state, numbers: null, failed: false, partial: true });
    this.timer = setTimeout(() => void this.go(q, true), PREVIEW_WAIT_MS);
  }

  /** The mail or the folder changed: the question stays. */
  refresh(): void {
    const q = this.question;
    if (q === null || this.state === EMPTY) return;
    if (this.running) this.again = true;
    else if (this.timer === undefined) this.timer = setTimeout(() => void this.go(q, this.state.numbers === null), Math.max(0, this.ended + PREVIEW_AGAIN_MS - Date.now()));
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.run++;
    this.running = false;
    this.again = false;
  }

  private show(state: Preview): void {
    this.state = state;
    this.fns.forEach((fn) => fn());
  }

  /** `live`: every step shows; else only the end does. */
  private async go(q: PreviewQuestion, live: boolean): Promise<void> {
    this.timer = undefined;
    const run = ++this.run;
    this.running = true;
    let numbers = NOTHING;
    let rows: readonly PreviewRow[] = [];
    let partial = true;
    try {
      for (let before: number | null = null; ;) {
        const c: PreviewChunk = await this.store.call('previewFolderChunk', q.definition, q.folder, before, PREVIEW_CHUNK);
        if (run !== this.run) return;
        numbers = { now: numbers.now + c.now, in: numbers.in + c.in, out: numbers.out + c.out, blocked: numbers.blocked + c.blocked, byHand: numbers.byHand + c.byHand };
        rows = withRows(rows, c.rows);
        if (c.next === null) {
          partial = c.partial;
          break;
        }
        before = c.next;
        if (live) this.show({ numbers, failed: false, partial, rows });
      }
      this.show({ numbers, failed: false, partial, rows });
    } catch {
      if (run !== this.run) return;
      if (live) this.show({ ...START, failed: true });
    }
    this.running = false;
    this.ended = Date.now();
    if (!this.again) return;
    this.again = false;
    this.refresh();
  }
}

/** The preview of a filter; `version` is a new value whenever the mail or the folders changed. */
export function useFolderPreview(store: MailStoreCaller, q: PreviewQuestion | null, version: unknown): Preview {
  const [run] = useState(() => new FolderPreview(store));
  const definition = q?.definition;
  const folder = q?.folder ?? null;
  useEffect(() => run.ask(definition === undefined ? null : { definition, folder }), [run, definition, folder]);
  useEffect(() => run.refresh(), [run, version]);
  useEffect(() => () => run.ask(null), [run]); // not only `stop`: an effect that runs again asks again
  return useSyncExternalStore(run.subscribe, run.snapshot);
}
