#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""ToWhom performance budget (blueprint §16.1, E19, P17.02). Guide: docs/benchmarks/performance-budget.md.

  perf_budget.py check
      infra/perf/budget.json covers every §16.1 target of docs/benchmarks/performance-budget.md (same metric,
      target and scope), each metric has a known status (gated · asserted · pending), its bench files exist, a
      gated metric names its record source, a pending one an open follow-up, every follow-up is an open task or
      manual row of TODO.md, client budgets equal apps/client/e2e/perf-gate.ts and the recording fields follow
      the doc's recording rules.
  perf_budget.py release --client-results DIR --load-log FILE [--load-log FILE]… --out FILE [--final]
      the release gate ("regressions block release"): the client bench records (perf-<surface>.json anywhere
      under DIR, one per registry surface) and the backend LOAD_RECORD lines of the load logs, all of the release
      commit on a clean tree, with the gate corpus and every recording-rule field; any regression or budget
      verdict that failed, any backend p95 over its budget, a backend record of another build (`setup.build`)
      or of another metric (its `metric` is not the registry entry's id), or a missing record fails; `check` also
      fails a load suite or client metric that is the record of two metrics. Writes the report (kind towhom-perf-report/1) that `release.py assemble
      --perf-report` requires, pass or fail. The report lists every pending §16.1 metric under `unmeasured`; a
      beta release may pass with some, the E19 verdict may not: `--final` (P17.10, general availability) fails
      while any metric is pending or only asserted (a K2 test, no release record of the commit).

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
REGISTRY = 'infra/perf/budget.json'
DOC = 'docs/benchmarks/performance-budget.md'
TODO = 'TODO.md'
SCHEMA = 'towhom.perf-budget/1'
KIND = 'towhom-perf-report/1'
STATUSES = ('gated', 'asserted', 'pending')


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
    if reg.get('schema') != SCHEMA or not isinstance(reg.get('metrics'), list):
        raise InputError(f'{REGISTRY}: not a {SCHEMA} registry')
    return reg


def section(text: str, heading: str) -> list[str]:
    lines, out, inside = text.splitlines(), [], False
    for ln in lines:
        if ln.startswith('## '):
            inside = ln[3:].strip() == heading
            continue
        if inside:
            out.append(ln)
    return out


def doc_targets(text: str) -> list[tuple[str, str, str]]:
    """The rows of the first table under "## Targets": (metric, target, scope)."""
    rows, started = [], False
    for ln in section(text, 'Targets'):
        if ln.startswith('|'):
            started = True
            cells = [c.strip() for c in ln.strip().strip('|').split('|')]
            if len(cells) == 3 and cells[0] != 'Metric' and not set(cells[0]) <= set('-: '):
                rows.append((cells[0], cells[1], cells[2]))
        elif started:
            break
    return rows


def doc_recording_fields(text: str) -> list[str]:
    return [ln[2:].rstrip(';.') for ln in section(text, 'Benchmark recording rules') if ln.startswith('- ')]


def open_items(todo: str) -> set[str]:
    tasks = set(re.findall(r'^- \[ \] (?:\S+ )?\*\*(P\d+\.\d+) —', todo, re.M))
    rows = {m.group(1) for m in re.finditer(r'^\| ((?:MV|M)-?\d+) \|.*\| OPEN \|\s*$', todo, re.M)}
    return tasks | rows


def gate_budgets(text: str) -> dict[str, float]:
    m = re.search(r'BUDGET_MS[^=]*=\s*\{([^}]*)\}', text)
    return {k: float(v) for k, v in re.findall(r'(\w+):\s*([\d.]+)', m.group(1))} if m else {}


def check(root: str) -> list[str]:
    reg, doc, todo = registry(root), read(root, DOC), read(root, TODO)
    problems = []
    targets = {m: (t, s) for m, t, s in doc_targets(doc)}
    if not targets:
        problems.append(f'{DOC}: no target table under "## Targets"')
    entries = {}
    for e in reg['metrics']:
        name = e.get('metric', '?')
        if name in entries:
            problems.append(f'{name}: listed twice in the registry')
        entries[name] = e
    for name, (target, scope) in targets.items():
        e = entries.get(name)
        if e is None:
            problems.append(f'{name}: a §16.1 target without a registry entry')
        elif (e.get('target'), e.get('scope')) != (target, scope):
            problems.append(f'{name}: the doc says {target} / {scope}, the registry {e.get("target")} / {e.get("scope")}')
    for name in entries:
        if name not in targets:
            problems.append(f'{name}: in the registry but not a §16.1 target')
    fields = doc_recording_fields(doc)
    if len(reg.get('recordingFields') or []) != len(fields):
        problems.append(f'recordingFields: {len(reg.get("recordingFields") or [])} fields, the recording rules list {len(fields)}')
    client = reg.get('client') or {}
    budgets = gate_budgets(read(root, client['gate'])) if client.get('gate') else {}
    live = open_items(todo)
    owners: dict[tuple[str, str], str] = {}
    for name, e in entries.items():
        # One measurement is the evidence of one §16.1 metric only (P17 review r2).
        record = e.get('record') or {}
        sources = [('load suite', record['load'])] if record.get('load') else []
        sources += [('client metric', m) for m in record.get('client') or []]
        for src in sources:
            if src in owners:
                problems.append(f'{name}: {src[0]} {src[1]} is already the record of {owners[src]}')
            else:
                owners[src] = name
    for name, e in entries.items():
        status = e.get('status')
        if status not in STATUSES:
            problems.append(f'{name}: unknown status {status}')
            continue
        for path in e.get('bench') or []:
            if not os.path.exists(os.path.join(root, path)):
                problems.append(f'{name}: bench {path} does not exist')
        record = e.get('record') or {}
        if status == 'gated':
            if not e.get('bench'):
                problems.append(f'{name}: status gated needs a bench file')
            if not (record.get('client') or record.get('load')):
                problems.append(f'{name}: status gated needs a record source')
        if status == 'pending' and not e.get('open'):
            problems.append(f'{name}: status pending needs an open follow-up')
        for item in e.get('open') or []:
            if item.get('id') not in live:
                problems.append(f'{name}: follow-up {item.get("id")} is not an open task or manual row in {TODO}')
        for metric in record.get('client') or []:
            if metric not in budgets:
                problems.append(f'{name}: client metric {metric} is not in {client.get("gate")}')
            elif budgets[metric] != float(e.get('budgetMs', -1)):
                problems.append(f'{name}: perf-gate.ts budget for {metric} is {budgets[metric]:g} ms, '
                                f'registry {float(e.get("budgetMs", -1)):g} ms')
    return problems


# ── release gate ─────────────────────────────────────────────────────────────────────────────────────

def git(root: str, *args: str) -> str:
    p = subprocess.run(['git', '-C', root, *args], capture_output=True, text=True)
    if p.returncode != 0:
        raise InputError(f'git {" ".join(args)}: {p.stderr.strip()}')
    return p.stdout


def client_records(results: str) -> dict[str, dict]:
    if not os.path.isdir(results):
        raise InputError(f'--client-results {results}: not a directory')
    found: dict[str, dict] = {}
    for d, _, files in os.walk(results):
        for f in files:
            m = re.match(r'^perf-([a-z0-9-]+)\.json$', f)
            if not m:
                continue
            try:
                with open(os.path.join(d, f), encoding='utf-8') as fh:
                    found[m.group(1)] = json.load(fh)
            except (OSError, ValueError) as e:
                raise InputError(f'{os.path.join(d, f)}: {e}') from e
    return found


def load_records(logs: list[str]) -> dict[str, dict]:
    found: dict[str, dict] = {}
    for path in logs:
        try:
            with open(path, encoding='utf-8') as f:
                text = f.read()
        except OSError as e:
            raise InputError(f'--load-log {path}: {e}') from e
        for m in re.finditer(r'^LOAD_RECORD (\{.*\})\s*$', text, re.M):
            try:
                rec = json.loads(m.group(1))
            except ValueError as e:
                raise InputError(f'{path}: malformed LOAD_RECORD: {e}') from e
            found[rec.get('suite', '?')] = rec
    return found


def same_build(name: str, build, head: str) -> list[str]:
    """A record counts only for the commit it measured: `<sha>[ + local changes] (…)` must be the clean release commit."""
    build = str(build or '')
    sha = build.split(' ', 1)[0]
    if 'local changes' in build:
        return [f'{name}: measured build has local changes']
    if len(sha) < 7 or not head.startswith(sha):
        return [f'{name}: measured build {sha or "?"}, the release commit is {head[:12]}']
    return []


def release(root: str, results: str, logs: list[str], final: bool = False) -> dict:
    reg = registry(root)
    head = git(root, 'rev-parse', 'HEAD').strip()
    problems = list(check(root))
    if git(root, 'status', '--porcelain', '--untracked-files=no').strip():
        problems.append('the working tree has uncommitted changes: measure the release commit only')
    client = reg.get('client') or {}
    fields = reg.get('recordingFields') or []
    crecs, lrecs = client_records(results), load_records(logs)
    surfaces = client.get('surfaces') or []
    for s in surfaces:
        rec = crecs.get(s)
        if rec is None:
            problems.append(f'client surface {s}: no perf-{s}.json under {results}')
            continue
        env = rec.get('env') or {}
        if rec.get('rows') != client.get('rows'):
            problems.append(f'{s}: corpus of {rec.get("rows")} rows, the gate needs {client.get("rows")}')
        for fld in fields:
            if not str(env.get(fld, '')).strip():
                problems.append(f'{s}: recorded setup lacks {fld}')
        problems += same_build(s, env.get('build'), head)
        for v in rec.get('verdicts') or []:
            if not v.get('ok'):
                problems.append(f'{s} {v.get("metric")}: {v.get("reason")}')
    metrics, unmeasured = [], []
    for e in reg['metrics']:
        if e.get('status') == 'pending':
            unmeasured.append(e['metric'])
            if final:
                ids = ', '.join(o.get('id', '?') for o in e.get('open') or []) or 'no follow-up'
                problems.append(f'{e["metric"]}: unmeasured (pending: {ids})')
        if e.get('status') == 'asserted' and final:
            # A K2 test checks it, but the release run carries no result of it: no E19 evidence for this commit.
            problems.append(f'{e["metric"]}: asserted only, no release record of this commit (gate it with a record)')
        record = e.get('record') or {}
        entry = {'metric': e['metric'], 'target': e['target'], 'status': e['status'],
                 'bench': e.get('bench') or [], 'open': e.get('open') or [], 'records': []}
        for m in record.get('client') or []:
            for s in surfaces:
                rec = crecs.get(s) or {}
                v = next((v for v in rec.get('verdicts') or [] if v.get('metric') == m), None)
                if rec and v is None:
                    problems.append(f'{s} {m}: no verdict in perf-{s}.json')
                if v is not None:
                    entry['records'].append({'surface': s, 'metric': m, 'median': v.get('median'), 'p95': v.get('p95'),
                                             'regressionLimit': v.get('regressionLimit'), 'ok': v.get('ok'),
                                             'setup': rec.get('env')})
        suite = record.get('load')
        if suite:
            rec = lrecs.get(suite)
            if rec is None:
                problems.append(f'backend suite {suite}: no LOAD_RECORD in the load logs')
            else:
                problems += same_build(suite, (rec.get('setup') or {}).get('build'), head)
                # The record names the §16.1 metric it measures: another metric's record is no evidence (P17 r2).
                if rec.get('metric') != e.get('id'):
                    problems.append(f'{e["metric"]}: {suite} measures {rec.get("metric") or "no metric"}, '
                                    f'not {e.get("id")}')
                budget = float(rec.get('budget_p95_ms', e['budgetMs']))
                for ep in rec.get('endpoints') or []:
                    if not float(ep.get('p95_ms', 'inf')) <= budget:
                        problems.append(f'{suite} {ep.get("endpoint")}: p95 {ep.get("p95_ms")} ms over the {budget:g} ms budget')
                entry['records'].append({'suite': suite, 'endpoints': rec.get('endpoints'), 'setup': rec.get('setup')})
        metrics.append(entry)
    return {'kind': KIND, 'commit': head, 'verdict': 'fail' if problems else 'pass', 'problems': problems,
            'final': final, 'unmeasured': unmeasured, 'metrics': metrics}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--root', default=ROOT)
    sub = ap.add_subparsers(dest='cmd', required=True)
    sub.add_parser('check')
    p = sub.add_parser('release')
    p.add_argument('--client-results', required=True)
    p.add_argument('--load-log', action='append', required=True)
    p.add_argument('--out', required=True)
    p.add_argument('--final', action='store_true', help='E19 verdict: every §16.1 metric measured (no pending)')
    a = ap.parse_args(argv)
    root = os.path.abspath(a.root)
    try:
        if a.cmd == 'check':
            problems = check(root)
        else:
            report = release(root, a.client_results, a.load_log, a.final)
            with open(a.out, 'w', encoding='utf-8') as f:
                f.write(json.dumps(report, indent=2, sort_keys=True, ensure_ascii=False) + '\n')
            problems = report['problems']
    except InputError as e:
        print(f'perf-budget: error: {e}', file=sys.stderr)
        return 2
    for p in problems:
        print(f'perf-budget: FAIL {p}', file=sys.stderr)
    if not problems:
        left = report['unmeasured'] if a.cmd == 'release' else []
        note = f' ({len(left)} unmeasured: {", ".join(left)})' if left else ''
        print(f'perf-budget: {a.cmd} PASS{note}')
    return 1 if problems else 0


if __name__ == '__main__':
    sys.exit(main())
