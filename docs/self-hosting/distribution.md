# Distribution

> Last updated: 2026-12-13 — P12.09
> Source: blueprint §15.4 · Owner of: how each ToWhom surface is packaged, signed, updated and released

## Distribution per surface

| Surface | Distribution |
|---|---|
| Web | Versioned static assets + service worker, staged rollout by feature flag |
| macOS | Signed and notarized (Apple Silicon + Intel decision after the Feasibility phase (blueprint P0)) |
| Windows | Signed installer |
| Linux | AppImage and deb (Flatpak evaluated) |
| iOS | App Store/TestFlight |
| Android | Play (AAB) and a signed APK where permitted |

- Electron auto-update with signed metadata and rollback.
- Store acceptance and signing/notarization pipelines are gate G-09 in the
  [implementation plan](../reference/implementation-plan.md); the local signing scripts and the store checklist
  are in [G-09 store review and signing dry run](../benchmarks/g09-store-signing.md). Mobile/Apple builds never run in CI in this
  project (invariant **I-18**, [ADR-0018](../adr/0018-ci-self-hosted-manual-local-merge-gate.md)).

<sub>Blueprint §15.4</sub>

## Release contents

Every release has:

- hashes;
- SBOM;
- source tag;
- changelog;
- migration notes.

<sub>Blueprint §15.4</sub>

## Feature contract across surfaces

- The same feature contract applies to all surfaces, with a published capability matrix where a surface
  differs (for example background behavior): [capability matrix](../product/capability-matrix.md).
- Minimum OS and browser versions are pinned after the Feasibility phase (blueprint P0).

Shell architecture is in the [client architecture](../architecture/client.md); self-hosted push differences
are in [deployment](deployment.md#push-for-official-mobile-binaries-on-self-hosted-backends).

<sub>Blueprint §15.4</sub>
