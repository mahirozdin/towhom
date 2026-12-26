// SPDX-License-Identifier: AGPL-3.0-only
// Sandboxed reader frame (P6.07, ADR-0003): the only place mail HTML is rendered. The body is sanitized here
// (DOMPurify, policy.ts bounds) and handed to the frame as `srcdoc` under the reader CSP; no
// dangerouslySetInnerHTML. Links open only on an explicit click, outside the app (PlatformAdapter.openExternalLink: the
// system browser on desktop and mobile shells, a new noopener context on web). Remote images appear only after the user
// loaded them through the backend proxy (P11.04, reader/remote.ts), as data: URLs under the unchanged frame CSP.
// P21.10: a key pressed while the focus is in the message is dispatched again on the frame element, so the app's
// shortcuts work there too. The mail cannot send one itself: it has no scripts.
import { useMemo, useRef } from 'react';
import { platform } from '../platform';
import { READER_SANDBOX, type ReaderTheme, externalLinkTarget, readerDocument } from './frame';
import { type MailSanitizer, type Sanitized, mailSanitizer } from './sanitize';

export interface ReaderBody {
  kind: 'html' | 'text';
  content: string;
  inline?: Readonly<Record<string, string>>;
}

export interface ReaderFrameProps {
  body: ReaderBody;
  title: string;
  sanitizer?: MailSanitizer;
  /** Remote images the user loaded through the backend proxy, by placeholder index (P11.04). */
  remoteImages?: Readonly<Record<number, string>>;
  onSanitized?(result: Sanitized): void;
  /** The look of a text body (P22.04); an HTML body never takes it. */
  theme?: ReaderTheme;
}

export function ReaderFrame({ body, title, sanitizer, remoteImages, onSanitized, theme }: ReaderFrameProps) {
  const ref = useRef<HTMLIFrameElement>(null);
  const result = useMemo(
    () => (sanitizer ?? mailSanitizer()).sanitize(body.content, {
      kind: body.kind, ...(body.inline ? { inline: body.inline } : {}), ...(remoteImages ? { remote: remoteImages } : {}),
    }),
    [body, sanitizer, remoteImages],
  );
  const onLoad = () => {
    const doc = ref.current?.contentDocument;
    if (!doc || !ref.current) return;
    if (body.kind === 'text' && theme) ref.current.style.height = '0'; // a short text takes no more than it needs: a document is never lower than its frame
    ref.current.style.height = `${doc.documentElement.scrollHeight}px`;
    doc.addEventListener('click', (e) => {
      const a = (e.target as Element | null)?.closest?.('a[href]');
      if (!a) return;
      e.preventDefault();
      const url = externalLinkTarget(a.getAttribute('href'));
      if (url) void platform().openExternalLink(url);
    });
    doc.addEventListener('keydown', (e) => {
      const { key, code, ctrlKey, metaKey, altKey, shiftKey, repeat, isComposing } = e;
      const same = new KeyboardEvent('keydown', { key, code, ctrlKey, metaKey, altKey, shiftKey, repeat, isComposing, bubbles: true, cancelable: true });
      if (ref.current?.dispatchEvent(same) === false) e.preventDefault();
    });
    onSanitized?.(result);
  };
  return (
    <iframe
      ref={ref}
      className="reader-frame"
      title={title}
      sandbox={READER_SANDBOX}
      referrerPolicy="no-referrer"
      srcDoc={readerDocument(result.html, body.kind === 'text' ? theme : undefined)}
      data-reader-mode={result.mode}
      data-remote-blocked={result.counts.remoteBlocked}
      data-remote-loaded={result.counts.remoteLoaded}
      onLoad={onLoad}
    />
  );
}
