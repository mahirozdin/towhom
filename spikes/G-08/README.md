# G-08 spike: Gmail app-password guided flow

> Last updated: 2026-12-09 — P3.02
> Source: [ADR-0009](../../docs/adr/0009-provider-presets-and-auth.md), [providers → authentication](../../docs/architecture/providers.md#authentication-reality), blueprint §7.3, §19.1 (G-08) · Owner of: the G-08 clickable Gmail app-password prototype and its tests (usability script and results: [G-08 Gmail app password](../../docs/benchmarks/g08-gmail-app-password.md))

Throwaway prototype (not the client connect screen, which is built in `apps/client` later). It is the clickable
flow a real person walks through in MV-02. It never sends anything: no backend, no Google call; Google pages are
plain links the person opens in a new tab.

## What is here

- [web/flow.mjs](web/flow.mjs): the flow as a pure state machine — address → personal Gmail or Google Workspace,
  Advanced Protection (dead end), 2-Step Verification (on / turn it on / Workspace admin block), create the app
  password, the storage note (must be accepted before the password field appears), paste the 16-letter app
  password (whitespace ignored; a wrong length or an account-password-looking value gets its own hint), end.
  `sessionLog()` is what the facilitator copies: screens, time per screen, error count — never the address or the password.
- [web/strings.mjs](web/strings.mjs): every string in English and Turkish (I-14), Google's own UI names per language.
- [web/app.mjs](web/app.mjs), [web/index.html](web/index.html): the page (`?lang=en|tr`, else the browser language);
  focus moves to each new screen's heading, errors are `role="alert"`, buttons ≥ 44 px.
- [scripts/serve.mjs](scripts/serve.mjs): loopback static server with a CSP of `'self'` only.
- No dependencies (Node ≥ 22 built-ins).

## Tests

| File | What it proves |
|---|---|
| [tests/flow.test.mjs](tests/flow.test.mjs) | Address classification (look-alike domains, bad input), app-password normalisation (NBSP/ideographic spaces, Turkish letters, wrong length), every branch, back/restart, the session log has no secret |
| [tests/strings.test.mjs](tests/strings.test.mjs) | EN/TR key and placeholder parity, a title per screen and a message per error, the storage-note content, links only to Google account/help pages |
| [tests/browser.test.mjs](tests/browser.test.mjs) | Headless Chromium over CDP clicks through the English happy path (with two wrong inputs), the Advanced Protection and Workspace admin branches, the Turkish page; no request leaves the loopback server |

Chromium: `CHROME_PATH`, else `google-chrome`/`chromium` on PATH, else the newest Playwright Chromium. The profile is
a throwaway `/tmp/towhom-g08-*` (short path for Chromium's singleton socket), removed when the test ends.

## Run

```bash
npm --prefix spikes/G-08 test         # = K1 target spikes/G-08
npm --prefix spikes/G-08 run serve    # MV-02: http://127.0.0.1:8088/ (English), ?lang=tr (Turkish)
```
