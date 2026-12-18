# Security suite

> Last updated: 2026-12-18 — P17.05
> Source: blueprint §17.1 (security class), [security tests](../../docs/quality/testing.md#security-tests), [threat model](../../docs/security/threat-model.md) · Owner of: the security class registry, the SAST rules and the secret history scan

One place that answers "is every §17.1 security class proven, and by what?" (TODO P17.05).

| File | What it is |
|---|---|
| [registry.json](registry.json) | the 12 classes (SAST, dependency and secret scanning, tenant and agent scopes, SSRF/rebinding, webhook replay, signatures, credential vault, log leaks, backup leaks, penetration test), each `covered` with evidence, or `pending` / `manual` with its open TODO task or manual row; plus `sast_allow`, the reviewed SAST exceptions |
| [security.py](security.py) | `check` (registry + scans), `scan` (SAST + secret history), `run` (everything, then every class's evidence) |
| [test_security.py](test_security.py) | the suite's proofs: each SAST rule red on its unsafe form and quiet on the safe one, the history scan finding a secret removed from the tree (also one added while resolving a merge), every way a registry entry can lose its evidence, `run` failing when a named test does not run; the real repository passes `check` |

## Evidence

- **gate** — an npm script (`invariants:check`, `vulns:check`, …); `network: true` marks one that needs the network
  (`run --offline` reports it NOT RUN).
- **scan** — `sast` or `secrets-history`, run by this suite.
- **cargo** — `package` (backend directory), `target` (an integration test file, a declared `[[test]]`, or `lib` with
  its source `file`) and the `tests` that prove the class. `check` requires each function to exist; `run` executes
  exactly those (`--exact`) and fails when fewer pass than were named, so a renamed test cannot pass silently.

## SAST rules

Over product sources only (`backend/**/src/**`, `apps/*/src|packaging|scripts/**`, shell packages; tests, e2e and
comments are skipped):

| Rule | Finding |
|---|---|
| RS-TLS-OFF | certificate or hostname verification switched off |
| RS-RAW-SQL | SQL text built at run time (`AssertSqlSafe`) |
| RS-RAW-SOCKET | an outbound socket or resolver outside the egress guard |
| RS-SHELL | a command run through a shell |
| RS-WEAK-HASH | MD5/SHA-1 in product code |
| RS-PRINT | stdout/stderr printing in library code (bypasses the redacted log schema) |
| TS-EVAL | code built from a string |
| TS-HTML-SINK | an HTML sink outside the sandboxed reader |
| TS-ELECTRON-PREFS | an Electron web preference that weakens isolation |
| TS-POSTMESSAGE-ANY | `postMessage` to any origin |

A finding is fixed, or reviewed into `sast_allow` with a reason and a maximum count for that file: one more match
than reviewed fails, and an exception nothing matches any more is stale and fails too. K2 adds
`cargo clippy -D warnings` with `unsafe_code = forbid` and the client lint.

## Commands

```bash
npm run -s security:check       # registry + SAST + secret history (always on in K2; K1 when sources change)
npm run -s security:suite       # proofs, then every class's evidence (K1 for tests/security)
python3 tests/security/security.py run --offline   # without the network gates (reported NOT RUN)
python3 tests/security/security.py run --final     # GA (P17.10): fails while a class is pending or manual
```

Open: backup leak scan of decrypted backups (P17.03), penetration test (P17.08, M18).
