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

- [x] **P12.13 — Mount Settings in the app shell (ADR-0020).** The signed-in shell opens Settings (`features/settings/Settings.tsx`) with the production sources: `checkServer` / `onSwitchServer` from the session, `createAccountDisconnector`, `createAiSource`, `createPlanSource`, `createDeveloperSource` (+ e2e: issue/revoke a token), `createByokSource`, `createAccountDataSource` with `onAccountDeleted` signing out (P12.11), the local store opened via `openSessionStore(…, { publicComputer })` (ADR-0022; test: public computer → `persistent: false`), `onChanged`; the notification source once P10.13 supplies it; a component test that the signed-in app reaches every delivered section; Settings added to the axe audit of `tests/accessibility.test.tsx` (P12.08). Kaynak: P12.05, ADR-0020, P12.07, ADR-0022. Bağımlılık: P12.06.
- Done (2026-12-17): `SignedInMail` Settings entry (`session.nav.settings`, EN+TR); `src/app/mailArea.tsx` builds every source in the store's organization (incl. `createNotificationPreviewSource` and `createPushRegistrar`, P10.13); `App.tsx` passes the server check/switch, `onChanged`, `onAccountDeleted` = sign-out with store wipe; the store opens via `openSessionStore` in the runtimes (P8.33). Tests `apps/client/tests/app-settings.test.tsx` (sections, token issue/revoke through the app, deletion sign-out, server switch, public computer `persistent: false`), Settings in `tests/accessibility.test.tsx` (EN/TR). The token journey is a jsdom app test, not a Playwright spec.

## P12.11

- [x] **P12.11 — Settings: BYOK keys and account export/delete.** P12.05 built Settings over the existing endpoints; BYOK has only the service layer (`Service::put_byok_key` / `list_byok_keys` / `revoke_byok_key`, P13.04) and account export / deletion have no endpoint. Add the BYOK REST façade and the export / deletion endpoints to `contracts/openapi.yaml` (generated clients, scope + cross-tenant negative tests, step-up for deletion) and their Settings sections (key added with consent, never shown again; export download; deletion confirmed, with the retention rule of ADR-0015). Agent access in Settings follows P14.06. Kaynak: P12.05. Kritik yol.
- Done (2026-12-17): `listByokKeys` / `putByokKey` / `revokeByokKey` / `exportAccountData` / `requestAccountDeletion` in the contract (clients regenerated), `service::privacy` (export; step-up deletion request in `deletion_jobs`, every session revoked, `complete_by` + 30 days), BYOK authorizes before the not-configured 503; Settings `AccountData.tsx` (keys inside AI, "Your data" section); tests `server-api/tests/privacy.rs`, `tests/http.rs` sweep, `apps/client/tests/settings-account-data.test.tsx`. The erase runner is P17.03; mounting the sources is P12.13.

## P16.13

