# G-04 composer bake-off: TipTap vs Lexical

> Last updated: 2026-12-08 — P1.07
> Source: [ADR-0004](../adr/0004-composer-library.md) (pending evidence G-04), [performance budget](performance-budget.md), [client architecture](../architecture/client.md), TODO P1.07 · Owner of: the setup, commands and results of the G-04 composer spike (paste hygiene, IME, RTL, cid: images, typing latency, bundle and license review)

**Question (G-04):** does a rich text editor handle paste hygiene, IME, RTL, inline images and very large quoted
threads within the typing budget (≤ 30 ms) — and which candidate, TipTap (ProseMirror) or Lexical, should the
composer use? Both candidates run the same scenarios through one adapter interface in the same build.

## Setup

- Spike: `spikes/G-01/` (the same single `vite build`); the composer code is `src/composer/`; the page runs it with
  `?g04=only` (in-page run) or `?g04=cdp` (CDP driver). Each editor is its own lazy chunk, never in the entry bundle.
- **Candidates** (exact pins, both MIT): **TipTap 3.34.0** (`@tiptap/core`, `pm`, `starter-kit`, `extension-image`;
  43 packages incl. ProseMirror) with `textDirection: 'auto'` and links without `target`/`rel`; **Lexical 0.53.0**
  (vanilla, no React binding: `rich-text`, `list`, `link`, `history`, `html`, `clipboard`, `utils`, `selection`;
  15 packages). Both get the same inline image node: the document keeps `cid:<id>` as the source, the editor
  shows the resolved inline part, outgoing HTML says `cid:` (`src/composer/{tiptap,lexical}.ts`).
- **Paste policy** (`src/composer/hygiene.ts`, before the editor parses clipboard HTML — TipTap
  `transformPastedHTML`, Lexical a high-priority `PASTE_COMMAND`): Office/Docs CSS formatting mapped to
  `strong`/`em`/`u`/`s` and the Docs non-bold `<b>` wrapper unwrapped, then DOMPurify (separate instance from the
  reader's) with the composer allowlist (`p br strong b em i u s a ul ol li blockquote h1–h3 pre code img hr span div`;
  attributes `href src alt dir`), script/style/form/frame/SVG/meta dropped with their content, links only
  `http(s)`/`mailto`/`#` (a refused link becomes text), remote images dropped (never fetched), pasted raster
  `data:` images ≤ 256 KiB turned into inline parts (`cid:pasted-N@…`).
- **Paste payloads** (`src/composer/policy.ts`): Word (mso CSS, `o:p`, conditional comments), Google Docs (span CSS
  formatting, `docs-internal-guid` wrapper), hostile (script, `onerror`, `javascript:` and tab-obfuscated links,
  `data:` link, `iframe srcdoc`, SVG `onload`, form, CSS `url()`, `meta refresh`, `details ontoggle`), tracking
  (remote pixel, banner, `table background`), a `data:` screenshot, plain text with literal `<b>`/`<script>`, and a
  large 60-message thread (258 KB). Each runs **raw** (editor defaults) and **hygiene** (paste policy); the outgoing
  HTML and the live editor DOM are audited (inert parse), content markers and formatting are checked, a handler
  that runs calls `top.__g04sig`, a fetched remote image reaches `/g04-beacon/<lib>/<mode>/<id>` on the local server.
- **Typing**: 35 characters (`Merhaba ıİiI dünya, quick reply ok `) per scenario, input → next frame per key.
  In-page: `document.execCommand('insertText')` (the browser's editing path, every engine). Over CDP (Chromium):
  trusted `Input.dispatchKeyEvent`, measured from `keydown.timeStamp` to the next frame. Scenarios: **blank** reply;
  **quoted outside** — the ADR design: a 3-paragraph reply in the editor, the quoted history (200 messages ×
  20 paragraphs, 4,200 paragraphs, 863 KB HTML) expanded on the page below it; **quoted inside** (stress) — the
  same history inside the editable document.
- **IME** (CDP, Chromium): `Input.imeSetComposition` updates + `Input.insertText` commit — Japanese kana→kanji at the
  end of a Turkish line, Korean Hangul jamo, Chinese pinyin at the start of the first paragraph, and a cancelled
  composition; the document text must equal the committed text exactly (no leftover composition string).
- **RTL**: an explicit `dir="rtl"` Arabic paragraph, a Hebrew paragraph without `dir`, a Latin-first mixed line;
  computed direction per paragraph, `dir` in outgoing HTML, an Arabic paragraph typed into the LTR draft.
- **cid:** a `cid:` logo resolved from the draft's inline parts: shown (decoded 1×1 PNG), sent as `cid:` (no `data:`
  in outgoing HTML), kept through typing and undo.

