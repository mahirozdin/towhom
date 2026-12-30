# SPDX-License-Identifier: AGPL-3.0-only
# towhom-decision-model image, artifact layer (P9.02, ADR-0008). Build from the repository root:
#   docker build -f models/image/Dockerfile --build-arg MODEL_ID=gliner25-multi-decide \
#     --label t3.project=towhom -t towhom-decision-model:dev .
# Stage 1 downloads the pinned files and deletes any whose size or SHA-256 differs (tools/model-fetch).
# Stage 2 builds the runtime's own loader check. Stage 3 copies only verified files and re-checks them with
# the loader the service uses, so the image build fails on any mismatch. The serving pool (P9.03) runs in the backend; the
# model runtime binding for the selected model (P2.08) extends stage 3.
ARG MODEL_ID=gliner25-multi-decide

FROM python:3.13-slim-bookworm AS fetch
ARG MODEL_ID
COPY tools/model-fetch/model_fetch.py /opt/model-fetch/model_fetch.py
COPY models/registry/${MODEL_ID}/ /opt/towhom/models/registry/${MODEL_ID}/
# The cache mount keeps the 1.1 GB of downloads (and unfinished ones) outside the image: a rebuild of this layer copies
# them after checking the pins again instead of downloading for minutes (P17.26). Builds
# that run at once share the mount; model_fetch.py locks each file in it. Older checkouts build with a script that
# does not lock: a change to the names or the locking in the mount must not write, rename or delete their partial or
# finished file (P17.32, P17.33); a finished one that matches its pin is copied, so such a host still builds offline.
RUN --mount=type=cache,id=towhom-model-fetch,target=/var/cache/model-fetch \
    python3 -I /opt/model-fetch/model_fetch.py --cache /var/cache/model-fetch \
      /opt/towhom/models/registry/${MODEL_ID} /models/${MODEL_ID}

# The same pinned bases as infra/images/backend.Dockerfile: one download serves both images.
FROM rust:1.100.1-slim-bookworm@sha256:e7e97f5b70b6b2ddad4aa07a235d2cf56863618ea254483aebf9e93fbac6f3bc AS build
WORKDIR /src
COPY backend/ /src/backend/
# crates/domain reads the list of public mail domains from the folder contract (P25.01)
COPY contracts/ /src/contracts/
RUN cargo build --locked --release --manifest-path backend/Cargo.toml -p decision-engine --bin decision-model-verify

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
ARG MODEL_ID
ENV TOWHOM_MODEL_ENTRY=/opt/towhom/models/registry/${MODEL_ID} TOWHOM_MODEL_DIR=/models/${MODEL_ID}
COPY --from=build /src/backend/target/release/decision-model-verify /usr/local/bin/decision-model-verify
COPY --from=fetch /opt/towhom/models/registry/${MODEL_ID}/ /opt/towhom/models/registry/${MODEL_ID}/
COPY --from=fetch /models/${MODEL_ID}/ /models/${MODEL_ID}/
RUN decision-model-verify "$TOWHOM_MODEL_ENTRY" "$TOWHOM_MODEL_DIR"
USER 65532:65532
CMD ["sh", "-c", "exec decision-model-verify \"$TOWHOM_MODEL_ENTRY\" \"$TOWHOM_MODEL_DIR\""]
