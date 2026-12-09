# apps/client

ToWhom's single client codebase (TypeScript/React, Vite, strict TS; I-01). Layout follows blueprint §18.1:

| Folder | Holds |
|---|---|
| `src/app/` | Application root, routing, composition |
| `src/design/` | Design system and tokens |
| `src/features/` | Feature modules (depend on the application layer only) |
| `src/sync/` | Sync engine (critical path: `.claude/rules/sync-send.md`) |
| `src/store/` | `LocalStore` and the query/state layer |
| `src/reader/` | HTML reader (critical path: `.claude/rules/mime-reader.md`) |
| `src/composer/` | Composer |
| `src/platform/` | `PlatformAdapter` per surface |
| `src/generated/` | Generated from `contracts/openapi.yaml`; never hand-edited (I-16) |
| `tests/` | Vitest unit/component tests |
| `e2e/` | End-to-end tests |

Commands (from the repository root): `pnpm --filter client {dev,build,typecheck,lint,test}`.
Architecture: [docs/architecture/client.md](../../docs/architecture/client.md).
