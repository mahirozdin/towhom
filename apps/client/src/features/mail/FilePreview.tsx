// SPDX-License-Identifier: AGPL-3.0-only
// One dialog for the files of a message (P22.04, UX-11): the file by name, kind and size, the way to the ones beside it, Save.
// An image or a text is shown in a sandboxed frame under the reader CSP, within the limits of attachmentFiles.ts; every other
// file says why it is not and offers Save. A program is never shown and never opened: "Save anyway" beside its warning is the
// confirmation, and nothing of it is asked for before. Only the file on show is asked for.
import { type KeyboardEvent, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { IconButton } from '../../design/controls/IconButton';
import { useFocusReturn } from '../../design/controls/layer';
import { useBack } from '../../design/back';
import { trapTab } from '../../design/focusTrap';
import { Icon } from '../../design/Icon';
import { chevronRight, circleAlert, triangleAlert, x } from '../../design/icons/entry';
import { chevronLeft, download, fileArchive, fileText, fileX, image, shieldAlert } from '../../design/icons/mail';
import { useLocale, useT } from '../../i18n/I18nProvider';
import { useReaderTheme } from '../../reader/theme';
import { PREVIEW_SANDBOX, type Preview, previewDocument } from './attachmentFiles';
import type { FileTransfer, SaveStep } from './fileTransfer';
import { formatSize } from './formatSize';

const LOAD_TEXT = { unavailable: 'mail.attachments.unavailable', offline: 'mail.attachments.offline', failed: 'mail.attachments.failed' } as const;
const SAVE_TEXT = { ...LOAD_TEXT, notSaved: 'mail.attachments.notSaved', saving: 'mail.attachments.saving', saved: 'mail.attachments.saved' } as const;

export const kindIcon = (kind: FileTransfer['kind']) => (
  kind === 'image' ? image : kind === 'archive' ? fileArchive : kind === 'executable' ? triangleAlert : fileText);

/** How a save goes, in the card or in the dialog. */
export function SaveStatus({ step, className }: { step: SaveStep; className: string }) {
  const t = useT();
  if (step === 'idle') return null;
  return <p className={className} role={step === 'saving' || step === 'saved' ? 'status' : 'alert'}>{t(SAVE_TEXT[step])}</p>;
}

/** The frame is as high as what it holds; the dialog scrolls, so the keyboard needs no way into the frame. */
function PreviewFrame({ preview, name, onEscape }: { preview: Exclude<Preview, { kind: 'refused' }>; name: string; onEscape(): void }) {
  const t = useT();
  const theme = useReaderTheme();
  const doc = useMemo(() => previewDocument(preview, name, theme), [preview, name, theme]);
  const frame = useRef<HTMLIFrameElement>(null);
  return (
    <div className="file-preview-page" data-kind={preview.kind}>
      <iframe ref={frame} className="attachment-preview" title={t('mail.attachments.previewTitle', { name })} sandbox={PREVIEW_SANDBOX} referrerPolicy="no-referrer"
        srcDoc={doc} data-preview-kind={preview.kind} tabIndex={-1} onLoad={() => {
          const inner = frame.current?.contentDocument;
          if (!inner || !frame.current) return;
          frame.current.style.height = '0'; // a document is never lower than its frame
          frame.current.style.height = `${inner.documentElement.scrollHeight}px`;
          // after a click into the file its frame has the keys
          inner.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') onEscape();
          });
        }} />
    </div>
  );
}

function FileBody({ file, name, onClose }: { file: FileTransfer; name: string; onClose(): void }) {
  const t = useT();
  const { preview, save } = useSyncExternalStore(file.subscribe, file.snapshot);
  const saving = save === 'saving' ? { 'aria-disabled': true } : {};
  if (file.kind === 'executable') {
    return (
      <div className="file-preview-none" data-warning="executable">
        <Icon of={shieldAlert} />
        <h3>{t('mail.preview.program')}</h3>
        <p>{t('mail.attachments.executable')}</p>
        <div>
          <button type="button" className="btn btn-secondary" data-action="attachment-save-cancel" data-autofocus="" onClick={onClose}>{t('mail.attachments.cancel')}</button>
          <button type="button" className="btn btn-danger" data-action="attachment-save-confirm" {...saving} onClick={file.save}><Icon of={download} />{t('mail.attachments.saveAnyway')}</button>
        </div>
      </div>
    );
  }
  if (preview.step === 'shown' && preview.preview.kind !== 'refused') return <PreviewFrame preview={preview.preview} name={name} onEscape={onClose} />;
  if (preview.step === 'loading' || (preview.step === 'closed' && file.canPreview)) return <p role="status" className="file-preview-none">{t('mail.attachments.loading')}</p>;
  if (preview.step !== 'shown' && preview.step !== 'closed') {
    return (
      <div className="file-preview-none" role="alert" data-preview-error={preview.step}>
        <Icon of={circleAlert} />
        <h3>{t('mail.attachments.failed')}</h3>
        {preview.step === 'failed' ? null : <p>{t(LOAD_TEXT[preview.step])}</p>}
        <div><button type="button" className="btn btn-secondary" data-action="attachment-retry" onClick={file.open}>{t('mail.attachments.retry')}</button></div>
      </div>
    );
  }
  const reason = preview.step === 'shown' && preview.preview.kind === 'refused' ? preview.preview.reason : 'not_previewable';
  const pdf = file.kind === 'pdf';
  return (
    <div className="file-preview-none" data-refused={reason}>
      <Icon of={pdf ? fileText : fileX} />
      <h3>{t(pdf ? 'mail.preview.pdfTitle' : 'mail.preview.none')}</h3>
      <p>{t(pdf ? 'mail.preview.pdfBody' : `mail.attachments.refused.${reason}`)}</p>
      <div><button type="button" className="btn btn-primary" data-action="attachment-save" {...saving} onClick={file.save}><Icon of={download} />{t('mail.attachments.save')}</button></div>
    </div>
  );
}

