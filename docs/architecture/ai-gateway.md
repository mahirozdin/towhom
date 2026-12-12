# AI Gateway and Context Engine

> Last updated: 2026-12-12 — P13.01, P13.02
> Source: blueprint §11.1–11.5 · Owner of: generative AI through the AI Gateway — managed AI and BYOK, AI feature list, token-optimized context representations, AI request lifecycle and credits, prompt-injection defense

Related: [decision engine](decision-engine.md) (classification, never an LLM) · [automation and send safety](automation.md) · [REST API](../api/rest.md) · [MCP server](../api/mcp.md) · [ADR-0012 billing, credits and entitlements](../adr/0012-billing-credits-entitlements.md) · [ADR-0011 API contracts, scopes, approvals](../adr/0011-api-contracts-scopes-approvals.md)

## Managed AI and BYOK — [DECISION]

- Generative features use LLMs through the AI Gateway. This is separate from classification ([decision engine](decision-engine.md)), which never uses an LLM (**I-05**: no LLM call anywhere in the classification path; the `decision-engine` crate must not depend on `ai-gateway`).
- **BYOK is free on every plan.** The user pays their own model provider. The AI plan adds managed monthly credits and top-ups with automatic and manual model selection. (Owner decision D-21, see [decisions](../reference/decisions.md); plans in [commercial model](../product/commercial-model.md).)
- BYOK keys are stored in the backend vault with explicit consent (required because all AI calls originate from the backend; the client performs no AI calls of its own). Keys are never logged or echoed. (**I-10**: BYOK keys live only in the envelope-encrypted vault — see [credential vault](../security/threat-model.md); **I-02**: no model inference on the client.)
- Model-agnostic interface: `complete`, `structured_output`, `rank` (transient), `stream`, `estimate_usage`, `capabilities`. Model IDs and prices come from a dynamic registry; nothing is hardcoded.
- Auto router considers task type, language, context size, output schema, latency, cost, policy and availability. If a manually selected model fails, context is never sent to a different provider without explicit permission.
- Organization policy can restrict providers/models or disable AI. With AI off, every mail function still works.
- Arbitrary custom model URLs are subject to SSRF policy ([threat model](../security/threat-model.md)).

Implementation (P13.02, `backend/crates/ai-gateway`):

- **Interface** — `ModelProvider` (`src/provider.rs`) has the six operations above; it is object-safe so the registry
  holds providers as trait objects. A `Prompt` carries trusted `instructions` and untrusted `content` parts (each with
  a source ID) separately; adapters must keep them apart when rendering (§11.5). Outputs are candidates. `Debug` of
  prompts, requests and outputs shows sizes and source IDs only, and `ProviderError` is a content-free code (I-06).
  Without a provider tokenizer, usage is estimated at four characters per token, rounded up, marked `estimated`.
- **Registry** — `ModelRegistry` (`src/registry.rs`) starts empty. It is filled from an operator document
  (`{"models": [...]}`: ID, provider, display name, `managed`/`byok`, capabilities and limits, optional language list,
  price, `enabled`) and changes at runtime (reload, upsert, remove). Every change is validated as a whole first, so an
  invalid change keeps the old set, and every change bumps `revision`. The document is refused when an ID is malformed
  or repeated, a managed model has no price, a BYOK model has one, a model offers no operation, its limits are zero or
  output exceeds context, or a field is unknown. A model is *available* when it is enabled and its provider is
  registered; `resolve` returns the entry and provider, or why not (unknown, disabled, provider missing).
- **Price** — fixed-precision integer credits per started 1,000 input/output tokens with a `pricing_version`,
  saturating instead of wrapping.
- **Mock** — `mock::MockProvider` is deterministic (FNV-1a digest of model, instructions, sources and text; no
  clock, network or randomness). It applies each model's capabilities and limits, streams exactly the `complete` text
  and stops when the consumer stops, ranks by lexical term overlap (ties keep input order), fills an object schema, and
  can queue failures per model.
- **`GET /v1/models`** — `service::Service::list_models` (organization, authorization `OrganizationRead`, quota, then
  the registry). Without a registry (`with_models` not called) it answers an empty list at revision 0. The composition
  root does not load a registry document yet. That comes with the first real provider (BYOK P13.04, managed
  vendors P13.10). Organization AI policy narrows the list in P13.03.

<sub>Blueprint §11.1</sub>

## AI features

| Feature | Input | Output / limit | Phase |
|---|---|---|---|
| Summary | Selected message or thread | Short summary with source IDs and stated uncertainty; not persisted on the backend | MVP |
| Reply draft | Current thread + user instruction | Draft only; recipients decided by the human | MVP |
| Compose / rewrite | User intent, draft, tone | Draft with apply/undo | MVP |
| Translate | Selected message or draft | Original preserved; target language and register | MVP |
| AI search / ask | User question + scoped retrieval | Answer with source references and a completeness indicator | MVP |
| Extraction | Selected message | Structured deadline/amount/action with confidence, user confirmation | Post-MVP |
| Daily brief | Scoped recent mail + classifications | Morning/evening digest with links; nothing is sent or changed | Post-MVP |
| Calendar awareness | Invitations, availability (read) | Suggested times and RSVP drafts | Post-MVP |
| Policy-bound auto-send | Approved policy + trigger | Fixed template to allowlisted recipients ([automation](automation.md)) | Post-MVP |

AI search returns `searched_scope` and `coverage`; it never claims to have searched "all mail" when the archive is only partly covered.

- MVP AI features follow owner decision D-17 (summary, reply draft, translate, AI search; daily brief and calendar awareness post-MVP) — see [decisions](../reference/decisions.md).
- All MVP outputs are drafts or read-only answers: the MVP is draft-only (**I-08**, [automation](automation.md)). Auto-send is post-MVP only.
- Summaries and other AI outputs are not persisted on the backend (**I-06**).
- The client-side AI panel (UX-14) is described in [UX](../product/ux.md).

