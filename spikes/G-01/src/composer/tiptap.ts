// SPDX-License-Identifier: AGPL-3.0-only
// G-04 (P1.07) candidate 1: TipTap 3 (ProseMirror) with StarterKit (paragraphs, headings, lists, blockquote, bold/
// italic/underline/strike, link, history) and an inline image node that keeps the cid: reference as its source and
// shows the resolved inline part. textDirection 'auto' gives every block dir="auto" (per-paragraph RTL).
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Image from '@tiptap/extension-image';
import { hygienize } from './hygiene.ts';
import { VERSIONS } from './policy.ts';
import { blockText, toOutgoing, type ComposerHandle, type Mount } from './adapter.ts';

export const mountTiptap: Mount = (host, opts) => {
  const CidImage = Image.extend({
    renderHTML({ HTMLAttributes }) {
      const src = String(HTMLAttributes.src ?? '');
      const cid = /^cid:/i.test(src) ? src.slice(4) : null;
      const shown = cid ? opts.inline.get(cid) ?? '' : src;
      return ['img', { ...HTMLAttributes, src: shown, ...(cid ? { 'data-cid': cid } : {}) }];
    },
  }).configure({ inline: true, allowBase64: false });
  const el = document.createElement('div');
  host.appendChild(el);
  const editor = new Editor({
    element: el,
    extensions: [StarterKit.configure({ link: { openOnClick: false, autolink: false, HTMLAttributes: { target: null, rel: null } } }), CidImage],
    textDirection: 'auto',
    editorProps: opts.hygiene ? { transformPastedHTML: (html: string) => hygienize(html, opts.inline).html } : {},
  });
  const root = editor.view.dom as HTMLElement;
  const handle: ComposerHandle = {
    lib: 'tiptap',
    version: VERSIONS.tiptap,
    root,
    setHtml: (html) => { editor.chain().setMeta('addToHistory', false).setContent(html, { emitUpdate: false }).run(); },
    exportHtml: () => toOutgoing(editor.getHTML()),
    text: () => blockText(root),
    caret: (at) => { editor.commands.focus(at); },
    undo: () => { editor.commands.undo(); },
    splitBlock: () => { editor.commands.splitBlock(); },
    destroy: () => { editor.destroy(); el.remove(); },
  };
  return handle;
};