## Commands

| Step | Command |
|---|---|
| Composer units under Node (link/image policy, fixtures, stats, verdict logic, pins, license closure from `package-lock.json`) | `node scripts/g04-composer-units.mjs` (from `spikes/G-01`) |
| Chromium, Firefox, WebKitGTK + CDP keystrokes/IME (after a build) | `node scripts/g04-engines.mjs [chromium firefox webkit cdp]` |
| Manual browser run (iOS Safari / simulator, MV-01) | `node scripts/g04-engines.mjs --serve <host> <label>`, then open the printed `?g04=only&report=1` URL on the device |
| K1 (everything above + Electron `G01_PAGE=g04` + bundle split check) | `npm run verify:task -- spikes/G-01/scripts/test.mjs` |

## Environment

| Field | Value |
|---|---|
| Host | Intel Xeon W-2295 (20 threads), Ubuntu 26.04.1; **host loaded by other jobs** (load average 17–40) — timings are upper bounds |
| Engines | Chrome for Testing 156 headless (in-page and CDP); Firefox 161 headless; WebKitGTK 2.52.6 MiniBrowser under Xvfb; Electron 45.6.1 under Xvfb (`--no-sandbox`, host restricts userns) |
| Build | P1.07 commit, single `vite build`; TipTap 3.34.0, Lexical 0.53.0, DOMPurify 3.5.0 |

## Results (2026-12-08)

Functional checks (paste hygiene incl. formatting, no request/handler, inline image; RTL rendered/exported/typed;
cid: shown/sent/edit+undo; typing correct), every run on every engine:

| Engine | TipTap | Lexical |
|---|---|---|
| Chromium 156 | pass | pass (after the `dir` export fix below; `rtlExported` failed before) |
| Firefox 161 | pass | pass (same) |
| WebKitGTK 2.52 | pass | pass (same) |
| Electron 45 | pass | pass (same) |
| CDP Chromium: trusted keys + IME ja/ko/zh/cancel | pass | pass |

Typing latency, input → next frame, median / p95 ms over 35 keys; ranges over the runs of the day — Chromium 5, CDP 3, Firefox 3, WebKitGTK 3, Electron 1 (budget 30 ms):

| Engine | Scenario | TipTap | Lexical |
|---|---|---|---|
| Chromium (in-page) | blank | 1.4–3 / 1.9–25 | 1.5–1.6 / 1.6–2 |
| | quoted outside | 3.9–8.7 / 8–31.6 | 4.1–5.8 / 6.7–24.7 |
| | quoted inside | 33.5–49.9 / 43.2–77 | 33.3–34.7 / 35.9–68.7 |
| Chromium (CDP, trusted keys) | blank | 2.8–4.4 / 10.4–17.6 | 2.6–8.8 / 10.9–16.2 |
| | quoted outside | 6.6–9.8 / 16.1–20.2 | 5.7–18 / 18.9–41 |
| | quoted inside | 27.4–51.4 / 32.5–129.6 | 21.5–22.5 / 23.3–24.9 |
| Firefox | blank | 2–3 / 7–36 | 2–3 / 13–16 |
| | quoted outside | 3–6 / 19–53 | 3–5 / 18–33 |
| | quoted inside | 8–17 / 11–52 | 10–25 / 36–62 |
| WebKitGTK (frame floor ~17 ms) | blank | 17–41 / 18–78 | 17–42 / 18–72 |
| | quoted outside | 17–67 / 19–101 | 17–41 / 19–144 |
| | quoted inside | **1,136–1,684 / 1,595–1,898** | 17–63 / 21–143 |
| Electron 45 | blank / outside / inside | 2.9/4.2 · 6/26.9 · 43.1/67.5 | 2.8/14.7 · 6.3/23.1 · 32.7/35.6 |

