# tools/license-audit

Dependency license audit for gate G-10 (P3.05). Policy, verdicts and the first run result:
[licensing](../../docs/self-hosting/licensing.md#dependency-license-audit) ·
[ADR-0014](../../docs/adr/0014-license-cla-dependency-policy.md).

```bash
python3 tools/license-audit/license_audit.py              # every tracked package-lock.json and Cargo.lock
python3 tools/license-audit/license_audit.py --json --offline
python3 tools/license-audit/license_audit.py --npm-lock path/package-lock.json --cargo-manifest path/Cargo.toml
npm run verify:task -- tools/license-audit/tests/test_license_audit.py   # K1: unit tests + deliberate GPL proofs
```

- `policy.json` holds the allowed, permissive and denied lists and reviewed `exceptions` (exact ecosystem, name,
  version, license and a reason). A denied license cannot be excepted; that needs an ADR.
- Needs Python 3, `npm` (tests) and `cargo` (`~/.cargo/bin` is found without a PATH change).
- `pnpm-lock.yaml` and other lockfiles stop the run with exit 2 until the tool reads them (P4.10).
