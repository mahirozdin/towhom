// SPDX-License-Identifier: AGPL-3.0-only
// Production AiSource (P13.06; docs/architecture/ai-gateway.md, I-02, I-03): the AI panel reaches models only through
// the backend — `GET /v1/models`, `GET`/`PUT /v1/ai/consent` and `POST /v1/ai/requests` of the generated client. Every
// run carries a fresh Idempotency-Key, so a retry the user starts is a new, separately charged request and the backend
// never bills one key twice; typed errors pass through unchanged (aiPanel.ts maps them).
import type { ApiClient } from '../generated/api';
import type { AiSource } from '../features/ai/aiPanel';

export type AiApi = Pick<ApiClient, 'listModels' | 'getAiConsent' | 'setAiConsent' | 'createAiRequest'>;

export interface AiSourceOptions {
  /** Organization the requests act in (`X-Organization-Id`); absent = the personal organization. */
  organizationId?: string;
  /** Idempotency-Key source (default: a random UUID per call). */
  newKey?: () => string;
}

export function createAiSource(api: AiApi, o: AiSourceOptions = {}): AiSource {
  const newKey = o.newKey ?? (() => crypto.randomUUID());
  const org = o.organizationId === undefined ? {} : { organizationId: o.organizationId };
  const sig = (signal?: AbortSignal) => (signal ? { signal } : {});
  return {
    listModels: (signal) => api.listModels({ ...org, ...sig(signal) }),
    consent: (signal) => api.getAiConsent({ ...org, ...sig(signal) }),
    setConsent: (granted) => api.setAiConsent({ idempotencyKey: newKey(), body: { granted }, ...org }),
    request: (body, signal) => api.createAiRequest({ idempotencyKey: newKey(), body, ...org, ...sig(signal) }),
  };
}