Other numbers: loading the 863 KB history into the editor (quoted inside) took 270–1,390 ms (TipTap) and 440–2,110 ms
(Lexical); the 258 KB thread paste 182–542 ms (TipTap) and 142–553 ms (Lexical); small pastes 4–60 ms. Bundle
(own chunk): TipTap 387.4 KB / **121.2 KB gzip**, Lexical 260 KB / **80 KB gzip**.

- **Against the [TARGET] "typing ≤ 30 ms with very large quoted history":** with the history **outside** the editable
  area (the ADR design) both candidates have medians within budget on every engine; p95 crossed 30 ms in single
  runs under host load (TipTap Chromium 31.6, Firefox 53, WebKitGTK 101; Lexical CDP 41, Firefox 33, WebKitGTK 144) and
  was within budget in the other runs. With the history **inside** the document neither meets the budget everywhere;
  Lexical medians are 10–35 ms (63 ms in one WebKitGTK run), TipTap needs 1.1–1.7 s per key on WebKitGTK (3 of 3 runs).
  Not a device verdict: mobile numbers come from MV-01 / MV-07.

## Findings

- **TipTap/ProseMirror collapses on WebKit with a large document:** every keystroke took 1.1–1.7 s in WebKitGTK with
  the 4,200-paragraph history inside the editor (3/3 runs), while Lexical stayed at the 17 ms frame floor in 2 of 3
  runs (63 ms median in the most loaded one). iOS and
  macOS Safari are WebKit; a forward with inline history, a long pasted document or an expanded quote edited in place
  would make TipTap unusable there. This decided the bake-off for Lexical (the blueprint fallback).
- **Quoted history must stay outside the editable area** for either library: inside it, Chromium medians are
  33–50 ms (both over budget). Confirms the ADR-0004 / client-architecture rule; the composer must keep it there
  for reply, reply-all and forward (P12).
- **Lexical does not export text direction:** it shows blocks with `dir="auto"` but `$generateHtmlFromNodes` writes
  `dir` only when set explicitly, so a Hebrew paragraph would arrive LTR at the recipient. Fix in the composer's
  outgoing pass: every block without `dir` gets `dir="auto"` (`withBlockDir` in `src/composer/lexical.ts`). TipTap with
  `textDirection: 'auto'` already exports it.
- **Pasted CSS formatting needs a semantic pre-pass:** stripping `style` first made a whole Google Docs paste bold
  (the `<b style="font-weight:normal">` wrapper became real bold) and lost Docs/Word span bold and italic. The policy
  maps CSS bold/italic/underline/strike to elements and unwraps the non-bold wrapper before the allowlist.
- **Editor defaults are not paste hygiene:** without the policy, both rendered pasted remote images (TipTap 2,
  Lexical 4 requests per run — a tracking pixel fires on paste) and kept a relative `img src="x"`; TipTap kept
  `width`/`height`, Lexical turned a `javascript:` link into an `about:blank` link and kept a `data:` image. No pasted
  handler ran in either (parsing is inert in both). With the policy: 0 violations, 0 requests, formatting kept, on
  every engine.
- **IME over CDP is exact in both** (ja/ko/zh/cancel, Chromium only). A first run failed Korean in both editors for a
  fixture reason: `<p>안녕 </p>` loses its trailing space in HTML parsing before the editor sees it; the fixture now
  has no trailing space. Firefox/WebKit IME cannot be driven headlessly → MV-01 (iOS keyboard) and P12 tests.
- Synthetic `paste` events with a `DataTransfer` reach both editors on every engine; `execCommand('insertText')`
  works with both (ProseMirror reads the DOM change, Lexical its input events).

## Not run / pending

- **iOS (WKWebView) and macOS Safari: pending MV-01** — WebKitGTK is the WebKit evidence here (same engine family,
  different port). The MV-01 checklist runs `g04-engines.mjs --serve` in Safari and types with the on-screen keyboard
  (Japanese/Korean IME, Arabic).
- **Android WebView: not run** — no Android device or emulator on the build host; Chromium 156 and Electron 45 (same
  Blink family as WebView 156) pass. Gboard IME is part of the P12 composer tests.
- **Screen readers, keyboard-only journeys, drafts, signatures, attachments**: composer features (P6 basic, P12 full);
  not in this spike.
