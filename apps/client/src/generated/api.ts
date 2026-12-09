// SPDX-License-Identifier: AGPL-3.0-only
// generated from contracts/openapi.yaml by infra/scripts/openapi_gen.py — do not edit (I-16)
// Regenerate: npm run contracts:gen · check: npm run contracts:check

export const API_VERSION = '1.0.0';

/** Header names of the API conventions (blueprint §13.2). */
export const HEADERS = {
  etag: 'ETag',
  idempotencyKey: 'Idempotency-Key',
  ifMatch: 'If-Match',
  retryAfter: 'Retry-After',
  requestId: 'X-Request-Id',
} as const;

/** Opaque correlation ID, e.g. req_123. */
export type RequestId = string;

/** Machine-readable error code. Status mapping (§13.2): 403 scope_required, 409 conflict, 410 cursor_expired, 422 invalid_policy, 429 rate_limited (with Retry-After), 503 provider_unavailable; plus 400 bad_request, 401 unauthorized, 404 not_found and 500 internal. New codes are additive; clients treat an unknown code by its status. */
export type ErrorCode = 'bad_request' | 'unauthorized' | 'scope_required' | 'not_found' | 'conflict' | 'cursor_expired' | 'invalid_policy' | 'rate_limited' | 'internal' | 'provider_unavailable';

export interface ErrorBody {
  code: ErrorCode;
  /** Human-readable, never contains mail content or credentials. */
  message: string;
  retryable: boolean;
  request_id: RequestId;
}

/** Typed JSON error: {"error": {"code", "message", "retryable", "request_id"}}. */
export interface Error {
  error: ErrorBody;
}

/** Server-side state of an asynchronous mutation. accepted never means delivered (provider_confirmed stays false until reconciled). */
export type OperationStatus = 'accepted' | 'reconciled' | 'conflict' | 'failed' | 'unknown_outcome';

/** Returned by asynchronous mutations and GET /v1/operations/{id}. */
export interface Operation {
  operation_id: string;
  status: OperationStatus;
  provider_confirmed: boolean;
  revision: number;
  request_id: RequestId;
}

export interface Health {
  status: 'ok';
  /** Provider mode of the process, e.g. fake for the development stub. */
  provider: string;
}

export interface InstanceIdentity {
  /** Display name of the instance shown during the handshake. */
  name: string;
  /** True only for the official ToWhom cloud. */
  official: boolean;
}

export interface ApiVersions {
  /** API version this server implements (semver, /v1 namespace). */
  current: string;
  /** API minor versions this server still serves (current and previous). */
  supported: string[];
}

/** Mobile push path (ADR-0013): official_relay (path A), operator_push (path B, self-built apps), none (path C, degraded background notifications). */
export type MobilePushMode = 'official_relay' | 'operator_push' | 'none';

export interface PushSupport {
  /** The backend sends Web Push with its own VAPID key. */
  web_push: boolean;
  mobile: MobilePushMode;
}

export interface Capabilities {
  instance: InstanceIdentity;
  api: ApiVersions;
  /** Feature flags this instance offers; additive, unknown values are ignored by clients. */
  features: string[];
  push: PushSupport;
}

/** HTTP status of every error code (blueprint §13.2 status map). */
export const ERROR_STATUS: Readonly<Record<ErrorCode, number>> = {
  bad_request: 400,
  unauthorized: 401,
  scope_required: 403,
  not_found: 404,
  conflict: 409,
  cursor_expired: 410,
  invalid_policy: 422,
  rate_limited: 429,
  internal: 500,
  provider_unavailable: 503,
};

/** Error code of a response that is not the typed JSON error (or not JSON at all). */
export type UnexpectedCode = 'unexpected_response';

const ERROR_CODES: ReadonlySet<string> = new Set(Object.keys(ERROR_STATUS));

/** A typed API error ({"error": {code, message, retryable, request_id}}) or an unexpected response. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode | UnexpectedCode;
  readonly retryable: boolean;
  readonly requestId: string | undefined;
  /** Seconds from Retry-After (429). */
  readonly retryAfterSeconds: number | undefined;

  constructor(init: {
    status: number;
    code: ErrorCode | UnexpectedCode;
    message: string;
    retryable: boolean;
    requestId: string | undefined;
    retryAfterSeconds: number | undefined;
  }) {
    super(init.message);
    this.name = 'ApiError';
    this.status = init.status;
    this.code = init.code;
    this.retryable = init.retryable;
    this.requestId = init.requestId;
    this.retryAfterSeconds = init.retryAfterSeconds;
  }
}

