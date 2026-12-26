// SPDX-License-Identifier: AGPL-3.0-only
// The composer's rich text area (P12.20, ADR-0004): mounts the Lexical editor (src/composer/lexicalEditor.ts, loaded
// with a dynamic import so Lexical is its own chunk) on a host element React does not render into. The
// formatting buttons stand in the composer's action bar (P22.05) and reach the editor through `handleRef`. The editor
// reports its outgoing HTML after the user stops for a moment (typing never waits on an export); `handleRef.current.flush()` returns the current HTML at once before a save or send. Pasted content is cleaned by the
// paste policy before Lexical sees it; new inline images and what the policy removed come back through `onInline`.
import { type MutableRefObject, useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import type { PasteResult } from '../../composer/paste';
import type { ActiveFormat, RichEditor as Editor, RichEditorOptions } from '../../composer/lexicalEditor';

export type LexicalModule = typeof import('../../composer/lexicalEditor');

/** The editor module (its own chunk); tests may pass a loader. */
export const loadLexical = (): Promise<LexicalModule> => import('../../composer/lexicalEditor');

export interface RichEditorHandle {
  /** The current outgoing HTML (a pending change reported first); null while the editor is not loaded. */
  flush(): string | null;
  /** Formats what is selected. */
  run(format: RichFormat): void;
  /** The focus goes to where the cursor was. */
  focus(): void;
}

export type EditorState = 'loading' | 'ready' | 'failed';
export type RichFormat = ActiveFormat;
/** What waits for the editor: the focus with this selection, and the format asked for while the text was plain. */
export interface PendingFormat { format?: RichFormat; start: number; end: number }

export interface RichEditorProps {
  /** The document to show; a new `version` replaces the editor's document (reopen, switch to rich, AI apply). */
  doc: { html: string; version: number };
  inline: Readonly<Record<string, string>>;
  readOnly: boolean;
  labelledBy: string;
  onChange(html: string): void;
  onInline(parts: Record<string, string>, report: PasteResult): void;
  /** Told whether the editor is there: the buttons that act on it stand in the composer's bar. */
  onState?(state: EditorState): void;
  /** The formats of the selection, when they changed. */
  onActive?(on: ReadonlySet<RichFormat>): void;
  /** Applied as soon as the editor is there. */
  pending?: MutableRefObject<PendingFormat | null>;
  handleRef?: MutableRefObject<RichEditorHandle | null>;
  load?: () => Promise<LexicalModule>;
  /** Overrides of the editor options (tests: change delay, Content-IDs). */
  options?: Partial<Pick<RichEditorOptions, 'changeDelayMs' | 'newCid'>>;
}

export const RICH_LABEL: Readonly<Record<RichFormat, MessageKey>> = {
  bold: 'mail.compose.rich.bold', italic: 'mail.compose.rich.italic', underline: 'mail.compose.rich.underline',
  bullets: 'mail.compose.rich.bullets', numbers: 'mail.compose.rich.numbers', quote: 'mail.compose.rich.quote',
};
const RUN: Readonly<Record<RichFormat, (e: Editor) => void>> = {
  bold: (e) => e.format('bold'), italic: (e) => e.format('italic'), underline: (e) => e.format('underline'),
  // pressed again they are off, as the others
  bullets: (e) => e.list(e.active().has('bullets') ? null : 'bullet'), numbers: (e) => e.list(e.active().has('numbers') ? null : 'number'),
  quote: (e) => e.block(e.active().has('quote') ? 'paragraph' : 'quote'),
};

export function RichTextArea({ doc, inline, readOnly, labelledBy, onChange, onInline, onState, onActive, pending, handleRef, load = loadLexical, options }: RichEditorProps) {
  const t = useT();
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<Editor | null>(null);
  const [state, setState] = useState<EditorState>('loading');
  // Callbacks and the inline parts change with every render; the mounted editor reads the latest through refs.
  const live = useRef({ onChange, onInline, onState, onActive, inline });
  const docRef = useRef(doc);
  useEffect(() => {
    live.current = { onChange, onInline, onState, onActive, inline };
    docRef.current = doc;
  });
  const shown = useRef<number | null>(null);
  // Parts pasted in this session: the editor shows them at once, before the composer's state has them.
  const pasted = useRef<Record<string, string>>({});

  useEffect(() => {
    let cancelled = false;
    load().then((m) => {
      const el = host.current;
      if (cancelled || !el) return;
      const ed = m.mountRichEditor(el, {
        inline: () => ({ ...live.current.inline, ...pasted.current }),
        onChange: (html) => live.current.onChange(html),
        onActive: (on) => live.current.onActive?.(on),
        onInline: (parts, report) => {
          pasted.current = { ...pasted.current, ...parts };
          live.current.onInline(parts, report);
        },
        ...options,
      });
      ed.root.setAttribute('aria-labelledby', labelledBy);
      ed.root.id = 'composer-body';
      ed.setHtml(docRef.current.html);
      shown.current = docRef.current.version;
      editor.current = ed;
      setState('ready');
      live.current.onState?.('ready');
      const first = pending?.current;
      if (first && pending) {
        pending.current = null;
        ed.select(first.start, first.end);
        ed.focus();
        if (first.format) RUN[first.format](ed);
      }
    }, () => {
      if (cancelled) return;
      setState('failed');
      live.current.onState?.('failed');
    });
    return () => {
      cancelled = true;
      editor.current?.destroy();
      editor.current = null;
    };
    // The editor mounts once per composer; later documents arrive through `doc.version`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const ed = editor.current;
    if (!ed || shown.current === doc.version) return;
    shown.current = doc.version;
    ed.setHtml(doc.html);
  }, [doc, state]);

  useEffect(() => {
    editor.current?.setEditable(!readOnly);
  }, [readOnly, state]);

  useEffect(() => {
    if (!handleRef) return;
    handleRef.current = {
      flush: () => editor.current?.flush() ?? null,
      run: (format) => {
        if (editor.current) RUN[format](editor.current);
      },
      focus: () => editor.current?.focus(),
    };
    return () => {
      handleRef.current = null;
    };
  }, [handleRef]);

  return (
    <div className="composer-rich" data-part="rich" data-editor={state}>
      {state === 'loading' ? <p role="status">{t('mail.compose.rich.loading')}</p> : null}
      {state === 'failed' ? <p role="alert">{t('mail.compose.rich.loadFailed')}</p> : null}
      <div ref={host} className="composer-rich-host" />
    </div>
  );
}
