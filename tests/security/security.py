#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""ToWhom security suite (blueprint §17.1 security class, P17.05). Guide: tests/security/README.md.

  security.py check
      tests/security/registry.json names every §17.1 security class (SAST, dependency and secret scanning, tenant
      and agent scopes, SSRF/rebinding, webhook replay, signatures, credential vault, log and backup leaks,
      penetration test) exactly once; a covered class has evidence, a pending or manual one names its open TODO
      task or manual row; every gate is an npm script, every scan is known, every cargo evidence names an existing
      package, test target and test function. Then the scans below run.
  security.py scan
      SAST: the repository's own rules over backend and client sources (TLS verification off, SQL text built at
      run time, sockets outside the egress guard, shell commands, weak hashes, stdout printing in libraries,
      eval, HTML sinks, unsafe Electron preferences, postMessage to any origin); a reviewed exception is a
      registry `sast_allow` entry with a reason and a maximum count. Secret history: the INV-SECRETS patterns over
      every line ever added on HEAD's history (the tree itself is invariants:check).
  security.py run [--offline] [--final]
      check + scan, then every class's evidence: gates (`npm run -s <gate>`; --offline skips the network ones and
      reports them NOT RUN) and cargo tests (exactly the named tests; fewer passed than named is a failure). Prints
      PASS / FAIL / PENDING / MANUAL per class. --final (GA, P17.10) also fails while a class is pending or manual.

Options: --root DIR (default: the repository). Exit: 0 pass · 1 violation · 2 input/tool error.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
REGISTRY = 'tests/security/registry.json'
SCHEMA = 'towhom.security-suite/1'
TODO = 'TODO.md'
STATUSES = ('covered', 'pending', 'manual')
# The §17.1 security class, one registry entry each (blueprint line "Security: SAST, dependency and secret
# scanning, tenant and agent scope tests, SSRF/rebinding, webhook replay, credential-vault access tests, log and
# backup leak scans, penetration test before GA"; "signatures verified" from TODO P17.05).
CLASSES = ('sast', 'dependency-scan', 'secret-scan', 'tenant-scopes', 'agent-scopes', 'ssrf-rebinding',
           'webhook-replay', 'signatures', 'vault-access', 'log-leaks', 'backup-leaks', 'pen-test')
SCANS = ('sast', 'secrets-history')
SELF_TEST = 'tests/security/test_security.py'


class InputError(Exception):
    """The tool cannot give a verdict (exit 2)."""


def read(root: str, path: str) -> str:
    try:
        with open(os.path.join(root, path), encoding='utf-8') as f:
            return f.read()
    except OSError as e:
        raise InputError(f'{path}: {e}') from e


def registry(root: str) -> dict:
    try:
        reg = json.loads(read(root, REGISTRY))
    except ValueError as e:
        raise InputError(f'{REGISTRY}: {e}') from e
    if reg.get('schema') != SCHEMA or not isinstance(reg.get('classes'), list):
        raise InputError(f'{REGISTRY}: not a {SCHEMA} registry')
    return reg


def open_items(todo: str) -> set[str]:
    tasks = set(re.findall(r'^- \[ \] (?:\S+ )?\*\*(P\d+\.\d+) —', todo, re.M))
    rows = {m.group(1) for m in re.finditer(r'^\| ((?:MV|M)-?\d+) \|.*\| OPEN \|\s*$', todo, re.M)}
    return tasks | rows


# ── SAST ────────────────────────────────────────────────────────────────────────────────────────────────

RUST_SRC = re.compile(r'^backend/.+/src/.+\.rs$')
RUST_LIB = re.compile(r'^backend/crates/[^/]+/src/(?!bin/|main\.rs$).+\.rs$')
CLIENT_SRC = re.compile(r'^apps/[^/]+/(?:src|packaging|scripts)/.+\.(?:ts|tsx|js|cjs|mjs)$')
SHELL_ANY = re.compile(r'^apps/shell-[^/]+/(?!tests/|e2e/|node_modules/).+\.(?:ts|js|cjs|mjs|json)$')
TEST_FILE = re.compile(r'(\.test\.[cm]?[jt]sx?$|/tests/|/e2e/)')

