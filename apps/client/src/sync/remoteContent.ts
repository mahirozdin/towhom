// SPDX-License-Identifier: AGPL-3.0-only
// Production image proxy and one-click unsubscribe sources (P8.20; docs/product/ux.md "Remote content, links,
// unsubscribe in code", I-03). Both go only to the backend through the generated client: an image is named by its
// placeholder index, an unsubscribe by the message alone; the client never sends or opens a remote or list URL.
//   - createRemoteImageSource: the proxied bytes as a Blob under the type the backend served (its sniffed type); the
//     reader sniffs again (reader/remote.ts). Any refusal counts as a failed image for that index; no answer at all
//     means the images need a connection (RemoteContentOfflineError, P21.04).
//   - createUnsubscribeSource: the backend re-reads and re-checks the headers and makes the RFC 8058 POST; a message
//     that does not qualify (409 conflict) is "not available", any other error a failure. Each confirmed request
//     carries a fresh Idempotency-Key (the one-click POST is idempotent at the list).
import { ApiError, type ApiClient } from '../generated/api';
import { RemoteContentOfflineError, type RemoteImageSource } from '../reader/remote';
import { UnsubscribeUnavailableError, type UnsubscribeSource } from '../reader/unsubscribe';
import { noAnswer } from './network';

export type RemoteContentApi = Pick<ApiClient, 'getRemoteImage' | 'unsubscribeMessage'>;

export interface RemoteContentOptions {
  /** Organization the requests act in (`X-Organization-Id`); absent = the personal organization. */
  organizationId?: string;
}

function common(o: RemoteContentOptions, signal?: AbortSignal) {
  return { ...(o.organizationId === undefined ? {} : { organizationId: o.organizationId }), ...(signal ? { signal } : {}) };
}

/** The production RemoteImageSource over the backend image proxy. */
export function createRemoteImageSource(api: RemoteContentApi, o: RemoteContentOptions = {}): RemoteImageSource {
  return async (accountId, messageId, index, signal) => {
    if (!Number.isSafeInteger(index) || index < 0) throw new RangeError('remote image index');
    try {
      const got = await api.getRemoteImage({ accountId, messageId, imageIndex: String(index), ...common(o, signal) });
      return new Blob([got.bytes.slice()], { type: got.contentType });
    } catch (e) {
      throw noAnswer(e) ? new RemoteContentOfflineError() : e;
    }
  };
}

/** The production UnsubscribeSource over the backend's one-click unsubscribe. */
export function createUnsubscribeSource(api: RemoteContentApi, o: RemoteContentOptions = {}): UnsubscribeSource {
  return async (accountId, messageId, signal) => {
    try {
      await api.unsubscribeMessage({
        accountId, messageId, idempotencyKey: `unsub_${crypto.randomUUID()}`, ...common(o, signal),
      });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'conflict') throw new UnsubscribeUnavailableError();
      throw e;
    }
  };
}
