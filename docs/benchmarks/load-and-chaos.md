# Load, capacity and chaos

> Last updated: 2026-12-18 — P17.01
> Source: blueprint §16.1 (backend budgets), §16.2 (capacity model), §17.1 (chaos), §5.6, ADR-0007 · Owner of: the backend load and chaos suites (`tests/load`, `tests/chaos`), what they assert, and their measurement records

**Status: development-host measurements, not a reference server.** Debug build, loopback, one PostgreSQL
container on the same host. They replace the §16.2 *illustrative* inputs only where a number was measured; the
decision model's own `r` still needs a selected model (M15) on reference hardware (M12), task P9.10.

## Suites

| Suite | Target | Asserts (expected from the blueprint) |
|---|---|---|
| [`tests/load/api.rs`](../../tests/load/api.rs) | `cargo test -p api --test load_api` | Real `towhom-api`, seeded corpus (10 000 messages, 300 changes), 8 concurrent clients for 5 s over `/v1/me`, folders, a 50-message page, the change feed and a snapshot page: every answer `200`, each endpoint p95 ≤ 150 ms (§16.1 backend metadata API). 200 `WS /v1/live` subscribers held together; one committed change wakes every one. RSS growth per held connection is measured, not asserted (no budget exists). |
| [`tests/load/inference.rs`](../../tests/load/inference.rs) | `cargo test -p decision-engine --test load_inference` | Serving runtime with a test-double backend (constant scores, synthetic pass cost — never a model benchmark): the pool's own cost per message ≤ 1 % of the 250 ms decision budget; under a background flood that keeps the queue full, new mail is never refused, its p95 (queue + batch) is within 250 ms, and every background request settles exactly once (classified or `Overloaded` → visibly `pending`). |
| [`tests/chaos/api.rs`](../../tests/chaos/api.rs) | `cargo test -p api --test chaos_api` | **API crash:** SIGKILL under client load, restart on the same address: clients only fail to connect while it is down (never a wrong answer); a cursor of the dead process continues on the new one with exactly the changes committed meanwhile, in order, no duplicate. **Database outage** (an in-test TCP proxy cuts PostgreSQL): the process stays up, each metadata request answers fast with a typed `5xx` that leaks no URL, role or password, `/health` still answers; after the database returns requests succeed and the `LISTEN` session reconnects without a restart. |

