# ADR-0021: Onboarding "Other (IMAP/JMAP)" autodiscovery and real journeys delivered after P12.06

- **Status:** Accepted
- **Date:** 2026-12-13
- **Amended by:** [ADR-0030](0030-start-view-without-decision-model.md) (2026-12-24): onboarding shows the Important and AI steps only when the server reports the feature
- **Sources:** blueprint §3.2 (onboarding), §19.2 (P4 exit gate); `TODO.md` P12.06, P12.09, P12.12
- **Invariants:** I-03, I-04, I-10, I-11

## Context

- `TODO.md` P12.06 asked for onboarding steps 1–6 with guided Gmail app password, Microsoft sign-in, "Other
  IMAP/JMAP with autodiscovery", the plain-language credential note, and e2e.
- When P12.06 ran there was no REST endpoint the client may call (I-03, I-11) that runs
  `provider_presets::discover` or accepts manual host / port / security in the connect contract. Discovery on
  the client is ruled out: the client never talks to a mail provider or its DNS (I-03).
- The journeys were verified as component journeys in vitest against a fake API
  (`apps/client/tests/onboarding.test.ts`, `onboarding-ui.test.tsx`), not in a browser or on devices against a
  real backend. The six-surface journeys are P12.09 (E01) and MV-03.
- P12.06 was checked as done with these gaps only in the run log and a new TODO item; the run log row and the
  commit named the follow-up as P12.10 (schedule send) instead of P12.12.

## Decision

- **[DESIGN] P12.06 delivers:** steps 1–6, the preset picker, guided Gmail / Workspace app password (G-08),
  iCloud / Yahoo / Fastmail app passwords, Microsoft sign-in in the system browser, the credential note before
  every password field, first inbox, intro and optional AI consent; journeys as component tests against a fake
  API.
- **Remaining (open TODO items):**
  - **P12.12** — "Other": backend autodiscovery endpoint and manual settings in the connect contract; the client
    step shows the result instead of the fallback;
  - **P12.09** — the onboarding journeys in the browser engines + Electron (`verify:smoke`) and Android;
    real devices in MV-03.
- **Fallback until P12.12:** "Other" maps a provider's own domain to its preset, offers Google Workspace /
  Microsoft 365 for a custom domain, and says in EN + TR that other servers cannot be connected yet. No
  host / port form that the backend cannot store is shown.
- **Acceptance.** P12.06 covers the delivered part only; "Other with autodiscovery" is met with P12.12 and the
  onboarding e2e with P12.09.

## Alternatives

- **Keep P12.06 open until P12.12 and P12.09 are done** — rejected: it would block P12.13 and the P12 chain on
  a backend contract change and on the phase-end journey run while the delivered flow is complete and tested.
- **Discover on the client (DNS SRV / MX, JMAP probe from the device)** — rejected by I-03.
- **Show a manual-settings form that stores nothing at the backend** — rejected: a placeholder control.

## Consequences

- Until P12.12 a user with a custom IMAP/JMAP server cannot connect it from onboarding.
- Until P12.09 the onboarding journeys have no browser, Electron or device evidence.

## Enforcement

- `apps/client/tests/onboarding-ui.test.tsx` ("onboarding journey — Other (IMAP/JMAP)"): known domain → preset;
  since P12.12 (2026-12-17) the fallback note is gone: the backend's `POST /v1/accounts/discovery` proposes a preset
  or servers, the settings form (confirmation for outside or guessed hosts) connects with `servers`, and a failed
  discovery leaves the manual form; backend proof `backend/crates/server-api/tests/account_discovery.rs`.
- `TODO.md` P12.12 and P12.09 carry the remainder; the P12.06 text names them.
