// SPDX-License-Identifier: AGPL-3.0-only
// Production body and attachment sources (P8.15; docs/architecture/sync.md#attachments, I-03, I-06). Bytes come only
// from the backend, never from a provider: each open asks the backend for a short-lived grant bound to this session's
// user, the account, the message and the target (body or one attachment part), then follows it through the generated
// client (bearer token attached; the grant alone opens nothing). Nothing here caches bytes: the reader caches the body
// (store/mailbox.ts fetchBody), attachments and inline images are never cached.
//   - createBodySource: the sanitized body (`kind` html | text); inline `cid:` images are fetched through their own
//     grants and handed to the reader as data: URLs, only for PNG/JPEG/GIF/WebP served under that type, at most
//     INLINE_MAX_PARTS parts of at most INLINE_MAX_BYTES each; a failed inline part just stays missing.
//     Its `inline` fetches them again for a body that came from the cache (P21.08).
//     The header fields come with the body (P21.12); its `source` streams the raw message through a grant of its own, only
//     when it is called, and hands over at most SOURCE_MAX_BYTES of it as text.
//   - createAttachmentSource: one attachment's bytes and the type the backend served (after its own declared-vs-sniffed
//     check; executables and mismatches arrive as application/octet-stream).
//   - createAttachmentLister: the attachment descriptors of one message, no bytes (a forward before its preview).
// A refused stream (not_found, too_large, provider_unavailable) is "not available" for the UI; anything else fails.
// An attachment no server answered for "needs a connection" (AttachmentOfflineError, P21.04).
import { ApiError, type ApiClient } from '../generated/api';
import { AttachmentOfflineError, AttachmentUnavailableError, type AttachmentSource } from '../features/mail/attachmentFiles';
import type { AttachmentLister } from '../features/mail/replyContext';
import type { InlinePart } from '../store/bodyCache';
import { BodyOfflineError, BodyUnavailableError, type BodySource, type MessageBody } from '../store/mailbox';
import { attachmentsFromWire } from './envelopes';
import { noAnswer } from './network';

export type StreamApi = Pick<ApiClient, 'getStreamGrant' | 'getMessageBody' | 'getMessageSource' | 'getAttachment'>;

export interface StreamOptions {
  /** Organization the requests act in (`X-Organization-Id`); absent = the personal organization. */
  organizationId?: string;
}

/** The most of a message source that is shown [PROPOSED]. */
export const SOURCE_MAX_BYTES = 1024 * 1024;
/** The server's bounds of the header list, held here too. */
const MAX_HEADERS = 200;
const MAX_HEADER_VALUE = 8 * 1024;

export const INLINE_MAX_PARTS = 20;
export const INLINE_MAX_BYTES = 2 * 1024 * 1024;
const INLINE_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const UNAVAILABLE: ReadonlySet<string> = new Set(['not_found', 'too_large', 'provider_unavailable']);

function unavailable(e: unknown): boolean {
  return e instanceof ApiError && UNAVAILABLE.has(e.code);
}

function base64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function common(o: StreamOptions, signal?: AbortSignal) {
  return { ...(o.organizationId === undefined ? {} : { organizationId: o.organizationId }), ...(signal ? { signal } : {}) };
}

async function attachmentBytes(
  api: StreamApi, o: StreamOptions, accountId: string, messageId: string, partId: string, signal?: AbortSignal,
) {
  const opt = common(o, signal);
  const grant = await api.getStreamGrant({ accountId, messageId, target: 'attachment', partId, ...opt });
  return api.getAttachment({ accountId, messageId, partId, grant: grant.grant, ...opt });
}

/** The inline parts the reader shows: raster images, bounded in size and number. */
const shownParts = (parts: readonly InlinePart[]): InlinePart[] =>
  parts.filter((p) => INLINE_TYPES.has(p.type) && p.size <= INLINE_MAX_BYTES).slice(0, INLINE_MAX_PARTS);

