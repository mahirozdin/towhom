# tools/license-audit

Dependency license audit for gate G-10 (P3.05). Policy, verdicts and the first run result:
[licensing](../../docs/self-hosting/licensing.md#dependency-license-audit) ·
[ADR-0014](../../docs/adr/0014-license-cla-dependency-policy.md).

```bash
python3 tools/license-audit/license_audit.py              # every tracked package-lock.json, pnpm-lock.yaml and Cargo.lock
npm run license:audit                                     # the same with --offline cargo (K2 client lane, P4.10)
python3 tools/license-audit/license_audit.py --json --offline
python3 tools/license-audit/license_audit.py --npm-lock path/package-lock.json --pnpm-lock pnpm-lock.yaml --cargo-manifest path/Cargo.toml
npm run verify:task -- tools/license-audit/tests/test_license_audit.py   # K1: unit tests + deliberate GPL proofs
```

- `policy.json` holds the allowed, permissive and denied lists and reviewed `exceptions` (exact ecosystem, name,
  version, license and a reason). A denied license cannot be excepted; that needs an ADR.
- Needs Python 3, `npm` (tests) and `cargo` (`~/.cargo/bin` is found without a PATH change).
- `pnpm-lock.yaml` (v9, P4.10): licenses come from the installed `node_modules/.pnpm/*/node_modules/*/package.json`;
  a package not installed here (built for another OS/CPU) is asked from the npm registry, or stays unlisted with
  `--no-registry`. `yarn.lock`, `bun.lock` and `npm-shrinkwrap.json` stop the run with exit 2.