# (id, files the rule reads, pattern, why it is a finding)
RULES = [
    ('RS-TLS-OFF', RUST_SRC,
     re.compile(r'danger_accept_invalid_(?:certs|hostnames)|NoCertificateVerification|impl\s+(?:\w+::)*ServerCertVerifier\s+for|\.dangerous\(\)'),
     'certificate or hostname verification switched off'),
    ('RS-RAW-SQL', RUST_SRC, re.compile(r'AssertSqlSafe\('),
     'SQL text built at run time (injection risk): bind parameters, or review and allowlist the fixed identifiers'),
    ('RS-RAW-SOCKET', RUST_SRC,
     re.compile(r'TcpStream::connect|UdpSocket::bind|lookup_host|to_socket_addrs|\breqwest\b|\bureq\b|hyper_util::client'),
     'outbound socket or resolver outside the egress guard (SSRF/rebinding, I-03 egress isolation)'),
    ('RS-SHELL', RUST_SRC, re.compile(r'Command::new\(\s*"(?:sh|bash|zsh|cmd|cmd\.exe|powershell)"'),
     'command run through a shell'),
    ('RS-WEAK-HASH', RUST_SRC, re.compile(r'\b(?:md5|sha1)::|\bMd5\b|\bSha1\b'),
     'MD5/SHA-1 in product code'),
    ('RS-PRINT', RUST_LIB, re.compile(r'\b(?:e?println|e?print|dbg)!\('),
     'stdout/stderr printing in library code bypasses the redacted log allowlist (I-06, I-10)'),
    ('TS-EVAL', CLIENT_SRC, re.compile(r'(?<![\w.])eval\(|new\s+Function\(|set(?:Timeout|Interval)\(\s*[\'"`]'),
     'code built from a string'),
    ('TS-HTML-SINK', CLIENT_SRC,
     re.compile(r'dangerouslySetInnerHTML|\.(?:inner|outer)HTML\s*\+?=|insertAdjacentHTML\(|document\.write(?:ln)?\('),
     'HTML sink outside the sandboxed reader (XSS)'),
    ('TS-ELECTRON-PREFS', SHELL_ANY,
     re.compile(r'nodeIntegration\w*\s*:\s*true|contextIsolation\s*:\s*false|webSecurity\s*:\s*false|sandbox\s*:\s*false'
                r'|allowRunningInsecureContent\s*:\s*true|experimentalFeatures\s*:\s*true'),
     'Electron web preference that weakens isolation'),
    ('TS-POSTMESSAGE-ANY', CLIENT_SRC, re.compile(r'postMessage\([^;]*,\s*[\'"`]\*[\'"`]\s*\)'),
     'postMessage to any origin'),
]
RULE_IDS = tuple(r[0] for r in RULES)


def strip_comment(line: str, rust: bool) -> str:
    """The code part of a line: whole-line comments and trailing `//` comments outside strings are dropped (string
    contents stay: some rules read them, e.g. the program a shell command names)."""
    s = line.strip()
    if s.startswith(('//', '/*', '*', '#!')):
        return ''
    out, quote, i = [], None, 0
    while i < len(line):
        c = line[i]
        if quote:
            if c == '\\':
                out.append(line[i:i + 2])
                i += 2
                continue
            if c == quote:
                quote = None
        elif c in '"`\'':
            # a Rust lifetime ('a) is not a string: in Rust ' opens only a char literal ('x', '\n')
            if not rust or c != "'" or re.match(r"'(?:\\.|[^'\\])'", line[i:i + 4]):
                quote = c
        elif line.startswith('//', i):
            break
        out.append(c)
        i += 1
    return ''.join(out)


def tracked_files(root: str) -> list[str]:
    r = subprocess.run(['git', '-C', root, 'ls-files', '-co', '--exclude-standard', '-z'],
                       capture_output=True, text=True)
    if r.returncode != 0:
        raise InputError(f'git ls-files failed: {r.stderr.strip()}')
    return sorted({f for f in r.stdout.split('\0') if f and os.path.isfile(os.path.join(root, f))})


