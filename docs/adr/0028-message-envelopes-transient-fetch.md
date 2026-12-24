# ADR-0028: Message envelopes — fetched transiently through the backend, sealed on the client

- **Status:** Accepted
- **Date:** 2026-12-19
- **Amended by:** [ADR-0032](0032-envelopes-two-steps-and-user-work-first.md) (2026-12-24): headers in one batch first, the bounded fetch for previews second, filling in its own lane
- **Sources:** `TODO.md` P16.22 (found in the P16.04 fresh self-host e2e); blueprint §8.2, §8.6; ADR-0002, ADR-0005,
  ADR-0006, ADR-0011
- **Invariants:** I-03, I-06, I-09, I-11, I-16

## Context

- The change feed (`snapshot` / `changes`) carries metadata only: IDs, times, flags, size, folders, classification.
  It never holds a body, snippet, subject or address (I-06, `MessageMeta`).
- The client's list, search, attachment explorer and correspondents all read the sealed local envelope (sender,
  subject, snippet, attachment metadata) and participants (`LocalStore.putEnvelope`). Until P16.22 only e2e harnesses
  called `putEnvelope`, so the shipped app listed every synced message as "(unknown sender)" / "(no subject)" and
  search had nothing to index.
- Two sources were possible: (a) the backend reads the headers (and the start of the text) from the provider on
  request, transiently, as the body stream, attachment list and context builder already do; (b) the sync worker
  stores the field-encrypted `messages.subject_enc` and `participants.address_enc` / `display_name_enc` columns the
  schema reserves (ADR-0005: content-derived fields "minimized and encrypted") and serves them.

## Decision

- **[DECISION] Envelopes come from a transient provider fetch through the backend.** `POST
  /v1/accounts/{account_id}/envelopes` (`getMessageEnvelopes`) takes 1–50 distinct message IDs of one granted account
  and answers, per live message, the decoded top-level headers (subject, `Date`, From, Sender, To, Cc, Bcc, Reply-To),
  a snippet of the author's own text (the `mime` segmentation's body segments of the first top-level text part, plain
  text preferred: quoted history and signature left out, whitespace collapsed, at most 200 characters) and the
  attachment descriptors (as `listAttachments`). Nothing is stored, queued, logged or cached; the envelope exists only
  in the response (I-06). The sync worker keeps writing hashes only; `subject_enc` / participant columns stay unused by
  this path.
- **Bounded fetch.** A message whose stored size is at most 4 MiB is fetched whole; a larger one (or one the provider
  serves larger than the stream limit) as its header block only: headers, no snippet, attachments absent ("not
  known", the client keeps its attachment flag unknown).
- **Errors.** An unknown, deleted, foreign (another account or tenant), provider-gone or unparseable message is listed
  in `missing`, never an error that reveals it; an ungranted or foreign account is `404`; a provider failure fails the
  whole request (`503`, retryable). Building envelopes changes nothing: the Idempotency-Key is only checked for
  presence (as `POST /v1/context`).
- **Scope.** First-party callers need a live grant on the account (`MailboxRead`, any scope, like the streams); an
  agent needs `mail:body` (the contract scope): the snippet is body text.
- **Client.** After every successful sync run the mail runtime fills the envelopes of the account's messages that have
  none, newest first, at most 4 requests of 50 per run (`src/sync/envelopes.ts`), and seals each with `putEnvelope`
  (search index, explorer, correspondents). An ID the backend lists as missing is not asked again by that runtime; a
  failed request changes nothing and never fails the run. An envelope is fetched once per message (envelopes do not
  change; flags come from the feed).

## Alternatives

- **Persist `subject_enc` and encrypted participants during sync.** Rejected for now: it adds content-derived PII to
  the backend database and its backups for every message ever synced, while the client already keeps its own sealed
  copy; it still could not serve a snippet or attachment names without storing more. It stays possible later
  (push previews already read `subject_enc` when present) as an additive change.
- **Put envelopes into the change feed.** Rejected: the feed and its events are metadata only (I-06, events never
  carry content).
- **One request per message (`POST /v1/context` metadata).** Rejected: a first sync of hundreds of messages would cost
  one request and one quota unit each, and the context endpoint is the AI/agent surface with its own scopes.

## Consequences

- Every fresh device fetches each message's envelope once from the provider through the backend: provider load on a
  first sync is one fetch per message (whole up to 4 MiB, else headers). Large first syncs fill the newest 200
  messages per run (30 s period, or on any hint), older ones in later runs.
- The list, search, explorer and correspondents work in the shipped app; the P16.04 self-host e2e asserts real
  subjects.
- A message whose envelope the provider cannot give stays "(unknown sender)" on that device until the runtime
  restarts.

## Enforcement

- Backend acceptance `backend/crates/server-api/tests/envelopes.rs` (grantees, header-only fallback, missing vs
  `404`, malformed requests, `503`, agent scope, canary scan for I-06) and unit tests in
  `backend/crates/service/src/envelopes.rs`.
- Client `apps/client/tests/envelopes.test.ts` (mapping, batching, missing IDs, failure isolation, runtime wiring);
  `apps/client/tests/network-boundary.test.ts` (I-03: generated client only).
- `apps/client/e2e/selfhost.spec.ts` in `verify:smoke` (real subjects after a fresh self-host sync).
