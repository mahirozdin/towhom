# ADR-0004: Composer library

- **Status:** Accepted — Lexical (G-04 fallback); TipTap failed the large-document latency criterion on WebKit; iOS pending MV-01
- **Verdict date:** 2026-12-08 (P1.07)
- **Date:** 2026-12-03
- **Sources:** blueprint §5.4, §3.4, §3.3 (UX-04), §3.1, §6.5, §15.1, §16.1, §17.1, §19.1
- **Invariants:** I-01, I-13

## Context

Compose is a core MVP screen (UX-04: To/CC/BCC, subject, Reply / Reply all / Forward, rich and plain text, signature and
alias, attachments, drafts, offline pending send) ([screens](../product/ux.md)). It is built once in the single client
codebase (`apps/client/src/composer`, [ADR-0001](0001-single-client-codebase.md)) and must behave on six surfaces.

Forces from the blueprint:

- Rich compose requirements ([workflows](../product/ux.md)): sanitized paste, signature separation, inline images by CID,
  Unicode, provider-specific size limits, drafts auto-saved to the provider where possible, Reply-All preview,
  external-domain warning, BCC leak prevention.
- Accessibility is mandatory: IME composition, RTL, text selection, screen readers.
- **[TARGET]** typing latency in a reply to a thread with very large quoted history ([performance budget](../benchmarks/performance-budget.md)).
- Quoted history is rendered separately from the editable area ([ADR-0003](0003-html-reader-sandbox.md)).
- Every dependency must pass license, size and security review under the dependency policy (I-13, [ADR-0014](0014-license-cla-dependency-policy.md)).

## Decision

- The blueprint selects no composer library yet; the technology table lists the composer as a **feasibility gate** (G-04, blueprint P0)
  ([technology selection](../architecture/overview.md#technology-selection)).
- **Candidates (not selected):** a ProseMirror-based rich text editor (**TipTap**) as first candidate; **Lexical** as alternative.
- Whatever library is chosen lives inside `apps/client` (no native editor, I-01) and must satisfy, within the latency budget:
  paste hygiene, IME, RTL, inline images, and large quoted threads (G-04 criteria), plus the rich-compose requirements above.
- Quoted history stays collapsed and outside the editable area regardless of the library.
- Drafts flow through the draft/send protocol of [ADR-0006](0006-canonical-ids-threading-sync-protocol.md)
  (encrypted local draft offline, provider draft online).
- **Selected (G-04, P1.07): Lexical** (0.53.0 pinned for the spike; MIT, 15 packages, 80 KB gzip as its own chunk), vanilla
  core in `apps/client/src/composer` (the React binding is optional, decided in P6). TipTap is **not** selected.
- **Integration constraints** (from the bake-off, [G-04 composer](../benchmarks/g04-composer.md)):
  - Quoted history is never part of the editable document — for reply, reply-all and forward. With 863 KB of history
    inside the editor both candidates missed the 30 ms budget on Chromium (33–50 ms medians).
  - Paste goes through the composer paste policy before Lexical parses it: CSS formatting mapped to elements, then
    the allowlist (DOMPurify), links only `http(s)`/`mailto`/`#`, remote images dropped, pasted raster `data:` images
    turned into inline parts referenced by `cid:`. Lexical's defaults alone render pasted remote images.
  - Outgoing HTML gives every block without `dir` a `dir="auto"` (Lexical exports `dir` only when set explicitly).
  - Inline images are a custom node that keeps `cid:` in the document and shows the resolved part.
  - Lexical is pre-1.0: the version stays pinned exactly, and an upgrade reruns the G-04 checks.

### Pending evidence (G-04)

- **Question:** Does the candidate rich text editor handle paste hygiene, IME, RTL, inline images and large quoted threads
  within the latency budget?
- **Evidence required:** spike under `spikes/G-04/` measuring typing latency with very large quoted history, IME and
  large-paste tests, RTL and inline-image behavior on all surfaces, plus license/size/security review of the library;
  results in `docs/benchmarks/` and this ADR.
- **Fallback (blueprint):** alternative editor library (Lexical is the named alternative).
- **Result (verdict, P1.07, 2026-12-08):** **TipTap fail → fallback Lexical, pass** on Chromium 156, Firefox 161,
  WebKitGTK 2.52 and Electron 45, plus trusted keystrokes and IME (Japanese, Korean, Chinese, cancel) over CDP on
  Chromium. Both passed paste hygiene (with the paste policy: 0 violations, 0 requests, formatting kept), RTL and
  `cid:` images; Lexical only after the `dir` export fix above. Typing with the 863 KB history outside the editor
  (the design): medians within 30 ms for both on every engine; p95 above 30 ms in single runs under host load
  (Lexical up to 41 ms over CDP, 144 ms in one WebKitGTK run). With the history inside the document TipTap needed
  1.1–1.7 s per key in WebKitGTK (3/3 runs), Lexical 17–63 ms — a forward or pasted long document would make TipTap
  unusable on WebKit (iOS, macOS Safari). iOS (WKWebView) **pending MV-01**; Android WebView not run (no device on
  the build host). Numbers, environment and commands: [G-04 composer](../benchmarks/g04-composer.md).

## Alternatives

- **TipTap (ProseMirror-based)** — first candidate; rejected by G-04: every functional check passed and the export
  of text direction works out of the box, but typing in a large document took 1.1–1.7 s per key on WebKitGTK and its
  chunk is 1.5× Lexical's (121 vs 80 KB gzip).
- **Lexical** — named alternative and the G-04 fallback; selected.
- **No decision yet (status quo)** — rejected: G-04 answered it.

## Consequences

- The composer depends on a third-party editor; a G-04 failure or later replacement means re-integrating the composer module.
- Composer performance with large quoted threads is a measured release concern, not an assumed property.
- The chosen library adds to the client bundle and is subject to the code-split entry bundle budget.

## Enforcement

- Client test suite ([testing](../quality/testing.md)): IME and large-paste composer tests, keyboard-only journeys, RTL visual
  regression; run on every surface.
- Acceptance tests ([acceptance matrix](../quality/acceptance-matrix.md)): **E01** (compose and send on all six surfaces),
  **E19** (typing-latency budget measured reproducibly).
- License audit gate (I-13; wired in Foundation, TODO P4) checks the selected library. The spike's license review
  (`spikes/G-01/scripts/g04-composer-units.mjs`) found MIT for all 15 Lexical and all 43 TipTap packages.
- Phase wiring (TODO): G-04 spike in P1; basic compose in P6; full compose in P12; E01/E19 in P17.
- Integrated in P12.20: `apps/client/src/composer/lexicalEditor.ts` (the only module importing Lexical, loaded with a
  dynamic import: 277 KB / 86.5 KB gzip chunk in a `vite build` on 2026-12-17, entry bundle unchanged by it) with the
  constraints above; `NOTICE` lists the Lexical packages. Locked by `apps/client/tests/composer-rich.test.tsx`.