def sast(root: str, files: list[str], allow: list[dict]) -> list[str]:
    """Findings (`RULE file:line why`) after the allowlist, plus allowlist problems."""
    problems, found = [], {}
    for f in files:
        rules = [r for r in RULES if r[1].search(f) and not TEST_FILE.search(f)]
        if not rules:
            continue
        try:
            with open(os.path.join(root, f), encoding='utf-8', errors='replace') as fh:
                lines = fh.read().splitlines()
        except OSError:
            continue
        for n, line in enumerate(lines, 1):
            code = strip_comment(line, f.endswith('.rs'))
            if not code:
                continue
            for rid, _, rx, why in rules:
                if rx.search(code):
                    found.setdefault((rid, f), []).append((n, why))
    allowed = {}
    for i, a in enumerate(allow):
        rid, f, mx, reason = a.get('rule'), a.get('file'), a.get('max'), (a.get('reason') or '').strip()
        if rid not in RULE_IDS:
            problems.append(f'sast_allow[{i}]: unknown rule "{rid}"')
            continue
        if not isinstance(mx, int) or mx < 1:
            problems.append(f'sast_allow[{i}] {rid} {f}: "max" must be a positive count')
            continue
        if len(reason) < 20:
            problems.append(f'sast_allow[{i}] {rid} {f}: a reviewed exception needs its reason')
            continue
        allowed[(rid, f)] = mx
    for key, mx in allowed.items():
        hits = found.get(key, [])
        if not hits:
            problems.append(f'sast_allow {key[0]} {key[1]}: stale exception, nothing matches any more — remove it')
        elif len(hits) > mx:
            problems.append(f'{key[0]} {key[1]}: {len(hits)} matches, {mx} reviewed — review the new one '
                            f'(line {hits[-1][0]}: {hits[-1][1]})')
    for (rid, f), hits in sorted(found.items()):
        if (rid, f) in allowed:
            continue
        for n, why in hits:
            problems.append(f'{rid} {f}:{n}: {why}')
    return problems


# ── secrets in history ──────────────────────────────────────────────────────────────────────────────────

def secret_patterns(root: str):
    sys.path.insert(0, os.path.join(root, 'infra', 'scripts'))
    try:
        import invariants_check  # noqa: PLC0415 — the one pattern list (INV-SECRETS)
    finally:
        sys.path.pop(0)
    return invariants_check.SECRET_PATTERNS, set(invariants_check.SECRETS_ALLOW) | {SELF_TEST}


def secrets_history(root: str, patterns=None, allow=None) -> list[str]:
    """Every line added on HEAD's history checked against the INV-SECRETS patterns: a secret removed from the tree
    is still published in history (rotate it, then rewrite history). Merge commits are diffed against their first
    parent (`git log -p` alone shows no merge diff), so a credential typed into a conflict resolution is found too;
    a side-branch line then shows in its own commit and again in the merge, both of which publish it."""
    if patterns is None:
        patterns, allow = secret_patterns(root)
    allow = allow or set()
    r = subprocess.run(['git', '-C', root, 'log', '-p', '--diff-merges=first-parent', '--no-color', '--no-ext-diff',
                        '-U0', '--format=commit %H', 'HEAD'], capture_output=True, text=True, errors='replace')
    if r.returncode != 0:
        raise InputError(f'git log failed: {r.stderr.strip()}')
    problems, commit, path = [], '?', '?'
    for line in r.stdout.splitlines():
        if line.startswith('commit '):
            commit = line[7:19]
        elif line.startswith('+++ '):
            path = line[6:] if line.startswith('+++ b/') else line[4:]
        elif line.startswith('+') and path not in allow:
            for label, rx in patterns:
                if rx.search(line):
                    problems.append(f'SECRET-HISTORY {commit} {path}: {label} added in history')
    return problems


# ── registry check ──────────────────────────────────────────────────────────────────────────────────────

def target_file(root: str, ev: dict) -> str | None:
    pkg, target = ev.get('package', ''), ev.get('target', '')
    if target == 'lib':
        return None  # a lib test names its module file in `file`
    manifest = os.path.join(root, pkg, 'Cargo.toml')
    try:
        import tomllib  # noqa: PLC0415
        with open(manifest, 'rb') as fh:
            for t in tomllib.load(fh).get('test', []):
                if t.get('name') == target and 'path' in t:
                    return os.path.relpath(os.path.normpath(os.path.join(root, pkg, t['path'])), root)
    except (OSError, ValueError):
        return None
    return f'{pkg}/tests/{target}.rs'


