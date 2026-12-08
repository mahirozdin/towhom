# G-02 local store: SQLite WASM + FTS5 + OPFS

> Last updated: 2026-12-08 — P1.05
> Source: [ADR-0002](../adr/0002-local-store.md) (pending evidence G-02), [performance budget](performance-budget.md), TODO P1.04 · Owner of: the setup, commands and numbers of the G-02 store spike (persistence, quota, eviction, 100k-row timings)

**Question (part of G-02):** does SQLite compiled to WASM, with FTS5, in a dedicated Worker, persisted to OPFS, work
in Chromium, Firefox, WebKit, Electron and Android WebView — does the data survive a relaunch, what quota do we get,
what happens after eviction, and how fast are a 100k-row list and a local search? Tokenizer, encryption and the
ADR-0002 verdict are P1.05; iOS/Safari run through the [Apple run kit](g01-apple-run-kit.md) (MV-01).

## Setup

- Spike: `spikes/G-01/` (the same single `vite build`; the store is `src/store/`). Official
  `@sqlite.org/sqlite-wasm` 3.54.1-build1 (Apache-2.0 wrapper, SQLite public domain; FTS5 compiled in), 879 KB wasm.
- VFS: **`opfs-sahpool`** in a dedicated module Worker. It needs no `SharedArrayBuffer`, so no COOP/COEP headers:
  the bundle runs unchanged from `http://127.0.0.1`, Electron `app://` and Capacitor `https://localhost`. It needs
  `FileSystemFileHandle.createSyncAccessHandle` in the Worker.
- Schema (`src/store/schema.ts`): `messages` (id, sender, subject, snippet, date, unread) + index on
  `(date DESC, id DESC)`; `fts_messages` external-content FTS5 over subject, snippet, sender with the
  **provisional** tokenizer `unicode61 remove_diacritics 2` (choice is P1.05); `meta` (launch counter, seeded rows).
  User text is quoted term by term before `MATCH`, so FTS5 syntax in a query is searched literally.
- Corpus: the 100,000 synthetic rows of P1.02 (`rows.ts`, English + Turkish words, never real mail), inserted in
  transactions of 5,000, then `fts_messages('rebuild')`. DB file 26.7 MiB.
- Each launch: `persisted()`, `persist()` (raced against 3 s — Firefox answers with a prompt that never resolves
  headless), `estimate()` before/after, then the Worker opens the store; if it does not hold 100k seeded rows it
  (re)seeds; it runs the query benchmark (5 repetitions, median and max) and increments the launch counter.
- **Three launches per surface on one profile:** *fresh* (empty profile → seed), *reuse* (relaunch → rows must be
  there, counter = 1, no re-seed), *wipe* (simulated eviction: the store is wiped — browsers `?wipe=1` →
  `wipeFiles()`; Android `pm clear` = app data cleared → the store must detect an empty DB and rebuild).
- Queries: count; unread count (no index, full scan); first list page (50 rows newest first); deep page
  (`OFFSET 50000`); FTS top 50 by bm25 joined to the list columns for `fox` (57k hits), `invoice` (12.6k),
  `çiçek` and `cicek` (56.7k each), `toplantı notları` (12.4k).

## Commands

| Step | Command |
|---|---|
| Chromium, Firefox, WebKitGTK (three launches each) | `node spikes/G-01/scripts/g02-engines.mjs [chromium firefox webkit]` (after a build) |
| Android (machine with the emulator/device; needs adb + APK) | `ADB=<adb> ANDROID_SERIAL=<serial> bash spikes/G-01/scripts/measure-android-g02.sh <app-debug.apk> > g02.log` then `node spikes/G-01/scripts/g02-engines.mjs --summarize g02.log` |
| K1 (Node store logic, tokenizer bake-off, encrypted store, Chromium + Firefox three launches, Electron two launches) | `npm run verify:task -- spikes/G-01/scripts/test.mjs` |
| Tokenizer bake-off + encrypted store under Node only (P1.05) | `node spikes/G-01/scripts/g02-search-units.mjs` (from `spikes/G-01`) |

## Environment

| Field | Linux runs | Android run |
|---|---|---|
| Host | Intel Xeon W-2295, 40 GB RAM, Ubuntu 26.04.1, mains power, host load not controlled | Apple M4 Mac mini, macOS 27.0.1 |
| Runtime | Chrome for Testing 156.0.8078.4 headless; Firefox 161.0 (snap) headless; WebKitGTK 2.52.6 MiniBrowser under Xvfb; Electron 45.6.1 under Xvfb (`--no-sandbox`, host restricts userns) | Emulator `SDK37_PlayServices_Main_Emulator`, API 37, arm64; WebView 156.0.8078.47; Capacitor 9.1.1 debug APK |
| Build | P1.04 commit, single `vite build` | same |
| Cache | fresh / reuse / wipe as above; throwaway profiles | same, via `pm clear` |

