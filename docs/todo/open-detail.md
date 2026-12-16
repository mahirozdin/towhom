# Open task detail

> Full text of open TODO items shortened to stay within the TODO.md budget.

## P10.13

- [x] **P10.13 — Push registration API, real Web Push sender, client wake-up.** P10.08 built delivery (`events::push`: opaque wake-up, previews by consent, encrypted subscriptions, mock gateways) and `Service::register_push` / `unregister_push` / `set_push_previews`, but no REST façade or client uses them. Add `PUT`/`DELETE /v1/devices/{device_id}/push` and the previews consent endpoint to `contracts/openapi.yaml` (generated clients, scope + cross-tenant negative tests), port the G-07 Web Push sender (VAPID + RFC 8291) as the `web_push` gateway and set `capabilities.push.web_push` from it, and in the client subscribe after permission in context, handle the service-worker push by a change-feed delta reconcile (dedupe by event ID) and show the preview only when the payload has one; pass the production `NotificationPreviewSource` to Settings (ADR-0020 slice); APNs/FCM gateways stay ⏸M07/M08. Kaynak: P10.08. Kritik yol. Bilinen sorun P10-R1-1: `TODO.md:482` no REST/Web Push/client wake-up, so a shipped client cannot complete the E07 push flow. Open after 1 fix round (major). P16.05 (2026-12-13) built the sender part: `service::webpush::WebPushGateway` (RFC 8291/8292 through the SSRF guard), `TOWHOM_VAPID_PRIVATE_KEY_FILE`/`TOWHOM_VAPID_SUBJECT` and `capabilities.push.web_push` + `vapid_public_key`; still open here: the REST façade, building the gateway in the worker's `PushGateways`, the client subscription and wake-up.

## P10.12

- [x] **P10.12 — Worker runs classification and `box.rescore` jobs.** P10.04 built the service pass (`Service::rescore_smart_box`, bounded, partial coverage) and enqueues low-priority `box.rescore` jobs, but no worker claims them and no production `BoxScorer` exists (transient body fetch → state → model pool background lane → calibration), so coverage stays partial. Wire it with the classification worker: bounded passes re-queued at low priority until coverage is complete, new mail first; after each committed new-mail classification call `Service::dispatch_push` (P10.08); test the worker drains a box to full coverage. Kaynak: P10.04 review. Kritik yol. Bilinen sorun P10-R1-2: `backend/crates/service/src/smart_boxes.rs:417` no worker claims `box.rescore`, so production previews stay unscored/partial. Open after 1 fix round (major).

## P12.10

