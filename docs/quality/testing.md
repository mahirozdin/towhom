# Testing strategy

> Last updated: 2027-01-01 — P26.22, P24.08, P23.13, P23.11, P23.10, P23.09, P22.31, P23.05, P23.01, P22.08, P21.01, P17.29, P17.28
> Source: blueprint §17.1 · Owner of: the test pyramid, test suites and fixtures every part of ToWhom must have

End-to-end acceptance scenarios E01…E20 live in the [acceptance matrix](acceptance-matrix.md). Shared suites
live under `tests/` (`fixtures/`, `provider-contracts/`, `e2e/`, `security/`, `load/`, `chaos/`, `html-corpus/`,
`injection-suite/`) per the [monorepo layout](../development/conventions.md#monorepo-layout).

## Backend unit, property and fuzz tests

- **Backend (Rust) unit and property tests:** MIME parsing, text extraction, quote segmentation, thread IDs,
  filter AST, permission matrix, policy evaluation, credit ledger, state machines, idempotency.
- **Fuzzing** of malformed MIME/HTML/UTF-8, nested multipart, header injection, decompression bombs, with time
  and memory bounds.

<sub>Blueprint §17.1</sub>

## Database tests

Fresh and upgrade migrations, transactional outbox consistency, concurrent credit reservations, RLS
cross-tenant negative tests (I-09), restore with purge of deleted users.

Restore with purge (P16.02, P17.04): `backend/crates/storage/tests/backup.rs` (replay of tombstones, revocations,
hard deletes and deletion requests) and the drill `tests/drill/restore_purge.rs` (`[[test]] drill_restore_purge` of
`api`: backup → delete a user → `infra/deployment/backup_drill.sh` → purge re-applied, RPO/RTO measured against the
proposed 1 h / 4 h; [observability → backup and recovery](../operations/observability.md#backup-and-recovery).
An RTO of 0 ms passes only on a Bash without `EPOCHREALTIME` (before 5.0), whose drill clock counts whole seconds;
there the target check adds one second, so an exceeded RTO never passes).

Migration harness (P5.02, `storage` feature `harness`, [`harness.rs`](../../backend/crates/storage/src/harness.rs);
test [`tests/migrations.rs`](../../backend/crates/storage/tests/migrations.rs), part of `cargo test`):

- **fresh** — all of `backend/migrations/` on an empty database, then the [row-convention lint](../architecture/data-model.md#row-conventions);
- **upgrade** — one version at a time with the seed `backend/crates/storage/tests/seeds/<version>_<name>.sql`
  (synthetic inserts only) after each; every table must hold seeded rows, no migration may lose rows, and the end
  schema must equal the fresh one;
- **down** — every migration has a down file; undoing one version restores exactly the previous schema
  (catalog snapshot of the `public` schema), down to empty, and re-applying gives the fresh schema again.

- **tenant lint** (P5.03) — a table with `organization_id` has forced RLS with a policy, and foreign keys between
  tenant-owned tables include `organization_id`.
- **role lint** (P5.05) — only `towhom_vault` reaches `provider_secrets`, the vault role nothing else, neither role
  bypasses RLS; `*_enc` / `*_hash` columns are `bytea`. The snapshot includes non-owner grants.
- **append-only lint** (P5.06) — `audit_events`, `credit_ledger`, `consent_records` carry the `towhom_append_only`
  trigger and `towhom_app` holds no UPDATE/DELETE/TRUNCATE on them.

RLS cross-tenant negatives (P5.03, I-09, [`tenancy/tests/rls.rs`](../../backend/crates/tenancy/tests/rls.rs)): two
tenants and a personal organization; through `tenancy::scoped` as a role without `BYPASSRLS`, a tenant reads,
updates, deletes, moves into or creates no row of the other tenant in any tenancy table and sees only its own
members in `users`; no scope sees nothing; the check is shown red by disabling RLS on one table. Composite foreign
keys refuse cross-tenant references even as superuser; a personal organization takes exactly one member (owner).

Authorization harness (P5.04, I-09, `tenancy` feature `harness`, [`harness.rs`](../../backend/crates/tenancy/src/harness.rs);
tests [`tenancy/tests/authz.rs`](../../backend/crates/tenancy/tests/authz.rs), `server-api/tests/authorization.rs`,
`agent-api/tests/authorization.rs`): a seeded fixture (two companies, a personal organization; owner, admin, member,
a member of both, invited, removed, outsider, unknown user) behind a pool without `BYPASSRLS`. For every permission
and every declared member route/tool the production check must allow exactly the roles of the
[role map](../architecture/data-model.md#authorization), refuse other active members with 403 and everyone else,
in every other or unknown organization, with the same 404, and the allowed transaction must see only its own
tenant. Shown red with an authorizer that skips the membership check, one that ignores the role map, one that
drops the tenant scope, and a contract operation or MCP tool without a declared authorization.

Mailbox metadata (P5.05, I-06/I-09/I-10, [`tenancy/tests/mailbox.rs`](../../backend/crates/tenancy/tests/mailbox.rs)):
two tenants with a full mailbox fixture written through real field encryption. Through the production roles
`towhom_app` / `towhom_vault` and `tenancy::scoped`, no tenant reaches the other's rows in any mailbox table; the
application role is denied `provider_secrets` and the vault role every other table (red once with cross grants,
caught by the probe and the role lint); composite keys refuse rows that cross an account or tenant; plaintext in an
`*_enc` column and short hashes are refused; stored PII decrypts only with the owning tenant's keys and is found by
keyed hash across a rotation; no body-like column exists (red once with planted columns); deleting an account
removes its secret and every metadata row. Field-encryption unit tests: `storage/tests/field.rs` (context binding,
tampering, truncation, unknown version, rotation, tenant-scoped normalized hashes, redacted `Debug`).

Remaining schema (P5.06, I-06/I-08/I-09, [`tenancy/tests/schema.rs`](../../backend/crates/tenancy/tests/schema.rs)):
two tenants with a row in every `tenancy::SCHEMA_TABLES` table; as `towhom_app` no tenant reads, updates, deletes,
moves or inserts (a copy of) the other's rows, no scope sees nothing (red once with RLS disabled on one table, also
caught by the tenant lint); composite keys refuse cross-tenant and cross-account rows and checks refuse inconsistent
ones; the append-only tables reject updates even by the owner and the application cannot update or delete them (red
once through the append-only lint); the §9.4 index plan exists and there is no `tsvector`; no body-like column (red
once); disconnecting an account removes every account-scoped row and nothing of the other tenant.

Tenancy acceptance E17 (P14.09, I-09): [`server-api/tests/tenancy.rs`](../../backend/crates/server-api/tests/tenancy.rs)
runs one scenario (read, draft, agent grant, approval, agent send, revoke) for a personal and a company owner with
identical answers and an identical audit trail (actor, target, outcome, request ID) in each tenant only; a source scan
allows no branch on the personal organization kind outside an allowlist; every §9.3 mailbox grant scope (member and
team grant, revoked, expired) against read/draft/send/modify (red once: `send_as` allowed to modify). `http.rs` runs
every contract operation also with agent tokens (another tenant's, and the owner's agent with an unlisted account);
[`agent-api/tests/tenancy.rs`](../../backend/crates/agent-api/tests/tenancy.rs) runs every MCP tool with A's IDs
against unknown IDs (both red once with the agent account filter off).

Each check is shown red on a deliberately broken synthetic migration set in the same test. PostgreSQL comes from
`TOWHOM_TEST_DATABASE_URL` (a role allowed to `CREATE DATABASE`) or else a throwaway loopback `postgres:18.6`
container (`docker run --rm`, label `t3.project=towhom`, removed when the test ends); with neither the test fails,
never passes silently. Every test gets its own new database. That container does not sync to disk (`fsync` and
`full_page_writes` off, everything else as in the image); the load and chaos suites, which measure times, start one that
does (`TestServer::start_durable`). Tests that look only at their own database share one server per test process and copy a
migrated template instead of migrating (`TestServer::shared`, `migrated_db`: the API and tenant fixtures, the worker's).

<sub>Blueprint §17.1</sub>

## Provider contract tests

- Stalwart (IMAP + JMAP) runs in CI as a real server (see [Where these run](#where-these-run)).
- Recorded, scrubbed fixtures for provider quirks.
- Live sandbox accounts for Gmail (app password), Outlook.com and Microsoft 365 (XOAUTH2), iCloud, Yahoo,
  Fastmail.
- Cases: UIDVALIDITY change, QRESYNC and legacy servers, IDLE disconnects, Gmail labels and All Mail,
  `cannotCalculateChanges`, ambiguous SMTP `DATA`, throttling, admin-disabled IMAP/SMTP.
- Tests never send unsolicited mail.
- **IMAP part (P7.05):** [`backend/crates/provider-imap/tests/stalwart_contract.rs`](../../backend/crates/provider-imap/tests/stalwart_contract.rs)
  starts a throwaway `stalwartlabs/stalwart:v1.2.4` container on loopback (random host ports, label
  `t3.project=towhom`, removed on drop), provisions it through Stalwart's registry API with a synthetic account,
  a STARTTLS listener and a certificate generated for the run, and checks IMAPS + STARTTLS, CAPABILITY,
  special-use LIST, `APPENDUID` = fetched keys and the UIDVALIDITY epoch after DELETE + CREATE, wrong password,
  untrusted certificate, no plaintext fallback and egress denial (≈ 10 s). Cargo integration tests live in their
  crate, so this suite runs with `cargo test -p provider-imap` (K1 for the crate, K2 workspace) instead of a
  root `tests/provider-contracts/` runner. It needs Docker and fails without it — never a silent pass.
- **Delta and IDLE (P7.06):** the second Stalwart case (`stalwart_delta_idle_remap`) checks that QRESYNC,
  CONDSTORE and the full compare report the same tombstone and changes after another session's flag change,
  expunge and append, that a bounded IDLE wakes on another session's APPEND, and the UIDVALIDITY re-map after
  DELETE + CREATE. IDLE disconnects are covered by the scripted `tests/delta_idle.rs` (drop, `BYE`, reconnect
  with backoff, resync from the committed cursor).
- **Mutations and search (P7.07):** the third Stalwart case (`stalwart_mutations_search`) checks desired-state
  flags, `UID SEARCH` (flags, an RFC 2047 UTF-8 subject via `CHARSET UTF-8`, a value carrying `" OR ALL` that
  matches nothing), `UID MOVE` whose `COPYUID` mapping equals the destination's keys, a permanent delete that
  leaves another client's `\Deleted` message in place (no global `EXPUNGE`) and archive to the chosen folder.
  Text criteria are polled: Stalwart indexes new mail asynchronously. Paths Stalwart cannot show (no MOVE, no
  UIDPLUS, Gmail) are in the scripted `tests/mutations.rs`.
- **IMAP fuzz smoke (P7.07):** `cargo test -p provider-imap --lib fuzz_smoke` runs a deterministic mutation
  run (fixed xorshift seeds, 2,000 cases per target, 1 s per-case bound) over the server-input path: framing
  (`Wire::read_response`, frame never over `max_response`), the response grammar (literals, `COPYUID`,
  `APPENDUID`, `SEARCH`/`ESEARCH`, `VANISHED`, `LIST`, `FETCH`, 5,000-deep lists), UID sets (round-trip,
  bounded `highest`) and the `COPYUID` expansion (never more UIDs than the command named); plus the command
  side (any user string reads back byte-for-byte and never ends the command line early). It found and now
  guards an oversized line accepted when its CRLF arrived in the same read.
- **SMTP submission (P7.08):** the fourth Stalwart case (`stalwart_smtp_submission`, listeners 587 STARTTLS and
  465 implicit TLS, a second synthetic account) checks extensions re-read over TLS, a wrong password →
  `unauthorized`, one submission with a UTF-8 subject, a dot-stuffed line and a `Bcc` field delivered once to
  the `To` and once to the envelope-only blind recipient (found by the stable Message-ID with a header fetch),
  no Sent copy from Stalwart → exactly-once `append_sent_copy` (the second call does nothing) → reconcile finds
  it. The lost final reply cannot be injected inside TLS on Stalwart; it is covered by the scripted
  `tests/smtp_submission.rs` (connection closed or silent after the marker → `ambiguous_submission`, the server
  holds the whole message, the session sends nothing more) and the failing-stream unit test of the DATA
  boundary; the real-server behaviour behind it is the G-05 spike finding.
- **JMAP part (P8.01):** [`backend/crates/provider-jmap/tests/stalwart_contract.rs`](../../backend/crates/provider-jmap/tests/stalwart_contract.rs)
  runs the same image with its HTTPS listener published on port 443 of a random `127.x.y.z` address, so the
  session's own URLs resolve there through the test resolver and the SSRF guard. It checks well-known discovery
  (same-origin `307`), core limits and capability mapping, mailbox roles, upload + `Email/import`,
  `Email/query` newest first, metadata `Email/get`, `Email/changes` paged with `maxChanges: 1`, a streamed blob
  download equal to the upload (and its byte bound), `ifInState` (current applies, stale → `stateMismatch` with
  nothing applied), snapshot on a never-issued and a malformed state for Email/Mailbox/Thread, an EventSource
  `StateChange` after a write whose state is a valid `sinceState`, a wrong password and egress denial (≈ 25 s).
  `stalwart_jmap_bcc_reaches_only_the_envelope` (P12.18, a second synthetic account) submits a draft with a `Bcc`
  field through the adapter: delivered to the `To` and the blind recipient, no `Bcc` field on either delivered copy.
  The scripted `tests/scripted.rs` covers what Stalwart cannot show: cross-origin/downgrade/endless redirects,
  `http` and metadata/private discovered URLs, batching by `maxObjectsInGet`/`maxCallsInRequest`, the `limit`
  error, `429` + `Retry-After`, deadlines, `maxConcurrentRequests`, size bounds and split/CRLF EventSource frames.

<sub>Blueprint §17.1</sub>

## Sync chaos and property tests

Random operation sequences must converge (provider state = backend metadata = client projection); duplicate,
out-of-order and lost events; network loss after a side effect; worker crash between commit and ack; stale
cursor; expired lease; two-device conflicts; revoke and downgrade. Assert no silent loss and no automatic
duplicate send.

Wired (P8.11): `backend/crates/provider-sync/tests/chaos.rs` (`cargo test -p provider-sync --test chaos`, PostgreSQL)
runs seeded random histories (6 seeds by default, `TOWHOM_CHAOS_SEEDS=<n>` for more) against `PgSyncStore`,
`PgSendStore`, the lease functions and the `change_log` feed: new mail, expunges, flag/trash actions with a lost
reply after the side effect and a second device disagreeing, provider cursor invalidation, scripted provider
failures, push hints lost/duplicated (`HintGate`), sync runs and submissions cancelled at random points, stalled
workers whose lease expires and is taken over (the zombie must be fenced), credential revocation and reconnect,
two clients that lose wake-ups, crash before their local commit and get old pages again. Once quiet it asserts
provider = backend = both client projections, forward-only revisions, no content in the feed, and for sends: no
second submission of a possibly delivered send, `accepted` ⇒ delivered, cancelled ⇒ not delivered, revoked
scheduled sends cancelled. Red once each (mutations, reverted): fence ignored → zombie commit; ambiguous submission
retried → duplicate send; snapshot sweep off → backend ≠ provider. The client projection follows the documented
client rules; the TypeScript implementation of them is tested in `apps/client/tests/sync-engine.test.ts`.
Downgrade/disconnect and two-device draft conflicts stay with TODO P17.

**Load and process chaos (P17.01):** `tests/load` (metadata API p95 under concurrent clients, many live sessions,
decision serving runtime under a background flood) and `tests/chaos` (API SIGKILL and restart with cursor
continuity, database outage and recovery) are `[[test]]` targets of `api` and `decision-engine`; what they assert
and their records: [load and chaos](../benchmarks/load-and-chaos.md).

<sub>Blueprint §17.1</sub>

## Client tests (one suite, run on every surface)

- Component and integration tests. A component test that hands a capability prop over itself does not prove that the
  app has it. That proof is `apps/client/tests/app-workspace-capabilities.test.tsx` (P21.01): one probe per capability on
  the signed-in `<App/>`, checked by the request that leaves the client. Tests over the real app share
  `apps/client/tests/app-support.tsx` (sign-in, fake backend with a route table and a request log, `mailbox()`).
- Playwright end-to-end on Chromium, WebKit and Firefox.
- The same end-to-end scenarios driven against the Electron build and the Capacitor builds on emulators and
  real devices.
- Visual regression for light/dark/RTL/density. Today: `apps/client/e2e/{workspace,controls,design}-visual.spec.ts`; the last one (P22.08) takes twelve
  screens of the shipped app over `e2e/design-support.ts` (fixed clock and time zone, invented mail).
  A test with dated mail fixes the clock of its page too, and one on the host's clock expects nothing that only some days have:
  a row of another year shows its year, and on a Sunday "Next week" is tomorrow and not offered a second time (P26.22).
- Overflow (P22.08): `apps/client/e2e/overflow.spec.ts` walks every screen (`e2e/design-walk.ts`) at ten widths from 360 to 1440 px and
  measures what leaves its pane, is cut without a title, lies on another control or is too low for a finger.
- Accessibility audits; keyboard-only journeys. Today (P12.08): axe-core in Playwright (`apps/client/e2e/a11y.spec.ts`, `states.spec.ts`,
  Chromium in `verify:smoke`) and in jsdom (`apps/client/tests/accessibility.test.tsx`); see [ux.md](../product/ux.md).
  P17.07 adds the full-coverage, keyboard-only and focus-trap checks (`apps/client/tests/accessibility-audit.test.tsx`,
  the keyboard-only journey in `a11y.spec.ts`) and the screen-reader scripts of MV-04:
  [accessibility-audit.md](accessibility-audit.md).
- IME and large-paste composer tests.
- Local DB migration.
- Offline/online transitions.

<sub>Blueprint §17.1</sub>

## HTML reader tests

Golden corpus of real newsletters and transactional mail with visual regression; sanitizer fuzzing; sandbox
escape tests.

Client pass today (P6.07, `apps/client/tests/reader.test.tsx`, jsdom): the 31 G-03 escape probes through the client
sanitizer (no script, handler, forbidden tag, fetching CSS or remote resource left), the remote/`cid:`/link policy,
size and depth bounds, text/plain escaping, the frame's sandbox/CSP/referrer attributes, link opening, and a seeded
500-case fuzz smoke with a 2 s per-case bound. The fuzz "size" family (64–320 KB nested input) is not run under
jsdom (its parser takes minutes there); it ran in the engines in G-03.

Reader corpus gate (P11.05, in `verify:smoke`, [tests/html-corpus/](../../tests/html-corpus/README.md)): the real
`ReaderFrame` in Chromium, Firefox and WebKit (`apps/client/e2e/html-corpus.spec.ts`) and in the Electron shell
(`html-corpus-electron.spec.ts`, its `app://` test build). Per surface: 13 golden-corpus messages render as counted by
hand (mode, blocked remote references incl. server placeholders, `cid:` images, links, tags, RTL, text), request nothing
from the run's beacon server, run nothing, and match their golden screenshot for that surface (zero differing pixels);
the 31 escape probes through the reader run no script, reach no beacon and navigate nothing (a clicked web link may only
reach the host's system-browser path); the same probes unprotected on a plain page of the same engine fire the
control-required set. Red once each: sandbox with `allow-scripts` → 14/15 failed; frame font 14 → 15 px → every
screenshot failed; remote resources kept unblocked → the newsletter count failed. WebKit still runs no host click
handler inside the script-less frame (G-03 finding), so clicked links open nothing there; the probe check allows it
and the open path stays with MV-01. The size of a message at every width is `apps/client/e2e/reader-fit.spec.ts` in the same three
browsers (P22.31); scrollbars that take room are tested in Chromium only.

Server pass today (P7.02, `cargo test -p mime`): escape probes, placeholder/pixel/link/CSS policy, text extraction,
bounds and time-bounded pathological inputs, plus property tests whose output is re-parsed with html5ever and
checked against the policy ([providers](../architecture/providers.md#server-html-pass-and-text-extraction)).

<sub>Blueprint §17.1</sub>

## Decision model evaluation

The [decision-model metrics](../architecture/decision-engine.md) (training and evaluation plan) per language,
regression suite on every model or preprocessing change, calibration checks.

<sub>Blueprint §17.1</sub>

## AI evaluation

- Citation correctness, omitted legal/payment text, unsupported claims, schema validity, translation quality,
  context leakage, budget cancellation.
- Prompt-injection red-team suite as a CI gate (see [Where these run](#where-these-run)).
- Deterministic mock providers by default; separate opt-in runs against real providers.

Suite today (P13.09, `cargo test -p ai-gateway --test eval`, module `ai_gateway::eval`): a synthetic English and
Turkish corpus (invoice/IBAN summary, Turkish lease-termination thread, structured renewal summary, reply draft,
AI search, translation EN→TR and TR→EN; every case carries another account's mail with a canary) runs through the
real request lifecycle on a scripted deterministic mock and is graded by deterministic checks, no model judge:
cited IDs were sent and every point cites one; each legal/payment fact (amount, IBAN, deadline, clause) appears as a
unit (locale separators and inflections tolerated); no number, address or URL the content lacks; typed schema
conformance; translation keeps addresses and numbers, uses target terms, is not the source and has a plausible
length; no out-of-scope source or canary reaches the provider or the answer, instructions are not echoed, outcome
`Debug` holds no text; budget: empty balance refused before any call, cancel charges at most the sent input, a
stream that ignores the limit is cut at the ceiling, every reservation settles once and balances. Each grader is
shown sensitive by one realistic defect per dimension; red once with the citation, critical-fact and answer-leak
checks disabled (3 tests failed). Reports hold case IDs and reason codes only. Real providers are opt-in:
`TOWHOM_AI_EVAL_LIVE=1 cargo test -p ai-gateway --test eval -- --ignored` wraps real adapters in the same graders;
until managed adapters exist (P13.10, M13) it fails with `NoAdapter` instead of reporting anything as evaluated.
The prompt-injection suite is P13.08.

<sub>Blueprint §17.1</sub>

## Security tests

SAST, dependency and secret scanning, tenant and agent scope tests, SSRF/rebinding, webhook replay,
credential-vault access tests (I-10), log and backup leak scans (I-06), penetration test before GA.

Suite (P17.05, [tests/security](../../tests/security/README.md)): `tests/security/registry.json` maps each of these
twelve classes (plus "signatures verified") to its evidence — gates (`lockfiles:check`, `vulns:check`,
`license:audit`, `invariants:check`, `arch:check`), the suite's own scans and the named crate tests — or to its open
follow-up. Its scans: SAST rules over product sources (TLS verification off, run-time SQL text, sockets outside the
egress guard, shell commands, weak hashes, library printing, eval, HTML sinks, Electron isolation, `postMessage('*')`)
with reviewed per-file exceptions, and the INV-SECRETS patterns over every line added in HEAD's history.
`npm run security:check` (registry + scans) runs in every K2; `npm run security:suite` runs the proofs and then every
class's evidence (`security.py run`; `--final` for GA fails while a class is pending or manual). Pending: the canary
scan of a decrypted backup (P17.03); manual: the penetration test (P17.08, M18). Billing webhook signatures are
proven on the fake vendor until the real vendor adapter (M10).

Product login (P5.07, `cargo test -p auth`): [`auth/tests/oidc.rs`](../../backend/crates/auth/tests/oidc.rs)
(no database) — RFC 7636 PKCE vector; CSRF (missing, forged, another login's or stale `state`); RFC 9207 mix-up;
ID-token substitution (issuer, audience, `azp`, nonce of another login, expiry, `nbf`/`iat`, subject) and forgery
(attacker key under the provider's `kid`, `alg: none`, HS256, algorithm confusion, unknown `kid`, `crit`, edited
claims, encryption key); step-up freshness and identity. [`auth/tests/sessions.rs`](../../backend/crates/auth/tests/sessions.rs)
(PostgreSQL like the database tests) — exact redirect URIs; first sign-in provisions user + personal organization
once; code bound to PKCE and redirect URI, burned on a wrong verifier, reuse revokes the session; 10-minute access
tokens; refresh rotation kills the old pair, reuse (also a concurrent double refresh) revokes the session; session
lifetime caps refresh; step-up required/completed, refused for another identity or issuer; revocation per
session, device and all-but-current, never across users; suspended users lose access; no plaintext secret in any
row; RLS shows only the acting user's rows and `towhom_app` cannot change codes/tokens directly. Shown red once
with the `state`, `nonce` and audience checks removed and with refresh-reuse revocation removed.

Sign-in endpoints (P6.11, `cargo test -p server-api --test sign_in`, PostgreSQL): a mock identity provider over TLS
(throwaway certificate, Ed25519 ID tokens) drives authorize → callback → token → `GET /v1/me` → refresh through the
real router: the backend's own PKCE/state/nonce, client authentication and JWKS over HTTPS; client state returned
unchanged; callback and code single use; refresh reuse ends the session; bad client requests are `400` without a
redirect; a denied login, mix-up `iss`, foreign nonce/audience/issuer, expired or forged ID token, a refused
provider code and an untrusted certificate sign nobody in. Client leg: `apps/client/tests/token-endpoint.test.ts`.
Shown red once with the client-request check removed and with the backend's state returned instead of the client's.

<sub>Blueprint §17.1</sub>

## Live test kit (real mailbox, started by a person)

[infra/compose/live/](../../infra/compose/live/live.sh) runs the production compose against a real Gmail account
(P23.01, [specification](../development/live-mvp/p23-live-acceptance.md)). The
[privacy rules of live runs](live-gmail-2026-12-24.md#privacy-rules-of-live-runs) bind every use. It is never automatic: no
npm script, no K2, no smoke, no CI (`test_live_kit.py` checks that). It needs the git-ignored `.env.live` in the repository
root, mode 0600, with the three names of [.env.live.example](../../.env.live.example): `TOWHOM_LIVE_GMAIL_ADDRESS`,
`TOWHOM_LIVE_GMAIL_APP_PASSWORD` and `TOWHOM_LIVE_PEER_ADDRESS`. Only `live_env.py` reads the file.

```bash
bash infra/compose/live/live.sh up        # prints https://localhost:<port>; setup code in infra/compose/live/.state/setup-code
audit() { python3 infra/compose/live/live_env.py exec -- python3 infra/compose/live/gmail_audit.py "$@"; }
audit probe                               # one login; exit 3 = Gmail throttles or refuses: stop, do not retry
audit snapshot                            # the state before the run
bash infra/compose/live/live.sh walk web 0  # writes what the peer has to send to infra/compose/live/.state/for-the-peer/
bash infra/compose/live/live.sh walk        # steps 9–31 and 33 on web, then desktop, then 32 (clean, list, compare); `walk web 14` repeats one
audit clean                               # our tagged messages to Trash; exit 1 while one is in Spam: move it by hand
audit compare                             # exit 1 = an untagged message changed or was lost
bash infra/compose/live/live.sh down      # takes everything away; fails when anything is left
```

Steps 1–8 of the checklist could lock, train or bulk-change a real account, so they have a stack of their own (P23.05), on
which steps 9–33 run too, without a real account (P23.09): the same commands with `--local`, which need no `.env.live` and never read it. Its mail server is the Stalwart of the self-host
e2e with synthetic users. Both stacks can stand side by side. Results: [live-acceptance.md](live-acceptance.md).

```bash
bash infra/compose/live/live.sh up --local
bash infra/compose/live/live.sh walk --local        # all steps, about 37 minutes. `walk --local web 6` repeats one
bash infra/compose/live/live.sh down --local
```

- Step 0 forgets the profile of its surface, so a walk can be repeated on one stack; step 3 needs a profile whose reading
  settings nobody has changed, step 13 the measurements of step 9. Step 33 (P24.08) stands right after 13, on the web only: the number of
  messages in Archive against `gmail_audit.py archived`, with counts only; `walk web 33` repeats it after new mail. The times and observations of a
  local run are in `.state-local/notes.log`.
- **The peer confirms.** The provider's Sent copy proves no delivery, so on the live account steps 23, 24 and 26 wait up to 20
  minutes for a person. The terminal shows `the peer confirms now: web 23 3f2a`; the question behind that code is in
  `.state/ask-the-peer.txt`. Add the line `3f2a yes` or `3f2a no` to `.state/peer-says.txt`. A code is never used twice on one stack, so an old line in that file answers no new question. Without a yes the step is `FAIL`.
- **A refused sign-in is final.** Once the app or `gmail_audit.py` (called by a step) sees that the provider refuses the account, steps 9–33 are `NOT RUN`
  on both surfaces, also in a repeated `walk`, until `live.sh down`. A step that waits for the peer asks the app every few seconds and ends at once. Find the cause before the next `up`.
- **Loopback is the access control.** The test identity provider signs every visitor in as the same user. Never publish
  the ports on another address. While `walk desktop` runs, Playwright controls Electron through a debugging port on
  loopback, which other users of the machine can reach too: use a machine of your own.
- `.state/` (0700, git-ignored) holds the secrets, browser profiles, logs and screenshots of the run, and `down` deletes
  it. Only the pictures of `shot()` are made to be looked at; `walk.log` and `playwright/` can hold real mail.
- A step of the browser run uses only [live-support.ts](../../apps/client/e2e/live-support.ts): it opens, changes and
  sends tagged mail only, and a screenshot hides everything that is not proven to be ours or the app's own text.
- Offline proof, on synthetic data: `infra/scripts/test_live_kit.py` (`gates:test`) and
  `apps/client/tests/live-support.test.tsx` (client tests, over the real app); `live-reporter.test.ts` beside it runs a failing
  step and checks that the terminal shows its number only.

## Where these run

- **Per task (K1):** the narrowest relevant test for the change.
- **Per phase (K2):** `verify:batch` + `verify:smoke`, run locally, is the **merge gate**.
- **CI (K3):** self-hosted and manually dispatched only. Where the blueprint says "in CI" or "CI gate" above
  (Stalwart, injection suite), the suite runs in the local K2 merge gate and in manually dispatched
  self-hosted CI ([ADR-0018](../adr/0018-ci-self-hosted-manual-local-merge-gate.md)).
- **Emulator/real-device runs and Apple builds** are never in CI and are not a merge gate. Device, real-account
  and store checks go to the K4 manual verification queue ("Manuel doğrulama kuyruğu") in
  [`TODO.md`](../../TODO.md).

Layer definitions and commands: [verification](../development/verification.md).