- [x] ⛓P12.11 **P16.13 — In-app account deletion in the store builds.** P16.09 remainder (store checklist S-04, [mobile store builds](../self-hosting/distribution.md#mobile-store-builds)): the Settings deletion entry over the P12.11 endpoint reachable on iOS/Android, a public web deletion link for the Play listing, the data safety deletion answer in `apps/shell-capacitor/src/privacy.cjs` set to yes; tests. Kritik yol. Kaynak: P16.09. Bağımlılık: P12.11.
- Done (2026-12-17): the official iOS/Android apps (Capacitor adapter) reach Settings → Your data → Delete my account (`DELETE /v1/me`, sign-out + store wipe); the web client answers the public link `ACCOUNT_DELETION_PATH` = `/delete-account` without a session (`AccountDeletionInfo.tsx` above the sign-in: what is deleted, ADR-0015 retention, steps; EN + TR); `privacy.cjs` `dataSafety().deletionRequest` = yes, `accountDeletion`, `accountDeletionUrl(origin)` for the Play listing (official origin waits for M03, entered at M19); tests `apps/client/tests/store-account-deletion.test.tsx`, `apps/shell-capacitor/tests/privacy.test.cjs`.

## P12.01

- [x] **P12.01 — Composer (UX-04).** ADR-0004 editor: To/CC/BCC, reply/all/forward, rich + plain, signature + alias, attachments, provider draft autosave, offline pending send.
- Done (chain towhom-202612112319, stopped by the owner 2026-12-14): reply / reply-all / forward context (`src/features/mail/replyContext.ts`, `src/composer/reply.ts`), provider draft autosave (`src/composer/autosave.ts`), UX-04 composer wiring in `MailWorkspace`; tests `composer-reply`, `composer-autosave`, `composer-ux04`, `composer-safety`.
- Done (2026-12-17): Bcc end to end — `DraftContent.bcc` (additive OpenAPI), `service::drafts` checks it with To/Cc (distinct, 100 in all) and writes the provider draft's `Bcc` (envelope-only at submission), approval hashes bind it (unchanged without Bcc), an agent approval request with Bcc is `400`, the approval preview lists it; client "Add Bcc" field, local draft `bcc`, autosave and dispatch send it, the send review counts it; tests `composer-bcc`, `drafts-dispatch`, `approval-queue`, `server-api/tests/drafts.rs`, `server-api/tests/approvals.rs`, unit tests in `service::drafts` / `service::approvals`.
- Split out (the box closes on the delivered plain composer): threading headers → P12.18 (done 2026-12-17: `original_message_id` on draft create/update, `service::drafts::Threading`, client `originalMessageId`; JMAP Bcc contract `stalwart_jmap_bcc_reaches_only_the_envelope`), attachments → P12.19 (done 2026-12-17: `addDraftAttachment` upload, `attachments` on draft create/update, `service::draft_parts`, client `composer/attachments.ts`), rich text (ADR-0004 editor) → P12.20 (done 2026-12-17: Lexical 0.53.0 behind the paste policy, `body_html` + `inline_parts` → `multipart/alternative`, client `composer/{lexicalEditor,richText,content}.ts`), From aliases → P12.21.
- From aliases (P12.21), owner decision KR39 (2026-12-13): JMAP identities (`Identity/get`) offered automatically, plus user-declared aliases for IMAP/SMTP accounts; each alias is verified once (test submission / provider acceptance) before it can be used. Needs an ADR (alias store, verification flow) + OpenAPI + Settings (P12.05) entry.
- P12.21 done 2026-12-17 ([ADR-0027](../adr/0027-from-aliases-store-and-verification.md)): `listSenderAddresses` / `addSenderAlias` / `removeSenderAlias` / `verifySenderAlias`, `DraftContent.from`, table `sender_aliases`, `service::aliases`, adapter `sender_identities` (JMAP `Identity/get`) and `submit_sender_check` (SMTP test submission); client Settings → Sender addresses (`features/settings/SenderAliases.tsx`) and the composer From picker.

## P14.01

- [x] **P14.01 — REST surface.** Remaining §13.2 groups (tenancy, grants, policies, mail, events, audit) in OpenAPI + clients; contract tests. Kritik yol.
- Membership adding, owner decision KR40 (2026-12-13): invite by product user ID (the person copies it from `GET /v1/me`); the membership starts `invited`, the invitee accepts with `POST /v1/memberships/{id}/accept`; admins change role or remove; every step audited. Needs an ADR + OpenAPI + tenancy migration.
- Done (2026-12-17): ADR-0026; migration `20261217000001_membership_invitations` (`invited_by_membership_id`, `towhom_user_invitations()`); `tenancy::authz::authorize_invitee`; `service::memberships`; operations `listMemberships`, `inviteMember`, `changeMembershipRole`, `removeMembership`, `acceptMembership`, `listMyInvitations`, `listAuditEvents` (clients regenerated); tests `server-api/tests/memberships.rs`, the `tests/http.rs` sweep, the migration seed.
- Split out (the box closes on memberships + audit): organizations (create), teams, mailbox grants, policies, mail (messages, threads, folders) and events → P14.18.

## P14.18

- [x] **P14.18 — REST surface: organizations, teams, mailbox grants, policies, mail, events.** Remaining §13.2 groups of P14.01 in OpenAPI + clients; scope + cross-tenant tests each. Kaynak: P14.01. Kritik yol.
- Done (2026-12-17): `listFolders` (`GET /v1/accounts/{id}/folders`), `listMessages` (`GET /v1/messages`), `getThread` (`GET /v1/threads/{id}`), `listEvents` (`GET /v1/events`); `service::mail_read`; clients regenerated; tests `server-api/tests/mail_read.rs` and the `tests/http.rs` sweep. Metadata only (I-06); see [REST: mail and events](../api/rest.md#mail-and-events).
- Split out: organizations (create), teams, mailbox grants and policies → P14.25.

## P14.25

- `GET/POST /v1/organizations` (company organization, creator becomes owner), `GET/POST /v1/teams` (+ team members), `GET/POST/DELETE /v1/mailbox-grants` (member or team grantee, scopes read/draft/send_as/send_on_behalf/manage, needs a `manage` grant or owner/admin), `GET/PUT /v1/policies` (organization/team/user policy documents of the `policies` kinds); first-party only (`org:*`, `policy:manage` never grantable), every change audited; check `towhom_app` privileges and RLS for creating an organization row (tenancy rule: migration + fresh/upgrade tests if needed). Source: blueprint §13.2, ADR-0010, [data model](../architecture/data-model.md#tenancy-model).
- Done (2026-12-19): `service::organizations`, 11 operations in `contracts/openapi.yaml` + both clients, [REST](../api/rest.md#organizations-teams-grants-policies); no migration needed (a new organization is written in a transaction scoped to its own ID). Tests `backend/crates/server-api/tests/organizations.rs` + the `tests/http.rs` sweep.

## P16.21

- [x] **P16.21 — Official desktop and mobile builds reach a custom server address.** `apps/client/src/sync/csp.ts`: a shipped build's `connect-src` lists only its build-time backend (`TOWHOM_BACKEND_ORIGIN`), so the official Electron/Capacitor app's page CSP blocks every call to a self-hosted address the user enters (the P16.04 e2e builds its desktop app with the server's origin); decide how the shell admits the chosen origin (e.g. the shell serving the CSP per profile) without opening `connect-src` to any host (I-03), with a test. Kaynak: P16.04 (2026-12-18).
- Done (2026-12-19): desktop was already covered by P16 review r1/r2 (`serverOrigin.cjs`). Mobile: the `TOWHOM_SURFACE=mobile` build has no static CSP meta; its first `<head>` element `/csp-boot.js` (`cspBootScript`, `apps/client/src/sync/csp.ts`) writes the build policy plus the remembered (localStorage) and checked (sessionStorage) server origin; Capacitor adapter `admitBackend`/`rememberBackend`; `native.cjs` builds the mobile surface and refuses another build (`checkClientBuild`). Tests: `apps/client/tests/mobile-csp.test.ts`, `apps/shell-capacitor/tests/policy.test.cjs`; script-inserted meta enforced in Chromium (manual probe).


## P16.22

- [x] **P16.22 — Production source of message envelopes.** No production path fills sender, subject, snippet and attachment metadata of synced messages: snapshot/changes carry none (I-06) and only e2e harnesses call `putEnvelope` (`apps/client/src/store/host.ts:12`), so the shipped app lists every message as "(unknown sender)" / "(no subject)" and search/explorer have nothing to index (seen in the P16.04 e2e); choose the source (transient provider header fetch through the backend vs. the field-encrypted `subject_enc` / participants) in an ADR and wire it, with tests. Kaynak: P16.04 (2026-12-18). Kritik yol.
- Done (2026-12-19): [ADR-0028](../adr/0028-message-envelopes-transient-fetch.md) — transient provider fetch, nothing stored. `POST /v1/accounts/{id}/envelopes` (`getMessageEnvelopes`, `service::envelopes`: 1–50 IDs, whole message ≤ 4 MiB else header block, snippet of the author's own text ≤ 200 chars, attachment descriptors, `missing` for invisible IDs, agents `mail:body`); client `src/sync/envelopes.ts` fills missing envelopes newest first after every successful runtime run (`LocalStore.listMissingEnvelopes`, `putEnvelope`). Tests: `backend/crates/server-api/tests/envelopes.rs`, `apps/client/tests/envelopes.test.ts`; `apps/client/e2e/selfhost.spec.ts` now asserts real subjects.

## P16.04

- [x] ⛓P16.01,P16.16,P16.17 **P16.04 — Fresh self-host e2e.** Clean compose up → official web client + Electron sign in, connect Stalwart, read, send; in `verify:smoke`. On top of P16.16/P16.17: compose overlay (test identity provider, Stalwart with a test-CA certificate, provisioning, a seeded message), web + Electron spec (towhom:// deep link, `app://towhom` CORS origin), `infra/smoke/run.sh` step. Since P16.10 the first sign-in of the fresh stack must present the `TOWHOM_BOOTSTRAP_CODE` that `migrate` prints (Setup code field / `bootstrap_code`).
- Done (2026-12-18): `infra/compose/e2e/` (overlay, test identity provider, Stalwart provisioning, `run.sh`), `apps/client/e2e/selfhost.spec.ts`, step 6 of `infra/smoke/run.sh`; `app://towhom` accepted in `TOWHOM_CORS_ORIGINS`; client draft IDs are UUIDv7. Found and split out: P16.21, P16.22.

## P12.25

- [x] **P12.25 — Keep the provider revision after a failed attachment upload.** `apps/client/src/composer/autosave.ts:117`: `updateDraft` advances the server to revision 2, then `addDraftAttachment` fails (503/network) and the catch returns revision 1, so the next autosave sends base_revision 1, gets 409 and `Composer.tsx:825` stops provider autosave with a false conflict notice; return the advanced revision, with a test. Kaynak: P12 faz review.

## P12.26

- [x] **P12.26 — Show and allow removing kept original attachments on a reopened forward draft.** `apps/client/src/features/mail/Composer.tsx:189`: a reopened draft (draft set, reply undefined) has no `originalFiles`, so `AttachmentControls` hides entries with `x.original` while they stay in `attachments` and are sent; list them with a remove control, with a test. Kaynak: P12 faz review.

## P12.27

- [x] **P12.27 — Align the draft body cap with the inline-image limits.** `backend/crates/server-api/src/http.rs:118`: `MAX_DRAFT_BODY` is 4 MiB while `service::drafts` and `store/drafts.ts` allow about 12.8-17.5 MiB of base64 inline parts, so 16 inline PNGs (~250 KiB each) get 400 and the pending send fails permanently; raise the cap for draft routes or lower the inline limits, with a test. Kaynak: P12 faz review.

## P12.28

- [x] **P12.28 — Make the draft body cap tolerate JSON escaping of in-limit content.** `backend/crates/server-api/src/http.rs:122`: 50 inline images at 256 KiB plus 800 KiB of U+0001 in `body_text` fit the service's 1 MiB limit but expand to six bytes each in JSON and exceed the cap (400 malformed JSON); size the cap for worst-case escaping, with a test. Kaynak: P12 faz review.

## P12.29

- [x] **P12.29 — Update the REST transport summary's draft body cap.** `docs/api/rest.md:353` still gives the old 4 MiB draft cap while the Drafts and send section admits about 20.7 MiB; align it. Kaynak: P12 faz review.

## P12.30

- [x] **P12.30 — Stop a conflict during the first attachment upload from overwriting a newer draft.** `apps/client/src/composer/autosave.ts:117`: the catch also treats a 409 from the first `addDraftAttachment` (another editor saved revision 2) like a `createDraft` conflict and writes the stale body over it; surface the conflict instead, with a test. Kaynak: P12 faz review.

## P12.31

- [x] **P12.31 — Keep provider autosave on after a lost attachment upload response.** `apps/client/src/composer/autosave.ts:127`: the upload commits revision 3 but the response is lost, the catch returns revision 2, and the next edit gets a 409 that disables provider autosave with no other editor involved; re-read the draft revision before declaring a conflict, with a test. Kaynak: P12 faz review.

## P12.32

- [x] **P12.32 — Keep a lost attachment upload unresolved when the recovery read also fails.** `apps/client/src/composer/autosave.ts:109`: the upload commits revision 3, the connection is still down for the recovery GET, autosave returns revision 2, and after reconnecting the next PATCH gets a 409 that disables provider autosave with no other editor involved; retry the read before the next save instead of forgetting the upload, with a test. Kaynak: P12 faz review.

## P12.33

- [x] **P12.33 — Include JSON escaping of inline image data in the draft body cap.** `backend/crates/server-api/src/http.rs:128`: 50 inline parts of 256 KiB decoded data whose base64 is half `/` become `\/` under an escaping encoder and exceed the 23.2 MiB cap (400 malformed JSON before validation); size the cap for that worst case, with a test. Kaynak: P12 faz review.

## P12.34

- [x] **P12.34 — Continue autosave from the revision a lost upload committed.** `apps/client/src/composer/autosave.ts:111`: the upload commits revision 3, the response is lost, the recovery read sees revision 3 but autosave keeps revision 2, so the next edit gets a 409 and provider autosave stops for the session; adopt the read revision when it is the upload's own, with a test. Kaynak: P12 faz review.