<sub>Blueprint §11.2</sub>

## Token-optimized representations

External agents, AI features and MCP use the same canonical context builder:

- `metadata`: IDs, participants, subject (scope-dependent), timestamps, flags, classification, has_attachment.
- `clean_text`: decoded MIME/HTML visible text.
- `relevant_text`: quote/history/signature/footer segmentation with thread de-duplication; excluded sections reported with counts and reasons.
- `structured`: requested fields with source references; model-extracted values marked uncertain.
- `raw`: explicit scoped request with byte limits; never the default.

```json
{
  "message_id": "msg_01",
  "representation": "relevant_text",
  "content": "Please confirm the renewal before Friday.",
  "sources": [{"message_id": "msg_01", "part_id": "1.1", "span": [12, 58]}],
  "omissions": [{"type": "quoted_history", "chars": 1820}, {"type": "signature", "chars": 130}],
  "truncated": false,
  "available_representations": ["metadata", "clean_text", "raw"],
  "token_estimate": {"tokenizer": "provider-dependent", "value": 28, "estimated": true}
}
```

Rules:

- Spans refer to canonical extracted text, not raw MIME offsets.
- Sentences are never altered and presented as original.
- Omission is optional and always reported, because forwarded legal or payment text can matter.
- **[TARGET]** ≥ 50% token reduction for `relevant_text` vs `clean_text` on the benchmark, with measured information loss; no savings are claimed before measurement. Synthetic-corpus measurement (P13.01): [context reduction benchmark](../benchmarks/context-reduction.md).

Implementation (P13.01): `ai_gateway::context::build` over the MIME pipeline (`mime::parse` → `extract_part`: server
HTML pass, extraction, quote/forward/signature segmentation), behind `Service::message_context` and `POST /v1/context`
([REST](../api/rest.md#context)):

- One text part per `multipart/alternative`-style sibling group (plain text preferred when it has text, else the HTML
  pass output); `clean_text` joins every such part, nested messages included; `relevant_text` keeps the body segments of
  the top-level parts and reports `quoted_history`, `forwarded` (banners and attached `message/rfc822` parts) and
  `signature` with character counts.
- Spans are UTF-8 byte offsets `[start, end)` into the canonical extracted text of the part named by `part_id`;
  pieces are whitespace-trimmed and joined with a blank line.
- Token budget `max_tokens` (default 8000, at most 128000): whole pieces, else a prefix ending at a sentence or line
  end (never mid-sentence); the rest is reported as `over_budget` with `truncated: true`. Estimates use the
  provider-independent `towhom-heuristic-1` estimator (`estimated: true`).
- `raw`: only on request, at most `max_raw_bytes` (default 64 KiB, at most 1 MiB), cut at a line end; non-UTF-8 bytes
  shown as U+FFFD. `metadata` carries no body text.
- `structured` is not served yet: it needs a model call, so it arrives with the request lifecycle (P13.05).

The same builder serves `POST /v1/context` ([REST API](../api/rest.md)) and `mail.context.get` / `mail.messages.get` ([MCP server](../api/mcp.md)), so first-party AI, REST and MCP see identical representations (**I-11**).

<sub>Blueprint §11.3</sub>

## Request lifecycle and credits

1. Auth, entitlement, purpose/consent, organization policy and scope; resolve exact sources.
2. Build context with token estimate, maximum context/output and data minimization.
3. Reserve budget in a transaction (managed only).
4. Invoke the provider with timeout/cancel and streaming; validate the output schema.
5. Settle actual usage; release unused reservation; reconcile ambiguous usage.
6. Return output and sources; no body or transcript is persisted on the backend (**I-06**: no message bodies, AI prompts/responses or embeddings in DB, queues, logs, backups, traces).
7. Applying a draft or command is a separate, separately authorized step.

Credit rules:

- Credits are fixed-precision integer units with versioned pricing config.
- Hard ceilings; long streams stop gracefully at the cap; no surprise overage.
- Explicit purchase for top-ups.
- Duplicate-billing prevention on retries.

The append-only credit ledger contract (reserve → settle or release; BYOK requests never consume credits) is owned by the [commercial model](../product/commercial-model.md) and [ADR-0012](../adr/0012-billing-credits-entitlements.md); the `credit_ledger` table is in the [data model](data-model.md). Managed AI credit amounts, rate limits and fair use are **[TBD]** — *Open item*, see [open items](../reference/open-items.md).

<sub>Blueprint §11.4</sub>

## Prompt-injection defense — [DESIGN]

Inbound mail, HTML, attachments, quoted text and tool output are untrusted data. Controls:

- strict separation of trusted instructions and untrusted content in every prompt;
- model output is a structured candidate validated by typed schema and a deterministic policy engine;
- the model can never call tools or send directly;
- no automatic loading of external resources (images, links) from model output;
- recipient guard;
- cross-account context forbidden by default;
- a red-team suite of known email-borne exfiltration techniques (zero-click style attacks) runs as a CI gate ([testing](../quality/testing.md); suite lives in `tests/injection-suite/`).

Note: CI is self-hosted and manually dispatched and the merge gate is local K2; [ADR-0018](../adr/0018-ci-self-hosted-manual-local-merge-gate.md) records how the blueprint's "CI gate" wording maps to the verification layers.

The threat entry "Prompt injection / data exfiltration" in the [threat model](../security/threat-model.md) and the risk "Prompt injection through email content" in [risks](../reference/risks.md) point here. Draft-only MVP (**I-08**) and approvals ([automation](automation.md)) are the backstop.

<sub>Blueprint §11.5</sub>
