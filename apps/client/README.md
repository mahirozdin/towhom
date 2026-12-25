# apps/client

ToWhom's single client codebase (TypeScript/React, Vite, strict TS; I-01). Layout follows blueprint §18.1:

| Folder | Holds |
|---|---|
| `src/app/` | Application root, routing, composition |
| `src/design/` | Design tokens (§3.1): `tokens.ts` (palettes, scales, motion), `stylesheet.ts` (CSS custom properties, injected by `main.tsx`), `appearance.ts` (user prefs → `data-*` attributes / resolved values), `contrast.ts` (WCAG ratio). Summary: [ux.md](../../docs/product/ux.md#design-system--decision-premium-minimal-keyboard-first) |
| `src/features/` | Feature modules (depend on the application layer only) |
| `src/sync/` | Sync engine (critical path: `.claude/rules/sync-send.md`). `network.ts` (P6.03, I-03): the only network layer — `backend()` binds the generated client to the one backend over HTTPS (live channel `openBackendSocket` over WSS; plain http/ws only on loopback) and refuses any other host before fetch; `csp.ts`: the page CSP (`connect-src` = backend), injected into `index.html` by `vite.config.ts`; `engine.ts` (change feed), `outbox.ts` (action dispatch), `live.ts` (P21.09: the live channel client), `runtime.ts` (P6.10: `MailRuntime` runs outbox → sync → operation poll per account on a timer, `online` hints and local actions). Outside `src/sync` the client lint rejects `fetch`/`WebSocket`/`EventSource`/`XMLHttpRequest`/`sendBeacon` |
| `src/store/` | `LocalStore` (ADR-0002, P6.01): `localStore.ts` (encrypted cache of one profile), `migrations.ts` (§9.5 schema), `crypto.ts` (row sealing, hashed FTS tokens), `searchText.ts` (TR/CJK tokenizer), `profile.ts`, `keyStore.ts`, `worker.ts` + `host.ts` (store Worker) and `client.ts` (main-thread handle); the query/state layer comes later |
| `src/reader/` | HTML reader (critical path: `.claude/rules/mime-reader.md`) |
| `src/composer/` | Composer |
| `src/platform/` | `PlatformAdapter` (ADR-0001, P6.02): `adapter.ts` (capability flags + surface services), `web.ts` (Service Worker, Web Push, WebCrypto key store, File System Access with download/file-input fallback, notifications, persistent storage), `index.ts` (`platform()`; shells call `installPlatform()`). Outside `src/platform` and `src/store` the client lint rejects platform branching (I-01) |
| `src/i18n/` | Localization (I-14): `locales/en.json` + `locales/tr.json` (flat `"dotted.key": "text"`, English is reference and fallback), `translate`/`resolveLocale`, `I18nProvider` + `useT()`. Components never render literal text (client lint); `npm run i18n:check` gates key parity |
| `src/generated/` | `api.ts`: types + fetch client generated from `contracts/openapi.yaml` by `npm run contracts:gen`; never hand-edited (I-16) |
| `tests/` | Vitest unit/component tests |
| `e2e/` | Playwright end-to-end specs, driven by `npm run verify:smoke` (`playwright.config.ts`; servers are started by `infra/smoke/run.sh`). `offline.spec.ts` (P6.10, E04) runs `e2e/harness/offline.html` — the real mail screen, store Worker, network layer and `MailRuntime` on a fixed test session (sign-in endpoints: TODO P6.11) — against `fake-backend.ts` on the web and in the Electron shell |

Commands (from the repository root): `pnpm --filter client {dev,build,typecheck,lint,test}`; `pnpm --filter client e2e`
needs a running backend and client (`SMOKE_WEB_URL`), so use `npm run verify:smoke`. In development `dev` proxies
`/api` to `TOWHOM_API_URL` (default `http://127.0.0.1:8080`, a local `towhom-api --fake-provider`). A build against a
backend on another origin sets `VITE_TOWHOM_BACKEND` (client address) and `TOWHOM_BACKEND_ORIGIN` (CSP `connect-src`).
Architecture: [docs/architecture/client.md](../../docs/architecture/client.md).
