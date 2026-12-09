// SPDX-License-Identifier: AGPL-3.0-only
// Sandboxed reader frame (P6.07, ADR-0003): the only place mail HTML is rendered. The body is sanitized here
// (DOMPurify, policy.ts bounds) and handed to the frame as `srcdoc` under the reader CSP; no
// dangerouslySetInnerHTML. Links open only on an explicit click, outside the app (PlatformAdapter.openExternalLink).
import { useMemo, useRef } from 'react';
import { platform } from '../platform';
import { READER_SANDBOX, externalLinkTarget, readerDocument } from './frame';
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
  onSanitized?(result: Sanitized): void;
}

export function ReaderFrame({ body, title, sanitizer, onSanitized }: ReaderFrameProps) {
  const ref = useRef<HTMLIFrameElement>(null);
  const result = useMemo(
    () => (sanitizer ?? mailSanitizer()).sanitize(body.content, body.inline ? { kind: body.kind, inline: body.inline } : { kind: body.kind }),
    [body, sanitizer],
  );
  const onLoad = () => {
    const doc = ref.current?.contentDocument;
    if (!doc || !ref.current) return;
    ref.current.style.height = `${doc.documentElement.scrollHeight}px`;
    doc.addEventListener('click', (e) => {
      const a = (e.target as Element | null)?.closest?.('a[href]');
      if (!a) return;
      e.preventDefault();
      const url = externalLinkTarget(a.getAttribute('href'));
      if (url) void platform().openExternalLink(url);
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
      srcDoc={readerDocument(result.html)}
      data-reader-mode={result.mode}
      data-remote-blocked={result.counts.remoteBlocked}
      onLoad={onLoad}
    />
  );
}