/** The production BodySource over the backend's stream endpoints. */
export function createBodySource(api: StreamApi, o: StreamOptions = {}): BodySource & Required<Pick<BodySource, 'inline' | 'source'>> {
  const inlineImages = async (accountId: string, messageId: string, parts: readonly InlinePart[], signal?: AbortSignal) => {
    const inline: Record<string, string> = {};
    for (const p of shownParts(parts)) {
      try {
        const got = await attachmentBytes(api, o, accountId, messageId, p.partId, signal);
        if (!INLINE_TYPES.has(got.contentType) || got.bytes.length > INLINE_MAX_BYTES) continue;
        inline[p.contentId] = `data:${got.contentType};base64,${base64(got.bytes)}`;
      } catch (e) {
        if (signal?.aborted) throw e;
      }
    }
    return inline;
  };
  const source = async (accountId: string, messageId: string, signal?: AbortSignal) => {
    const opt = common(o, signal);
    let body;
    try {
      const grant = await api.getStreamGrant({ accountId, messageId, target: 'body', ...opt });
      body = await api.getMessageBody({ accountId, messageId, grant: grant.grant, ...opt });
    } catch (e) {
      if (unavailable(e)) throw new BodyUnavailableError();
      if (noAnswer(e)) throw new BodyOfflineError();
      throw e;
    }
    const out: MessageBody = { kind: body.kind, content: body.content };
    if (body.headers) {
      out.headers = body.headers.slice(0, MAX_HEADERS).map((h) => ({ name: h.name, value: h.value.slice(0, MAX_HEADER_VALUE) }));
      if (body.headers_truncated) out.headersCut = true;
      out.checks = (body.authentication_results ?? '').slice(0, MAX_HEADER_VALUE);
    }
    if (body.kind !== 'html') return out;
    const parts = shownParts(body.inline.map((p) => ({ contentId: p.content_id, partId: p.part_id, type: p.content_type, size: p.size })));
    if (parts.length === 0) return out;
    out.parts = parts;
    const inline = await inlineImages(accountId, messageId, parts, signal);
    if (Object.keys(inline).length) out.inline = inline;
    return out;
  };
  const messageSource = async (accountId: string, messageId: string, signal?: AbortSignal) => {
    const opt = common(o, signal);
    try {
      const grant = await api.getStreamGrant({ accountId, messageId, target: 'raw', ...opt });
      const { bytes } = await api.getMessageSource({ accountId, messageId, grant: grant.grant, ...opt });
      return { text: new TextDecoder().decode(bytes.subarray(0, SOURCE_MAX_BYTES)), cut: bytes.length > SOURCE_MAX_BYTES };
    } catch (e) {
      // a server from before the source endpoint refuses its target as malformed
      if (unavailable(e) || (e instanceof ApiError && e.code === 'bad_request')) throw new BodyUnavailableError();
      if (noAnswer(e)) throw new BodyOfflineError();
      throw e;
    }
  };
  return Object.assign(source, { inline: inlineImages, source: messageSource });
}

/** The production AttachmentLister: a forward whose original's preview is not stored yet. */
export function createAttachmentLister(api: Pick<ApiClient, 'listAttachments'>, o: StreamOptions = {}): AttachmentLister {
  return async (accountId, messageId, signal) =>
    attachmentsFromWire((await api.listAttachments({ accountId, messageId, ...common(o, signal) })).attachments);
}

/** The production AttachmentSource over the backend's stream endpoints. */
export function createAttachmentSource(api: StreamApi, o: StreamOptions = {}): AttachmentSource {
  return async (ref, signal) => {
    try {
      const got = await attachmentBytes(api, o, ref.accountId, ref.messageId, ref.partId, signal);
      return { bytes: got.bytes, type: got.contentType };
    } catch (e) {
      if (unavailable(e)) throw new AttachmentUnavailableError();
      if (noAnswer(e)) throw new AttachmentOfflineError();
      throw e;
    }
  };
}
