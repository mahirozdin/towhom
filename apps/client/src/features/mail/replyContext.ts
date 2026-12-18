// SPDX-License-Identifier: AGPL-3.0-only
// The original a Reply / Reply all / Forward starts from (P12.01): addresses from the cached participants, the body
// text from the local cache or, when it is not cached yet, through the backend (I-03; cached afterwards). Offline
// without a cached body the composer still opens, with an attribution line and no quoted text. P12.19: the original's
// attachments (from its cached envelope, inline parts excluded) go with it for a forward to keep.
import type { ReplyContext, ReplyMode } from '../../composer/reply';
import type { StoredMessage } from '../../store/localStore';
import { type BodySource, type MailStoreCaller, openBody } from '../../store/mailbox';

export async function loadReplyContext(
  store: MailStoreCaller,
  bodySource: BodySource,
  message: StoredMessage,
  mode: ReplyMode,
): Promise<ReplyContext> {
  const people = await store.call('getParticipants', message.messageId).catch(() => []);
  const of = (role: string) => people.filter((p) => p.role === role).map((p) => p.address);
  let text = '';
  try {
    await openBody(store, bodySource, message);
    text = (await store.call('getBody', message.messageId)) ?? '';
  } catch {
    // offline and not cached: no quoted text
  }
  const from = of('from');
  return {
    mode,
    original: {
      from,
      replyTo: of('reply_to'),
      to: of('to'),
      cc: of('cc'),
      subject: message.envelope?.subject ?? '',
      sender: message.envelope?.sender || from[0] || '',
      receivedAt: message.receivedAt,
      text,
      messageId: message.messageId,
      attachments: (message.envelope?.attachments ?? []).filter((a) => !a.inline)
        .map((a) => ({ partId: a.partId, filename: a.filename, mimeType: a.mimeType, size: a.size })),
    },
  };
}
