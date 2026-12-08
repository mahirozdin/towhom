# TODO arşivi — kapanmış fazlar

> Taşıyan: `doc_budget.py --archive-phases`. İş kimlikleri burada yaşar; `next` arşivdeki işleri kapalı sayar.

## P1 — Feasibility: client (G-01…G-04)

- **ID:** P1
- **Durum:** DONE
- **Bağımlılık:** P0
- **Amaç:** G-01…G-04 answered with measured evidence; fallback applied where a gate fails.
- **Blueprint:** P0 Feasibility · docs: [client](docs/architecture/client.md), [ADR-0002](docs/adr/0002-local-store.md)

### Alt işler
- [x] **P1.01 — G-01 one-build shell spike.** `spikes/G-01/`: one Vite/React build unmodified in browser, Electron, Capacitor Android emulator; launch script per shell.
- [x] **P1.02 — G-01 mobile scroll and start-up.** 100k-row list in Android WebView: frame ≤16.7 ms, warm start ≤800 ms [TARGET]; setup + numbers in `docs/benchmarks/`.
- [x] **P1.03 — G-01/G-02 Apple run kit.** Script + checklist for iOS (WKWebView) and macOS (Electron) runs on the owner's Mac mini; add MV-01; results feed ADR-0001/0002.
- [x] **P1.04 — G-02 SQLite WASM + FTS5 + OPFS.** Worker store on Chromium, Firefox, WebKit, Electron, Android WebView: persistence, quota, eviction, 100k-row timings.
- [x] **P1.05 — G-02 tokenizer, encryption, verdict.** ı/İ ş ğ ç ö ü + CJK tests, tokenizer choice, at-rest key per surface incl. FTS index, plugin fallback; ADR-0002 verdict.
- [x] **P1.06 — G-03 reader spike and verdict.** Golden corpus seed, sandboxed iframe + DOMPurify + CSP snapshots on all engines, escape probes, fuzz smoke; ADR-0003 verdict.
- [x] **P1.07 — G-04 composer bake-off.** TipTap vs Lexical: paste hygiene, IME, RTL, CID images, typing ≤30 ms on a huge quoted thread; verdict in ADR-0004.

### Kabul kriterleri
- ADR-0001…0004 state pass, fail + fallback, or "pending MV-01" with numbers; no native code (I-01).

### Doğrulama
```bash
npm run verify:task -- spikes/G-01
npm run docs:check
```

### Artifact'ler
`spikes/G-01…G-04/`, `docs/benchmarks/*`, ADR-0001…0004.

### Riskler
Mobile WebView speed; OPFS on WKWebView.

### Handoff
Verdicts fix P4/P6 stack choices.