Shared support (process, corpus, HTTP client, proxy): [`tests/load/process.rs`](../../tests/load/process.rs). The API process logs
in as a per-test `towhom_app` member with a random password and a one-hour expiry, dropped when the test ends, so
a persistent `TOWHOM_TEST_DATABASE_URL` server keeps no usable suite login.
Provider outages, worker crashes, lease takeover and stale cursors are the [sync chaos
suite](../quality/testing.md#sync-chaos-and-property-tests) (P8.11); a crashing or absent model is `decision-engine`'s
availability test (P9.05). The suites run in K2 (`cargo test` of their packages) with the short defaults above;
K1 maps a changed `tests/load` or `tests/chaos` file to its `[[test]]` target ([verification](../development/verification.md)).

Knobs for a measurement run: `TOWHOM_LOAD_CLIENTS`, `TOWHOM_LOAD_SECONDS`, `TOWHOM_LOAD_MESSAGES`, `TOWHOM_LOAD_LIVE`.
Each test prints one `LOAD_RECORD {json}` / `CHAOS_RECORD {json}` line with its setup and results.

## Records

Setup of every record below: Intel Xeon W-2295 (24 logical CPUs visible), 40 GB RAM, Linux 7.0,
`test` profile (unoptimized + debuginfo), PostgreSQL `postgres:18.6` in Docker on the same host, loopback, base
commit `0999a08`, warm database (corpus seeded and `ANALYZE`d, one warm-up pass per pooled connection), no other
benchmark running. Command: `cargo test --manifest-path backend/Cargo.toml -p <package> --test <target> -- --nocapture`.

### Metadata API (load_api)

| Run | Corpus | Clients · seconds · API pool | Requests/s | p95 ms: me · folders · messages page · changes · snapshot |
|---|---|---|---:|---|
| K2 default | 10 000 messages | 8 · 5 · 8 | 785 | 4.7 · 4.4 · 17.4 · 19.6 · 14.2 |
| Scale | 100 000 messages | 32 · 15 · 32 | 669 | 24.4 · 22.9 · **172.3** · 55.1 · 44.8 |
| Scale, release (before P17.11) | 100 000 messages | 32 · 15 · 32 | 878 | 14.6 · 14.9 · **176.5** · 22.4 · 24.7 |
| Scale, release (P17.11) | 100 000 messages | 32 · 15 · 32 | 4 061 | 7.7 · 7.6 · 11.1 · 12.2 · 13.1 |
| Scale, debug (P17.11) | 100 000 messages | 32 · 15 · 32 | 1 821 | 13.1 · 12.9 · 21.1 · 36.6 · 27.9 |

At 100 000 messages and 32 clients the folder-filtered message page (`GET /v1/messages?folder_id=…`, p50 130 ms)
exceeded the 150 ms §16.1 target on this host, in a release build too (p95 176 ms); every other endpoint stayed far
below it. Cause (P17.11): the list was one statement with `($n IS NULL OR …)` for the folder and the page position.
A pooled connection soon runs PostgreSQL's cached generic plan, where such a disjunction is neither a semi-join nor
an index condition: every request hashed all of the folder's locations (and filtered every newer row on a later
page), and the plan's cost crossed the JIT threshold. Fix: one statement per shape (folder × position), no new
index; a page now walks `messages_account_received_idx` from its position and probes each candidate's locations.
The P17.11 rows use the same setup at base `89f1f15` with the change applied; the build check labelled the
release records `unknown (towhom-api is older than its sources)`, so they do not feed the release gate. `a_message_page_reads_rows_in_proportion_to_the_page_not_the_folder`
(`load_api`, K2 default) guards it without timing: under custom and generic plans, each of the four shapes reads at
most 10 rows per returned message from `messages` and `message_locations` on a 20 000-message corpus (before: 20 106
and 35 110 rows for one 50-message page).

### Long-lived connections (load_api)

| Run | `WS /v1/live` held | API RSS before → after | RSS growth per connection | Wake p50 / p95 / max (one change, all woken) |
|---|---:|---|---:|---|
| K2 default | 200 | 28.3 MB → 56.5 MB | ≈ 141 KB | 77 / 114 / 118 ms |
| Scale | 1 000 | 28.6 MB → 169.4 MB | ≈ 141 KB | 242 / 411 / 433 ms |

This is a client-facing live session (WebSocket, debug build), not a provider connection: the §16.2 provider
input stays the G-05 ≈ 20.6 KB per IMAP IDLE / JMAP EventSource connection ([capacity and
cost](capacity-and-cost.md#capacity-model)).

### Serving runtime (load_inference)

| Run | Setup | Result |
|---|---|---|
| Runtime overhead | 2 workers, batch 8, zero-cost backend, 20 000 messages | 170 882 messages/s; 0.012 ms per message per worker (0.005 % of the 250 ms budget); cold start 0.3 ms |
| Background flood | 2 workers, batch 8, queue 256, synthetic pass 8 ms + 1 ms/message, new mail 20/s for 3 s | queue held at 256; new mail p50 23.3 ms, p95 31.1 ms, max 31.8 ms, 0 refused; 3 231 background requests queued: 3 172 classified, 59 shed (`Overloaded` → `pending`), none lost |

### Chaos (chaos_api)

| Scenario | Result |
|---|---|
| API SIGKILL under 4 clients, 10 changes committed while down | down 77–106 ms, restart to healthy 52 ms; 0 wrong answers (only connect failures while down); the old cursor delivered exactly the 10 changes, whole feed in order, no duplicate |
| PostgreSQL cut (proxy) | every metadata request `500 internal` in ≤ 1.3 ms, nothing leaked; `/health` `200`; recovered 68–138 ms after the database returned, live subscriber woken again 10–113 ms later, no restart |

A database outage answers `500 internal`: the contract's `503` is reserved for `provider_unavailable`, so the
suite asserts a typed `5xx`, not a specific code.

<sub>Blueprint §16.1, §16.2, §17.1</sub>
