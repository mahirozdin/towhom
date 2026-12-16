# AI Gateway and Context Engine

> Last updated: 2026-12-17 — P12.11, P13.01, P13.02, P13.03, P13.04, P13.05, P13.06, P13.07, P13.09, P15.02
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
  price, `enabled`, optional `latency` tier `fast`/`standard`/`slow`, default `standard`) and changes at runtime (reload, upsert, remove). Every change is validated as a whole first, so an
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
  vendors P13.10). Organization AI policy narrows the list (P13.03).

Router and organization AI policy (P13.03, `src/router.rs`, `src/policy.rs`, `service::models`):

- **Policy** — the organization's enabled, organization-scope `policies` rows (ADR-0010), read in the request's
  RLS-scoped transaction: `ai_models` = `{"ai_enabled", "allowed_providers", "allowed_models", "allowed_sources"}`
  (all optional; `ai_enabled` defaults to `true`; an absent list does not restrict, an empty list allows nothing) and
  `byok` = `{"allowed": bool}`. Several rows combine to the most restrictive result (AI off if any says so; lists
  intersect). A document that is not an object of that shape, or has an unknown field, fails closed: AI is off for the
  organization until it is fixed. The route carries the IDs and revisions of the rows it used (audit policy version).
  Team- and user-scope AI policies are not evaluated yet.
- **AI off** — `GET /v1/models` lists nothing for the organization and every route (auto or manual) is refused.
  No mail path reads the registry or the policy, so snapshot, change feed, message context, actions, search, drafts
  and send work unchanged; `backend/crates/service/tests/ai_policy.rs` proves it with AI off and with an unreadable
  policy.
- **Eligible** — available (enabled, provider registered), allowed by the policy, of a source the caller may use
  (the request names them: managed with an AI plan, BYOK with a stored key), offering the operation (structured
  output when a schema is requested), context + requested output within the context window, and every requested
  language among the declared ones (compared by primary subtag; a model without a list counts as undeclared).
- **Auto ranking** — models declaring the requested languages first; then the task's objective: latency first (tier,
  then credits) for reply drafts, compose and AI search, cost first (credits, then tier) for summary and translate;
  then model ID. Cost is the credit price of this context and output on managed models, 0 on BYOK.
- **Manual** — exactly the chosen model or a typed refusal (unavailable, policy, does not fit); never a substitute.
- **Fallback** — only after a retryable failure (not `refused` or `invalid_request`). An auto route may continue with
  the next ranked model of a provider that already received this context; a model of any other provider, and any
  other model of a manual route, needs the user's explicit permission for that call, else the answer is
  `needs_permission`. A fallback that reaches a new provider is reported (`provider_switched`), never silent.
- `Service::route_ai` (authorization `MailboxRead`, quota, policy, router) is the step the request lifecycle (P13.05)
  calls; it has no endpoint of its own.

BYOK (P13.04, E13; `src/byok.rs`, `service::byok`, `storage::vault::byok`, `connection_manager::byok`):

