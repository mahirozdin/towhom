// SPDX-License-Identifier: AGPL-3.0-only
// G-04 (P1.07) candidate 2: Lexical (vanilla, no React binding) with rich text (headings, quotes), lists, links,
// history and an inline decorator image node that keeps the cid: reference and shows the resolved inline part.
// Lexical shows blocks with dir="auto" but exports dir only when set explicitly, so a Hebrew paragraph would reach the
// recipient as LTR: the outgoing pass gives every block without dir a dir="auto" (the integration fix G-04 found).
import {
  $createParagraphNode, $getRoot, $getSelection, $insertNodes, $isElementNode, CLEAR_HISTORY_COMMAND, COMMAND_PRIORITY_HIGH, DecoratorNode, INSERT_PARAGRAPH_COMMAND,
  PASTE_COMMAND, UNDO_COMMAND, createEditor, type DOMConversionMap, type DOMExportOutput, type LexicalNode, type NodeKey,
  type SerializedLexicalNode, type Spread,
} from 'lexical';
import { HeadingNode, QuoteNode, registerRichText } from '@lexical/rich-text';
import { ListItemNode, ListNode } from '@lexical/list';
import { AutoLinkNode, LinkNode } from '@lexical/link';
import { createEmptyHistoryState, registerHistory } from '@lexical/history';
import { $generateHtmlFromNodes, $generateNodesFromDOM } from '@lexical/html';
import { $insertGeneratedNodes } from '@lexical/clipboard';
import { mergeRegister } from '@lexical/utils';
import { hygienize } from './hygiene.ts';
import { VERSIONS } from './policy.ts';
import { blockText, toOutgoing, type ComposerHandle, type Mount } from './adapter.ts';

const BLOCKS = 'p, h1, h2, h3, h4, h5, h6, li, blockquote, pre';
/** Outgoing blocks keep their direction per paragraph: dir="auto" where the editor set none. */
export function withBlockDir(html: string): string {
  const t = document.createElement('template');
  t.innerHTML = html;
  for (const el of Array.from(t.content.querySelectorAll(BLOCKS))) if (!el.hasAttribute('dir')) el.setAttribute('dir', 'auto');
  return t.innerHTML;
}

type SerializedCidImage = Spread<{ src: string; alt: string }, SerializedLexicalNode>;
/** Resolver of the mounted editor (one composer at a time in the spike). */
let resolveCid: (cid: string) => string = () => '';

export class CidImageNode extends DecoratorNode<null> {
  __src: string;
  __alt: string;
  static getType(): string { return 'cid-image'; }
  static clone(n: CidImageNode): CidImageNode { return new CidImageNode(n.__src, n.__alt, n.__key); }
  constructor(src: string, alt: string, key?: NodeKey) { super(key); this.__src = src; this.__alt = alt; }
  createDOM(): HTMLElement {
    const span = document.createElement('span');
    const img = document.createElement('img');
    const cid = /^cid:/i.test(this.__src) ? this.__src.slice(4) : null;
    img.setAttribute('src', cid ? resolveCid(cid) : this.__src);
    if (cid) img.setAttribute('data-cid', cid);
    if (this.__alt) img.setAttribute('alt', this.__alt);
    span.appendChild(img);
    return span;
  }
  updateDOM(): boolean { return false; }
  isInline(): boolean { return true; }
  decorate(): null { return null; }
  exportDOM(): DOMExportOutput {
    const img = document.createElement('img');
    img.setAttribute('src', this.__src);
    if (this.__alt) img.setAttribute('alt', this.__alt);
    return { element: img };
  }
  static importDOM(): DOMConversionMap {
    return {
      img: () => ({ conversion: (el: HTMLElement) => ({ node: new CidImageNode(el.getAttribute('src') ?? '', el.getAttribute('alt') ?? '') }), priority: 0 }),
    };
  }
  static importJSON(j: SerializedCidImage): CidImageNode { return new CidImageNode(j.src, j.alt); }
  exportJSON(): SerializedCidImage { return { ...super.exportJSON(), type: 'cid-image', version: 1, src: this.__src, alt: this.__alt }; }
}

function $parse(editor: ReturnType<typeof createEditor>, html: string): LexicalNode[] {
  return $generateNodesFromDOM(editor, new DOMParser().parseFromString(html, 'text/html'));
}

export const mountLexical: Mount = (host, opts) => {
  resolveCid = (cid) => opts.inline.get(cid) ?? '';
  const root = document.createElement('div');
  root.contentEditable = 'true';
  root.style.cssText = 'outline:none;white-space:pre-wrap;word-break:break-word';
  host.appendChild(root);
  const editor = createEditor({
    namespace: 'g04',
    nodes: [HeadingNode, QuoteNode, ListNode, ListItemNode, LinkNode, AutoLinkNode, CidImageNode],
    onError: (e) => { throw e; },
  });
  editor.setRootElement(root);
  const history = createEmptyHistoryState();
  const unregister = mergeRegister(
    registerRichText(editor),
    registerHistory(editor, history, 300),
    opts.hygiene
      ? editor.registerCommand(PASTE_COMMAND, (event) => {
        const html = (event as ClipboardEvent).clipboardData?.getData('text/html');
        if (!html) return false; // plain text: the default handler inserts it as text
        event.preventDefault();
        const clean = hygienize(html, opts.inline).html;
        editor.update(() => {
          const sel = $getSelection();
          if (sel) $insertGeneratedNodes(editor, $parse(editor, clean), sel);
        });
        return true;
      }, COMMAND_PRIORITY_HIGH)
      : () => undefined,
  );
  const handle: ComposerHandle = {
    lib: 'lexical',
    version: VERSIONS.lexical,
    root,
    setHtml: (html) => {
      editor.update(() => {
        const r = $getRoot();
        r.clear();
        const nodes = $parse(editor, html);
        if (!nodes.length) { r.append($createParagraphNode()); return; }
        r.select();
        $insertNodes(nodes);
        // A leading inline run becomes its own paragraph; make sure the root holds only blocks.
        for (const c of r.getChildren()) if (!$isElementNode(c) && !(c instanceof DecoratorNode && !c.isInline())) { const p = $createParagraphNode(); c.insertBefore(p); p.append(c); }
      }, { discrete: true });
      editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
    },
    exportHtml: () => {
      let html = '';
      editor.getEditorState().read(() => { html = $generateHtmlFromNodes(editor, null); });
      return withBlockDir(toOutgoing(html));
    },
    text: () => blockText(root),
    caret: (at) => {
      root.focus({ preventScroll: true });
      editor.update(() => { if (at === 'start') $getRoot().selectStart(); else $getRoot().selectEnd(); }, { discrete: true });
    },
    undo: () => { editor.dispatchCommand(UNDO_COMMAND, undefined); },
    splitBlock: () => { editor.dispatchCommand(INSERT_PARAGRAPH_COMMAND, undefined); },
    destroy: () => { unregister(); editor.setRootElement(null); root.remove(); },
  };
  return handle;
};
