# ADR-0022: "Public computer" store open delivered as a seam; the app shell mounts it in P12.13

- **Status:** Accepted
- **Date:** 2026-12-13
- **Sources:** threat model "device theft / shared browser"; ADR-0002 (public computer = no persistent cache);
  `TODO.md` P12.07, P12.13
- **Invariants:** I-06 (no body on the backend; the client cache is ADR-0002's), I-11

## Context

- `TODO.md` P12.07 asked for a session/device list with revoke, an optional app lock and a "public computer"
  mode with no persistent cache.
- The store layer already opens a profile in memory with memory keys when asked (`persistent: false`, P6.01,
  `apps/client/tests/local-store-host.test.ts`). When P12.07 ran, the signed-in app did not open the local store
  at all: the store Worker is started and opened by no production code yet (Settings and the mail views get it
  when P12.13 mounts them).
- P12.07 shipped the sign-in choice, the one-off device ID and the no-app-lock rule, plus a helper
  (`localStoreOptions`) that nothing called. The hand-off to P12.13 was written only in the P12.07 text and its
  run log row; P12.13 did not carry it and no decision recorded it.

## Decision

- **[DESIGN] One store-open path.** A signed-in session opens its store only through
  `openSessionStore(client, profile, { publicComputer })` in `apps/client/src/store/client.ts`; a
  "public computer" session gets the in-memory database and memory keys (`sessionStoreOptions`), a normal one the
  persistent store. `localStoreOptions` in `features/security` delegates to it.
- **P12.07 delivers:** device list + revoke, app lock, public computer sign-in (one-off device ID, no app lock,
  choice in session storage only) and the store-open seam with its end-to-end test through the real store host.
- **Remaining (P12.13):** the app shell starts the store Worker and opens the session's store with
  `openSessionStore(…, { publicComputer })` from the signed-in session, with a component test that a public
  computer sign-in opens the store with `persistent: false`.
- **Acceptance.** "Public computer with no persistent cache" is met at the store layer by P12.07 and in the
  shipped app with P12.13.

## Alternatives

- **Mount the store in the app shell inside P12.07** — rejected: it is P12.13's scope (Settings and mail sources
  depend on the same mount) and would duplicate that task.
- **Keep P12.07 open until P12.13** — rejected: the rest of P12.07 is complete and tested; the seam and a
  guard make the remaining step explicit.

## Consequences

- Until P12.13 the app keeps no local cache at all, so no session (public or not) persists mail on the device.
- Done (2026-12-17): the app shell's mail runtimes (P8.33) open the session's store with
  `openSessionStore(…, { publicComputer })`, and Settings and the mail views use that store (P12.13);
  `apps/client/tests/app-settings.test.tsx` signs in as a public computer and sees the store opened with
  `persistent: false` (a normal sign-in: `persistent: true`).

## Enforcement

- `apps/client/tests/local-store-host.test.ts` ("a session opens its store through openSessionStore"): a public
  computer session opens in memory and leaves no file, keys or data; a normal one opens the persistent store; no
  production code outside `src/store` opens the store except through `openSessionStore`.
- `TODO.md` P12.13 carries the remainder; the P12.07 text names it.
