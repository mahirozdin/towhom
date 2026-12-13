# SPDX-License-Identifier: AGPL-3.0-only
# towhom-proxy image (P16.01): the TLS reverse proxy of the production compose — Caddy (Apache-2.0), pinned by tag
# and digest, with the ToWhom Caddyfile, running as the unprivileged uid 65532 on ports 8080/8443 (the compose
# publishes them as 80/443). Certificates and ACME state live in /data (a named volume), owned by that uid.
# Build from the repository root:
#   docker build -f infra/images/proxy.Dockerfile -t towhom-proxy:local .
FROM caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d
COPY infra/compose/Caddyfile /etc/caddy/Caddyfile
# The upstream binary carries the file capability cap_net_bind_service, which a container with cap_drop ALL and
# no-new-privileges refuses to exec; it listens on unprivileged ports here, so the copy has no capability.
RUN install -m 0755 /usr/bin/caddy /usr/bin/caddy.plain && mv /usr/bin/caddy.plain /usr/bin/caddy \
 && TOWHOM_DOMAIN=localhost caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile \
 && rm -rf /data/caddy /config/caddy && mkdir -p /data/caddy /config/caddy && chown -R 65532:65532 /data /config
USER 65532:65532
EXPOSE 8080 8443
