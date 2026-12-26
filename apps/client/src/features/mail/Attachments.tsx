// SPDX-License-Identifier: AGPL-3.0-only
// The files of a message as cards (P11.08, UX-11; P22.04), used by the reader, the attachment explorer and a contact's files.
// The name is the cleaned display name (store/attachments.ts), shown as React text. Nothing is asked for before a click:
//   - a click on the file opens the preview dialog (FilePreview.tsx), where a program shows its warning;
//   - the icon saves: the bytes are handed to the platform as a download and never opened. For a program it opens the warning.
import { type ReactNode, useMemo, useState, useSyncExternalStore } from 'react';
import { IconButton } from '../../design/controls/IconButton';
import { Icon } from '../../design/Icon';
import { download } from '../../design/icons/mail';
import { useLocale, useT } from '../../i18n/I18nProvider';
import type { AttachmentMeta } from '../../store/attachments';
import { type AttachmentRef, type AttachmentServices, defaultAttachmentServices } from './attachmentFiles';
import { FilePreview, SaveStatus, kindIcon } from './FilePreview';
import { type FileTransfer, useTransfers } from './fileTransfer';
import { formatSize } from './formatSize';

interface CardProps {
  file: FileTransfer;
  /** The dialog shows this file now: it says how a save goes. */
  inDialog: boolean;
  onOpen(): void;
  /** Extra line under the name (the explorer shows the message it came with). */
  context?: ReactNode;
  onOpenMessage?(): void;
}

function AttachmentCard({ file, inDialog, onOpen, context, onOpenMessage }: CardProps) {
  const t = useT();
  const locale = useLocale();
  const { preview, save } = useSyncExternalStore(file.subscribe, file.snapshot);
  const name = file.name || t('mail.attachments.noName');
  const program = file.kind === 'executable';
  return (
    <li className="attachment" data-kind={file.kind} data-part-id={file.meta.partId} data-preview={preview.step} data-save={save}>
      <button type="button" className="attachment-open" data-action="attachment-preview" aria-haspopup="dialog" title={name} onClick={onOpen}>
        <Icon of={kindIcon(file.kind)} />
        <span className="attachment-text">
          <span className="attachment-name" dir="auto">{name}</span>{' '}
          <span className="attachment-meta" {...(program ? { 'data-tone': 'danger' } : {})}>{t('mail.attachments.kindSize', { kind: t(`mail.attachments.kind.${file.kind}`), size: formatSize(file.meta.size, locale) })}</span>
        </span>
      </button>
      <IconButton icon={download} data-action="attachment-save" label={t('mail.attachments.saveNamed', { name })} tooltip="end" busy={save === 'saving'}
        {...(program ? { 'aria-haspopup': 'dialog' as const } : {})} onClick={program ? onOpen : file.save} />
      {context ? <div className="attachment-context">{context}</div> : null}
      {onOpenMessage ? <button type="button" className="btn btn-link" data-action="attachment-open-message" onClick={onOpenMessage}>{t('mail.attachments.openMessage')}</button> : null}
      {inDialog ? null : <SaveStatus step={save} className="attachment-status" />}
    </li>
  );
}

export interface AttachmentItemProps extends Pick<CardProps, 'context' | 'onOpenMessage'> {
  meta: AttachmentMeta;
  /** Where the bytes come from (account, message, part). */
  at: Omit<AttachmentRef, 'partId'>;
  services?: AttachmentServices;
}

/** One file on its own: beside it are files of other messages, so its dialog holds only this one. */
export function AttachmentItem({ meta, at, services = defaultAttachmentServices, ...card }: AttachmentItemProps) {
  const [open, setOpen] = useState(false);
  const files = useTransfers(useMemo(() => [meta], [meta]), at.accountId, at.messageId, services);
  return (
    <>
      {files.map((f) => <AttachmentCard key={f.meta.partId} file={f} inDialog={open} onOpen={() => {
        f.open();
        setOpen(true);
      }} {...card} />)}
      {open ? <li className="attachment-dialog"><FilePreview files={files} start={0} onClose={() => setOpen(false)} /></li> : null}
    </>
  );
}

export interface AttachmentListProps {
  attachments: readonly AttachmentMeta[];
  at: Omit<AttachmentRef, 'partId'>;
  services?: AttachmentServices;
}

/** The files of one message in the reader (inline parts are part of the body, not listed). */
export function AttachmentList({ attachments, at, services = defaultAttachmentServices }: AttachmentListProps) {
  const t = useT();
  const [open, setOpen] = useState<number | null>(null);
  const files = useTransfers(useMemo(() => attachments.filter((a) => a.inline !== true), [attachments]), at.accountId, at.messageId, services);
  if (files.length === 0) return null;
  const title = t('mail.attachments.title', { count: String(files.length) });
  return (
    <section className="attachments" aria-label={title} data-count={files.length}>
      <h3 className="attachments-title">{title}</h3>
      <ul className="attachment-list">
        {files.map((f, i) => <AttachmentCard key={f.meta.partId} file={f} inDialog={open !== null} onOpen={() => {
          f.open();
          setOpen(i);
        }} />)}
      </ul>
      {open !== null && files[open] ? <FilePreview files={files} start={open} onClose={() => setOpen(null)} /> : null}
    </section>
  );
}
