# G-03 HTML reader: sandbox, DOMPurify, CSP

> Last updated: 2026-12-08 — P1.06
> Source: [ADR-0003](../adr/0003-html-reader-sandbox.md) (pending evidence G-03), [performance budget](performance-budget.md), [threat model](../security/threat-model.md), TODO P1.06 · Owner of: the setup, commands and results of the G-03 reader spike (golden corpus seed, escape probes, fuzz smoke, cross-engine snapshots)

**Question (G-03):** are sandboxed rendering fidelity and safety acceptable on a golden corpus on every surface —
does untrusted mail HTML stay inert (no script, no request, no navigation) and still render the same content?
This spike measures the **client pass** (DOMPurify + sandboxed iframe + CSP); the backend first pass
(`backend/crates/mime`) is P7, the image proxy P6/P7, pixel-level visual regression in `tests/html-corpus/` P6/P11.

## Setup

- Spike: `spikes/G-01/` (the same single `vite build`); the reader is `src/reader/`; the page runs it with
  `?g03=only`. DOMPurify **3.5.0** (`MPL-2.0 OR Apache-2.0`, weak copyleft / permissive — allowed by the
  [dependency policy](../self-hosting/licensing.md#dependency-policy); spike dependency, not bundled in a product).
- **Pipeline** (`src/reader/sanitize.ts`, `policy.ts`):
  1. Bounds: over **2 MiB** → simplified mode without parsing; an inert `DOMParser` parse deeper than **128**
     elements → simplified mode (before DOMPurify, see findings). Simplified mode = bounded regex text extraction
     rendered as one escaped `<pre>` — the blueprint fallback ("stricter simplification mode + open original").
  2. DOMPurify with forbidden tags (form controls, frames, `object`/`embed`, `base`, `link`, `meta`, `script`,
     `svg`, `math`, media, `template`, `noscript`, …) and attributes (`ping`, `target`, `srcset`, `srcdoc`, …), and
     hooks: links keep only `http(s)`/`mailto`/`#fragment` (+ `rel="noopener noreferrer"`, `target="_blank"`);
     resources keep only `cid:` (resolved from the message's inline parts) and raster `data:` images ≤ 256 KiB;
     remote resources are removed and **counted** (blocked by default); CSS (attributes and `<style>`) is
     scrubbed — escapes and comments decoded first, `@import`, remote `url()`, `image-set()`/`src()`/`expression()`
     and bindings removed.
  3. Render in `<iframe sandbox="allow-same-origin" srcdoc>` — no scripts, forms, popups or top navigation —
     with a CSP meta first in the document: `default-src 'none'; img-src data:; style-src 'unsafe-inline';
     font-src data:; form-action 'none'; base-uri 'none'`, plus `referrerpolicy=no-referrer`. `allow-same-origin`
     only lets the host size the frame and attach its click handler (nothing inside can run script).
- **Golden corpus seed** (`src/reader/corpus.ts`, 12 synthetic messages, no real mail): newsletter (table
  layout, media queries, 5 remote images incl. tracking pixel), receipt (`background=` attribute), Turkish with a
  `cid:` logo, Arabic + Hebrew RTL, Japanese/Chinese/Korean, text/plain with literal `<b>`, remote CSS (`@import`,
  `@font-face`, backgrounds), 12-level quoted thread, dark-mode CSS + `meta`, data: image + `javascript:`/`data:`
  links + phishing form, 160-deep nesting, 2.7 MB body. Expectations (mode, blocked-remote count, resolved cid,
  images, links, tag counts, RTL, visible text markers) were counted by hand from the HTML. Every `{{R}}` remote
  reference points at the local beacon server, so a remote load would be seen.
- **Escape probes** (`src/reader/probes.ts`, 31): script, event handlers (`onerror`, `onload`, `ontoggle`),
  `javascript:` links (plain and tab-obfuscated, clicked), mXSS (`noscript`, `svg`/`style`, `math`/`mglyph`),
  nested `iframe srcdoc`, remote `img`/`srcset`/`picture`, CSS `url()`/escaped `\75 rl()`/`image-set()`/`@import`/
  `@font-face`, `link rel=stylesheet`, `meta refresh`, `base href`, `iframe`/`object`/`embed`/`video poster`/
  `table background`/`input type=image`, form submit (clicked), `data:` HTML link, `target=_top` link. A probe
  "fires" when its script calls the host (`parent.__g03sig`) or a request reaches `/g03-beacon/<layer>/<id>`.
  Each probe is rendered in four layers: **full** (the pipeline), **frame** (raw HTML, sandbox + CSP + click
  handler), **sanitizer** (DOMPurify output, no sandbox, no CSP) and **control** (raw, unprotected — proves the
  probe is live on that engine; plain web links are not clicked where no handler exists).
- **Fuzz smoke** (`fuzzCase`, seed 20261208, 2,000 cases, 12 attack families incl. 64–320 KB inputs): each case is
  sanitized, re-parsed like the frame parses it and audited (no forbidden/foreign element, no `on*`, no blocked
  link, no non-`data:` resource attribute, no fetching CSS, nothing hoisted into `<head>`); per-case time bound
  1,000 ms (a hang guard — a case over 100 ms is timed once more and the faster run counts, to filter GC and
  host-load pauses; the deep-nesting regression below still fails it).
- **Open time** per corpus message: sanitize + frame load + layout (`scrollHeight`), median of 3 opens, against
  the [TARGET] "open locally cached message ≤ 100 ms" (full-mode messages; the 2.7 MB message is reported apart).

## Commands

| Step | Command |
|---|---|
| Reader units under Node (URL policy, CSS scrubber, simplify, fuzz generator, verdict logic) | `node spikes/G-01/scripts/g03-reader-units.mjs` (from `spikes/G-01`: `node scripts/g03-reader-units.mjs`) |
| Chromium, Firefox, WebKitGTK (after a build) | `node scripts/g03-engines.mjs [chromium firefox webkit]` (from `spikes/G-01`) |
| Manual browser run (iOS Safari / simulator, MV-01) | `node scripts/g03-engines.mjs --serve <host> <label>`, then open the printed `?g03=only&report=1` URL on the device |
| K1 (everything above + Electron reader run + cross-engine snapshot) | `npm run verify:task -- spikes/G-01/scripts/test.mjs` |

## Environment

| Field | Value |
|---|---|
| Host | Intel Xeon W-2295 (20 threads), Ubuntu 26.04.1; **host heavily loaded by other jobs** during the runs (load average 17–80) — timings are upper bounds |
| Engines | Chrome for Testing 156 headless; Firefox 161 (snap) headless; WebKitGTK 2.52.6 MiniBrowser under Xvfb; Electron 45.6.1 under Xvfb (`--no-sandbox`, host restricts userns; renderer `sandbox: true`) |
| Build | P1.06 commit, single `vite build`; DOMPurify 3.5.0 |

## Results (2026-12-08)

Ranges are over 4–5 runs per engine on the same day (three K1 runs plus standalone runs), host load average 17–80.
Open = sanitize + frame load + layout, median of 3 opens per message, then median / p95 over the 10 full-mode messages.

| Engine | Verdict | Corpus (12) | Full / sanitizer-only probes fired | Control fired | Frame-only fired | Links opened by host handler | Open median | Open p95 | 2.7 MB message (simplify + render) | Fuzz worst case | Fuzz 2,000 total |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Chromium 156 | **pass** | 12/12, 0 requests | 0 / 0 | 29/31 | none | 2 | 7–27 ms | 10–49 ms | 56 + 107 ms | 175–320 ms | 3.4–6.8 s |
| Firefox 161 | **pass** | 12/12, 0 requests | 0 / 0 | 29/31 | `picture-source` (+ `srcset` in 2 runs) | 2 | 8–36 ms | 23–97 ms | 72 + 29 ms | 242–435 ms | 2.5–5.3 s |
| WebKitGTK 2.52 | **pass** | 12/12, 0 requests | 0 / 0 | 29/31 | none | **0** (handler never runs) | 4–15 ms | 12–51 ms | 81 + 116 ms | 197–880 ms | 3.6–11.7 s |
| Electron 45 | **pass** | 12/12, 0 requests | 0 / 0 | 29/31 | none | 2 | 5–18 ms | 9–29 ms | 45 + 43 ms | 177–462 ms | 3.3–7.8 s |

- **Golden corpus:** every message matched its hand-counted expectation on every engine — e.g. newsletter 5 remote
  references blocked, 4 images, 4 links; receipt 1 (`background=`); `css-remote` 4 (`@import`, `@font-face`, two
  backgrounds); Turkish `cid:` logo resolved; RTL computed direction `rtl`; `javascript:`/`data:` links lost their
  `href`, the phishing form its controls; 160-deep nesting and 2.7 MB → simplified mode with the text intact.
- **Against the [TARGET] "open locally cached message ≤ 100 ms":** pass on every engine for realistic messages, Firefox
  closest (p95 up to 97 ms under load). Not a device verdict: mobile numbers come from MV-01 / MV-07.
- **Fuzz:** 0 violations on every engine (4 × 2,000 cases per run), 1,994/2,000 idempotent, 5 cases in simplified mode;
  worst case ≤ 880 ms after one re-time (first timings up to 1.9 s in WebKitGTK under load average ~80, all on inputs
  of 0.3–320 KB whose re-time was fast) — within the 1,000 ms hang guard.

## Findings

- **DOMPurify alone and the full pipeline stopped every probe on every engine**; the controls fired 29 of 31
  probes (all 8 required). The two that never fire unprotected: `mxss-math-mglyph` (the historical DOMPurify
  bypass shape does not execute in current parsers) and `target-top` (a plain web link, deliberately not clicked
  without a handler).
- **The frame alone is not enough in Firefox:** raw HTML in the sandboxed, CSP-protected frame still fetched
  `<picture><source srcset>` (and in some runs `<img srcset>`) — Firefox 161 issues those requests although the
  meta CSP allows only `data:` images. Chromium, WebKitGTK and Electron blocked them. The sanitizer removes
  `srcset`, so the full pipeline made no request; this is why the second pass is required, not optional.
- **WebKit does not run host listeners inside a script-less sandboxed frame:** the host's click handler (open in
  the system browser) never ran in WebKitGTK, and before links got `target="_blank"` a clicked link navigated
  the reader frame itself (a request with the user's IP). With `target="_blank"` and no `allow-popups`, a click
  is inert in every engine (verified: no request). Opening links on WebKit surfaces (iOS, macOS Safari) therefore
  needs another path — a host-side "open link" action or a shell-level popup handler — decided with the reader
  in P6/P11 and checked in MV-01. On Chromium-based surfaces the handler works (2 links opened per run).
- **DOMPurify is superlinear in nesting depth:** a 311 KB fuzz input nested ~500 deep took ~10.7 s in DOMPurify
  (inert parse of the same input: 0.16 s). The depth bound therefore runs on an inert `DOMParser` parse
  **before** DOMPurify; with it the worst fuzz case is a few hundred ms. Mutation check: without the pre-check the
  fuzz guard fails (15.6 s after re-timing).
- `ALLOWED_URI_REGEXP` in DOMPurify 3 applies to every attribute value outside its URI-safe list: a
  scheme-only pattern silently removed `dir="rtl"` (the RTL corpus message failed). The pattern must also pass
  scheme-less values; URL policy belongs in the hook.
- `RETURN_DOM` returns `null` for a `<frameset>` document (no body): handled as an empty message.
- Sanitized HTML and rendered text are **byte-identical on all four engines** for all 12 corpus messages
  (one sanitizer, same output); WebKit splits text nodes at 64 Ki characters, so text is compared joined.
  Heights differ by font (newsletter 504–591 px) — pixel visual regression needs per-surface baselines (P6/P11).
- Fuzz: 0 violations in 4 × 2,000 cases; 1,994/2,000 outputs are idempotent (sanitize twice → same HTML); the
  6 others differ only in serialization and are still violation-free.

## Not run / pending

- **iOS (WKWebView) and macOS Safari: pending MV-01** — WebKitGTK is the WebKit evidence here (same engine family,
  different port). The MV-01 checklist runs `g03-engines.mjs --serve` in Safari on the iPhone and the simulator.
- **Android WebView: not run** — no Android device or emulator on the build host; Chromium 156 and Electron 45
  (same Blink engine family as WebView 156) pass. Same page, `?g03=only`, logs `G03_READER` to logcat.
- Backend first pass, image proxy, attachment preview, "open original": not in this spike (P6/P7/P11).