## Results (2026-12-08)

Warm numbers are from the *reuse* launch (median of 5; max in brackets). Seed = 100k inserts + FTS rebuild.

| Surface | Verdict | Seed insert + FTS | Open (warm) | First page | Deep page | Unread count | Search `invoice` | Search `fox` | `persist()` | Quota |
|---|---|---|---|---|---|---|---|---|---|---|
| Chromium 156 (headless) | **pass** | 1,913–2,659 + 449–1,167 ms | 12 ms | 0.5 ms | 2.6 ms | 10.5 ms | 13.2–13.7 ms | 61.6–64.2 ms (max 81) | denied | ~10,270 MB |
| Firefox 161 (headless) | **pass** | 1,989–2,104 + 655–696 ms | 170 ms | 1 ms | 3 ms | 12 ms (max 52) | 15–16 ms | 77–78 ms (max 213) | timeout (prompt) | 10,240 MB |
| Electron 45 (Linux) | **pass** (2 launches: fresh, reuse) | 1,880 + 438 ms | 9 ms | 0.4 ms | — | — | 14 ms | — | granted | ~64,060 MB |
| Android WebView 156 (emulator, M4 host) | **pass** | 810–828 + 233–239 ms | 11 ms | 0.3 ms | 1.6 ms | 3.7 ms | 7.4 ms | 34.9 ms (max 51) | denied | 6,182 MB |
| WebKitGTK 2.52 MiniBrowser | **fail** | — | — | — | — | — | — | — | denied | 1,000 MB |

In every passing surface: FTS5 present, 100k rows seeded on the fresh profile, the relaunch found all 100k rows
without re-seeding (launch counter 1), the wiped/cleared store was detected as empty and rebuilt (counter 0),
row 4242 read back equal to the generator. `çiçek` and `cicek` return the same 56,670 hits (diacritics folded).

**Verdicts against the [TARGET] budget** (not reference devices):

- *Warm local inbox list ≤ 50 ms (100k rows, first visible rows):* the store query is 0.3–1 ms on every passing
  surface; open of the persisted store 9–170 ms (Firefox slowest). The budget also includes Worker start and
  render; measured end to end in P6.
- *Local simple search ≤ 100 ms (100k, top 50):* pass on every passing surface, worst case the broad term `fox`
  (57% of rows match, bm25 rank sort) at 62–78 ms median, single max 213 ms in Firefox. Selective terms 7–16 ms.
- *Persistence:* pass everywhere it runs. **Eviction:** storage is best-effort in Chromium, Android WebView
  (persist denied) and Firefox (no answer without a user prompt); only Electron grants `persist()`. After a
  wipe/app-data clear the store rebuilds — the "cache is rebuildable" rule of ADR-0002 is what makes this safe.
- *Quota:* ≥ 6 GB on every surface — about 230× the 26.7 MiB of 100k metadata rows; bodies are the real budget (P6).
- **WebKitGTK fails, and is not a product surface:** the GTK port ships the Storage API and OPFS switched off;
  with `--features=+FileSystem,+AccessHandle,+StorageAPI,+StorageAPIEstimate` the Worker still gets
  `NotSupportedError: Backend does not support this operation` from `createSyncAccessHandle`. Safari and WKWebView
  ship sync access handles (the P1.03 OPFS probe passed in the iOS 27.2 simulator and macOS); **iOS/Safari with
  SQLite: pending MV-01** (the page already runs the store after the OPFS probe and logs `G02_STORE`).

## Findings and caveats

- The Android emulator ran on an M4 host and was faster than the Linux Xeon browsers; it is **not** the reference
  mid-range Android (MV-07). Expect slower seed and search there; the seed only happens on first sync/eviction.
- Seeding 100k rows blocks only the Worker (≈ 1–3 s + FTS build); the UI thread stays free.
- The unread count is a full scan (no index, 3.7–12 ms); a partial index lands with the real schema in P6.
- Headless Firefox never resolves `persist()` (permission prompt); a real profile shows the prompt.
- `navigator.storage.estimate()` usage lags in Chromium (0 MB before open on a populated profile).
- Dependency added to the spike only: `@sqlite.org/sqlite-wasm` 3.54.1-build1 (Apache-2.0).

## P1.05 tokenizer and encryption

Code: `src/store/searchText.ts` (tokenizer), `src/store/secureStore.ts` (row encryption + hashed contentless FTS5),
`src/store/keyStore.ts` (non-extractable keys in IndexedDB), the `secure` part of the store Worker report, and
`scripts/g02-search-units.mjs` (Node checks). Decisions: [ADR-0002](../adr/0002-local-store.md).

