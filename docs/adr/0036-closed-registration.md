# ADR-0036: A server can be closed to new users

- **Status:** Accepted
- **Date:** 2026-12-28
- **Sources:** owner decision 2026-12-24 (a trial from the owner's own devices, with closed registration);
  [P23.04](../development/live-mvp/p23-live-acceptance.md#p2304--the-owners-trial-address); extends the bootstrap code of P16.10 (KR42)
- **Invariants:** I-09, I-12

## Context

- A fresh self-hosted server is claimed with the one-time bootstrap code. Afterwards every identity its identity provider signs
  in gets a user and a personal organization. The only control is the identity provider.
- A server for one person or a fixed group has no setting that says "nobody else". A provider that later admits more people, or
  is shared with other services, opens the server without anybody noticing.

## Decision

- **[DECISION] `TOWHOM_SIGNIN_NEW_USERS=open|closed`,** read by the API with the other sign-in variables. Empty or unset is `open`,
  the behaviour until now. Any other value stops the process with exit 2: nobody should believe that a server is closed when it is not.
- **[DECISION] `closed` refuses an identity without a user** with `error=access_denied`, the same answer as a login the provider
  refused. No user, organization, membership or code row is written.
- **[DECISION] The claim stays the one way in.** On an unclaimed server the first sign-in with the bootstrap code creates its user,
  as before. A database without a bootstrap row has nothing to claim, so `closed` refuses there too.

## Alternatives

- **Leave it to the identity provider** — rejected as the only control: it is a second system, and its mistake opens the server.
- **A list of permitted addresses** — rejected for now: identities are keyed by issuer and subject, an address can change or be
  unverified, and one person needs no list.
- **Closed by default** — rejected: on existing servers it would refuse the next colleague without a word.

## Consequences

- With `closed` there is no way to add a user except to open the server for that sign-in and close it again: change the variable and
  recreate the API container ([commands](../self-hosting/deployment.md#closing-the-server-to-new-users)). An invitation flow would
  need its own decision.
- A user whose account was deleted for good is unknown afterwards and is refused as well.
- Known users, their sessions and "Sign in again" do not change. No endpoint, error code or table changes.

## Enforcement

`closed_registration_admits_only_known_identities_and_the_first_claim` in `backend/crates/server-api/tests/sign_in.rs`; the values and
exit 2 in `backend/bin/api/tests/root.rs`; the setting in `infra/scripts/test_config_schema.py`; the trial's use of it in
`infra/scripts/test_trial.py`.
