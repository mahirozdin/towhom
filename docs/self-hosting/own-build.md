# Building your own release

> Last updated: 2026-12-19 — P17.13, P17.12, P17.02
> Source: blueprint §15.4 · Owner of: how anyone builds ToWhom from a source tag and publishes a verifiable release with their own signing key

ToWhom is AGPL-3.0-only ([licensing](licensing.md)): you may build, run and redistribute it, including modified
versions, under that license (source offer included). This guide produces the same release directory the
project publishes ([release contents](distribution.md#release-contents)); only the signing key and the builder
identity are yours. Store binaries (iOS, Android) need your own store accounts and are out of scope here
([distribution](distribution.md)).

## Prerequisites

- Linux host with git, Docker (Compose v2), Python 3.11+ and OpenSSL 3.x.
- The pinned toolchains: `python3 infra/scripts/toolchain.py install`, then
  `eval "$(python3 infra/scripts/toolchain.py env)"` in every shell ([setup](../development/setup.md)). Node is not
  installed by the script: install the version in `.node-version` once.

## 1. Check out the source tag

```bash
git clone https://github.com/mahirozdin/towhom.git && cd towhom
git checkout vX.Y.Z            # or tag your own commit: git tag -a vX.Y.Z -m vX.Y.Z
pnpm install --frozen-lockfile
python3 infra/scripts/release.py pins   # minimum OS/browser pins still meet the dependency floors
```

A release is built from a tag on a clean tree; `assemble` refuses anything else. Use your own version suffix
for a modified build (`1.4.0-acme.1`) so it is never mistaken for an official release.

## 2. Build the artifacts

```bash
pnpm --filter client build                                      # apps/client/dist (the one client build)
mkdir -p ../artifacts
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@"$(git log -1 --format=%ct)" \
  -czf ../artifacts/towhom-web-X.Y.Z.tar.gz -C apps/client/dist .
docker compose -f infra/compose/compose.yaml build              # towhom-* images (backend, proxy, model check)
docker push <registry>/towhom-backend:X.Y.Z                     # note each pushed digest (sha256:…)
```

The desktop app is staged with `apps/shell-electron/packaging/stage.cjs` ([staging](distribution.md#staging));
installers and their platform signing are TODO P16.11. Put every file you publish in one flat directory
(`../artifacts`); names may use letters, digits and `._+-`.

## 3. Measure the performance budget

Regressions block a release: run the client benches and the backend load suites on the tag and keep the report
([release gate](../benchmarks/performance-budget.md#e19-coverage-and-release-gate)).

```bash
(cd apps/client && node_modules/.bin/playwright test -c playwright.perf.config.ts)   # ~17 min, four surfaces
(cd apps/client && node_modules/.bin/playwright test -c playwright.startup.config.ts)   # start-up + memory, four surfaces
cargo test --manifest-path backend/Cargo.toml -p api --test load_api -- --nocapture | tee ../load.log
cargo test --manifest-path backend/Cargo.toml -p worker --test load_classified -- --nocapture | tee -a ../load.log   # needs Docker (Stalwart)
npm run -s perf:release -- --client-results apps/client/test-results --load-log ../load.log --out ../perf-report.json
```

## 4. Sign the release metadata

```bash
python3 infra/scripts/release.py keygen --out-dir ~/towhom-release-key   # once; keep the .key.pem offline
python3 infra/scripts/release.py assemble --version X.Y.Z \
  --artifacts ../artifacts --out ../release-X.Y.Z \
  --key ~/towhom-release-key/release-signing.key.pem \
  --perf-report ../perf-report.json \
  --image <registry>/towhom-backend@sha256:<digest> \
  --builder-id https://example.org/your-build-host
```

`--previous-tag` overrides the previous `v*` tag (the changelog and migration notes cover the commits since it).
Publish the whole release directory and your public key (`release-signing.pub.pem`) on a separate channel.

## 5. Verify (anyone)

```bash
python3 infra/scripts/release.py verify --dir release-X.Y.Z --pubkey release-signing.pub.pem
cd release-X.Y.Z && sha256sum -c SHA256SUMS
```

`verify` fails on a changed file, an unlisted file, a checksum list that differs from the signed provenance or a
signature from another key. A deployment pins the images by the digests in `IMAGES`
([production compose](deployment.md#production-compose)).

## Release build type v1

`buildType` of the provenance. External parameters: `version`, `tag`, `previousTag`. Resolved dependencies:
the source tag's commit and the SHA-256 of `rust-toolchain.toml`, `.node-version`, `package.json`,
`pnpm-lock.yaml` and `backend/Cargo.lock` at the tag. Subjects: every file in `SHA256SUMS` plus every image in
`IMAGES`. `runDetails.builder.id` is the `--builder-id` (default `urn:towhom:builder:local`).
