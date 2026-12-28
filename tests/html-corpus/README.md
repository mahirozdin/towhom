# HTML reader corpus

> Last updated: 2026-12-27 — P22.31, P11.05
> Source: [ADR-0003](../../docs/adr/0003-html-reader-sandbox.md), [HTML reader tests](../../docs/quality/testing.md#html-reader-tests), [mime-reader rule](../../.claude/rules/mime-reader.md) · Owner of: the golden corpus, the escape probes and the per-engine golden screenshots of the reader corpus gate

Fixtures of the reader corpus gate (TODO P11.05), run in `verify:smoke` (K2) on Chromium, Firefox, WebKit and the
Electron shell by `apps/client/playwright.corpus.config.ts`.

| File | What it is |
|---|---|
| [corpus.ts](corpus.ts) | 13 synthetic messages (newsletter, receipt, Turkish + `cid:`, RTL, CJK, text/plain, remote CSS, 12-level quote, dark-mode CSS, `data:`/`javascript:`/form traps, server remote-image placeholders, over-depth, over-size) with hand-counted expectations |
| [probes.ts](probes.ts) | the 31 G-03 sandbox-escape probes, the control-required set and the beacon/signal templates |
| `snapshots/` | golden screenshots `<case>-<surface>-<platform>.png` (640 px reader box, at most 960 px tall) |

The specs and harness live with the client: `apps/client/e2e/html-corpus.spec.ts` (browsers),
`apps/client/e2e/html-corpus-electron.spec.ts` (shell), `apps/client/e2e/corpus-support.ts` (beacon server, control
page, checks) and `apps/client/e2e/harness/corpus.tsx` (the real `ReaderFrame`).

## Run

From `apps/client`, with the Vite dev server running (`verify:smoke` starts it and passes `SMOKE_WEB_URL`):

```bash
SMOKE_WEB_URL=http://127.0.0.1:<port> node_modules/.bin/playwright test -c playwright.corpus.config.ts [--project webkit]
```

Firefox and WebKit are the builds pinned by `@playwright/test` (`node_modules/.bin/playwright install firefox webkit`).
WebKit runs through `infra/scripts/webkit_host.sh`, which unpacks the host libraries it lacks without root.

## Updating the screenshots

A screenshot changes only with a reviewed rendering change (sanitizer, frame document, design layout, engine or font
update). Look at the diff in `test-results/`, then rewrite that surface's images with `--update-snapshots` and commit
them with the change that caused them. Never update to make an unexplained diff pass. The images are host-specific
(fonts); a new host or OS needs its own set. The harness keeps every frame at least 150 px high, as a browser does by itself; the app
gives a short message less (P22.31).
