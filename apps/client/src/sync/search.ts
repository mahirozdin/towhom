// SPDX-License-Identifier: AGPL-3.0-only
// Production ServerSearchSource (P8.21; docs/architecture/sync.md#local-full-text-search, I-03, I-06): the server-side
// provider search goes through the generated client to the backend's `POST /v1/search` only — never to a provider.
// The request is the P11.07 ServerSearchRequest as is; the answer is handed back unchanged (MailSearch treats it as
// untrusted and keeps only hits of the mailboxes it asked about). Searching changes nothing, so each call carries a
// fresh Idempotency-Key (the contract requires one on every POST). 503 provider_unavailable — no search configured, or
// every asked mailbox failed at the provider — is "server search unavailable" for the UI; anything else is a failure.
import { ApiError, type ApiClient } from '../generated/api';
import { ServerSearchUnavailableError, type ServerSearchSource } from '../features/mail/mailSearch';

export type SearchApi = Pick<ApiClient, 'searchMail'>;

export interface SearchOptions {
  /** Organization the requests act in (`X-Organization-Id`); absent = the personal organization. */
  organizationId?: string;
  /** Idempotency-Key source (default: a random UUID per call). */
  newKey?: () => string;
}

/** The production ServerSearchSource over the backend's search endpoint. */
export function createServerSearchSource(api: SearchApi, o: SearchOptions = {}): ServerSearchSource {
  const newKey = o.newKey ?? (() => crypto.randomUUID());
  return async (request, signal) => {
    try {
      return await api.searchMail({
        idempotencyKey: newKey(),
        body: request,
        ...(o.organizationId === undefined ? {} : { organizationId: o.organizationId }),
        ...(signal ? { signal } : {}),
      });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'provider_unavailable') throw new ServerSearchUnavailableError();
      throw e;
    }
  };
}
