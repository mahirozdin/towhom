// SPDX-License-Identifier: AGPL-3.0-only
// One attachment with its actions (P11.08, UX-11; flow in attachmentFiles.ts), used by the reader's attachment list,
// the attachment explorer and a contact's files. The name is the cleaned display name (store/attachments.ts), shown
// as React text. Actions run only on a click:
//   - Preview (raster images and plain text only): bytes through the backend, checked again, shown in a sandboxed
//     frame under the reader CSP; a mismatch or an oversized file is refused with a reason, never shown;
//   - Save: handed to the platform as a download; an executable first asks for confirmation, is never previewed and
//     is never opened by the app (there is no "open" action at all).
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useLocale, useT } from '../../i18n/I18nProvider';
import { attachmentKind, displayFilename, previewKind, type AttachmentMeta } from '../../store/attachments';
import {
  AttachmentOfflineError, AttachmentUnavailableError, PREVIEW_SANDBOX, buildPreview, defaultAttachmentServices, previewDocument, saveName,
  type AttachmentRef, type AttachmentServices, type Preview,
} from './attachmentFiles';

type PreviewStep =
  | { readonly step: 'closed' }
  | { readonly step: 'loading' }
  | { readonly step: 'shown'; readonly preview: Preview }
  | { readonly step: LoadFailure };

/** Why the bytes did not come. */
type LoadFailure = 'unavailable' | 'offline' | 'failed';
const FAILURE_TEXT = {
  unavailable: 'mail.attachments.unavailable', offline: 'mail.attachments.offline', failed: 'mail.attachments.failed',
  notSaved: 'mail.attachments.notSaved',
} as const;

/** `notSaved`: the bytes came, but the platform could not write the file. */
type SaveStep = 'idle' | 'confirm' | 'saving' | 'saved' | 'notSaved' | LoadFailure;

/** File size in the UI locale (B, kB, MB, GB; decimal units). */
export function formatSize(bytes: number, locale: string): string {
  const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte'] as const;
  let v = Math.max(0, bytes);
  let u = 0;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  return new Intl.NumberFormat(locale, { style: 'unit', unit: units[u], unitDisplay: 'short', maximumFractionDigits: u === 0 ? 0 : 1 }).format(v);
}

export interface AttachmentItemProps {
  meta: AttachmentMeta;
  /** Where the bytes come from (account, message, part). */
  at: Omit<AttachmentRef, 'partId'>;
  services?: AttachmentServices;
  /** Extra line under the name (the explorer shows the message it came with). */
  context?: ReactNode;
  onOpenMessage?(): void;
}

