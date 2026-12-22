# SPDX-License-Identifier: AGPL-3.0-only
# towhom-backend image (P16.01, blueprint §15.2, docs/self-hosting/deployment.md): one image, three commands —
# `towhom-api` (also serves the web client bundle at /), `towhom-worker` and the one-shot `towhom-migrate`.
# Build from the repository root:
#   docker build -f infra/images/backend.Dockerfile -t towhom-backend:local .
# Every base image is pinned by tag and digest; Node, pnpm and Rust match the repository pins (.node-version,
# package.json "packageManager", rust-toolchain.toml — not copied: the image already is that toolchain and its
# extra components are development-only) and both lockfiles are frozen. The runtime stage holds only
# the three binaries and the bundle, runs as the unprivileged uid 65532 and needs no writable path.

FROM node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS web
WORKDIR /src
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/ apps/
COPY contracts/ contracts/
# tsc also type-checks the e2e harnesses, which import the shared HTML corpus.
COPY tests/ tests/
RUN corepack enable && pnpm install --frozen-lockfile --filter client... && pnpm --filter client run build

# The workspace's manifests with empty targets: what decides the dependency build, and nothing else (P17.26).
FROM rust:1.100.1-slim-bookworm@sha256:e7e97f5b70b6b2ddad4aa07a235d2cf56863618ea254483aebf9e93fbac6f3bc AS manifests
WORKDIR /src
COPY backend/ backend/
RUN find backend -type f ! -name Cargo.toml ! -name Cargo.lock ! -path '*/src/lib.rs' ! -path '*/src/*main.rs' \
      ! -path '*/src/bin/*.rs' ! -name build.rs -delete \
 && find backend -name '*.rs' -exec sh -c 'for f; do case $f in */lib.rs) : >"$f" ;; *) echo "fn main() { }" >"$f" ;; esac; done' _ {} + \
 && find backend -type d -empty -delete

FROM rust:1.100.1-slim-bookworm@sha256:e7e97f5b70b6b2ddad4aa07a235d2cf56863618ea254483aebf9e93fbac6f3bc AS build
WORKDIR /src
# The dependencies in their own layer: it stays cached until a manifest or Cargo.lock changes.
COPY --from=manifests /src/backend/ backend/
RUN cargo build --locked --release --manifest-path backend/Cargo.toml \
      -p api --bin towhom-api --bin towhom-migrate -p worker --bin towhom-worker
COPY backend/ backend/
# The MCP tool schemas and event schemas are compiled in (include_str!).
COPY contracts/ contracts/
# cargo decides by modification time: the real sources must be newer than the empty targets built above, or it would
# keep those.
RUN find backend -name '*.rs' -exec touch {} + \
 && cargo build --locked --release --manifest-path backend/Cargo.toml \
      -p api --bin towhom-api --bin towhom-migrate -p worker --bin towhom-worker

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
COPY --from=build /src/backend/target/release/towhom-api /src/backend/target/release/towhom-worker \
     /src/backend/target/release/towhom-migrate /usr/local/bin/
COPY --from=web /src/apps/client/dist/ /srv/towhom/web/
COPY LICENSE NOTICE /usr/share/doc/towhom/
ENV TOWHOM_WEB_ROOT=/srv/towhom/web
USER 65532:65532
EXPOSE 8080
CMD ["towhom-api", "--real-providers", "--listen", "0.0.0.0:8080"]