def check_evidence(root: str, cls: str, ev: dict, scripts: dict) -> list[str]:
    where = f'{cls}: evidence {json.dumps(ev, ensure_ascii=False)[:80]}'
    if 'gate' in ev:
        return [] if ev['gate'] in scripts else [f'{where}: no npm script "{ev["gate"]}" in package.json']
    if 'scan' in ev:
        return [] if ev['scan'] in SCANS else [f'{where}: unknown scan (known: {", ".join(SCANS)})']
    if 'package' in ev:
        pkg, tests = ev['package'], ev.get('tests')
        if not os.path.isfile(os.path.join(root, pkg, 'Cargo.toml')):
            return [f'{where}: {pkg}/Cargo.toml does not exist']
        if not isinstance(tests, list) or not tests:
            return [f'{where}: name the tests that prove the class ("tests")']
        if ev.get('target') == 'lib':
            rel = ev.get('file', '')
            if not rel.startswith(pkg + '/src/'):
                return [f'{where}: a lib test names its source file under {pkg}/src/ ("file")']
        else:
            rel = target_file(root, ev)
            if not ev.get('target'):
                return [f'{where}: no test target']
        try:
            text = read(root, rel)
        except InputError:
            return [f'{where}: test file {rel} does not exist']
        out = []
        for t in tests:
            fn = t.rsplit('::', 1)[-1]
            if not re.search(rf'\bfn {re.escape(fn)}\s*\(', text):
                out.append(f'{cls}: test {t} is not in {rel}')
        return out
    return [f'{where}: evidence is a gate, a scan or a cargo test']


def check(root: str) -> list[str]:
    reg = registry(root)
    todo = read(root, TODO)
    opened = open_items(todo)
    try:
        scripts = json.loads(read(root, 'package.json')).get('scripts', {})
    except ValueError as e:
        raise InputError(f'package.json: {e}') from e
    problems, seen = [], set()
    for c in reg['classes']:
        cid = c.get('id', '?')
        if cid not in CLASSES:
            problems.append(f'{cid}: not a §17.1 security class (known: {", ".join(CLASSES)})')
            continue
        if cid in seen:
            problems.append(f'{cid}: listed twice')
        seen.add(cid)
        status = c.get('status')
        if status not in STATUSES:
            problems.append(f'{cid}: status "{status}" is not one of {", ".join(STATUSES)}')
            continue
        evidence = c.get('evidence') or []
        if status == 'covered' and not evidence:
            problems.append(f'{cid}: covered without evidence')
        if status != 'covered':
            follow = c.get('open') or []
            if not follow:
                problems.append(f'{cid}: {status} class names no open TODO task or manual row ("open")')
            for o in follow:
                if o not in opened:
                    problems.append(f'{cid}: follow-up {o} is not an open task or OPEN manual row of {TODO}')
        for ev in evidence:
            problems += check_evidence(root, cid, ev, scripts)
    for cid in CLASSES:
        if cid not in seen:
            problems.append(f'{cid}: §17.1 security class missing from {REGISTRY}')
    return problems


def scan(root: str) -> list[str]:
    reg = registry(root)
    return sast(root, tracked_files(root), reg.get('sast_allow') or []) + secrets_history(root)


# ── run ─────────────────────────────────────────────────────────────────────────────────────────────────

def passed_count(output: str) -> tuple[int, int]:
    """(passed, failed) summed over every libtest `test result:` line."""
    p = f = 0
    for m in re.finditer(r'test result: \w+\. (\d+) passed; (\d+) failed', output):
        p, f = p + int(m.group(1)), f + int(m.group(2))
    return p, f


def cargo_command(root: str, ev: dict) -> list[str]:
    spec = 'path+file://' + os.path.join(root, ev['package'])
    sel = ['--lib'] if ev['target'] == 'lib' else ['--test', ev['target']]
    return ['cargo', 'test', '--manifest-path', os.path.join(root, 'backend', 'Cargo.toml'), '-p', spec, *sel,
            '--', '--exact', *ev['tests']]