**Tokenizer bake-off** (SQLite WASM 3.54.1 under Node 24, in-memory; 13 hand-written rows in Turkish, English,
Chinese, Japanese, Korean; 44 queries whose expected rows were written by hand from the rule "case-insensitive with
Turkish ı/İ as i, Latin diacritics ignored, CJK as substrings, kana voicing kept"):

| Candidate | Cases | Misses |
|---|---|---|
| `unicode61` (default `remove_diacritics 1`) | 30/44 | `kırmızı`/`Kırmızı`→`KIRMIZI`, `ıstanbul`, `sik`/`SIK`→`Sık`, `ılık`, `toplanti notlari`, every CJK word inside a run (`東京`, `議事録`, `会議`, `京`, `北京`, `协议`, `旅行`) |
| `unicode61 remove_diacritics 2` (P1.04) | 30/44 | same as above |
| `trigram remove_diacritics 1` | 28/44 | the Turkish ı misses above plus all 1–2 character CJK / Hangul words (`東京`, `合作`, `서울`, `회의`) |
| **app fold + CJK per character + `unicode61 remove_diacritics 0` (chosen)** | **44/44** | — |

**Encrypted store** (AES-GCM-256 row blobs, HMAC-SHA-256 80-bit token hashes in a contentless FTS5 table, keys
non-extractable in IndexedDB). Node (3,013 rows): the hashed index returns exactly the plain index's rows for all 48
queries; the file is 1,016 KiB vs 1,040 KiB plain; 10/10 probe words are found in the plain file and 0/10 (plain,
folded or tokenized) in the encrypted one; with another key nothing is found and no row decrypts; a blob moved to
another row id is rejected. Browser engines, three launches on one profile (fresh → key created and 100k rows
encrypted; reuse → same key, canary decrypts, no re-seed; wipe → key dropped, new key, rebuild):

Two K1 runs on 2026-12-08; host load not controlled — the second run was loaded (its *plain* P1.04 store
numbers in the same launches were 2–3× the P1.04 table: Chromium seed 5.6 s, `fox` 148 ms; Firefox `fox` 213 ms).
Ranges are run 1 – run 2 (run 1 measured Chromium only).

| Surface | Verdict | Seed 100k (WebCrypto + SQLite) | File | Key load (warm) | First page (decrypt 50) | `invoice` (12.6k hits) | `toplantı notları` (12.4k) | `fox` (57k) | `cicek` (57k) | Probe words in file |
|---|---|---|---|---|---|---|---|---|---|---|
| Chromium 156 (headless) | **pass** | 7.5 s (4.3 + 3.2) – 21.8 s (12.3 + 9.6) | 33.6 MiB | 4.5–11 ms | 1.1–2.4 ms | 15–33 ms | 17–52 ms | 66–107 ms | 66–152 ms | 0 |
| Firefox 161 (headless) | **pass** | 27.3 s (15.5 + 11.7) | 33.6 MiB | 7 ms | 3 ms | 51 ms | 37 ms | 112 ms | 187 ms | 0 |
| Electron 45 (Linux; fresh + reuse) | **pass** | 19.4 s (8.9 + 10.5) | 33.6 MiB | 27 ms | 1.9 ms | 55 ms | 20 ms | 113 ms | 99 ms | 0 |
| Android WebView, iOS/Safari | **NOT RUN** in P1.05 (Mac mini emulator; iOS = MV-01) | | | | | | | | | |

Against the [TARGET] budget (not reference devices): the decrypted first page stays far under 50 ms; selective
searches (12k hits) are 15–55 ms, under 100 ms; broad terms matching 57% of all rows take 66–107 ms on a quiet
host and up to 187 ms on the loaded one — the same order as the plain index on the same launches (bm25 over 57k
hits dominates; hashing the query and decrypting 50 hits add ≈ 1–3 ms). Ranking very broad terms is left to the search
work (P11); it is not an encryption cost. Seeding costs ≈ 2.5–3.5× the plain store (once per first sync or rebuild, in
the Worker).

Hit counts equal the plain store (`invoice` 12,573; `fox` 57,189; `toplantı notları` 12,399; `cicek` 56,670), with
33,381 distinct tokens hashed. Electron `safeStorage` (main process, Linux under Xvfb): `isEncryptionAvailable() = false`,
backend `gnome_libsecret` (no keyring daemon in the session) — on such a desktop the app falls back to the IndexedDB
baseline and says so; macOS (Keychain) and Windows (DPAPI) are not measured here.

Caveats: the hashed index reveals token frequency and co-occurrence; no prefix search; recall-first Turkish folding
(`sık` also finds `sik`); scripts without spaces other than CJK (Thai, Khmer) are not segmented yet (open for the search work, P11).