export function AttachmentItem({ meta, at, services = defaultAttachmentServices, context, onOpenMessage }: AttachmentItemProps) {
  const t = useT();
  const locale = useLocale();
  const name = displayFilename(meta.filename);
  const shown = name || t('mail.attachments.noName');
  const kind = attachmentKind(meta);
  const canPreview = previewKind(meta) !== 'none';
  const [preview, setPreview] = useState<PreviewStep>({ step: 'closed' });
  const [save, setSave] = useState<SaveStep>('idle');
  const bytes = useRef<Promise<Uint8Array> | null>(null);
  const ctrl = useRef<AbortController | null>(null);
  useEffect(() => () => ctrl.current?.abort(), []);
  const ref: AttachmentRef = { accountId: at.accountId, messageId: at.messageId, partId: meta.partId };
  const load = (): Promise<Uint8Array> => {
    if (!bytes.current) {
      ctrl.current = new AbortController();
      const p = services.source(ref, ctrl.current.signal).then((r) => r.bytes);
      bytes.current = p;
      p.catch(() => {
        if (bytes.current === p) bytes.current = null;
      });
    }
    return bytes.current;
  };
  const failure = (e: unknown): LoadFailure => (e instanceof AttachmentOfflineError ? 'offline'
    : e instanceof AttachmentUnavailableError || (e instanceof Error && e.name === 'AttachmentUnavailableError') ? 'unavailable' : 'failed');
  const openPreview = () => {
    if (preview.step === 'loading' || preview.step === 'shown') {
      setPreview({ step: 'closed' });
      return;
    }
    setPreview({ step: 'loading' });
    load().then(
      (b) => setPreview({ step: 'shown', preview: buildPreview(meta, b) }),
      (e: unknown) => setPreview({ step: failure(e) }),
    );
  };
  const doSave = () => {
    setSave('saving');
    load().then(
      async (b) => {
        const outcome = await Promise.resolve().then(() => services.save(saveName(meta.filename), b)).catch(() => 'unsupported' as const);
        // The user closed the save dialog: nothing happened, Save is there again.
        setSave(outcome === 'cancelled' ? 'idle' : outcome === 'unsupported' ? 'notSaved' : 'saved');
      },
      (e: unknown) => setSave(failure(e)),
    );
  };
  // The confirmation takes Save's place and gives it back: the focus goes along, first to the harmless choice.
  const item = useRef<HTMLLIElement>(null);
  const shift = (step: SaveStep, focus: string) => {
    flushSync(() => setSave(step));
    item.current?.querySelector<HTMLElement>(`[data-action="${focus}"]`)?.focus();
  };
  const shownPreview = preview.step === 'shown' && preview.preview.kind !== 'refused' ? preview.preview : null;
  const doc = useMemo(() => (shownPreview ? previewDocument(shownPreview, shown) : null), [shownPreview, shown]);
  const open = preview.step === 'loading' || preview.step === 'shown';
  return (
    <li ref={item} tabIndex={-1} className="attachment" data-kind={kind} data-part-id={meta.partId} data-preview={preview.step} data-save={save}>
      <div className="attachment-head">
        <span className="attachment-name" dir="auto">{shown}</span>
        <span className="attachment-meta">{t('mail.attachments.kindSize', { kind: t(`mail.attachments.kind.${kind}`), size: formatSize(meta.size, locale) })}</span>
      </div>
      {context ? <div className="attachment-context">{context}</div> : null}
      {kind === 'executable' ? (
        <p className="attachment-warning" role="note" data-warning="executable">{t('mail.attachments.executable')}</p>
      ) : null}
      <div className="attachment-actions">
        {canPreview ? (
          <button type="button" data-action="attachment-preview" aria-expanded={open} onClick={openPreview}>
            {t(open ? 'mail.attachments.hidePreview' : 'mail.attachments.preview')}
          </button>
        ) : null}
        {save !== 'confirm' ? (
          <button type="button" data-action="attachment-save" disabled={save === 'saving'}
            onClick={() => (kind === 'executable' ? shift('confirm', 'attachment-save-cancel') : doSave())}>{t('mail.attachments.save')}</button>
        ) : null}
        {onOpenMessage ? <button type="button" data-action="attachment-open-message" onClick={onOpenMessage}>{t('mail.attachments.openMessage')}</button> : null}
      </div>
      {save === 'confirm' ? (
        <div className="attachment-confirm" role="group" aria-label={t('mail.attachments.save')}>
          <p>{t('mail.attachments.saveConfirm', { name: shown })}</p>
          <button type="button" data-action="attachment-save-confirm" onClick={() => {
            item.current?.focus();
            doSave();
          }}>{t('mail.attachments.saveAnyway')}</button>
          <button type="button" data-action="attachment-save-cancel" onClick={() => shift('idle', 'attachment-save')}>{t('mail.attachments.cancel')}</button>
        </div>
      ) : null}
      {save === 'saving' ? <p role="status" className="attachment-status">{t('mail.attachments.saving')}</p> : null}
      {save === 'saved' ? <p role="status" className="attachment-status">{t('mail.attachments.saved')}</p> : null}
      {save in FAILURE_TEXT ? (
        <p role="alert" className="attachment-status">{t(FAILURE_TEXT[save as keyof typeof FAILURE_TEXT])}</p>
      ) : null}
      {preview.step === 'loading' ? <p role="status" className="attachment-status">{t('mail.attachments.loading')}</p> : null}
      {preview.step in FAILURE_TEXT ? (
        <p role="alert" className="attachment-status">{t(FAILURE_TEXT[preview.step as LoadFailure])}</p>
      ) : null}
      {preview.step === 'shown' && preview.preview.kind === 'refused' ? (
        <p role="note" className="attachment-status" data-refused={preview.preview.reason}>{t(`mail.attachments.refused.${preview.preview.reason}`)}</p>
      ) : null}
      {doc ? (
        <iframe className="attachment-preview" title={t('mail.attachments.previewTitle', { name: shown })} sandbox={PREVIEW_SANDBOX}
          referrerPolicy="no-referrer" srcDoc={doc} data-preview-kind={shownPreview?.kind} />
      ) : null}
    </li>
  );
}

export interface AttachmentListProps {
  attachments: readonly AttachmentMeta[];
  at: Omit<AttachmentRef, 'partId'>;
  services?: AttachmentServices;
}

/** The files of one message in the reader (inline parts are part of the body, not listed). */
export function AttachmentList({ attachments, at, services }: AttachmentListProps) {
  const t = useT();
  const files = attachments.filter((a) => a.inline !== true);
  if (files.length === 0) return null;
  return (
    <section className="attachments" aria-label={t('mail.attachments.title', { count: String(files.length) })} data-count={files.length}>
      <h3 className="attachments-title">{t('mail.attachments.title', { count: String(files.length) })}</h3>
      <ul className="attachment-list">
        {files.map((a) => <AttachmentItem key={a.partId} meta={a} at={at} {...(services ? { services } : {})} />)}
      </ul>
    </section>
  );
}
