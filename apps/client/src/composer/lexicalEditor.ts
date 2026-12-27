// SPDX-License-Identifier: AGPL-3.0-only
// The rich text editor (P12.20, ADR-0004: Lexical, selected by G-04 in P1.07; vanilla core, no React binding). This
// module is the only one that imports Lexical and is loaded with a dynamic import, so Lexical is its own chunk and
// stays out of the entry bundle (§16.1 budget). Integration constraints from the G-04 bake-off:
//   * paste and drop go through the composer paste policy (paste.ts `sanitizePaste`) BEFORE Lexical parses them:
//     formatting kept as elements, active content and remote images dropped, pasted raster data: images (and pasted
//     image files) turned into inline parts referenced by `cid:`; plain text loses control characters;
//   * inline images are a custom node that keeps `cid:` in the document and shows the resolved part;
//   * the exported HTML is cleaned by the same allowlist (no Lexical class or style attributes go out) and every block
//     without `dir` gets `dir="auto"` (Lexical exports `dir` only when set explicitly);
//   * quoted history is never part of this document (the composer keeps it outside, src/composer/richText.ts).
// Lexical is pre-1.0: the version is pinned exactly in package.json; an upgrade reruns the G-04 checks.
import {
  $createParagraphNode, $createRangeSelection, $getRoot, $getSelection, $insertNodes, $isElementNode, $isRangeSelection,
  $setSelection, CLEAR_HISTORY_COMMAND, COMMAND_PRIORITY_HIGH, DecoratorNode, DROP_COMMAND, FORMAT_TEXT_COMMAND,
  PASTE_COMMAND, createEditor, type DOMConversionMap, type EditorConfig, type DOMExportOutput, type LexicalEditor, type LexicalNode,
  type NodeKey, type SerializedLexicalNode, type Spread, type TextFormatType,
} from 'lexical';
import { $createHeadingNode, $createQuoteNode, HeadingNode, QuoteNode, registerRichText } from '@lexical/rich-text';
import { INSERT_ORDERED_LIST_COMMAND, INSERT_UNORDERED_LIST_COMMAND, ListItemNode, ListNode, REMOVE_LIST_COMMAND, registerList } from '@lexical/list';
import { $toggleLink, AutoLinkNode, LinkNode } from '@lexical/link';
import { createEmptyHistoryState, registerHistory } from '@lexical/history';
import { $generateHtmlFromNodes, $generateNodesFromDOM } from '@lexical/html';
import { $insertGeneratedNodes } from '@lexical/clipboard';
import { $setBlocksType } from '@lexical/selection';
import { $getNearestNodeOfType, mergeRegister } from '@lexical/utils';
import { type PasteResult, classifyHref, classifyImageSrc, outgoingHtml, sanitizePaste, sanitizePlainPaste } from './paste';

/** The Lexical version this module was checked with (G-04); package.json pins it exactly. */
export const LEXICAL_VERSION = '0.53.0';

/** Idle time after the last change before the editor reports its HTML (typing never waits for an export). */
export const CHANGE_DELAY_MS = 150;

type SerializedCidImage = Spread<{ src: string; alt: string }, SerializedLexicalNode>;

/** Content-ID → data URL of the mounted editor's inline parts (each editor sets its own before it renders). */
const resolvers = new WeakMap<LexicalEditor, (cid: string) => string>();

