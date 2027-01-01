# End-to-end acceptance matrix

> Last updated: 2026-12-30 — P25.09, P25.04, P20.03
> Source: blueprint §17.2 · Owner of: the E01…E20 end-to-end acceptance scenarios and their pass conditions

Early coverage so far: E04's restart-and-reconcile part runs in `verify:smoke` on web and Electron since P6.10
([sync.md](../architecture/sync.md#client-outbox-p605)). E19's client part (100k-message list, open, search, scroll
frame on Chromium, Firefox, WebKit and Electron, with a regression gate) runs in `verify:smoke` since P11.10 on the
development host, not yet on reference devices ([client performance benches](../benchmarks/client-perf.md)).

Passing E01–E20, or explicitly approved exceptions, is the exit gate of the Hardening + beta phase
(blueprint P7); see the [implementation plan](../reference/implementation-plan.md). Test layers:
[testing strategy](testing.md).

## Scenarios

| ID | Scenario | Pass condition | Guards invariant |
|---|---|---|---|
| E01 | Six-surface fresh start | Sign-in, connect, read, compose and send work on web, iOS, Android, macOS, Windows, Linux from the same build of the client codebase. Machine part (P12.09, [ADR-0023](../adr/0023-e01-journeys-machine-surfaces-android-mobile-smoke-later.md)): sign-in + connect in the shipped app and read → compose → send on the mail harness in Chromium, Firefox, WebKit and Electron in `verify:smoke` (`apps/client/e2e/journeys*.spec.ts`); the same journeys on Android in the app's WebView in the optional `verify:smoke -- mobile` (`journeys-android.spec.ts`, P12.14); mail session P8.33, devices MV-03 | — |
| E02 | Provider presets | Inbox/read/reply/send/archive/draft on Gmail, Workspace, Outlook.com, Microsoft 365, iCloud, Yahoo, Fastmail (JMAP), Stalwart, generic IMAP; capability-aware errors | — |
| E03 | Custom server address | Any surface pointed at a self-hosted backend works with no call to official endpoints; address persists; switching creates a separate local profile. A stored session goes only to the server it names (P20.03, `apps/client/tests/session-record.test.tsx`) | I-12 |
| E04 | Offline + reconnect | Cached body opens, pending action survives restart, reconciles exactly once. Over the real sign-in in the shipped app since P20.03: restart while offline, cached mail listed, queued send leaves once, web and Electron (`apps/client/e2e/offline.spec.ts`); reload in Chromium, Firefox and WebKit (`session.spec.ts`) | — |
| E05 | First sync + incoming race | No missed new message; recent mail visible before full history | — |
| E06 | Classification overload | New mail prioritized, pending visible, no important mail silently hidden | — |
| E07 | All devices off | Backend classifies and attempts push; client reconnects to correct metadata | — · backend part green since P10.08: `backend/crates/service/tests/push_delivery.rs` (mock gateways); P10.13: registration over REST `backend/crates/server-api/tests/push_registration.rs`, worker gateway `backend/bin/worker/tests/wiring.rs` (due reminders), client subscription + service worker + delta reconcile once per event `apps/client/tests/push.test.ts`, `apps/client/tests/app-mail-runtimes.test.tsx` |
| E08 | Privacy | Body, attachments and prompts absent from PostgreSQL, queues, backups, logs and traces; export and delete verified | I-06 |
| E09 | Virtual boxes | Classification, override, Screener and the user's own folders never change provider folders, labels or flags (`backend/crates/service/tests/provider_immutability.rs`, `folder_operations.rs`, P25.04; the client sends no mail action for a folder's filter, pause, deletion or an undo: `apps/client/tests/app-folder-page.test.tsx`, P25.09) | I-07 |
| E10 | Custom box | Natural-language description, preview, clarification for ambiguous text, override applied | — |
| E11 | No-LLM, no-rule classification | Classification path makes zero LLM calls and contains no rule-engine decision; verified by test and code review | I-05 |
| E12 | English and Turkish | UI, search tokenization and classification quality meet targets in both languages | I-14 |
| E13 | BYOK on Free | Own key works, no credit deduction, consent and revoke work | — |
| E14 | Managed AI plan | Trial, reserve/settle, top-up, automatic/manual model, cancellation | — · billing part green since P15.06 on fakes: `backend/crates/billing/tests/limits.rs` (store purchases P15.05, vendor P15.04) |
| E15 | Draft-only safety | No path in MVP sends without a human action; agent send requires approval; injected mail cannot change recipients | I-08 |
| E16 | API / MCP / webhooks | Available on all plans within limits; cross-tenant denied; retries and replay work | I-11 |
| E17 | Tenancy | Personal organization path equals team path; shared-mailbox grant via API enforces scopes; audit events recorded. The user's own folders are theirs alone: another member of the same mailbox and another tenant get the `404` of an unknown folder, no agent scope reaches one (`backend/crates/server-api/tests/user_folders.rs`, P25.03, P25.04), and changes reach only the user's own sessions (`backend/crates/service/tests/folder_sync.rs`, P25.04) | I-09 |
| E18 | Billing limits | Plan entitlements, upgrade/downgrade, grace behavior, verified receipts | — · on the fake vendor since P15.06: `backend/crates/billing/tests/limits.rs`, `apps/client/tests/plan-panel.test.tsx` (store receipts P15.05) |
| E19 | Performance | Budgets measured reproducibly; mobile scroll/start gate passed. Coverage of every §16.1 target and the release gate (P17.02): [E19 coverage](../benchmarks/performance-budget.md#e19-coverage-and-release-gate) — `release.py assemble` refuses without a passing `perf_budget.py release` report; E19 pass needs `--final` (no unmeasured metric); open: P17.12–P17.14, MV-07, P17.09 | — |
| E20 | Store and signing | Store approvals, disclosures, signing and notarization complete for all packaged surfaces | — |

<sub>Blueprint §17.2</sub>