- [x] **P12.10 — Schedule send in the composer, reminders in the app shell, reminder push.** P12.04 built `/v1/reminders`, working hours, `GET /v1/sends/scheduled`, the due pass and the client panel (`features/reminders`, `reminders` prop of the workspace), but the composer has no send-time choice, the app shell does not mount the `reminders` prop, and the account worker calls `reminders::fire_due` with no push gateway. Add a send-time picker to the composer (P12.01) that calls `sendDraft` with `send_at` (default suggestions from working hours) and shows `waiting_for_sync`; mount `createRemindersSource` with `pushAvailable` from capabilities; tests for each (the worker's due pass already pushes through the production `PushGateways` since P10.13). Kaynak: P12.04. Bağımlılık: P12.01, P10.13.
- Done (2026-12-17): composer Send later (`src/composer/schedule.ts`: start of working hours when outside them, tomorrow, next week, custom future time), local draft `sendAt` (no Undo Send hold), dispatcher `send_at` and `waiting_for_sync` kept queued and replayed, Scheduled tab lists device-held sends as waiting for sync; `MailArea` mounts `createRemindersSource` with `pushAvailable` (`sync/push.ts`); reminder push already wired in the worker since P10.13 (`worker/tests/wiring.rs` `due_reminders_are_pushed_through_the_process_gateways`); tests `composer-schedule`, `app-signed-in-mail`.

## P12.13

- [ ] **P12.13 — Mount Settings in the app shell (ADR-0020).** The signed-in shell opens Settings (`features/settings/Settings.tsx`) with the production sources: `checkServer` / `onSwitchServer` from the session, `createAccountDisconnector`, `createAiSource`, `createPlanSource`, `createDeveloperSource` (+ e2e: issue/revoke a token), the local store opened via `openSessionStore(…, { publicComputer })` (ADR-0022; test: public computer → `persistent: false`), `onChanged`; the notification source once P10.13 supplies it; a component test that the signed-in app reaches every delivered section; Settings added to the axe audit of `tests/accessibility.test.tsx` (P12.08). Kaynak: P12.05, ADR-0020, P12.07, ADR-0022. Bağımlılık: P12.06.

## P12.11

- [ ] **P12.11 — Settings: BYOK keys and account export/delete.** P12.05 built Settings over the existing endpoints; BYOK has only the service layer (`Service::put_byok_key` / `list_byok_keys` / `revoke_byok_key`, P13.04) and account export / deletion have no endpoint. Add the BYOK REST façade and the export / deletion endpoints to `contracts/openapi.yaml` (generated clients, scope + cross-tenant negative tests, step-up for deletion) and their Settings sections (key added with consent, never shown again; export download; deletion confirmed, with the retention rule of ADR-0015). Agent access in Settings follows P14.06. Kaynak: P12.05. Kritik yol.

## P16.13

- [ ] ⛓P12.11 **P16.13 — In-app account deletion in the store builds.** P16.09 remainder (store checklist S-04, [mobile store builds](../self-hosting/distribution.md#mobile-store-builds)): the Settings deletion entry over the P12.11 endpoint reachable on iOS/Android, a public web deletion link for the Play listing, the data safety deletion answer in `apps/shell-capacitor/src/privacy.cjs` set to yes; tests. Kritik yol. Kaynak: P16.09. Bağımlılık: P12.11.

## P12.01

- [x] **P12.01 — Composer (UX-04).** ADR-0004 editor: To/CC/BCC, reply/all/forward, rich + plain, signature + alias, attachments, provider draft autosave, offline pending send.
- Done (chain towhom-202612112319, stopped by the owner 2026-12-14): reply / reply-all / forward context (`src/features/mail/replyContext.ts`, `src/composer/reply.ts`), provider draft autosave (`src/composer/autosave.ts`), UX-04 composer wiring in `MailWorkspace`; tests `composer-reply`, `composer-autosave`, `composer-ux04`, `composer-safety`.
- Done (2026-12-17): Bcc end to end — `DraftContent.bcc` (additive OpenAPI), `service::drafts` checks it with To/Cc (distinct, 100 in all) and writes the provider draft's `Bcc` (envelope-only at submission), approval hashes bind it (unchanged without Bcc), an agent approval request with Bcc is `400`, the approval preview lists it; client "Add Bcc" field, local draft `bcc`, autosave and dispatch send it, the send review counts it; tests `composer-bcc`, `drafts-dispatch`, `approval-queue`, `server-api/tests/drafts.rs`, `server-api/tests/approvals.rs`, unit tests in `service::drafts` / `service::approvals`.
- Split out (the box closes on the delivered plain composer): threading headers → P12.18, attachments → P12.19, rich text (ADR-0004 editor) → P12.20, From aliases → P12.21.
- From aliases (P12.21), owner decision KR39 (2026-12-13): JMAP identities (`Identity/get`) offered automatically, plus user-declared aliases for IMAP/SMTP accounts; each alias is verified once (test submission / provider acceptance) before it can be used. Needs an ADR (alias store, verification flow) + OpenAPI + Settings (P12.05) entry.

## P14.01

- [ ] **P14.01 — REST surface.** Remaining §13.2 groups (tenancy, grants, policies, mail, events, audit) in OpenAPI + clients; contract tests. Kritik yol.
- Membership adding, owner decision KR40 (2026-12-13): invite by product user ID (the person copies it from `GET /v1/me`); the membership starts `invited`, the invitee accepts with `POST /v1/memberships/{id}/accept`; admins change role or remove; every step audited. Needs an ADR + OpenAPI + tenancy migration.
