#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# infra/scripts/verify.sh — layered verification entry point for ToWhom.
#   K1: npm run verify:task -- [paths…]   narrowest check for the current change
#   K2: npm run verify:batch              full local set (merge gate, together with verify:smoke)
#       npm run verify:batch -- rust      only the named lanes (gates, rust, client) — the CI jobs
#       npm run verify:batch -- --since <sha> [lanes…]   scoped K2: only what changed since <sha> (affected.py);
#                                          an unknown path makes it full. Full suite: no --since (nightly layer).
# Output is deliberately short: one line per step (PASS/FAIL/SKIP) and, for a failing step,
# the last 40 log lines. Logs go to a mktemp -d directory (respects TMPDIR); kept only on failure.
# Contract: docs/development/verification.md
set -uo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$ROOT" || exit 1

mode=${1:-}
shift || true
[ "${1:-}" = "--" ] && shift

# Pinned toolchains (Node, pnpm, Rust) first on PATH; `npm run toolchain:check` proves the pins.
eval "$(python3 infra/scripts/toolchain.py env 2>/dev/null)" || true

logdir=$(mktemp -d -t towhom-verify.XXXXXX) || { echo "FAIL verify — cannot create a temp dir"; exit 1; }
start=$SECONDS

# Step results go to a per-lane file so lanes can run as parallel background jobs (batch mode):
#   $logdir/<lane>.summary  one PASS/FAIL/SKIP line per step, in step order
#   $logdir/<lane>.tails    the last 40 log lines of each failing step
lane=main
run() {
  local name=$1; shift
  local t0=$SECONDS log="$logdir/${name//[^a-zA-Z0-9]/_}.log"
  if "$@" >"$log" 2>&1; then
    echo "PASS $name ($((SECONDS - t0))s)" >>"$logdir/$lane.summary"
  else
    echo "FAIL $name ($((SECONDS - t0))s)" >>"$logdir/$lane.summary"
    { echo "── $name (last 40 lines) ──"; tail -n 40 "$log"; } >>"$logdir/$lane.tails"
  fi
}
skip() { echo "SKIP $1 — $2" >>"$logdir/$lane.summary"; }
broken() { echo "FAIL $1 — $2" >>"$logdir/$lane.summary"; }
have() { command -v "$1" >/dev/null 2>&1; }

# A component exists once its manifest exists; from then on a missing tool or script is a FAIL.
rust_present() { [ -f backend/Cargo.toml ]; }
ts_present() { [ -f pnpm-workspace.yaml ]; }
client_has_script() {  # $1 = script name in apps/client/package.json
  [ -f apps/client/package.json ] &&
    python3 -c 'import json,sys; sys.exit(0 if sys.argv[1] in (json.load(open("apps/client/package.json")).get("scripts") or {}) else 1)' "$1"
}

cargo_step() {  # name, cargo args…
  local name=$1; shift
  if ! rust_present; then skip "$name" "backend not present yet (TODO P4)"
  elif ! have cargo; then broken "$name" "backend/Cargo.toml exists but cargo is not installed"
  else run "$name" cargo "$@" --manifest-path backend/Cargo.toml "${CARGO_TAIL[@]}"; fi
}

pnpm_step() {  # script name in apps/client (run in every workspace package that has it)
  local s=$1
  if ! ts_present; then skip "pnpm $s" "client not present yet (TODO P4)"
  elif ! have pnpm; then broken "pnpm $s" "pnpm-workspace.yaml exists but pnpm is not installed"
  elif ! client_has_script "$s"; then broken "pnpm $s" "apps/client/package.json has no \"$s\" script"
  else run "pnpm $s" pnpm -r run "$s"; fi
}

