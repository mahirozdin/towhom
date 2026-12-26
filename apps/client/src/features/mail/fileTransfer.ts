// SPDX-License-Identifier: AGPL-3.0-only
// The bytes of one attachment while its message is on screen (P22.04; before: inside the card, P11.08). The card and the
// preview dialog show the same transfer. The bytes are asked for once, and only when the file is opened or saved; leaving the
// preview cancels a request that only the preview needed, a save goes on and its end shows on the card.
import { useEffect, useMemo } from 'react';
import { type AttachmentMeta, attachmentKind, displayFilename, previewKind } from '../../store/attachments';
import {
  AttachmentOfflineError, type AttachmentRef, type AttachmentServices, AttachmentUnavailableError, type Preview, buildPreview, saveName,
} from './attachmentFiles';

/** Why the bytes did not come. */
export type LoadFailure = 'unavailable' | 'offline' | 'failed';
export type PreviewStep =
  | { readonly step: 'closed' | 'loading' | LoadFailure }
  | { readonly step: 'shown'; readonly preview: Preview };
/** `notSaved`: the bytes came, but the platform could not write the file. */
export type SaveStep = 'idle' | 'saving' | 'saved' | 'notSaved' | LoadFailure;
export interface TransferState { readonly preview: PreviewStep; readonly save: SaveStep }

const IDLE: TransferState = { preview: { step: 'closed' }, save: 'idle' };
const failure = (e: unknown): LoadFailure => (e instanceof AttachmentOfflineError ? 'offline'
  : e instanceof AttachmentUnavailableError || (e instanceof Error && e.name === 'AttachmentUnavailableError') ? 'unavailable' : 'failed');

export class FileTransfer {
  readonly meta: AttachmentMeta;
  /** The cleaned display name; empty when nothing usable is left. */
  readonly name: string;
  readonly kind: ReturnType<typeof attachmentKind>;
  readonly canPreview: boolean;
  private state = IDLE;
  private readonly listeners = new Set<() => void>();
  private bytes: Promise<Uint8Array> | null = null;
  private ctrl: AbortController | null = null;

  constructor(meta: AttachmentMeta, private readonly at: Omit<AttachmentRef, 'partId'>, private readonly services: AttachmentServices) {
    this.meta = meta;
    this.name = displayFilename(meta.filename);
    this.kind = attachmentKind(meta);
    this.canPreview = previewKind(meta) !== 'none';
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };
  snapshot = (): TransferState => this.state;
  private set(change: Partial<TransferState>): void {
    this.state = { ...this.state, ...change };
    this.listeners.forEach((fn) => fn());
  }

  private load(): Promise<Uint8Array> {
    if (this.bytes) return this.bytes;
    const ctrl = (this.ctrl = new AbortController());
    const { accountId, messageId } = this.at;
    const p = this.services.source({ accountId, messageId, partId: this.meta.partId }, ctrl.signal).then((r) => r.bytes);
    this.bytes = p;
    p.catch(() => {
      if (this.bytes === p) this.bytes = null;
    });
    return p;
  }
  private cancel(): void {
    this.ctrl?.abort();
    this.bytes = null;
  }

  /** The file is on show: a kind that can be previewed is asked for, any other is not. */
  open = (): void => {
    if (!this.canPreview || this.state.preview.step === 'loading' || this.state.preview.step === 'shown') return;
    this.set({ preview: { step: 'loading' } });
    const p = this.load();
    const mine = () => this.bytes === p || this.bytes === null;
    p.then(
      (b) => mine() && this.state.preview.step === 'loading' && this.set({ preview: { step: 'shown', preview: buildPreview(this.meta, b) } }),
      (e: unknown) => mine() && this.state.preview.step === 'loading' && this.set({ preview: { step: failure(e) } }),
    );
  };

  /** Another file is on show, or none. */
  leave = (): void => {
    if (this.state.preview.step === 'closed') return;
    if (this.state.preview.step === 'loading' && this.state.save !== 'saving') this.cancel();
    this.set({ preview: { step: 'closed' } });
  };

  save = (): void => {
    if (this.state.save === 'saving') return;
    this.set({ save: 'saving' });
    const p = this.load();
    const done = (step: SaveStep) => this.state.save === 'saving' && this.set({ save: step });
    p.then(async (b) => {
      if (this.bytes !== p) return; // the message left the screen: no file appears later
      const outcome = await Promise.resolve().then(() => this.services.save(saveName(this.meta.filename), b)).catch(() => 'unsupported' as const);
      // The user closed the save dialog: nothing happened, Save is there again.
      done(outcome === 'cancelled' ? 'idle' : outcome === 'unsupported' ? 'notSaved' : 'saved');
    }, (e: unknown) => done(failure(e)));
  };

  /** The message left the screen. */
  stop = (): void => {
    this.cancel();
    this.state = IDLE;
  };
}

/** The transfers of a message's files; they end with the component that shows them. */
export function useTransfers(files: readonly AttachmentMeta[], accountId: string, messageId: string, services: AttachmentServices): readonly FileTransfer[] {
  const transfers = useMemo(() => files.map((f) => new FileTransfer(f, { accountId, messageId }, services)), [files, accountId, messageId, services]);
  useEffect(() => () => transfers.forEach((x) => x.stop()), [transfers]);
  return transfers;
}
