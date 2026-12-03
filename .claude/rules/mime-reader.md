---
paths:
  - "backend/crates/mime/**"
  - "apps/client/src/reader/**"
---
# MIME & HTML reader — critical path

- **K1 extra gate:** `npm run verify:task -- <path>` plus sanitizer fuzzing with time and memory bounds, the HTML
  golden corpus with visual regression (`tests/html-corpus/`) and sandbox-escape tests (wired in TODO P7 for
  `mime`, TODO P6/P11 for the reader; G-03 holds the spike evidence).
- **Invariants:** I-06 (no bodies persisted, ever).
- **Must:**
  - Two sanitization passes: backend `mime` sanitizes and canonicalizes HTML and rewrites remote resource URLs to
    inert placeholders; the client sanitizes again with DOMPurify.
  - Render mail only inside an `iframe` with `sandbox` (no scripts, no forms, no top navigation, no popups) and a
    restrictive CSP.
  - Remote images blocked by default; on user action they load only through the backend image proxy (hides IP and
    user agent, strips cookies, enforces size/type limits, no persistent cache of mail-derived content).
  - Bounded HTML size and nesting; bounded parsers; fuzz malformed MIME/HTML/UTF-8, nested multipart, header
    injection and decompression bombs.
  - Quoted history is collapsed and rendered separately from the editable composer area.
  - Attachments stream provider → backend → client through short-lived, scope-bound URLs; sanitized filenames;
    declared vs sniffed MIME check; size and decompression-bomb limits; sandboxed preview.
  - Threading: provider thread ID first, then `References` / `In-Reply-To` / `Message-ID`; normalized subject only
    as a low-confidence fallback.
- **Never:**
  - Persist body, raw MIME, attachment bytes or extracted text on the backend (disk, queue, log, trace, cache).
  - Use `dangerouslySetInnerHTML` outside the sandboxed reader.
  - Auto-open executables, auto-load remote content, or open external links without an explicit user action
    (then the system browser).
  - Merge threads across accounts.
- **Traps:**
  - One web codebase holds the session on every surface: an XSS in the reader is an XSS everywhere.
  - The image proxy fetches attacker-chosen URLs — it is an SSRF vector like any user-supplied host.
  - Headers can be spoofed: show the real sender and Reply-To (UX-03); SPF/DKIM/DMARC come only from the
    provider's trusted `Authentication-Results`.
  - Context spans refer to canonical extracted text, not raw MIME offsets; quote/signature segmentation must report
    omissions, never alter sentences.
  - Turkish casing and diacritics (ı/İ, ş, ğ, ç, ö, ü) and CJK tokenization are release-tested in search/FTS.
- **Detail:**
  - [HTML mail rendering](../../docs/architecture/client.md#html-mail-rendering) ·
    [Cache, search, threading and attachments](../../docs/architecture/sync.md#cache-search-threading-and-attachments)
  - [Threat model](../../docs/security/threat-model.md#threat-model) ·
    [HTML reader tests](../../docs/quality/testing.md#html-reader-tests) ·
    [Token-optimized representations](../../docs/architecture/ai-gateway.md#token-optimized-representations)
  - [ADR-0003](../../docs/adr/0003-html-reader-sandbox.md) · [ADR-0002](../../docs/adr/0002-local-store.md) ·
    [ADR-0006](../../docs/adr/0006-canonical-ids-threading-sync-protocol.md)