export interface FilePreviewProps {
  /** The one it starts with was opened by the click that brought the dialog. */
  files: readonly FileTransfer[];
  /** The file it opens with. */
  start: number;
  onClose(): void;
}

export function FilePreview({ files, start, onClose }: FilePreviewProps) {
  const t = useT();
  const locale = useLocale();
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(start);
  const file = files[at] as FileTransfer;
  const { preview, save } = useSyncExternalStore(file.subscribe, file.snapshot);
  const name = file.name || t('mail.attachments.noName');
  const place = `${at + 1} / ${files.length}`;
  const shown = preview.step === 'shown' && preview.preview.kind !== 'refused';
  /** Beside a file that is shown, and beside one that could not be loaded: it may still be saved. */
  const saves = shown || preview.step === 'unavailable' || preview.step === 'offline' || preview.step === 'failed';
  useFocusReturn(panel);
  useLayoutEffect(() => {
    (panel.current?.querySelector<HTMLElement>('[data-autofocus]') ?? panel.current?.querySelector<HTMLElement>('h2'))?.focus();
  }, []);
  const close = () => {
    file.leave();
    onClose();
  };
  useBack(true, close);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (trapTab(e, e.currentTarget) || e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };
  const step = (by: -1 | 1) => {
    const there = files[at + by] !== undefined;
    return (
      <IconButton icon={by < 0 ? chevronLeft : chevronRight} data-action={by < 0 ? 'file-previous' : 'file-next'} label={t(by < 0 ? 'mail.preview.previous' : 'mail.preview.next')} tooltip="end"
        {...(there ? {} : { 'aria-disabled': true })} onClick={() => {
          const next = files[at + by];
          if (!next) return;
          file.leave();
          next.open();
          setAt(at + by);
        }} />
    );
  };
  return (
    <div className="dialog-backdrop" onMouseDown={(e) => {
      if (e.target !== e.currentTarget) return;
      e.preventDefault(); // the focus goes back to the card
      close();
    }}>
      <div ref={panel} className="file-preview" role="dialog" aria-modal="true" aria-labelledby={`${id}-name`} data-file={file.meta.partId} data-preview={preview.step} data-save={save} onKeyDown={onKeyDown}>
        <header>
          <Icon of={kindIcon(file.kind)} />
          <div className="file-preview-name" aria-live="polite">
            <h2 id={`${id}-name`} tabIndex={-1} dir="auto">{name}</h2>
            <p>{t('mail.attachments.kindSize', { kind: t(`mail.attachments.kind.${file.kind}`), size: formatSize(file.meta.size, locale) })}</p>
          </div>
          {files.length > 1 ? <>{step(-1)}<span className="file-preview-at">{place}</span>{step(1)}</> : null}
          {saves ? (
            <button type="button" className="btn btn-secondary" data-action="attachment-save" {...(save === 'saving' ? { 'aria-disabled': true } : {})} onClick={file.save}><Icon of={download} />{t('mail.attachments.save')}</button>
          ) : null}
          <span className="file-preview-close"><IconButton icon={x} data-action="file-close" label={t('commands.shortcuts.close')} tooltip="end" onClick={close} /></span>
        </header>
        <SaveStatus step={save} className="file-preview-status" />
        <div key={file.meta.partId} className="file-preview-body" {...(shown ? { tabIndex: 0, role: 'region', 'aria-label': t('mail.attachments.previewTitle', { name }) } : {})}>
          <FileBody file={file} name={name} onClose={close} />
        </div>
      </div>
    </div>
  );
}
