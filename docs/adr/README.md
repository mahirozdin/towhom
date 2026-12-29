# Architecture Decision Records

> Last updated: 2026-12-29 — P24.00, P23.04, P22.06, P20.00, P16.22
> Source: blueprint §19.3, §0.2 · Owner of: the ADR index and how to add an ADR

An ADR records a binding architectural decision for ToWhom, or a deviation from the frozen
[blueprint](../blueprint/email-client-blueprint-v2.0.md). Owner decisions are never changed silently: a
change to a `[DECISION]` needs an explicit owner decision recorded as an ADR; a deviation from a `[DESIGN]`
needs an ADR. The same table (without summaries) appears in [`ARCHITECTURE.md`](../../ARCHITECTURE.md).

## Index

| # | Title | Status | Summary | Pending gate |
|---|---|---|---|---|
| 0001 | [Single client codebase: React/TypeScript, Electron and Capacitor shells](0001-single-client-codebase.md) | Accepted (decision) — G-01 pass on browser, Electron, Capacitor Android, macOS; iOS pending MV-01, device scroll budget pending MV-07; G-09 signing dry run pass, signed builds pending M07–M09 | All feature code once in `apps/client`; shells are config, packaging and thin adapters | G-01, G-09 |
| 0002 | [Local store: SQLite WASM/OPFS, FTS tokenizer, encryption per surface](0002-local-store.md) | Accepted — G-02 pass on web, Electron, Android; iOS pending MV-01 | SQLite WASM + FTS5 on OPFS behind `LocalStore`; app-side Turkish/CJK tokenizer; AES-GCM rows + HMAC-hashed contentless FTS; native plugin fallback per failing surface | G-02 |
| 0003 | [HTML reader sandbox, two-pass sanitization, image proxy](0003-html-reader-sandbox.md) | Accepted — G-03 pass on Chromium, Firefox, WebKitGTK, Electron; iOS pending MV-01 | Server sanitizer + DOMPurify, sandboxed iframe (`allow-same-origin` only) + CSP, bounds before the sanitizer, remote images only via backend proxy | G-03 |
| 0004 | [Composer library](0004-composer-library.md) | Accepted — Lexical (G-04 fallback; TipTap failed large-document latency on WebKit); iOS pending MV-01 | Lexical core in `apps/client`; quoted history never in the editable document; paste policy before parse; `cid:` inline images; `dir` on every outgoing block | G-04 |
| 0005 | [Server-side sync ownership, no body persistence, credential vault](0005-server-side-sync-and-credential-vault.md) | Accepted | Backend is the single sync hub; bodies transient; credentials only in the envelope-encrypted vault | — |
| 0006 | [Canonical message IDs, threading, draft and sync protocol](0006-canonical-ids-threading-sync-protocol.md) | Accepted (design) | Opaque provider IDs, provider-thread-first threading, own monotonic change sequence | — |
| 0007 | [PostgreSQL jobs/outbox, at-least-once consistency, connection-manager leasing](0007-postgres-jobs-outbox-leasing.md) | Accepted (design) | Transactional outbox and leased jobs in PostgreSQL; fenced account leases | — |
| 0008 | [Decision model: selection criteria, benchmark corpus, licenses, serving runtime](0008-decision-model.md) | Accepted (constraints) — G-06 zero-shot fail, fallback fine-tune path; model choice pending M15 | One small open-weights model on the backend; no LLM, no rule engine | G-06 |
| 0009 | [Provider presets and authentication methods](0009-provider-presets-and-auth.md) | Accepted — G-05 pass on Stalwart, live presets pending M05, M06; G-08 Gmail flow pass, usability pending MV-02, Microsoft pending M05 | IMAP/SMTP and JMAP only; Gmail app password, Microsoft XOAUTH2 | G-05, G-08 |
| 0010 | [Tenancy, roles, grants, policy engine, audit](0010-tenancy-roles-policy-audit.md) | Accepted | Organization-aware schema and API from the first migration; personal org = same path | — |
| 0011 | [API contracts, scopes, event schemas, approval and automation safety](0011-api-contracts-scopes-approvals.md) | Accepted | OpenAPI first; one service layer for UI/REST/MCP; draft-only MVP with per-action approval | — |
| 0012 | [Billing, credits and plan entitlements](0012-billing-credits-entitlements.md) | Accepted (contract); numbers TBD | Server-side entitlements, append-only credit ledger, free classifier and BYOK | — (numbers in [open items](../reference/open-items.md)) |
| 0013 | [Custom server address and self-hosted push relay](0013-self-hosted-push-relay-custom-server.md) | Accepted (custom server) — G-07 Web Push pass; APNs/FCM pending M07, M08; relay choice pending M17 | Custom address isolates all traffic; mobile push for self-hosted pending relay gate | G-07 |
| 0014 | [Project license, CLA, dependency policy](0014-license-cla-dependency-policy.md) | Accepted (owner, 2026-12-03): AGPL-3.0-only; G-10 dependency audit pass; contributor agreement pending M04 | Whole repository open source under AGPL-3.0-only; no external merge before the contributor agreement decision; permissive/weak-copyleft dependencies only | G-10 (CLA remainder) |
| 0015 | [Metadata retention, deletion, backup, data region](0015-retention-deletion-backup-region.md) | Proposed defaults | No content persisted; config-driven retention; single EU region proposed | — (owner confirmation) |
| 0016 | [Project system: layered verification, phase workflow, root budget, docs layout](0016-project-system.md) | Accepted | blueprint-system v3: small root, K1–K4, phase chains; records layout deviations | — |
| 0017 | [Brand "ToWhom" and public repository from day one](0017-brand-towhom-and-public-repository.md) | Accepted (owner, 2026-12-03) | Name is ToWhom; repository public from day one under AGPL-3.0-only, license fixed before publication | — |
| 0018 | [CI: self-hosted, manual dispatch; local K2 is the merge gate](0018-ci-self-hosted-manual-local-merge-gate.md) | Accepted (owner standing rule) | Self-hosted runners only, `workflow_dispatch`; "CI gates" run inside `verify:batch` | — |
| 0019 | [Virtual boxes never mutate provider state](0019-virtual-boxes-never-mutate-provider.md) | Accepted | Classification, boxes, Screener and snooze are views; provider changes only on explicit action | — |
| 0020 | [Settings (UX-12) delivered in slices behind their backends](0020-settings-ux12-delivered-in-slices.md) | Accepted | A Settings section ships with its REST façade; no placeholder controls; P12.05 = slice 1 | — |
| 0021 | [Onboarding "Other" autodiscovery and real journeys after P12.06](0021-onboarding-other-preset-and-journeys-deferred.md) | Accepted | P12.06 = flow without Other autodiscovery (P12.12) and without browser/device journeys (P12.09); honest fallback, no placeholder form | — |
| 0022 | ["Public computer" store open as a seam; app shell mounts it in P12.13](0022-public-computer-store-open-with-app-shell-store.md) | Accepted | P12.07 = public computer sign-in + `openSessionStore` (memory store) with test; the app-shell store open is P12.13 | — |
| 0023 | [E01 journeys on the four machine surfaces; Android `verify:smoke mobile` and the shipped mail session later](0023-e01-journeys-machine-surfaces-android-mobile-smoke-later.md) | Accepted | P12.09 = sign-in/connect in the shipped app + read/compose/send on the mail harness in Chromium, Firefox, WebKit, Electron, and the capability matrix; Android journey P12.14, shipped mail session P8.33/P12.13, devices MV-03 | — |
| 0024 | [Task correction override for Action Required / Awaiting Reply](0024-task-correction-override.md) | Accepted | New per-message override `task_correction` (`action_required` / `reply_expected` do not apply): the task's reason code leaves the user's view, importance stays, synced, never touches the provider (owner decision KR38) | — |
| 0025 | [The Smart box group follows the decision model's taxonomy v1](0025-smart-group-follows-taxonomy-v1.md) | Accepted | Smart boxes = the eleven taxonomy v1 categories (incident, support, legal included; no Travel / Automated Notifications box), categories only from a measured `category_at` cut-off, the user's category correction final (owner decision KR41) | — |
| 0026 | [Membership invitations by product user ID](0026-membership-invitations-by-product-user-id.md) | Accepted | Owners/admins invite by product user ID; the membership stays `invited` (grants nothing) until the invitee accepts through a check on their own rows; role change and removal by status; every step audited (owner decision KR40) | — |
| 0027 | [From aliases — JMAP identities live, IMAP/SMTP aliases declared and verified once](0027-from-aliases-store-and-verification.md) | Accepted | JMAP `Identity/get` read live and usable at once; IMAP/SMTP aliases stored field-encrypted in `sender_aliases` and verified by one human-triggered test submission; a draft's `from` must be a usable address (owner decision KR39) | — |
| 0028 | [Message envelopes — fetched transiently through the backend, sealed on the client](0028-message-envelopes-transient-fetch.md) | Accepted | `POST /v1/accounts/{id}/envelopes` reads headers, a snippet and attachment descriptors from the provider transiently (whole message ≤ 4 MiB, else headers); nothing stored; the client fills missing envelopes after each sync and seals them (P16.22) | — |
| 0029 | [The product session persists sealed on the device; only a decision by the user wipes local work](0029-product-session-persists-sealed.md) | Accepted | The rotating refresh token rests AES-GCM-sealed per backend instance; transient refresh failures never sign out; `session_revoked` differs from expiry; app lock at start; one active tab | — |
| 0030 | [Without a decision model the app opens All Inbox and shows only what works](0030-start-view-without-decision-model.md) | Accepted; start view amended by 0037 | Server flags `classification` and `ai` decide; without them no Important, smart views or AI, one honest Settings line, new-mail notices only while the app is open | — |
| 0031 | [Gmail: one message is one row, archive is a move out of INBOX, a sent mail has its own Message-ID](0031-gmail-one-message-one-row.md) | Accepted | Group by `X-GM-MSGID`; archive = `UID MOVE` INBOX → `\All`; a moved message keeps its row; an unreadable folder is not an empty folder; extends 0006 | — |
| 0032 | [Envelopes arrive in two steps, and the user's work never waits for background sync](0032-envelopes-two-steps-and-user-work-first.md) | Accepted | Headers in one batch per folder, previews second; actions and due sends run before and between sync steps; amends 0028 | — |
| 0033 | [Mailbox credential renewal: a refused sign-in stops the account, a new password resumes it](0033-mailbox-credential-renewal.md) | Accepted | The worker writes `connection_state`; one refusal stops all sign-ins, in the API process too; `PUT /v1/accounts/{id}/credential` keeps the account | — |
| 0034 | [The client caches server-sanitized HTML, sealed](0034-client-caches-sanitized-html.md) | Accepted | HTML of the server pass is sealed beside the text and goes through the client pass and the sandbox on every render; no images; amends 0002 and 0003 | — |
| 0035 | [Sign-in in one click, onboarding in four steps](0035-onboarding-four-steps.md) | Accepted | Server, sign-in, mailbox, first sync; the storage note and the password on one screen; server address in the sign-in column; amends 0009 and 0013 | — |
| 0036 | [A server can be closed to new users](0036-closed-registration.md) | Accepted | `TOWHOM_SIGNIN_NEW_USERS=closed`: an identity without a user is refused and nothing is written; the first claim with the bootstrap code still works; default open | — |
| 0037 | [A folder is a definition plus a filter that lives in ToWhom](0037-user-folders-and-filters.md) | Accepted | Definition, pins, placements and history on the server per user, encrypted; membership computed on the client; one placement per message; add, close and undo as atomic operations; Primary is the start view; amends 0019, 0030 and 0032 | — |
| 0038 | [Gmail's inbox tabs are a read-only fact from the provider](0038-gmail-tabs-as-provider-facts.md) | Accepted | Five `category:` searches per round, read-only; the special tab wins; bounded by date, polled; never a classification by ToWhom | — |

## Blueprint numbering

Blueprint `ADR-001` … `ADR-015` (blueprint §19.3) are files `0001` … `0015` here, in the same order.
ADRs `0016` and later were added during project setup or later development.

## How to add an ADR

1. Take the next free number (`NNNN`, four digits) and a short kebab-case slug: `docs/adr/NNNN-slug.md`.
2. Use the template — the five `##` headings are checked by a gate:

   ```markdown
   # ADR-NNNN: <Title>

   - **Status:** Proposed | Accepted | Accepted (…) — G-xx pass / fail, fallback … / pending Mnn | Superseded by ADR-NNNN
   - **Date:** YYYY-MM-DD
   - **Sources:** blueprint §…, owner decisions D-…
   - **Invariants:** I-..

   ## Context
   ## Decision
   ## Alternatives
   ## Consequences
   ## Enforcement
   ```

   `Enforcement` names a gate or test (existing, or the `TODO.md` phase that wires it); an unenforceable
   decision is a wish. An ADR pending a gate adds `### Pending evidence (G-xx)`: question, evidence required,
   blueprint fallback, result. A gate ADR's Status line names the gate and states pass, fail + fallback or
   "pending Mnn"/"pending MV-nn" (an owner or device row in `TODO.md`), never a bare "pending" (`docs:check` D7).
3. Link the living doc that holds the detail instead of restating it.
4. Add a row to the index above **and** to the ADR table in [`ARCHITECTURE.md`](../../ARCHITECTURE.md).
5. Run `npm run docs:check`: it compares the `docs/adr/NNNN-*.md` files with both tables.

Superseding: never delete an ADR; set the old one's status to "Superseded by ADR-NNNN" and update both tables.