- **Owner** — a key belongs to one member in one organization, one per provider (the registry's provider ID). Any
  member may store their own (`MailboxRead`, every role); other members and tenants never see or use it.
- **Store** (`Service::put_byok_key`) — authorization, quota → request checks: provider ID, key shape (8–4096 visible
  ASCII, so it cannot break out of an HTTP header), explicit consent with the version of the consent text shown,
  custom URL shape (`https`, no credentials or fragment) → organization AI policy (AI on, BYOK allowed by the `byok`
  row and `allowed_sources`, provider allowed; a refusal is audited `denied`) → the custom URL through the SSRF
  egress guard (private, loopback, link-local, metadata and reserved targets refused unless the self-hosted operator
  listed them; the normalized URL is stored and bound into the sealed key) → the vault through the vault role →
  audit `ai.byok_key.store`. Errors are codes; the key is never echoed, logged or audited.
- **List / revoke** — `list_byok_keys` answers metadata only (provider, URL, consent version and time).
  `revoke_byok_key` is always allowed, even with AI off, deletes the vault row at once and is audited
  `ai.byok_key.revoke`; removing a membership deletes its keys too.
- **Routing, no credits** — with BYOK configured (`Service::with_byok`), `route_ai` uses
  `ai_gateway::route_with_byok_keys`: a BYOK model is eligible (auto, manual and fallback order) only when the caller
  holds a key for its provider. BYOK models carry no price and nothing here writes the credit ledger.
- **Use** — the key is decrypted only by `connection_manager::byok::ByokKeySource` (timeout, zeroizing buffer,
  redacted `Debug`), right before the provider call; the caller re-checks the bound URL with the egress guard on
  every connection. Wiring it into the request lifecycle is P13.05; the composition root does not configure BYOK
  yet.
- **REST façade (P12.11)** — `GET /v1/ai/byok-keys`, `PUT`/`DELETE /v1/ai/byok-keys/{provider}`
  ([REST](../api/rest.md)); the organization is authorized before the not-configured `503`, so a non-member learns
  nothing. Settings manages the keys (`features/settings/AccountData.tsx`).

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

AI panel (P13.06, `apps/client/src/features/ai/`; production source `apps/client/src/sync/ai.ts`):

- **Where** — beside the open message (`MessageAi`: summary, reply draft, translate over the message's thread in its
  one account, newest 20 messages) and in the composer (rewrite = task `compose` over the draft, translate the draft).
  The workspace shows it only when an `AiSource` is passed (`MailWorkspace ai`); the client calls only the backend
  (I-02, I-03).
- **Consent first** — the panel reads the member's choice and offers "Allow AI processing" / "Stop AI processing"
  (`PUT /v1/ai/consent`). With AI off or not configured (`GET /v1/models` empty) it says so; mail is unaffected.
- **Model and credits** — "Automatic choice" or an available model the organization allows. Credit indicator:
  managed = output ceiling (`max_output_tokens` 1024 at the output price per started 1,000 tokens) plus the input
  price; BYOK = no credits; auto = depends on the model. After a run: charged of reserved, and whether it is still
  being reconciled. The balance arrives with `GET /v1/credits` (P15.02).
- **Preview** — the candidate is untrusted plain text (React text nodes, never markup, so nothing loads or opens),
  with the sources the request sent (anything else the answer names is dropped), the model and whether the context
  moved to another provider. A failed manual model offers "Allow another provider for this request", which retries
  once with `allow_provider_switch` and a new Idempotency-Key.
- **Apply** — a separate button. A reply draft opens the composer with the candidate as the body and `Re:` subject;
  recipients stay empty for the user (model text never sets them). Rewrite/translate of the draft replaces the body
  only while the draft is exactly the text the candidate was made from (else "stale: run again"), and can be undone.
  Summaries and translated messages are read-only. Nothing is sent (I-08).
- Tests: `apps/client/tests/ai-panel.test.tsx`.

### AI search

P13.07 (`ai_gateway::search`, `service::ai_search`, `POST /v1/ai/search`; client `features/ai/aiSearch.ts`,
`AiSearch.tsx`). No persistent embedding or vector index exists anywhere (I-06, I-02); scores live only in the response.

- **Candidates (lexical)** — the client's local full-text hits of **one** mailbox (best first, at most 20) and, when its
  index did not answer the whole mailbox and it sends its search text, the provider's server search
  (`Service::search`, P8.21). Merged once each: found by both first, then local-only and provider-only alternately;
  at most 20 (more = gap `candidates_cut`). Each candidate's `relevant_text` (≤ 1500 tokens) is fetched transiently;
  an unreadable one is left out (gap `unreadable_candidates`).
- **Transient rerank** — the answer is routed once (task `search`, auto or manual, policy, for the largest answer
  context); only when **that** model offers `rank` does it rerank every candidate (first 1200 characters each), so the
  context never reaches a second model or provider. A managed rank call reserves and settles under `<key>#rank` like
  any call; its charge is added to the answer's `credits.charged`. Without `rank`, or when the rank call fails, the
  lexical order stands (`reranked: false`). The ranking is untrusted: unknown or repeated IDs dropped, scores clamped
  to 0–1, omitted candidates kept after the ranked ones.
- **Answer** — the best 5 candidates are the untrusted content (`lifecycle::run_on_route`, same checks, reservation,
  deadline and fallback rules); read-only, with their IDs as sources. No candidate → no model call, no `answer`.
- **`searched_scope`** — account, local candidates sent, the client's `local_complete` statement, whether the provider
  was searched and complete, candidates considered, answered from, reranked. **`coverage`** — `complete` only when the
  lexical search covered the whole mailbox (local index complete, or the provider searched it completely) and nothing
  was cut or unreadable; else the gaps (`local_partial`, `provider_not_searched`, `provider_partial`, `candidates_cut`,
  `unreadable_candidates`). Never a claim of semantic coverage of the archive. The client sends `local_complete` only
  when the mailbox is fully indexed for the query, the search is not narrowed to a folder or dates and no local hit
  was left out.
- **Client** — while a search is active the workspace shows "Ask AI about these results" (`MailWorkspace ai.search`):
  a question, the mailbox when the results span several, one run per click, the plain-text answer, its sources
  (only returned candidates), scope and coverage with the gaps named; consent as in the panel; auto model only.
- Audit `ai.search` (actor, account, outcome, evaluated policy revision, also when denied). Tests: `backend/crates/ai-gateway/tests/search.rs`,
  `backend/crates/server-api/tests/ai_search.rs` (incl. no vector extension/type/column/index and no row written but
  the audit record), `apps/client/tests/ai-search.test.tsx`.

Evaluation (P13.09, `ai_gateway::eval`): the features above are graded on a deterministic mock through the real
lifecycle for citations, omitted legal/payment text, unsupported claims, schema validity, translation, context
leakage and budget cancellation; real providers only on opt-in ([testing](../quality/testing.md#ai-evaluation)).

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
- `structured` is not served by `POST /v1/context`: it needs a model call. A schema-bound answer comes from
  `POST /v1/ai/requests` with `output_schema` (P13.05).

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

Implementation (P13.05): `POST /v1/ai/requests` ([REST](../api/rest.md)) → `service::ai_requests` (step 1, context)
→ `ai_gateway::lifecycle::run` (steps 3–6):

- **Step 1** — authorization `MailboxRead`, a live grant on the account, every message live under it (one account per
  request, at most 20 messages; else `not_found`), the user's consent (`consent_records` purpose `ai_processing`,
  newest wins, default not granted → `consent_required`), quota, organization AI policy (AI off → `ai_unavailable`
  before any mail is fetched). The sources the caller may use come from the `AiAccess` port (managed: AI plan
  entitlement, P15.01; BYOK: stored key, P13.04). The composition root wires none yet, so a deployed instance answers
  `ai_unavailable` until those land. The member records consent with `GET`/`PUT /v1/ai/consent` (P13.06,
  [REST](../api/rest.md)): own choice only, audited `ai.consent.grant` / `ai.consent.withdraw`.
- **Step 2** — `relevant_text` of each message from the canonical builder (one 32,000-token budget shared by the
  messages), plus the user's draft as untrusted part `draft`. Trusted instructions are ToWhom's task text plus the
  user's `instruction` and target language; mail content never goes into them.
- **Step 3** — managed models only: reserve the price of the input estimate plus the full output limit (default 1024,
  at most 8192 tokens) under the Idempotency-Key. That reservation is the hard ceiling. A short balance is
  `insufficient_credits` and nothing is sent. A key the ledger already holds is `conflict`: no second call, no second
  charge. The ledger is the `CreditLedger` port; `MemoryLedger` is the in-process reference and
  `service::credits::PgCreditLedger` the database ledger (P15.02, below).
- **Step 4** — `complete`, `structured_output` (when `output_schema` is given) or `stream` (gateway API; the endpoint
  answers JSON), with a deadline (60 s default) and a cancel signal: the run is spawned, and a dropped HTTP request
  cancels it while the reservation is still settled. A stream is stopped at the output limit (`finish: length`).
  Structured candidates must conform to the schema subset in `ai_gateway::schema` (object root; `type`, `properties`,
  `required`, `additionalProperties: false`, `items`, string `enum`, `minLength`, `maxLength`, `maxItems`,
  annotations). Any other keyword is refused before the call.
- **Step 5** — capture the price of the actual usage, at most the reservation, and release the rest. Ambiguous usage
  (deadline, cancel, provider timeout, unreadable output) captures the input estimate only and sets
  `credits.reconcile`. A failure before use releases everything. Each fallback attempt reserves and settles under
  `<key>#<n>`.
- **Step 6** — the candidate (`text` or `output_json`), `finish`, usage, credits and the source IDs. Nothing is stored,
  logged or cached (the no-body canary scan covers an AI request). One `ai.request` audit record per authorized
  request: actor, account, outcome, highest revision of the evaluated organization policy (also on a request
  that policy denies, P13.12). The audit table has no model column, so the model ID is
  not recorded yet.

Database ledger (P15.02, `billing::ledger` behind `service::credits::PgCreditLedger`): every reserve and settle is
one short tenant transaction on the append-only `credit_ledger` table, serialized per organization by a
transaction-level advisory lock, so concurrent reservations never together exceed the balance.

- **Rows** — signed integer `amount_units`; the available balance is their sum. A credit (`grant`, `purchase`) adds;
  `reserve` holds `-units`; settling writes `capture` (`-used`, at most the hold) and `release` (the hold returned,
  `+units`), so a settled reservation nets exactly its charge. References are unique per organization
  (`reserve:<key>`, `capture:<key>`, `release:<key>`, `<kind>:<reference>`): a reused key is `conflict`, a replayed
  credit is a no-op, a second settlement answers the first and writes nothing.
- **Hard cap** — a reservation above the available balance is `insufficient_credits`; the balance never goes below
  zero and usage above the hold is charged at the hold.
- **No stuck reservation** — before each reservation (and on `GET /v1/credits`) holds older than 15 minutes
  (`STALE_RESERVATION_MS`, longer than any provider deadline) without a settlement are released whole; a late
  settlement of such a hold then charges nothing. A ledger the attempt cannot reach is `LedgerUnavailable`
  (`503`) and the provider is not called.
- **Balance** — `GET /v1/credits` ([REST](../api/rest.md)): `available` and `reserved` units of the caller's
  organization. Credits arrive only from verified billing events or an operator; plan amounts are [TBD].
- Tests: `backend/crates/billing/tests/ledger.rs` (hard cap, idempotency, stale release, RLS, append-only, concurrent
  reservations/settlements/retries, a property test against a model), `backend/crates/server-api/tests/credits.rs`
  (managed request debits, BYOK writes no row, balance over HTTP).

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

Implementation (P13.08, `ai_gateway::guard`): provider adapters render every prompt with `guard::render` — the
instructions (plus a data rule) go to the instruction slot, each untrusted part to its own
`<untrusted-content boundary="…" source="…">` block whose boundary is a digest of the whole prompt, and marker text
inside mail is defused so it cannot close its block. The request lifecycle runs the deterministic output policy on
every candidate after the schema check (a stream before each chunk is forwarded) and answers `OutputRefused` with a
content-free code: `active_content` (markdown images, loading/linking HTML or SVG, event handlers, CSS `url(` /
`@import`, `javascript:` / `data:<type>/` URIs), `unknown_url` (a URL not verbatim in the prompt — data appended to a
link from the mail makes it unknown) or `recipient` (an address in a recipient field of a structured candidate:
recipients never come from the model). An active tag name is refused at once; an active attribute is refused when
its tag closes, however far later (P13.13), so prose like "if x<y then set data = 5" passes while a tag that never
closes is dropped by an HTML tokenizer and a stream's `>` chunk is never forwarded. The usage is still settled; the
API answers it like an unusable output.
The client renders candidates as inert text (P13.06) and applying one changes only the draft body.

Note: CI is self-hosted and manually dispatched and the merge gate is local K2; [ADR-0018](../adr/0018-ci-self-hosted-manual-local-merge-gate.md) records how the blueprint's "CI gate" wording maps to the verification layers.

The threat entry "Prompt injection / data exfiltration" in the [threat model](../security/threat-model.md) and the risk "Prompt injection through email content" in [risks](../reference/risks.md) point here. Draft-only MVP (**I-08**) and approvals ([automation](automation.md)) are the backstop.

<sub>Blueprint §11.5</sub>