/** An inline image: the document keeps `cid:<id>`, the editor shows the resolved part. */
export class CidImageNode extends DecoratorNode<null> {
  __src: string;
  __alt: string;
  static override getType(): string { return 'cid-image'; }
  static override clone(n: CidImageNode): CidImageNode { return new CidImageNode(n.__src, n.__alt, n.__key); }
  constructor(src: string, alt: string, key?: NodeKey) {
    super(key);
    this.__src = src;
    this.__alt = alt;
  }
  override createDOM(_config: EditorConfig, editor: LexicalEditor): HTMLElement {
    const span = document.createElement('span');
    const img = document.createElement('img');
    const cid = this.__src.slice(4);
    const shown = resolvers.get(editor)?.(cid) ?? '';
    // Only a resolved data: part is shown; nothing remote is ever loaded.
    if (classifyImageSrc(shown) === 'data') img.setAttribute('src', shown);
    img.setAttribute('data-cid', cid);
    img.setAttribute('alt', this.__alt);
    span.appendChild(img);
    return span;
  }
  override updateDOM(): boolean { return false; }
  override isInline(): boolean { return true; }
  override decorate(): null { return null; }
  override exportDOM(): DOMExportOutput {
    const img = document.createElement('img');
    img.setAttribute('src', this.__src);
    if (this.__alt) img.setAttribute('alt', this.__alt);
    return { element: img };
  }
  static override importDOM(): DOMConversionMap {
    return {
      img: () => ({
        conversion: (el: HTMLElement) => {
          const src = (el.getAttribute('src') ?? '').trim();
          // Only cid: images become nodes (the paste policy already turned data: images into parts).
          return { node: classifyImageSrc(src) === 'cid' ? new CidImageNode(src, el.getAttribute('alt') ?? '') : null };
        },
        priority: 1,
      }),
    };
  }
  static override importJSON(j: SerializedCidImage): CidImageNode { return new CidImageNode(j.src, j.alt); }
  override exportJSON(): SerializedCidImage { return { ...super.exportJSON(), type: 'cid-image', version: 1, src: this.__src, alt: this.__alt }; }
}

export type BlockKind = 'paragraph' | 'h2' | 'quote';
export type ListKind = 'bullet' | 'number';
/** What can be on where the cursor is. */
export type ActiveFormat = 'bold' | 'italic' | 'underline' | 'bullets' | 'numbers' | 'quote';

export interface RichEditorOptions {
  /** The inline parts the document can show (Content-ID → data URL). */
  inline(): Readonly<Record<string, string>>;
  /** The outgoing HTML after the user changed the document (debounced by CHANGE_DELAY_MS). */
  onChange(html: string): void;
  /** New inline parts from a paste or drop, and what the paste policy did. */
  onInline?(parts: Record<string, string>, report: PasteResult): void;
  /** The formats of the selection, when they changed (P22.18). */
  onActive?(on: ReadonlySet<ActiveFormat>): void;
  /** Content-ID source for pasted images (tests). */
  newCid?: () => string;
  /** CHANGE_DELAY_MS override (tests). */
  changeDelayMs?: number;
}

export interface RichEditor {
  /** The contenteditable element. */
  readonly root: HTMLElement;
  /** Replaces the document (a reopened draft, plain text switched to rich); not reported as a change. */
  setHtml(html: string): void;
  /** The outgoing HTML now: cleaned by the allowlist, `cid:` images, `dir="auto"` blocks. */
  html(): string;
  /** Reports a pending change at once (before a save) and returns the HTML. */
  flush(): string;
  /** Inserts clipboard or drop data at the selection, through the same paste policy as a paste or a drop. */
  paste(data: TransferData): void;
  setEditable(editable: boolean): void;
  /** The focus with the cursor where it was. */
  focus(): void;
  /** Selects by offsets in the plain text the document was made from (`textToHtml`: one paragraph per line). */
  select(start: number, end: number): void;
  format(kind: TextFormatType): void;
  block(kind: BlockKind): void;
  /** Null = no list. */
  list(kind: ListKind | null): void;
  /** The formats of the selection. */
  active(): ReadonlySet<ActiveFormat>;
  /** Turns the selection into a link to `href` (http(s) or mailto only; anything else removes the link). */
  link(href: string | null): void;
  destroy(): void;
}

/** The part of a DataTransfer the editor reads. */
export type TransferData = Pick<DataTransfer, 'getData'> & { readonly files?: ArrayLike<File> | null };

function $parse(editor: LexicalEditor, html: string): LexicalNode[] {
  return $generateNodesFromDOM(editor, new DOMParser().parseFromString(html, 'text/html'));
}

/** Lexical's export wraps text runs in spans and bold in <b><strong>: bare spans and such b wrappers are unwrapped. */
function tidy(html: string): string {
  const box = document.createElement('template');
  box.innerHTML = html;
  const unwrap = (el: Element) => el.replaceWith(...Array.from(el.childNodes));
  for (const span of Array.from(box.content.querySelectorAll('span'))) if (!span.attributes.length) unwrap(span);
  for (const b of Array.from(box.content.querySelectorAll('b'))) {
    if (!b.attributes.length && b.childNodes.length === 1 && b.firstElementChild?.tagName.toLowerCase() === 'strong') unwrap(b);
  }
  return box.innerHTML;
}

