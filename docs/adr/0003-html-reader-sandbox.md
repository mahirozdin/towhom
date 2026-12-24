# ADR-0003: HTML reader sandbox, two-pass sanitization, image proxy

- **Status:** Accepted — G-03 pass on Chromium, Firefox, WebKitGTK, Electron; iOS pending MV-01
- **Verdict date:** 2026-12-08 (P1.06)
- **Date:** 2026-12-03
- **Amended by:** [ADR-0034](0034-client-caches-sanitized-html.md) (2026-12-24): the output of the server pass may rest sealed in the client store; the client pass and
  the sandbox still run on every render
- **Sources:** blueprint §6.5, §3.3 (UX-03), §3.4, §5.5, §14.1, §17.1, §19.1, §20.3
- **Invariants:** I-06, I-01

## Context

An email client must render untrusted HTML on every surface. Because ToWhom is one web codebase
([ADR-0001](0001-single-client-codebase.md)), XSS in the client is critical: the same code holds the session on every
surface — a High risk in the [risk register](../reference/risks.md). The reader also has privacy duties: tracking pixels are
blocked by default, remote content loads only on user action, and the user's IP and user agent must not leak
([workflows](../product/ux.md)). The backend never persists mail-derived content (I-06,
[ADR-0005](0005-server-side-sync-and-credential-vault.md)), which also binds the image proxy.

## Decision

**[DESIGN, GATE]** ([HTML mail rendering](../architecture/client.md#html-mail-rendering)):

1. The backend `mime` module (`backend/crates/mime`) sanitizes and canonicalizes HTML (first pass) and rewrites remote
   resource URLs to inert placeholders.
2. The client sanitizes again with DOMPurify (defense in depth) and renders inside an `iframe` with `sandbox` (no scripts,
   no forms, no top navigation, no popups) and a restrictive CSP.
3. Remote images are blocked by default. When the user allows them, they load through a **backend image proxy** that hides
   the user's IP and user agent, strips cookies, enforces size/type limits and keeps no persistent cache of mail-derived content.
4. Quoted history is collapsed and rendered separately from the editable composer area so very large quoted threads never
   degrade typing performance ([ADR-0004](0004-composer-library.md)).
5. Bounded HTML size, bounded nesting, fuzzed sanitizer, golden corpus of real-world newsletters and transactional mail with
   visual regression tests on all six surfaces.

Related controls ([threat model](../security/threat-model.md)): strict CSP, Trusted Types where supported, no
`dangerouslySetInnerHTML` outside the sandboxed reader; the image proxy is an SSRF surface and is covered by the DNS/IP deny
rules, rebinding prevention and redirect guard. External links open in the system browser after an explicit action.
Reader acceptance (UX-03): thread view, real sender and Reply-To, sandboxed HTML and plain text, attachments, headers/source
view, remote images blocked by default.

### Pending evidence (G-03)

- **Question:** Are sandboxed rendering fidelity and safety acceptable on the golden corpus on every surface?
- **Evidence required:** golden-corpus visual regression results per surface, sanitizer fuzzing and sandbox-escape test
  results, recorded in `docs/benchmarks/` and this ADR.
- **Fallback (blueprint):** stricter simplification mode + "open original" action.
- **Result (verdict, P1.06, 2026-12-08):** **pass** for the client pass on Chromium 156, Firefox 161, WebKitGTK 2.52 and
  Electron 45 (Linux): the 12-message golden corpus seed renders as expected (hand-counted blocked remote references,
  resolved `cid:`, links, tags, RTL, text) with **no request** to any of its remote references; **0 of 31** escape probes
  fired through the full pipeline or through DOMPurify alone, while an unprotected control fired 29/31 on every engine;
  2,000 fuzz cases per engine with 0 violations; sanitized HTML and rendered text byte-identical across the four
  engines; open (sanitize + frame + layout) median 4–36 ms, p95 9–97 ms across runs on a loaded host — within the
  [TARGET] 100 ms (Firefox closest).
  **iOS WKWebView / Safari pending MV-01**; Android WebView **not run** (no device on the build host; Blink evidence
  from Chromium and Electron). The fallback stays as specified: simplified text mode + "open original" — the spike
  already uses it for over-limit input. Detail and numbers: [G-03 reader](../benchmarks/g03-reader.md).
- **Decisions the spike adds (binding for P6/P7/P11):**
  - Bounds run **before** the sanitizer: size on the bytes (2 MiB), depth on an inert parse (128) — DOMPurify is
    superlinear in depth (a ~500-deep 311 KB input took ~10.7 s); over-limit mail opens in simplified mode.
  - Links get `rel="noopener noreferrer"` and `target="_blank"`; the sandbox has no `allow-popups`, so a click is inert
    unless the host opens the link in the system browser. WebKit does not run host listeners inside a script-less
    sandboxed frame, so link opening on WebKit surfaces needs a host-side path, chosen in P6/P11 and checked in MV-01.
  - The sandbox is `allow-same-origin` only (host sizes the frame and handles clicks; nothing inside runs script);
    the frame CSP is `default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none';
    base-uri 'none'` (proxied images will add the proxy origin to `img-src`).
  - Both passes stay mandatory: Firefox 161 fetched `<source srcset>` from the sandboxed, CSP-protected frame when the
    sanitizer was skipped.

## Alternatives

- **Single sanitization pass (server only or client only)** — rejected in favor of two passes as defense in depth.
- **Loading remote images directly from the client** — rejected: exposes IP/user agent and enables tracking; only the proxied,
  user-initiated path is allowed.
- **Stricter simplification mode + "open original"** — the blueprint's fallback if G-03 fails; trades fidelity for safety.

## Consequences

- Some newsletters render with lower fidelity than in a browser; the golden corpus measures this.
- The image proxy adds backend traffic and an SSRF-sensitive egress path that must stay non-persistent.
- Visual regression on six surfaces is an ongoing test cost.
- Open-message performance must still meet the [performance budget](../benchmarks/performance-budget.md) (open locally
  cached message incl. sanitized HTML layout).

## Enforcement

- HTML reader tests ([testing](../quality/testing.md)): golden corpus with visual regression (`tests/html-corpus/`),
  sanitizer fuzzing, sandbox-escape tests; SSRF/rebinding tests (`tests/security/`).
- Acceptance tests: **E08** (no mail content persisted, incl. proxy paths — I-06); **E01** (read works on all six surfaces).
- Path rule `.claude/rules/mime-reader.md` (I-06) for `backend/crates/mime/**` and `apps/client/src/reader/**`; review for
  `dangerouslySetInnerHTML` outside the reader.
- Phase wiring (TODO): G-03 spike in P1; server pass in P7 (MIME pipeline); client reader in P6/P11; E08 in P17.
