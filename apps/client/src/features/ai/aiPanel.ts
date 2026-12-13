// SPDX-License-Identifier: AGPL-3.0-only
// AI panel flow (P13.06, UX-14; docs/architecture/ai-gateway.md#ai-features, docs/product/ux.md). The client never
// runs a model (I-02) and never talks to a provider (I-03): every feature is one `POST /v1/ai/requests` through an
// AiSource (production: sync/ai.ts over the generated client). Features: summary (read-only), reply draft, rewrite
// (task `compose` over the user's draft) and translate (a message: read-only, the original stays; the draft: a
// candidate). The answer is a candidate and model output is untrusted data: it is shown as plain text, sources are
// limited to what the request sent, and nothing is applied, sent or changed until the user applies it — a separate
// step that is bound to the exact draft text the candidate was made from (a changed draft makes it stale).
import type { AiConsent, AiRequest, AiResult, AiSearchRequest, AiSearchResult, Model, ModelList } from '../../generated/api';

export type AiFeature = 'summary' | 'reply_draft' | 'rewrite' | 'translate';

/** Features over a message (reader) and over the user's own draft (composer). */
export const MESSAGE_FEATURES: readonly AiFeature[] = ['summary', 'reply_draft', 'translate'];
export const DRAFT_FEATURES: readonly AiFeature[] = ['rewrite', 'translate'];

/** Output limit of a panel request (also the managed credit ceiling); the contract default. */
export const PANEL_MAX_OUTPUT_TOKENS = 1024;
/** The server takes at most 20 messages per request: the newest ones of a thread. */
export const MAX_CONTEXT_MESSAGES = 20;
/** Instruction length the contract allows. */
export const MAX_INSTRUCTION = 2000;

/** The backend side of the panel (production: `createAiSource`). */
export interface AiSource {
  listModels(signal?: AbortSignal): Promise<ModelList>;
  consent(signal?: AbortSignal): Promise<AiConsent>;
  setConsent(granted: boolean): Promise<AiConsent>;
  request(body: AiRequest, signal?: AbortSignal): Promise<AiResult>;
  /** P13.07: AI search over a search's results (`POST /v1/ai/search`); absent = no AI search offered. */
  search?(body: AiSearchRequest, signal?: AbortSignal): Promise<AiSearchResult>;
}

/** What the panel works on: messages of one account (reader) or the user's draft (composer). */
export type AiSubject =
  | { readonly kind: 'messages'; readonly accountId: string; readonly messageIds: readonly string[] }
  | { readonly kind: 'draft'; readonly accountId: string; readonly draftText: string };

export interface AiRunInput {
  feature: AiFeature;
  subject: AiSubject;
  /** The user's own words (trusted instruction); '' = none. */
  instruction: string;
  /** BCP 47 target language (translate; optional for a reply draft); '' = none. */
  targetLanguage: string;
  /** Manual model; null = auto router. */
  modelId: string | null;
  /** The user's explicit permission, for this request only, to move the context to another provider. */
  allowProviderSwitch: boolean;
}

export type AiInputError = 'feature_subject' | 'no_messages' | 'empty_draft' | 'need_language' | 'bad_language' | 'instruction_too_long';

export class AiInputInvalid extends Error {
  constructor(readonly code: AiInputError) {
    super(code);
    this.name = 'AiInputInvalid';
  }
}

const LANGUAGE = /^[A-Za-z0-9]{1,8}(-[A-Za-z0-9]{1,8})*$/;

/** The panel's run input → contract request (throws AiInputInvalid). */
export function buildAiRequest(input: AiRunInput): AiRequest {
  const { feature, subject } = input;
  const features = subject.kind === 'messages' ? MESSAGE_FEATURES : DRAFT_FEATURES;
  if (!features.includes(feature)) throw new AiInputInvalid('feature_subject');
  const instruction = input.instruction.trim();
  if (instruction.length > MAX_INSTRUCTION) throw new AiInputInvalid('instruction_too_long');
  const language = input.targetLanguage.trim();
  if (language !== '' && (language.length < 2 || language.length > 35 || !LANGUAGE.test(language))) throw new AiInputInvalid('bad_language');
  if (feature === 'translate' && language === '') throw new AiInputInvalid('need_language');
  const body: AiRequest = {
    task: feature === 'rewrite' ? 'compose' : feature,
    account_id: subject.accountId,
    max_output_tokens: PANEL_MAX_OUTPUT_TOKENS,
  };
  if (subject.kind === 'messages') {
    const ids = [...new Set(subject.messageIds)].slice(-MAX_CONTEXT_MESSAGES);
    if (ids.length === 0) throw new AiInputInvalid('no_messages');
    body.message_ids = ids;
  } else {
    if (subject.draftText.trim() === '') throw new AiInputInvalid('empty_draft');
    body.draft_text = subject.draftText;
  }
  if (instruction !== '') body.instruction = instruction;
  if (language !== '' && feature !== 'summary') body.target_language = language;
  if (input.modelId !== null) body.model_id = input.modelId;
  if (input.allowProviderSwitch) body.allow_provider_switch = true;
  return body;
}