def toolchain_env(root: str) -> dict:
    """The environment with the repository's pinned toolchains first on PATH (`toolchain.py env`, as verify.sh)."""
    env = dict(os.environ)
    try:
        r = subprocess.run([sys.executable, os.path.join(root, 'infra', 'scripts', 'toolchain.py'), 'env'],
                           cwd=root, capture_output=True, text=True)
    except OSError:
        return env
    if r.returncode == 0:
        for m in re.finditer(r'^export ([A-Za-z_][A-Za-z0-9_]*)=(.*)$', r.stdout, re.M):
            env[m.group(1)] = m.group(2).strip().strip('"\'')
    return env


def run_evidence(root: str, ev: dict, offline: bool, env: dict | None = None) -> tuple[str, str]:
    """('PASS' | 'FAIL' | 'NOT RUN', detail)."""
    env = env if env is not None else dict(os.environ)
    if 'scan' in ev:
        return 'PASS', f'scan {ev["scan"]}'  # the scans ran before the evidence (exit 1 otherwise)
    if 'gate' in ev:
        if offline and ev.get('network'):
            return 'NOT RUN', f'gate {ev["gate"]} (network; --offline)'
        try:
            r = subprocess.run(['npm', 'run', '-s', ev['gate']], cwd=root, capture_output=True, text=True, env=env)
        except OSError as e:
            return 'FAIL', f'gate {ev["gate"]}: npm cannot run ({e.strerror})'

        tail = (r.stdout + r.stderr).strip().splitlines()[-1:] or ['']
        return ('PASS' if r.returncode == 0 else 'FAIL'), f'gate {ev["gate"]}: {tail[0][:160]}'
    cmd = cargo_command(root, ev)
    try:
        r = subprocess.run(cmd, cwd=root, capture_output=True, text=True, env=env)
    except OSError as e:
        return 'FAIL', f'{ev["package"]} {ev["target"]}: cargo cannot run ({e.strerror})'
    out = r.stdout + r.stderr
    p, f = passed_count(out)
    label = f'{ev["package"].split("/")[-1]} {ev["target"]}'
    if r.returncode != 0 or f:
        failing = re.findall(r'^test (\S+) \.\.\. FAILED', out, re.M) or [l for l in out.splitlines() if 'error' in l][:3]
        return 'FAIL', f'{label}: exit {r.returncode}, {f} failed {failing}'
    if p != len(ev['tests']):
        return 'FAIL', f'{label}: {p} of {len(ev["tests"])} named tests ran (a name matched nothing)'
    return 'PASS', f'{label}: {p} passed'


def run(root: str, offline: bool, final: bool) -> int:
    problems = check(root) + scan(root)
    for p in problems:
        print(f'FAIL {p}')
    if problems:
        return 1
    reg, failed, unfinished, env = registry(root), False, False, toolchain_env(root)
    for c in reg['classes']:
        results = [run_evidence(root, ev, offline, env) for ev in c.get('evidence') or []]
        for verdict, detail in results:
            print(f'  {verdict:7} {c["id"]}: {detail}')
        if any(v == 'FAIL' for v, _ in results):
            verdict, failed = 'FAIL', True
        elif c['status'] == 'covered':
            verdict = 'PASS' if all(v == 'PASS' for v, _ in results) else 'PASS (part NOT RUN)'
        else:
            verdict, unfinished = c['status'].upper(), True
        follow = f' — open: {", ".join(c.get("open") or [])}' if c['status'] != 'covered' else ''
        print(f'{verdict} {c["id"]}{follow}')
    if failed:
        return 1
    if final and unfinished:
        print('FAIL --final: a security class is still pending or manual')
        return 1
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('mode', choices=['check', 'scan', 'run'])
    ap.add_argument('--root', default=ROOT)
    ap.add_argument('--offline', action='store_true')
    ap.add_argument('--final', action='store_true')
    a = ap.parse_args(argv)
    root = os.path.abspath(a.root)
    try:
        if a.mode == 'run':
            return run(root, a.offline, a.final)
        problems = check(root) + scan(root) if a.mode == 'check' else scan(root)
    except InputError as e:
        print(f'ERROR {e}', file=sys.stderr)
        return 2
    for p in problems:
        print(f'FAIL {p}')
    print(f'security:{a.mode} {"FAIL" if problems else "PASS"} ({len(problems)} problem(s))')
    return 1 if problems else 0


if __name__ == '__main__':
    sys.exit(main())
