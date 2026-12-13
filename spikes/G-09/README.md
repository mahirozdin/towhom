# G-09 spike: local signing scripts and store-review preflight

> Last updated: 2026-12-09 — P3.03
> Source: [G-09 store review and signing dry run](../../docs/benchmarks/g09-store-signing.md), [ADR-0018](../../docs/adr/0018-ci-self-hosted-manual-local-merge-gate.md), [distribution](../../docs/self-hosting/distribution.md) · Owner of: the G-09 signing plans, preflight and their tests

Packages the G-01 client build for macOS, Windows, Linux, iOS and Android, unsigned by default. Local or Mac mini
only: any CI marker refuses it (I-18). Signed mode reads credentials from `TOWHOM_*` variables whose values are
never printed; key files must live outside the repository. P16.09 and P18.03 reuse these scripts.

## What is here

- [lib/plan.mjs](lib/plan.mjs): per-target plans (argv + environment, credentials as `$NAME` references), CI and
  credential guards, host rules.
- [lib/preflight.mjs](lib/preflight.mjs): store-review blockers in `capacitor.config.json` and the Electron main.
- [lib/checksums.mjs](lib/checksums.mjs): `SHA256SUMS` writer and verifier.
- [scripts/sign.mjs](scripts/sign.mjs): the CLI; [config/](config/electron-builder.json): electron-builder config and
  [macOS entitlements](config/entitlements.mac.plist) (JIT only).
- No dependencies (Node ≥ 22). Real packaging needs electron-builder, Xcode or the Android SDK on the host.

## Tests

| File | What it proves |
|---|---|
| [tests/plan.test.mjs](tests/plan.test.mjs) | Five targets × two modes, no signing step in unsigned mode, signing + verify steps in signed mode, CI refusal, credential path rules, host rules, secrets never in a plan |
| [tests/preflight.test.mjs](tests/preflight.test.mjs) | Capacitor and Electron blockers (release logging per platform); the G-01 spike's current debug configuration |
| [tests/checksums.test.mjs](tests/checksums.test.mjs) | SHA-256 vectors, sorted `SHA256SUMS`, tamper and missing-file detection |
| [tests/cli.test.mjs](tests/cli.test.mjs) | Dry runs, exit codes 2/3/4/5, no secret on stdout/stderr |

## Run

```bash
npm --prefix spikes/G-09 test                                   # = K1 target spikes/G-09
node spikes/G-09/scripts/sign.mjs all --dry-run                 # plans + preflight, executes nothing
node spikes/G-09/scripts/sign.mjs android                       # unsigned AAB + APK (Linux/Mac with Android SDK)
TOWHOM_ANDROID_KEYSTORE=/abs/outside/repo.jks … node spikes/G-09/scripts/sign.mjs android --mode signed
```

Output lands in `spikes/G-09/out/<target>-<mode>/` (git-ignored).
