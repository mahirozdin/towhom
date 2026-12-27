// SPDX-License-Identifier: AGPL-3.0-only
// The original a Reply / Reply all / Forward starts from (P12.01): addresses from the cached participants, the body
// text from the local cache or, when it is not cached yet, through the backend (I-03; cached afterwards). Offline
// without a cached body the composer still opens, with an attribution line and no quoted text. P12.19: the original's
// attachments (from its cached envelope, inline parts excluded) go with it for a forward to keep; while they are not
// known (the preview is pending, P20.08) the envelope is read from the store again, and a forward then asks the backend
// for the list. Without an answer the forward opens without them and says so (`attachmentsUnknown`).
// P22.15: the composer opens before any of this is read, with what the list knows (`knownOriginal`), and the rest follows.
// P21.03: a search result the store does not hold brings its headers along (`remote`).
import type { ReplyContext, ReplyMode } from '../../composer/reply';
import type { AttachmentMeta } from '../../store/attachments';
import type { StoredMessage } from '../../store/localStore';
import { type BodySource, bodyText, type MailStoreCaller, openBody } from '../../store/mailbox';
import type { RemoteEnvelope } from './mailSearch';

/** Lists the attachments of one message through the backend (I-03; `createAttachmentLister`, src/sync/streams.ts). */
export type AttachmentLister = (accountId: string, messageId: string, signal: AbortSignal) => Promise<readonly AttachmentMeta[]>;

/** How long a forward waits for the list before it opens without it [PROPOSED]. */
const LIST_TIMEOUT_MS = 10_000;

/** How long an answer waits for the text it quotes: Send waits with it [PROPOSED]. */
const TEXT_TIMEOUT_MS = 30_000;

/** What `read` answers; undefined when it fails or takes longer than `ms`. */
function within<T>(ms: number, read: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
  const abort = new AbortController();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve(undefined);
      abort.abort();
    }, ms);
    read(abort.signal).then(resolve, () => resolve(undefined)).finally(() => clearTimeout(timer));
  });
}

/** The original as far as its row knows it: nobody to answer and no text yet. */
export function knownOriginal(message: StoredMessage, mode: ReplyMode): ReplyContext {
  return {
    mode,
    original: {
      from: [], replyTo: [], to: [], cc: [], subject: message.envelope?.subject ?? '', sender: message.envelope?.sender ?? '',
      receivedAt: message.receivedAt, text: '', messageId: message.messageId, attachments: [],
    },
  };
}

export async function loadReplyContext(
  store: MailStoreCaller,
  bodySource: BodySource,
  message: StoredMessage,
  mode: ReplyMode,
  listAttachments?: AttachmentLister,
  remote?: RemoteEnvelope,
): Promise<ReplyContext> {
  const people = remote?.participants ?? await store.call('getParticipants', message.messageId).catch(() => []);
  const of = (role: string) => people.filter((p) => p.role === role).map((p) => p.address);
  // offline and not cached, or no answer in time: no quoted text
  const text = await within(TEXT_TIMEOUT_MS, async (signal) => {
    const { body } = await openBody(store, bodySource, message, signal);
    // a body this device does not keep is quoted all the same
    return (await store.call('getBody', message.messageId))?.text ?? bodyText(body);
  }) ?? '';
  const envelope = remote?.envelope ?? (message.envelope?.attachments === undefined
    ? ((await store.call('getMessage', message.messageId).catch(() => null))?.envelope ?? message.envelope) : message.envelope);
  const attachments = envelope?.attachments
    ?? (mode === 'forward' && listAttachments ? await within(LIST_TIMEOUT_MS, (signal) => listAttachments(message.accountId, message.messageId, signal)) : undefined);
  const from = of('from');
  return {
    mode,
    original: {
      from,
      replyTo: of('reply_to'),
      to: of('to'),
      cc: of('cc'),
      subject: envelope?.subject ?? '',
      sender: envelope?.sender || from[0] || '',
      receivedAt: message.receivedAt,
      text,
      messageId: message.messageId,
      attachments: (attachments ?? []).filter((a) => !a.inline)
        .map((a) => ({ partId: a.partId, filename: a.filename, mimeType: a.mimeType, size: a.size })),
      ...(mode === 'forward' && attachments === undefined ? { attachmentsUnknown: true } : {}),
    },
  };
}
