# apps/client

ToWhom's single client codebase (TypeScript/React, Vite, strict TS; I-01). Layout follows blueprint §18.1:

| Folder | Holds |
|---|---|
| `src/app/` | Application root, routing, composition |
| `src/design/` | Design tokens (§3.1): `tokens.ts` (palettes, scales, motion), `stylesheet.ts` (CSS custom properties, injected by `main.tsx`), `appearance.ts` (user prefs → `data-*` attributes / resolved values), `contrast.ts` (WCAG ratio). Summary: [ux.md](../../docs/product/ux.md#design-system--decision-premium-minimal-keyboard-first) |
| `src/features/` | Feature modules (depend on the application layer only) |
| `src/sync/` | Sync engine (critical path: `.claude/rules/sync-send.md`) |
| `src/store/` | `LocalStore` (ADR-0002, P6.01): `localStore.ts` (encrypted cache of one profile), `migrations.ts` (§9.5 schema), `crypto.ts` (row sealing, hashed FTS tokens), `searchText.ts` (TR/CJK tokenizer), `profile.ts`, `keyStore.ts`, `worker.ts` + `host.ts` (store Worker) and `client.ts` (main-thread handle); the query/state layer comes later |
| `src/reader/` | HTML reader (critical path: `.claude/rules/mime-reader.md`) |
| `src/composer/` | Composer |
| `src/platform/` | `PlatformAdapter` per surface |
| `src/i18n/` | Localization (I-14): `locales/en.json` + `locales/tr.json` (flat `"dotted.key": "text"`, English is reference and fallback), `translate`/`resolveLocale`, `I18nProvider` + `useT()`. Components never render literal text (client lint); `npm run i18n:check` gates key parity |
| `src/generated/` | `api.ts`: types + fetch client generated from `contracts/openapi.yaml` by `npm run contracts:gen`; never hand-edited (I-16) |
| `tests/` | Vitest unit/component tests |
| `e2e/` | Playwright end-to-end specs, driven by `npm run verify:smoke` (`playwright.config.ts`; servers are started by `infra/smoke/run.sh`) |

Commands (from the repository root): `pnpm --filter client {dev,build,typecheck,lint,test}`; `pnpm --filter client e2e`
needs a running backend and client (`SMOKE_WEB_URL`), so use `npm run verify:smoke`. In development `dev` proxies
`/api` to `TOWHOM_API_URL` (default `http://127.0.0.1:8080`, a local `towhom-api --fake-provider`).
Architecture: [docs/architecture/client.md](../../docs/architecture/client.md).
