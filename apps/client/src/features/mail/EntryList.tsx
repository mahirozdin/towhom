// SPDX-License-Identifier: AGPL-3.0-only
// The box of a list that is not made of received messages (EntryRow.tsx). On a phone it leaves the page while something of
// it is open (P22.08): it comes back at the same place, with the focus on the same row.
import { type FocusEvent, type MouseEvent, type ReactNode, createContext, useContext, useLayoutEffect, useRef } from 'react';

export interface EntryPlace {
  list: string;
  top: number;
  /** The row that had the focus last. */
  row: number;
}

/** Where the list that was shown last stood. */
export class EntryPlaces {
  private place: EntryPlace | null = null;
  private back = false;
  keep(place: EntryPlace): void {
    this.place = place;
    this.back = false;
  }
  /** The user goes back from what a row opened: that row takes the focus. */
  goBack(): void {
    this.back = true;
  }
  take(list: string): (EntryPlace & { back: boolean }) | null {
    const { back } = this;
    this.back = false;
    return this.place?.list === list ? { ...this.place, back } : null;
  }
}

/** Kept by the workspace. */
export const EntryPlaceContext = createContext<EntryPlaces | null>(null);

export function EntryList({ list, className, children }: { list: string; className?: string; children: ReactNode }) {
  const kept = useContext(EntryPlaceContext);
  const box = useRef<HTMLUListElement>(null);
  const row = useRef(-1);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !kept) return undefined;
    const was = kept.take(list);
    if (was) {
      row.current = was.row;
      el.scrollTop = was.top;
      const now = document.activeElement;
      if (was.back && (now === null || now === document.body || now.id === 'workspace-list-title')) el.children[was.row]?.querySelector<HTMLElement>('button.inbox-row')?.focus();
    }
    return () => {
      kept.keep({ list, top: el.scrollTop, row: row.current });
    };
  }, [kept, list]);
  const remember = (e: FocusEvent | MouseEvent) => {
    const li = (e.target as HTMLElement).closest('li');
    row.current = li ? [...(box.current?.children ?? [])].indexOf(li) : -1;
  };
  return <ul ref={box} className={className ? `entry-list ${className}` : 'entry-list'} aria-labelledby="workspace-list-title" onFocus={remember} onClickCapture={remember}>{children}</ul>;
}