/** Models the user can pick: available ones that complete text, by display name. */
export function selectableModels(list: ModelList | null | undefined): Model[] {
  const models = Array.isArray(list?.models) ? list.models : [];
  return models
    .filter((m) => m && m.available === true && m.capabilities?.complete === true && typeof m.model_id === 'string')
    .sort((a, b) => a.display_name.localeCompare(b.display_name) || a.model_id.localeCompare(b.model_id));
}

/** Credits of `tokens` at `per1k` credits per started 1,000 tokens (the registry's pricing rule). */
export function creditsFor(tokens: number, per1k: number): number {
  return Math.ceil(Math.max(0, tokens) / 1000) * Math.max(0, per1k);
}

/** Credit indicator before a run. */
export type CreditNote =
  | { readonly kind: 'auto' }
  | { readonly kind: 'byok' }
  | { readonly kind: 'managed'; readonly outputCeiling: number; readonly inputPer1k: number };

export function creditNote(model: Model | null, maxOutputTokens = PANEL_MAX_OUTPUT_TOKENS): CreditNote {
  if (!model) return { kind: 'auto' };
  if (model.source === 'byok' || !model.pricing) return { kind: 'byok' };
  return {
    kind: 'managed',
    outputCeiling: creditsFor(maxOutputTokens, model.pricing.output_credits_per_1k_tokens),
    inputPer1k: model.pricing.input_credits_per_1k_tokens,
  };
}

/** Why a run did not produce a candidate (typed backend errors; anything else is `failed`). */
export type AiProblem =
  | 'consent_required'
  | 'ai_unavailable'
  | 'insufficient_credits'
  | 'needs_permission'
  | 'conflict'
  | 'not_found'
  | 'rate_limited'
  | 'unavailable'
  | 'failed';

const PROBLEMS: Readonly<Record<string, AiProblem>> = {
  consent_required: 'consent_required',
  ai_unavailable: 'ai_unavailable',
  insufficient_credits: 'insufficient_credits',
  needs_permission: 'needs_permission',
  conflict: 'conflict',
  not_found: 'not_found',
  rate_limited: 'rate_limited',
  provider_unavailable: 'unavailable',
};

export function aiProblem(e: unknown): AiProblem {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? (PROBLEMS[code] ?? 'failed') : 'failed';
}

/** A candidate as the panel shows it: untrusted text plus what it was made from. */
export interface AiCandidate {
  feature: AiFeature;
  /** Plain text only (never markup); '' when the model returned none. */
  text: string;
  /** Sources the request actually sent, in the answer's order; anything else the answer names is dropped. */
  sources: string[];
  /** Draft text the candidate was made from (apply is bound to it); null for message features. */
  basis: string | null;
  model: { id: string; provider: string; source: 'managed' | 'byok'; selection: 'auto' | 'manual' };
  providerSwitched: boolean;
  /** The output limit (credit ceiling) cut the answer. */
  cut: boolean;
  credits: { reserved: number; charged: number; reconcile: boolean } | null;
}

const nonNegative = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

/** Contract result → candidate. The answer is untrusted: only sources this request sent survive. */
export function toCandidate(feature: AiFeature, request: AiRequest, result: AiResult): AiCandidate {
  const sent = new Set<string>([...(request.message_ids ?? []), ...(request.draft_text === undefined ? [] : ['draft'])]);
  const sources: string[] = [];
  for (const s of Array.isArray(result.sources) ? result.sources : []) if (typeof s === 'string' && sent.has(s) && !sources.includes(s)) sources.push(s);
  const c = result.credits;
  return {
    feature,
    text: typeof result.text === 'string' ? result.text : '',
    sources,
    basis: request.draft_text ?? null,
    model: {
      id: String(result.model_id), provider: String(result.provider),
      source: result.source === 'byok' ? 'byok' : 'managed', selection: result.selection === 'manual' ? 'manual' : 'auto',
    },
    providerSwitched: result.provider_switched === true,
    cut: result.finish === 'length',
    credits: c && typeof c === 'object' ? { reserved: nonNegative(c.reserved), charged: nonNegative(c.charged), reconcile: c.reconcile === true } : null,
  };
}

/** What applying a candidate does; summaries and translated messages are read-only answers. */
export type AiApply =
  | { readonly kind: 'reply'; readonly body: string }
  | { readonly kind: 'replace_draft'; readonly body: string; readonly previous: string };

export type ApplyDecision = { readonly ok: true; readonly apply: AiApply } | { readonly ok: false; readonly reason: 'read_only' | 'stale' | 'empty' };

/**
 * The separately authorized apply step: only on the user's action, only for a draft-producing feature, and only while
 * the draft still is exactly the text the candidate was made from (any edit since makes it stale: run again).
 */
export function applyCandidate(candidate: AiCandidate, currentDraft: string | null): ApplyDecision {
  if (candidate.text.trim() === '') return { ok: false, reason: 'empty' };
  if (candidate.feature === 'reply_draft') return { ok: true, apply: { kind: 'reply', body: candidate.text } };
  if (candidate.basis === null) return { ok: false, reason: 'read_only' };
  if (currentDraft !== candidate.basis) return { ok: false, reason: 'stale' };
  return { ok: true, apply: { kind: 'replace_draft', body: candidate.text, previous: currentDraft } };
}