/** The selection to insert at: the current one, else the end of the document. */
function $selection() {
  const sel = $getSelection();
  if (sel) return sel;
  $setSelection($createRangeSelection());
  $getRoot().selectEnd();
  return $getSelection();
}

/** The formats of the selection; a block counts by where the selection starts. */
function $active(): Set<ActiveFormat> {
  const on = new Set<ActiveFormat>();
  const sel = $getSelection();
  if (!$isRangeSelection(sel)) return on;
  for (const kind of ['bold', 'italic', 'underline'] as const) if (sel.hasFormat(kind)) on.add(kind);
  const at = sel.anchor.getNode();
  const list = $getNearestNodeOfType(at, ListNode);
  if (list) on.add(list.getListType() === 'number' ? 'numbers' : 'bullets');
  if ($getNearestNodeOfType(at, QuoteNode)) on.add('quote');
  return on;
}

let seq = 0;
const defaultCid = () => `pasted-${Date.now().toString(36)}-${++seq}@towhom.invalid`;

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result ?? ''));
    r.onerror = () => reject(r.error ?? new Error('read failed'));
    r.readAsDataURL(file);
  });
}

/** Mounts the rich editor on `host` (an empty element the caller owns). */
export function mountRichEditor(host: HTMLElement, o: RichEditorOptions): RichEditor {
  const root = document.createElement('div');
  root.setAttribute('contenteditable', 'true');
  root.dir = 'auto';
  root.className = 'composer-rich-root';
  root.setAttribute('role', 'textbox');
  root.setAttribute('aria-multiline', 'true');
  root.spellcheck = true;
  host.appendChild(root);
  const editor = createEditor({
    namespace: 'towhom-composer',
    nodes: [HeadingNode, QuoteNode, ListNode, ListItemNode, LinkNode, AutoLinkNode, CidImageNode],
    onError: (e) => { throw e; },
  });
  resolvers.set(editor, (cid) => o.inline()[cid] ?? '');
  editor.setRootElement(root);
  const newCid = o.newCid ?? defaultCid;
  const delay = o.changeDelayMs ?? CHANGE_DELAY_MS;
  let loading = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const exportHtml = (): string => {
    let raw = '';
    editor.getEditorState().read(() => { raw = $generateHtmlFromNodes(editor, null); });
    // The same allowlist as paste: Lexical's own style/class attributes never go out; images stay cid:.
    return outgoingHtml(tidy(sanitizePaste(raw, newCid).html));
  };
  const active = () => editor.getEditorState().read($active);
  let told = '';
  const tellActive = () => {
    const on = active();
    const key = [...on].join(' ');
    if (key === told) return;
    told = key;
    o.onActive?.(on);
  };
  const report = () => {
    timer = null;
    o.onChange(exportHtml());
  };
  const insertClean = (html: string) => {
    const clean = sanitizePaste(html, newCid);
    if (Object.keys(clean.inline).length || clean.remoteDropped || clean.imagesRefused || clean.linksRemoved) {
      o.onInline?.(clean.inline, clean);
    }
    editor.update(() => {
      const sel = $selection();
      if (sel) $insertGeneratedNodes(editor, $parse(editor, clean.html), sel);
    }, { discrete: true });
  };
  const insertText = (text: string) => {
    const clean = sanitizePlainPaste(text);
    editor.update(() => {
      const sel = $selection();
      if ($isRangeSelection(sel)) sel.insertRawText(clean);
    }, { discrete: true });
  };
  const insertImages = (files: File[]) => {
    for (const file of files) {
      void readAsDataUrl(file).then((url) => {
        if (classifyImageSrc(url) !== 'data') {
          o.onInline?.({}, { html: '', inline: {}, remoteDropped: 0, inlined: 0, imagesRefused: 1, linksRemoved: 0 });
          return;
        }
        const cid = newCid();
        o.onInline?.({ [cid]: url }, { html: '', inline: { [cid]: url }, remoteDropped: 0, inlined: 1, imagesRefused: 0, linksRemoved: 0 });
        editor.update(() => {
          const sel = $selection();
          if ($isRangeSelection(sel)) sel.insertNodes([new CidImageNode(`cid:${cid}`, file.name)]);
        }, { discrete: true });
      }, () => undefined);
    }
  };
  // Clipboard and drop data are untrusted: HTML through the paste policy, text without control characters, image
  // files as inline parts; Lexical's own clipboard format is never read (it could carry unchecked nodes).
  const transfer = (data: TransferData | null): boolean => {
    if (!data) return false;
    const html = data.getData('text/html');
    if (html) {
      insertClean(html);
      return true;
    }
    const images = Array.from(data.files ?? []).filter((f) => /^image\/(png|jpe?g|gif|webp)$/i.test(f.type));
    if (images.length) {
      insertImages(images);
      return true;
    }
    const text = data.getData('text/plain');
    if (text) insertText(text);
    return true;
  };

  const unregister = mergeRegister(
    registerRichText(editor),
    registerList(editor),
    registerHistory(editor, createEmptyHistoryState(), 300),
    editor.registerCommand(PASTE_COMMAND, (event) => {
      const data = (event as ClipboardEvent).clipboardData ?? null;
      if (!data) return false;
      event.preventDefault();
      return transfer(data);
    }, COMMAND_PRIORITY_HIGH),
    editor.registerCommand(DROP_COMMAND, (event) => {
      event.preventDefault();
      return transfer(event.dataTransfer);
    }, COMMAND_PRIORITY_HIGH),
    editor.registerUpdateListener(({ dirtyElements, dirtyLeaves }) => {
      tellActive();
      if (loading || (dirtyElements.size === 0 && dirtyLeaves.size === 0)) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(report, delay);
    }),
  );

  return {
    root,
    setHtml(html) {
      loading = true;
      try {
        const clean = sanitizePaste(html, newCid).html;
        editor.update(() => {
          const r = $getRoot();
          r.clear();
          const nodes = $parse(editor, clean);
          if (!nodes.length) {
            r.append($createParagraphNode());
            return;
          }
          r.select();
          $insertNodes(nodes);
          // A leading inline run becomes its own paragraph: the root holds only blocks.
          for (const c of r.getChildren()) {
            if (!$isElementNode(c) && !(c instanceof DecoratorNode && !c.isInline())) {
              const p = $createParagraphNode();
              c.insertBefore(p);
              p.append(c);
            }
          }
        }, { discrete: true });
        editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
      } finally {
        loading = false;
      }
    },
    html: exportHtml,
    paste(data) {
      transfer(data);
    },
    flush() {
      if (timer !== null) {
        clearTimeout(timer);
        report();
      }
      return exportHtml();
    },
    setEditable(editable) {
      editor.setEditable(editable);
    },
    focus() {
      editor.focus();
    },
    select(start, end) {
      editor.update(() => {
        const lines = $getRoot().getChildren().filter($isElementNode);
        const at = (offset: number): [string, number, 'text' | 'element'] | null => {
          let left = offset;
          for (const line of lines) {
            const texts = line.getAllTextNodes();
            const size = texts.reduce((sum, x) => sum + x.getTextContentSize(), 0);
            if (left > size && line !== lines.at(-1)) {
              left -= size + 1;
              continue;
            }
            for (const text of texts) {
              if (left <= text.getTextContentSize()) return [text.getKey(), left, 'text'];
              left -= text.getTextContentSize();
            }
            return [line.getKey(), line.getChildrenSize(), 'element'];
          }
          return null;
        };
        const [from, to] = [at(start), at(end)];
        if (!from || !to) return;
        const range = $createRangeSelection();
        range.anchor.set(...from);
        range.focus.set(...to);
        $setSelection(range);
      }, { discrete: true });
    },
    format(kind) {
      editor.dispatchCommand(FORMAT_TEXT_COMMAND, kind);
    },
    block(kind) {
      editor.update(() => {
        const sel = $getSelection();
        if (!$isRangeSelection(sel)) return;
        $setBlocksType(sel, () => (kind === 'h2' ? $createHeadingNode('h2') : kind === 'quote' ? $createQuoteNode() : $createParagraphNode()));
      });
    },
    list(kind) {
      editor.dispatchCommand(kind === null ? REMOVE_LIST_COMMAND : kind === 'number' ? INSERT_ORDERED_LIST_COMMAND : INSERT_UNORDERED_LIST_COMMAND, undefined);
    },
    active,
    link(href) {
      const ok = href !== null && classifyHref(href) === 'ok' && !href.startsWith('#');
      editor.update(() => $toggleLink(ok ? href : null));
    },
    destroy() {
      if (timer !== null) clearTimeout(timer);
      unregister();
      editor.setRootElement(null);
      root.remove();
    },
  };
}