case "$mode" in
  task)
    if ! changed=$( { git diff --name-only HEAD; git ls-files --others --exclude-standard; } 2>/dev/null | sort -u); then
      changed=$(git ls-files -co --exclude-standard)
    fi
    all=$(printf '%s\n' "$changed" "$@" | sed '/^$/d' | sort -u)
    grep -q '\.md$' <<<"$all" && run "docs:check" npm run -s docs:check
    grep -q '^docs/blueprint/' <<<"$all" && run "blueprint:check" npm run -s blueprint:check
    grep -qE '^infra/(scripts|perf|observability)/|^docs/benchmarks/performance-budget\.md$|^apps/client/e2e/perf-gate\.ts$|^docs/operations/runbooks\.md$' <<<"$all" &&
      run "gates:test" npm run -s gates:test
    grep -q '^\.github/' <<<"$all" && run "ci:guard" npm run -s ci:guard
    grep -qE '^(contracts/|apps/client/src/generated/|backend/crates/server-api/src/generated\.rs$|infra/scripts/openapi_gen\.py$)' <<<"$all" &&
      run "contracts:check" npm run -s contracts:check
    grep -qE '^(apps/client/src/i18n/locales/|infra/scripts/i18n_check\.py$)' <<<"$all" &&
      run "i18n:check" npm run -s i18n:check
    grep -qE '(^|/)(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|Cargo\.toml|Cargo\.lock)$|^infra/supply-chain\.json$|^infra/scripts/supply_chain\.py$' <<<"$all" &&
      run "lockfiles:check" npm run -s lockfiles:check
    grep -qE '(^|/)(package-lock\.json|pnpm-lock\.yaml|Cargo\.lock)$|^tools/license-audit/' <<<"$all" &&
      run "license:audit" npm run -s license:audit
    run "invariants:check" npm run -s invariants:check
    run "arch:check" npm run -s arch:check  # I-05/I-11 crate graph + client features (P4.11), cheap → always
    grep -qE '^(backend/.+/src/|apps/|tests/security(/|$))' <<<"$all" &&
      run "security:check" npm run -s security:check  # P17.05: SAST + secret history + security registry
    if contracts=$(grep -E '^contracts(/|$)' <<<"$all"); then  # P25.02: both sides that run a contract's example files
      mapfile -t contracts <<<"$contracts"
      if ! readers=$(python3 infra/scripts/affected.py --readers "${contracts[@]}"); then broken "contract readers" "affected.py --readers failed"; fi
      while IFS= read -r p; do [ -z "$p" ] || set -- "$@" "$p"; done <<<"$readers"
    fi
    if [ $# -eq 0 ]; then
      skip "narrow test" "no paths given (npm run verify:task -- <path>)"
    fi
    crates=() crate_specs=()
    client_paths=()
    for p in "$@"; do
      case "$p" in
        backend/crates/*|backend/bin/*)  # package name = directory name (backend/README.md)
          crate=${p#backend/*/}; crate=${crate%%/*}
          if ! rust_present; then skip "cargo test -p $crate" "backend not present yet (TODO P4)"
          elif ! have cargo; then broken "cargo test -p $crate" "cargo is not installed"
          # select the member by its path spec: a bare name can be ambiguous (crates/mime vs registry mime)
          else kind=${p#backend/}; kind=${kind%%/*}; spec="path+file://$PWD/backend/$kind/$crate"
               case " ${crate_specs[*]} " in *" $spec "*) ;; *) crates+=("$crate"); crate_specs+=(-p "$spec") ;; esac; fi ;;
        apps/client/*) client_paths+=("${p#apps/client/}") ;;  # one run for all of them, below
        apps/shell-*/*)  # a shell package (P6.08): its own "test" script in the pnpm workspace
          pkg=${p#apps/}; pkg=${pkg%%/*}
          if ! ts_present || [ ! -f "apps/$pkg/package.json" ]; then broken "shell test $pkg" "apps/$pkg/package.json does not exist"
          elif ! have pnpm; then broken "shell test $pkg" "pnpm is not installed"
          elif ! python3 -c 'import json,sys; sys.exit(0 if "test" in (json.load(open(sys.argv[1])).get("scripts") or {}) else 1)' "apps/$pkg/package.json" 2>/dev/null; then
            broken "shell test $pkg" "apps/$pkg/package.json has no \"test\" script"
          else run "shell test $pkg" pnpm --filter "$pkg" run test; fi ;;
        spikes/*|tools/*)  # a spike or repo tool: its own package.json "test" script
          top=${p%%/*}; spike=${p#*/}; spike=$top/${spike%%/*}; kind=${top%s}
          if [ ! -d "$spike" ]; then broken "$kind test $spike" "$spike does not exist"
          elif ! python3 -c 'import json,sys; sys.exit(0 if "test" in (json.load(open(sys.argv[1])).get("scripts") or {}) else 1)' "$spike/package.json" 2>/dev/null; then
            broken "$kind test $spike" "$spike/package.json has no \"test\" script"
          else run "$kind test $spike" npm --prefix "$spike" run -s test; fi ;;
        tests/load/*|tests/chaos/*|tests/drill/*)  # P17.01/P17.04: a suite is a [[test]] of the backend package declaring it
          if ! rust_present; then skip "suite $p" "backend not present yet (TODO P4)"
          elif ! have cargo; then broken "suite $p" "cargo is not installed"
          elif ! suites=$(python3 infra/scripts/affected.py --suite "$p"); then
            broken "suite $p" "no backend Cargo.toml declares a [[test]] for $p"
          else
            while IFS=$'\t' read -r dir name; do
              case " ${suites_run:-} " in *" $dir:$name "*) continue ;; esac
              suites_run="${suites_run:-} $dir:$name"
              run "cargo test -p ${dir##*/} --test $name" cargo test --manifest-path backend/Cargo.toml -p "path+file://$PWD/$dir" --test "$name"
            done <<<"$suites"
          fi ;;
        tests/security|tests/security/*)  # P17.05: the directory itself (the documented K1 command) or a file in it: the suite's proofs, then every §17.1 security class's evidence (security.py run)
          case " ${suites_run:-} " in *" security "*) continue ;; esac
          suites_run="${suites_run:-} security"
          run "security:suite" npm run -s security:suite ;;
        *) : ;;  # docs/infra paths are covered by the gates above
      esac
    done
    # Every named crate once, however many of its files are named: built one by one, their test binaries then run
    # several at a time (rust_tests.py, as in K2).
    [ ${#crates[@]} -gt 0 ] && run "cargo test -p ${crates[*]}" \
      python3 infra/scripts/rust_tests.py --each --manifest-path backend/Cargo.toml "${crate_specs[@]}"
    if [ ${#client_paths[@]} -gt 0 ]; then  # P17.37: one vitest run: the test files that import a path, or are one
      n="client tests (${#client_paths[@]} paths)"
      if ! ts_present || [ ! -f apps/client/package.json ]; then skip "$n" "client not present yet (TODO P4)"
      elif ! have pnpm; then broken "$n" "pnpm is not installed"
      elif ! client_has_script test; then broken "$n" "apps/client/package.json has no \"test\" script"
      else run "$n" pnpm --filter client exec vitest related --run --passWithNoTests "${client_paths[@]}"; fi
    fi
    ;;
  batch)
    # Three independent lanes run in parallel; inside a lane the steps run in order. Budget ≤ ~10 min
    # (VERIFY_BUDGET_S, default 600): an overrun prints OVER BUDGET and becomes a chore(test) TODO task.
    # Scoped K2 (--since <sha>): affected.py maps the changed files to gates, crates and client steps; a step
    # outside the scope prints SKIP "untouched since <sha>". AFF_FULL=1 (unknown path, git error) = full batch.
    since="" named=()
    while [ $# -gt 0 ]; do
      case "$1" in
        --since) since=${2:-}; shift 2 || shift ;;
        --since=*) since=${1#--since=}; shift ;;
        --) shift ;;
        *) named+=("$1"); shift ;;
      esac
    done
    AFF_FULL=1
    if [ -n "$since" ]; then
      if aff=$(python3 infra/scripts/affected.py --since "$since" 2>"$logdir/affected.err"); then
        eval "$aff"
      else
        AFF_FULL=1 AFF_REASON="affected.py failed: $(tail -n 1 "$logdir/affected.err")"
      fi
      if [ "$AFF_FULL" = 1 ]; then
        echo "SCOPE full — since ${since:0:12}: ${AFF_REASON:-}"
      else
        echo "SCOPE since ${since:0:12}: ${AFF_FILES} files · gates: ${AFF_GATES} · rust: ${AFF_RUST} · client: $([ "$AFF_CLIENT" = 1 ] && echo "tests=${AFF_CLIENT_TESTS} build=${AFF_CLIENT_BUILD}" || echo none)${AFF_SHELLS:+ · shells: $AFF_SHELLS}${AFF_TOOLS:+ · tools: $AFF_TOOLS}"
      fi
    fi
    scoped() { [ "$AFF_FULL" != 1 ]; }
    untouched() { skip "$1" "untouched since ${since:0:12} (scoped K2)"; }
    gate() {  # gate NAME CMD… — runs unless the scope leaves it out
      local name=$1; shift
      if scoped && [[ " $AFF_GATES " != *" $name "* ]]; then untouched "$name"; else run "$name" "$@"; fi
    }
    lane_gates() {
      gate "docs:check" npm run -s docs:check
      gate "blueprint:check" npm run -s blueprint:check
      gate "invariants:check" npm run -s invariants:check
      gate "arch:check" npm run -s arch:check            # I-05/I-11: crate graph + client feature boundaries (P4.11)
      gate "ci:guard" npm run -s ci:guard
      gate "gates:test" npm run -s gates:test
      gate "contracts:check" npm run -s contracts:check  # I-16: contract lint + regenerate-and-diff of both clients
      gate "i18n:check" npm run -s i18n:check            # I-14: EN/TR key parity, non-empty values, placeholders
      gate "lockfiles:check" npm run -s lockfiles:check  # I-13: lockfiles present, tracked and in sync (P4.10)
      gate "vulns:check" npm run -s vulns:check          # I-13: no known advisory (OSV) in a locked package (P4.10)
      gate "license-audit test" npm --prefix tools/license-audit run -s test  # I-13: the audit's own red proofs
      gate "security:check" npm run -s security:check    # P17.05: SAST rules, secrets in history, security registry
      if scoped; then
        for t in ${AFF_TOOLS:-}; do run "tool test $t" npm --prefix "$t" run -s test; done
      fi
    }
    lane_rust() {  # clippy and test share target/, so they stay sequential; rust_tests.py runs the test binaries in parallel
      local pk=(--workspace)
      if scoped; then
        if [ "$AFF_RUST" = none ]; then
          for n in "cargo fmt --check" "cargo clippy" "cargo test"; do untouched "$n"; done
          return
        fi
        # changed crates plus every workspace crate that depends on them (reverse closure, affected.py)
        # AFF_RUST_PKGS = path specs (path+file://<dir>): a bare crate name can be ambiguous with a registry crate
        [ "$AFF_RUST" != all ] && { pk=(); for p in ${AFF_RUST_PKGS:-$AFF_RUST}; do pk+=(-p "$p"); done; }
      fi
      CARGO_TAIL=(--all -- --check);                         cargo_step "cargo fmt --check" fmt
      # --locked: a Cargo.lock that does not match the manifests fails instead of being rewritten (P4.10)
      CARGO_TAIL=(--locked "${pk[@]}" --all-targets -- -D warnings); cargo_step "cargo clippy" clippy
      # P17.26: cargo builds the test binaries, rust_tests.py runs them several at a time (doctests included)
      if ! rust_present || ! have cargo; then CARGO_TAIL=(); cargo_step "cargo test" test  # its SKIP / FAIL line
      else run "cargo test" python3 infra/scripts/rust_tests.py --manifest-path backend/Cargo.toml --locked "${pk[@]}"; fi
    }
    lane_client() {  # fresh checkout → frozen install first; vitest runs files in worker threads (vite.config.ts)
      if scoped && [ "$AFF_CLIENT" != 1 ]; then
        for n in "pnpm install" "license:audit" "pnpm lint" "pnpm typecheck" "pnpm test" "pnpm build" "bundle:check"; do untouched "$n"; done
        return
      fi
      if ! ts_present; then skip "pnpm install" "client not present yet (TODO P4)"
      elif ! have pnpm; then broken "pnpm install" "pnpm-workspace.yaml exists but pnpm is not installed"
      else run "pnpm install" pnpm install --frozen-lockfile --prefer-offline; fi
      if scoped && [ "$AFF_LICENSE" != 1 ]; then untouched "license:audit"
      else run "license:audit" npm run -s license:audit; fi  # I-13: needs node_modules for pnpm licenses (P4.10)
      pnpm_step lint
      pnpm_step typecheck
      if ! scoped || [ "$AFF_CLIENT_TESTS" = all ]; then pnpm_step test
      elif [ "$AFF_CLIENT_TESTS" = related ]; then
        # vitest's module graph: only the test files that import a changed file (config/package.json → all)
        if ! have pnpm; then broken "pnpm test" "pnpm is not installed"
        else run "pnpm test" pnpm --filter client exec vitest run --changed "$since" --passWithNoTests; fi
      else untouched "pnpm test"; fi
      if scoped; then
        for sh in ${AFF_SHELLS:-}; do run "shell test $sh" pnpm --filter "$sh" run test; done
      fi
      if ! scoped || [ "$AFF_CLIENT_BUILD" = 1 ]; then
        pnpm_step build
        if ts_present; then run "bundle:check" npm run -s bundle:check; fi  # §16.1 entry bundle budget (P4.10)
      else untouched "pnpm build"; untouched "bundle:check"; fi
    }
    lanes=(gates rust client)
    if [ ${#named[@]} -gt 0 ]; then  # `batch rust` runs only the named lanes (one CI job per lane, P4.12)
      for l in "${named[@]}"; do
        case " ${lanes[*]} " in *" $l "*) ;; *) echo "unknown lane: $l (lanes: ${lanes[*]})" >&2; rm -rf "$logdir"; exit 2 ;; esac
      done
      lanes=("${named[@]}")
    fi
    pids=()
    for l in "${lanes[@]}"; do ( lane=$l; "lane_$l" ) & pids+=($!); done
    wait "${pids[@]}"
    ;;
  *)
    echo "usage: verify.sh task [paths…] | batch [--since <sha>] [gates|rust|client…]" >&2
    rm -rf "$logdir"
    exit 2
    ;;
esac

order=(main)
[ "$mode" = batch ] && order=(main "${lanes[@]}")
for l in "${order[@]}"; do [ -f "$logdir/$l.tails" ] && cat "$logdir/$l.tails"; done
for l in "${order[@]}"; do [ -f "$logdir/$l.summary" ] && cat "$logdir/$l.summary"; done
fail=0
grep -qs '^FAIL' "$logdir"/*.summary && fail=1
if [ "$mode" = batch ]; then
  total=$((SECONDS - start)) budget=${VERIFY_BUDGET_S:-600}
  echo "TOTAL verify:batch ${total}s (budget ${budget}s)"
  [ "$total" -gt "$budget" ] &&
    echo "OVER BUDGET verify:batch ${total}s > ${budget}s — parallelize, and record a chore(test) TODO task"
fi
# Keep backend/target under its size limit (TOWHOM_TARGET_MAX_GB, default 20): prints a line only when it acts
# or when cargo holds the target; never changes the result.
[ -f infra/scripts/prune_target.py ] && { python3 infra/scripts/prune_target.py || true; }
if [ "$fail" -ne 0 ]; then
  echo "logs: $logdir"
else
  rm -rf "$logdir"
fi
exit "$fail"
