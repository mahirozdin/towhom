// SPDX-License-Identifier: AGPL-3.0-only
// Sandboxed reader frame (P6.07, ADR-0003): the only place mail HTML is rendered. The body is sanitized here
// (DOMPurify, policy.ts bounds) and handed to the frame as `srcdoc` under the reader CSP; no
// dangerouslySetInnerHTML. Links open only on an explicit click, outside the app (PlatformAdapter.openExternalLink: the
// system browser on desktop and mobile shells, a new noopener context on web). Remote images appear only after the user
// loaded them through the backend proxy (P11.04, reader/remote.ts), as data: URLs under the unchanged frame CSP.
// P21.10: a key pressed while the focus is in the message is dispatched again on the frame element, so the app's
// shortcuts work there too. The mail cannot send one itself: it has no scripts.
// P22.31: the frame takes the size of its message again whenever its width changes (reader/fit.ts); web and mail addresses of
// a text are links. P22.35: a mail address goes to the caller when it takes one: a message is started here.
import { useEffect, useMemo, useRef } from 'react';
import { platform } from '../platform';
import { fitFrame } from './fit';
import { READER_SANDBOX, type ReaderTheme, externalLinkTarget, readerDocument } from './frame';
import { classifyLinkUrl } from './policy';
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
  /** Web and mail addresses of a text body are links (P22.31); the source of a message has none. */
  links?: boolean;
  /** Takes a clicked mail address (P22.35); omitted = the system's mail program. */
  onMailto?: ((url: string) => void) | undefined;
}

/** The size of the box that scrolls around the message. */
function around(frame: HTMLElement): string {
  const box = frame.closest<HTMLElement>('.reader-scroll');
  return box ? `${box.offsetWidth} ${box.offsetHeight}` : '';
}

export function ReaderFrame({ body, title, sanitizer, remoteImages, onSanitized, theme, links = true, onMailto }: ReaderFrameProps) {
  const ref = useRef<HTMLIFrameElement>(null);
  const result = useMemo(
    () => (sanitizer ?? mailSanitizer()).sanitize(body.content, {
      kind: body.kind, links, ...(body.inline ? { inline: body.inline } : {}), ...(remoteImages ? { remote: remoteImages } : {}),
    }),
    [body, links, sanitizer, remoteImages],
  );
  /** The width the message was measured at (0 while it is not shown) and the size of what scrolls around it; null before it is there. */
  const measured = useRef<{ width: number; around: string } | null>(null);
  const html = body.kind === 'html';
  const fit = () => {
    if (!ref.current) return;
    measured.current = { width: ref.current.clientWidth, around: around(ref.current) };
    if (measured.current.width > 0) fitFrame(ref.current, html);
  };
  const latest = useRef(fit);
  const mailto = useRef(onMailto);
  useEffect(() => {
    latest.current = fit;
    mailto.current = onMailto;
  });
  useEffect(() => {
    const frame = ref.current;
    if (!frame || typeof ResizeObserver === 'undefined') return;
    let next = 0;
    // In the next frame: the new height would be another change of size inside the observer. Only the width counts: the
    // height is what fit() sets.
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(next);
      next = requestAnimationFrame(() => {
        const last = measured.current;
        if (!last || frame.clientWidth === last.width) return;
        // Wider in the same room: the scrollbar beside the message left, because a narrower mail is a lower one. At the full
        // width it would come back, and so on without end; the message stays whole at the size it has.
        if (last.width > 0 && frame.clientWidth > last.width && last.around !== '' && around(frame) === last.around) return;
        latest.current();
      });
    });
    observer.observe(frame);
    return () => {
      cancelAnimationFrame(next);
      observer.disconnect();
    };
  }, []);
  const onLoad = () => {
    const doc = ref.current?.contentDocument;
    if (!doc || !ref.current) return;
    fit();
    doc.addEventListener('click', (e) => {
      const a = (e.target as Element | null)?.closest?.('a[href]');
      if (!a) return;
      e.preventDefault();
      const url = externalLinkTarget(a.getAttribute('href'));
      if (!url) return;
      if (mailto.current && classifyLinkUrl(url) === 'mailto') mailto.current(url);
      else void platform().openExternalLink(url);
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
