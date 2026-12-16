# ADR-0020: Settings (UX-12) delivered in slices behind their backends

- **Status:** Accepted
- **Date:** 2026-12-13
- **Sources:** blueprint §3.3 (UX-12), §19.2 (P4 exit gate); `TODO.md` P12.05, P12.11, P12.13, P10.13, P14.06
- **Invariants:** I-03, I-11, I-14

## Context

- UX-12 lists one Settings screen with server address, accounts, offline cache scope, notifications, working
  hours, signatures, AI/BYOK, agent access, privacy, plan and export/delete ([UX](../product/ux.md)).
- `TODO.md` P12.05 asked for every UX-12 section in one task. When P12.05 ran, several sections had no backend
  the client may call (I-03, I-11: the client reaches data only through ToWhom's REST façade):
  - notification preview consent: `Service::set_push_previews` exists (P10.08) but has no REST endpoint (P10.13);
  - BYOK key management: only the service layer (`put_byok_key` / `list_byok_keys` / `revoke_byok_key`, P13.04);
  - account export and account deletion: no endpoint at all;
  - agent access (tokens, scopes, MCP, webhooks): the developer settings of UX-15, phase P14 (P14.06).
- The app shell mounts no mail workspace and no Settings screen yet (P12.06 note); Settings is a component
  with its sources passed in.
- P12.05 was checked as done with these gaps moved to new TODO items but without a decision record, so the
  checkbox claimed more than was delivered.

## Decision

- **[DESIGN] UX-12 is delivered in slices, each when its backend exists.** Settings
  (`apps/client/src/features/settings/Settings.tsx`) is one screen; a section joins it in the task that ships
  its REST façade. No section is faked with local-only state or a control that calls nothing.
- **Slice 1 = P12.05 (done):** server address and checked switch, mailboxes with confirmed Disconnect, offline
  cache scope, notification preview opt-in UI behind a `NotificationPreviewSource`, AI consent and the
  managed / BYOK model choice, privacy, plan. Working hours shipped with P12.04 (reminders panel); signatures
  ship with P12.01 (composer).
- **Remaining slices (open TODO items):**
  - **P10.13** — the preview consent endpoint and the production `NotificationPreviewSource` passed to
    Settings;
  - **P12.11** (done 2026-12-17) — BYOK key REST façade + Settings section; account export and deletion endpoints +
    sections;
  - **P14.06** — agent access (developer settings, UX-15) and its link from Settings;
  - **P12.13** (done 2026-12-17) — mount Settings in the signed-in app shell with the production sources.
- **Fallback until a slice lands:** the section's source prop is absent, and Settings either omits the section
  or says in EN + TR that this server does not offer it yet (notifications, AI, Disconnect). Nothing is
  hidden behind a fake toggle.
- **Acceptance.** P12.05 covers slice 1 only. The P12 acceptance line "UX-12 met" holds only when P10.13,
  P12.11, P12.13 and P14.06 are done; the P12 phase review checks UX-12 against this list.

## Alternatives

- **Keep P12.05 open until every section exists** — rejected: it would block the P12 chain on P10.13 and
  P14.06 (other phases) while the delivered sections are complete and tested.
- **Add local-only placeholders (a toggle or button that stores nothing at the backend)** — rejected: it would
  show the user a setting that does nothing, and the notification and BYOK choices must be server-side.
- **Call the service layer from the client by another route** — rejected by I-03 and I-11.

## Consequences

- Until P12.13 (done 2026-12-17), Settings was reachable only in tests and component previews; now the signed-in
  app's "Mail sections" switch opens it (`apps/client/tests/app-settings.test.tsx`).
- Until P10.13, the notification section says previews are not offered; until P12.11 there is no BYOK key
  entry, export or deletion in the client; until P14.06 no agent access section.
- Each remaining task adds its section and its component tests to `apps/client/tests/settings.test.tsx`.

## Enforcement

- `apps/client/tests/settings.test.tsx`: every delivered section under its own heading in EN and TR; absent
  sources show the "not offered" state and no control (notifications, AI, Disconnect).
- `TODO.md` P10.13, P12.11, P12.13, P14.06 carry the remaining slices; the P12 acceptance line names them.
