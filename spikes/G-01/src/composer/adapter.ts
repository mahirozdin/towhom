// SPDX-License-Identifier: AGPL-3.0-only
// G-04 (P1.07) one interface over both candidate editors, so every scenario runs the same code against each.
import type { Lib } from './policy.ts';

export interface MountOptions {
  /** true: the composer paste policy (hygiene.ts) runs before the editor parses clipboard HTML. */
  hygiene: boolean;
  /** Inline parts of the draft: Content-ID → data URL shown in the editor (cid: stays in the outgoing HTML). */
  inline: Map<string, string>;
}

export interface ComposerHandle {
  lib: Lib;
  version: string;
  /** The contenteditable element. */
  root: HTMLElement;
  /** Replaces the document with HTML (draft load); committed synchronously. */
  setHtml(html: string): void;
  /** Outgoing HTML (what the draft would send): images reference cid:, never the resolved data. */
  exportHtml(): string;
  /** Document text, paragraphs joined with \n. */
  text(): string;
  /** Focuses the editor with the caret at the start or the end of the document. */
  caret(at: 'start' | 'end'): void;
  undo(): void;
  /** Splits the current block at the caret (Enter). */
  splitBlock(): void;
  destroy(): void;
}

export type Mount = (host: HTMLElement, opts: MountOptions) => ComposerHandle;

/** Outgoing-HTML pass shared by both adapters: an image shown from a resolved part goes out as cid:. */
export function toOutgoing(html: string): string {
  const box = document.createElement('template');
  box.innerHTML = html;
  for (const img of Array.from(box.content.querySelectorAll('img[data-cid]'))) {
    img.setAttribute('src', `cid:${img.getAttribute('data-cid')}`);
    img.removeAttribute('data-cid');
  }
  return box.innerHTML;
}

/** Text of a block-structured element: block boundaries → \n, whitespace inside a block kept. */
export function blockText(root: HTMLElement): string {
  const blocks = Array.from(root.querySelectorAll('p, h1, h2, h3, li, pre'));
  const leaf = blocks.filter((b) => !b.querySelector('p, h1, h2, h3, li, pre'));
  return (leaf.length ? leaf : [root]).map((b) => (b.textContent ?? '').replace(/​|﻿/g, '')).join('\n');
}
