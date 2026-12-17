// SPDX-License-Identifier: AGPL-3.0-only
// The composer's rich text area (P12.20, ADR-0004): mounts the Lexical editor (src/composer/lexicalEditor.ts, loaded
// with a dynamic import so Lexical is its own chunk) on a host element React does not render into, with a small
// formatting toolbar. The editor reports its outgoing HTML after the user stops for a moment (typing never waits on an
// export); `handleRef.current.flush()` returns the current HTML at once before a save or send. Pasted content is cleaned by the
// paste policy before Lexical sees it; new inline images and what the policy removed come back through `onInline`.
import { type MutableRefObject, useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import type { PasteResult } from '../../composer/paste';
import type { RichEditor as Editor, RichEditorOptions } from '../../composer/lexicalEditor';

export type LexicalModule = typeof import('../../composer/lexicalEditor');

/** The editor module (its own chunk); tests may pass a loader. */
export const loadLexical = (): Promise<LexicalModule> => import('../../composer/lexicalEditor');

export interface RichEditorHandle {
  /** The current outgoing HTML (a pending change reported first); null while the editor is not loaded. */
  flush(): string | null;
}

export interface RichEditorProps {
  /** The document to show; a new `version` replaces the editor's document (reopen, switch to rich, AI apply). */
  doc: { html: string; version: number };
  inline: Readonly<Record<string, string>>;
  readOnly: boolean;
  labelledBy: string;
  onChange(html: string): void;
  onInline(parts: Record<string, string>, report: PasteResult): void;
  handleRef?: MutableRefObject<RichEditorHandle | null>;
  load?: () => Promise<LexicalModule>;
  /** Overrides of the editor options (tests: change delay, Content-IDs). */
  options?: Partial<Pick<RichEditorOptions, 'changeDelayMs' | 'newCid'>>;
}

const TOOLS: readonly { action: string; label: MessageKey; run: (e: Editor) => void }[] = [
  { action: 'bold', label: 'mail.compose.rich.bold', run: (e) => e.format('bold') },
  { action: 'italic', label: 'mail.compose.rich.italic', run: (e) => e.format('italic') },
  { action: 'underline', label: 'mail.compose.rich.underline', run: (e) => e.format('underline') },
  { action: 'bullets', label: 'mail.compose.rich.bullets', run: (e) => e.list('bullet') },
  { action: 'numbers', label: 'mail.compose.rich.numbers', run: (e) => e.list('number') },
  { action: 'quote', label: 'mail.compose.rich.quote', run: (e) => e.block('quote') },
];

export function RichTextArea({ doc, inline, readOnly, labelledBy, onChange, onInline, handleRef, load = loadLexical, options }: RichEditorProps) {
  const t = useT();
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<Editor | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  // Callbacks and the inline parts change with every render; the mounted editor reads the latest through refs.
  const live = useRef({ onChange, onInline, inline });
  const docRef = useRef(doc);
  useEffect(() => {
    live.current = { onChange, onInline, inline };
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
    }, () => {
      if (!cancelled) setState('failed');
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
    handleRef.current = { flush: () => editor.current?.flush() ?? null };
    return () => {
      handleRef.current = null;
    };
  }, [handleRef]);

  return (
    <div className="composer-rich" data-part="rich" data-editor={state}>
      <div role="toolbar" aria-label={t('mail.compose.rich.toolbar')} className="composer-rich-toolbar">
        {TOOLS.map((tool) => (
          <button key={tool.action} type="button" data-rich={tool.action} disabled={readOnly || state !== 'ready'}
            // Keep the editor's selection: the toolbar acts on it.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => editor.current && tool.run(editor.current)}>
            {t(tool.label)}
          </button>
        ))}
      </div>
      {state === 'loading' ? <p role="status">{t('mail.compose.rich.loading')}</p> : null}
      {state === 'failed' ? <p role="alert">{t('mail.compose.rich.loadFailed')}</p> : null}
      <div ref={host} className="composer-rich-host" />
    </div>
  );
}
