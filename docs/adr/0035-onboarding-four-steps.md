# ADR-0035: Sign-in in one click, onboarding in four steps

- **Status:** Accepted
- **Date:** 2026-12-26
- **Sources:** owner decision 2026-12-24 (design direction B); [live run of 2026-12-24](../quality/live-gmail-2026-12-24.md) (L15);
  blueprint §3.2; amends [ADR-0009](0009-provider-presets-and-auth.md) (acceptance of the storage note) and
  [ADR-0013](0013-self-hosted-push-relay-custom-server.md) (place of the server address)
- **Invariants:** I-10, I-12, I-17

## Context

- Blueprint §3.2 describes six steps. In the live run three screens still followed after the mailbox password was accepted:
  the first inbox with two questions, an introduction and the AI page. Nothing on them is needed to read mail.
- The sign-in asked for a separate check of the server before the button to the browser appeared, also for the official cloud.
- Blueprint §3.2 puts the server address at the top right. There it is far from the button it decides about, and on a phone
  there is no such place.
- ADR-0009 asks for a storage note that must be accepted before the password field appears. That is one more screen whose only
  answer is "I understand".

## Decision

- **[DECISION] Four steps.** 1 server, 2 sign-in, 3 mailbox, 4 first sync. The inbox can be opened as soon as the password was
  accepted. How much mail stays offline is a setting; notifications are asked for when the first new mail arrives. The
  introduction and the AI page are links in step 4, only on a server that offers them. They are never required, and AI consent
  stays an explicit choice.
- **[DECISION] The note and the password field are one screen.** The note on what happens to the password stands directly above
  the field, so it is read first. There is no separate acceptance. What the note says, and where the password goes, do not change.
- **[DECISION] The server address is in the sign-in column,** as a summary with "Change". One click runs the capability
  handshake and then opens the browser, for the official cloud and for a server this device verified before. A server seen for the
  first time is shown first, with the field for its setup code. This includes the server a self-hosted web client comes from.

The blueprint is not edited (I-17).

## Alternatives

- **Keep the six steps and make each skippable** — rejected: skipping is work too, and the live run showed it.
- **Keep the acceptance step** — rejected: the note is read where the password is typed; a click on another screen proves nothing.
- **Go on without showing a server seen for the first time** — rejected: the first administrator of a fresh self-hosted
  server would never see the field for the setup code.

## Consequences

- A user who never opens Settings keeps the default offline window of the surface.
- The name a self-hosted web client's own server gives itself is kept on the device, like a custom address, so that the next
  sign-in takes one click. It is a display name, not a credential.
- The guided flow of G-08 has one screen less; its other branches do not change.

## Enforcement

`apps/client/tests/sign-in-screen.test.tsx`, `onboarding.test.ts` and `onboarding-ui.test.tsx`: one click, the server seen for the first time, the
note before the field on one screen, one click to the inbox, no plan or consent request without a choice.
E03 ([acceptance matrix](../quality/acceptance-matrix.md)) keeps the custom server rule.
