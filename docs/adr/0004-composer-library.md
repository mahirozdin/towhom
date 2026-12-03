# ADR-0004: Composer library

- **Status:** Proposed — pending G-04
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
- **Open:** the selected library, its license verification and any integration constraints are recorded here after G-04
  ([open items](../reference/open-items.md)).

### Pending evidence (G-04)

- **Question:** Does the candidate rich text editor handle paste hygiene, IME, RTL, inline images and large quoted threads
  within the latency budget?
- **Evidence required:** spike under `spikes/G-04/` measuring typing latency with very large quoted history, IME and
  large-paste tests, RTL and inline-image behavior on all surfaces, plus license/size/security review of the library;
  results in `docs/benchmarks/` and this ADR.
- **Fallback (blueprint):** alternative editor library (Lexical is the named alternative).
- **Result:** Not yet run.

## Alternatives

- **TipTap (ProseMirror-based)** — first candidate, pending G-04.
- **Lexical** — named alternative and the G-04 fallback.
- **No decision yet (status quo)** — compose cannot be finalized beyond a basic version until G-04 resolves.

## Consequences

- The composer depends on a third-party editor; a G-04 failure or later replacement means re-integrating the composer module.
- Composer performance with large quoted threads is a measured release concern, not an assumed property.
- The chosen library adds to the client bundle and is subject to the code-split entry bundle budget.

## Enforcement

- Client test suite ([testing](../quality/testing.md)): IME and large-paste composer tests, keyboard-only journeys, RTL visual
  regression; run on every surface.
- Acceptance tests ([acceptance matrix](../quality/acceptance-matrix.md)): **E01** (compose and send on all six surfaces),
  **E19** (typing-latency budget measured reproducibly).
- License audit gate (I-13; wired in Foundation, TODO P4) checks the selected library.
- Phase wiring (TODO): G-04 spike in P1; basic compose in P6; full compose in P12; E01/E19 in P17.