/** Where and how the client calls the backend. */
export interface ApiClientOptions {
  /** Backend origin or prefix, e.g. https://mail.example.org or /api. */
  baseUrl: string;
  /** fetch implementation (default: the global fetch). */
  fetch?: typeof fetch;
  /** Bearer product token for non-public endpoints. */
  token?: () => string | undefined;
}

function newRequestId(): string {
  return `req_${crypto.randomUUID()}`;
}

function asErrorBody(body: unknown): ErrorBody | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const e = (body as { error?: unknown }).error;
  if (typeof e !== 'object' || e === null) return undefined;
  const { code, message, retryable, request_id } = e as Record<string, unknown>;
  if (typeof code !== 'string' || typeof message !== 'string' || typeof retryable !== 'boolean') return undefined;
  if (typeof request_id !== 'string') return undefined;
  return { code: code as ErrorCode, message, retryable, request_id };
}

async function call<T>(
  options: ApiClientOptions,
  method: string,
  path: string,
  headers: Record<string, string>,
  authenticated: boolean,
  signal: AbortSignal | undefined,
): Promise<T> {
  const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
  const h = new Headers(headers);
  h.set('Accept', 'application/json');
  if (authenticated) {
    const token = options.token?.();
    if (token) h.set('Authorization', `Bearer ${token}`);
  }
  const init: RequestInit = { method, headers: h };
  if (signal) init.signal = signal;
  const res = await fetchFn(options.baseUrl.replace(/\/+$/, '') + path, init);
  const text = await res.text();
  let body: unknown;
  let json = true;
  try {
    body = JSON.parse(text);
  } catch {
    json = false;
  }
  if (res.ok) {
    if (json) return body as T;
    throw new ApiError({
      status: res.status,
      code: 'unexpected_response',
      message: 'Response body is not JSON',
      retryable: false,
      requestId: res.headers.get(HEADERS.requestId) ?? undefined,
      retryAfterSeconds: undefined,
    });
  }
  const retryAfter = res.headers.get(HEADERS.retryAfter);
  const retryAfterSeconds = retryAfter !== null && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) : undefined;
  const err = json ? asErrorBody(body) : undefined;
  if (!err) {
    throw new ApiError({
      status: res.status,
      code: 'unexpected_response',
      message: `Unexpected ${res.status} response`,
      retryable: false,
      requestId: res.headers.get(HEADERS.requestId) ?? undefined,
      retryAfterSeconds,
    });
  }
  throw new ApiError({
    status: res.status,
    code: ERROR_CODES.has(err.code) ? err.code : 'unexpected_response',
    message: err.message,
    retryable: err.retryable,
    requestId: err.request_id,
    retryAfterSeconds,
  });
}

/** Options of getHealth. */
export interface GetHealthOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** Options of getCapabilities. */
export interface GetCapabilitiesOptions {
  /** Request correlation ID; the server generates one when absent and echoes it on every response. */
  requestId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** One method per contract operation. */
export interface ApiClient {
  /** Process liveness. `GET /health` · scope `public`. */
  getHealth(options?: GetHealthOptions): Promise<Health>;
  /** Capability and version handshake. `GET /v1/capabilities` · scope `public`. */
  getCapabilities(options?: GetCapabilitiesOptions): Promise<Capabilities>;
}

/** Creates a client bound to one ToWhom backend (I-03, I-12). */
export function createApiClient(options: ApiClientOptions): ApiClient {
  return {
    getHealth(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      return call<Health>(options, 'GET', '/health', headers, false, opts.signal);
    },
    getCapabilities(opts = {}) {
      const headers: Record<string, string> = {
        [HEADERS.requestId]: opts.requestId ?? newRequestId(),
      };
      return call<Capabilities>(options, 'GET', '/v1/capabilities', headers, false, opts.signal);
    },
  };
}
