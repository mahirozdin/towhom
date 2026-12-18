#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""ToWhom operations config gate (P17.06, blueprint §18.3, I-15): `npm run ops:check`.
Guide: docs/operations/observability.md · runbooks: docs/operations/runbooks.md.

Checks (stable codes, printed with every failure):
  O1  infra/observability/metrics.json: the metric catalogue mirror (unique dotted `towhom.*` names, known
      instrument, labels from the allowlist only — no content or raw-identity label). The Rust test
      backend/crates/domain/tests/observability.rs proves it equals `domain::metrics::Metric`.
  O2  infra/observability/alerts.json: unique IDs; a catalogued metric; an expression that fits the instrument
      (value → gauge, rate → counter, p95 → histogram); `by` labels the metric carries, never `tenant`
      (alerts are aggregate); every required §18.3 class (queue age, quota exhaustion, security anomalies, budget
      spikes) covered; a severity; a runbook section in docs/operations/runbooks.md that names the alert.
  O3  infra/observability/environments.json: exactly development, staging, production; database, secret
      namespace, origin, KEK, tenant-hash key and metrics sink distinct per environment; every secret reference
      inside its own namespace; non-production uses synthetic data, no live provider, mock managed AI and no
      telemetry; production telemetry is opt-in aggregate.
  O4  canary rollout: production only; strictly increasing percentages starting at ≤ 5 % and ending at 100 %;
      a soak time on every stage before the last; aborts on paging alerts that exist; a rollback target.

Usage: ops_check.py check [--root DIR]     Exit: 0 clean · 1 violation(s) · 2 input error
Stdlib only.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
METRICS = 'infra/observability/metrics.json'
ALERTS = 'infra/observability/alerts.json'
ENVIRONMENTS = 'infra/observability/environments.json'
RUNBOOKS = 'docs/operations/runbooks.md'

LABELS = {'preset', 'queue', 'outcome', 'operation', 'surface', 'scope', 'tenant'}
INSTRUMENTS = {'counter', 'gauge', 'histogram'}
EXPR_FOR = {'value': 'gauge', 'rate': 'counter', 'p95': 'histogram'}
SEVERITIES = {'page', 'ticket'}
REQUIRED_CLASSES = {'queue_age', 'quota_exhaustion', 'security_anomaly', 'budget_spike'}
ENV_NAMES = ['development', 'staging', 'production']
DISTINCT = ['database', 'secret_namespace', 'api_origin_ref', 'kek_ref', 'tenant_hash_key_ref', 'metrics_sink_ref']
SECRET_REFS = ['kek_ref', 'tenant_hash_key_ref']
NAME_RE = re.compile(r'^towhom(\.[a-z][a-z0-9_]*)+$')
SLUG_RE = re.compile(r'^[a-z0-9]+(-[a-z0-9]+)*$')


class InputError(Exception):
    pass


def load(root, rel):
    path = os.path.join(root, rel)
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except FileNotFoundError:
        raise InputError(f'{rel} is missing')
    except json.JSONDecodeError as e:
        raise InputError(f'{rel} is not JSON: {e}')


def slugify(heading):
    s = re.sub(r'[^a-z0-9 -]', '', heading.strip().lower())
    return re.sub(r'\s+', '-', s).strip('-')


def runbook_sections(root):
    """slug → section text (from `## ` to the next `## `)."""
    path = os.path.join(root, RUNBOOKS)
    try:
        with open(path, encoding='utf-8') as f:
            text = f.read()
    except FileNotFoundError:
        raise InputError(f'{RUNBOOKS} is missing')
    out, cur, buf = {}, None, []
    for line in text.splitlines():
        if line.startswith('## '):
            if cur is not None:
                out[cur] = '\n'.join(buf)
            cur, buf = slugify(line[3:]), []
        elif cur is not None:
            buf.append(line)
    if cur is not None:
        out[cur] = '\n'.join(buf)
    return out


def check_metrics(doc):
    errs, catalogue = [], {}
    metrics = doc.get('metrics') if isinstance(doc, dict) else None
    if not isinstance(metrics, list) or not metrics:
        return ['O1 metrics.json has no "metrics" list'], catalogue
    for m in metrics:
        name = m.get('name') if isinstance(m, dict) else None
        if not isinstance(name, str) or not NAME_RE.match(name):
            errs.append(f'O1 metric name {name!r} is not a dotted towhom.* name')
            continue
        if name in catalogue:
            errs.append(f'O1 metric {name} listed twice')
        if m.get('instrument') not in INSTRUMENTS:
            errs.append(f'O1 metric {name}: unknown instrument {m.get("instrument")!r}')
        labels = m.get('labels')
        if not isinstance(labels, list) or any(lab not in LABELS for lab in labels):
            errs.append(f'O1 metric {name}: labels {labels!r} outside the allowlist {sorted(LABELS)}')
            labels = []
        catalogue[name] = {'instrument': m.get('instrument'), 'labels': labels}
    return errs, catalogue


def check_alerts(doc, catalogue, sections):
    errs, alerts = [], {}
    rules = doc.get('alerts') if isinstance(doc, dict) else None
    if not isinstance(rules, list) or not rules:
        return ['O2 alerts.json has no "alerts" list'], alerts
    classes = set()
    for a in rules:
        aid = a.get('id') if isinstance(a, dict) else None
        if not isinstance(aid, str) or not re.match(r'^[a-z0-9_]+$', aid):
            errs.append(f'O2 alert id {aid!r} is not a code')
            continue
        if aid in alerts:
            errs.append(f'O2 alert {aid} listed twice')
        alerts[aid] = a
        classes.add(a.get('class'))
        metric = catalogue.get(a.get('metric'))
        if metric is None:
            errs.append(f'O2 alert {aid}: metric {a.get("metric")!r} is not in {METRICS}')
        else:
            want = EXPR_FOR.get(a.get('expr'))
            if want is None:
                errs.append(f'O2 alert {aid}: expr {a.get("expr")!r} is not one of {sorted(EXPR_FOR)}')
            elif want != metric['instrument']:
                errs.append(f'O2 alert {aid}: expr {a["expr"]} needs a {want}, {a["metric"]} is a {metric["instrument"]}')
            by = a.get('by')
            if not isinstance(by, list):
                errs.append(f'O2 alert {aid}: "by" must be a list')
            else:
                for lab in by:
                    if lab == 'tenant':
                        errs.append(f'O2 alert {aid}: grouping by tenant (alerts are aggregate, I-15)')
                    elif lab not in metric['labels']:
                        errs.append(f'O2 alert {aid}: {a["metric"]} has no label {lab!r}')
        if a.get('op') not in ('>', '<'):
            errs.append(f'O2 alert {aid}: op must be > or <')
        for k in ('threshold', 'window_s', 'for_s'):
            v = a.get(k)
            if isinstance(v, bool) or not isinstance(v, (int, float)) or v < 0:
                errs.append(f'O2 alert {aid}: {k} must be a number ≥ 0')
        if a.get('severity') not in SEVERITIES:
            errs.append(f'O2 alert {aid}: severity must be one of {sorted(SEVERITIES)}')
        rb = a.get('runbook')
        if not isinstance(rb, str) or not SLUG_RE.match(rb):
            errs.append(f'O2 alert {aid}: runbook {rb!r} is not a heading slug')
        elif rb not in sections:
            errs.append(f'O2 alert {aid}: runbook section "{rb}" missing in {RUNBOOKS}')
        elif f'`{aid}`' not in sections[rb]:
            errs.append(f'O2 alert {aid}: runbook section "{rb}" does not name `{aid}`')
    for c in sorted(REQUIRED_CLASSES - classes):
        errs.append(f'O2 no alert of required §18.3 class {c}')
    return errs, alerts


def check_environments(doc, alerts):
    errs = []
    envs = doc.get('environments') if isinstance(doc, dict) else None
    if not isinstance(envs, list):
        return ['O3 environments.json has no "environments" list']
    names = [e.get('name') if isinstance(e, dict) else None for e in envs]
    if names != ENV_NAMES:
        errs.append(f'O3 environments must be exactly {ENV_NAMES} in order, found {names}')
    by_name = {e.get('name'): e for e in envs if isinstance(e, dict)}
    for field in DISTINCT:
        seen = {}
        for e in envs:
            v = e.get(field) if isinstance(e, dict) else None
            if not isinstance(v, str) or not v:
                errs.append(f'O3 {e.get("name")}: {field} missing')
                continue
            if v in seen:
                errs.append(f'O3 {field} {v!r} shared by {seen[v]} and {e.get("name")} (environments must not share it)')
            seen[v] = e.get('name')
    for e in envs:
        if not isinstance(e, dict):
            continue
        name, ns = e.get('name'), e.get('secret_namespace')
        for field in SECRET_REFS:
            v = e.get(field)
            if isinstance(v, str) and isinstance(ns, str) and not v.startswith(f'secret://{ns}/'):
                errs.append(f'O3 {name}: {field} {v!r} is outside its secret namespace {ns!r}')
        for other in envs:
            ons = other.get('secret_namespace') if isinstance(other, dict) else None
            if other is e or not isinstance(ons, str):
                continue
            for field in SECRET_REFS:
                v = e.get(field)
                if isinstance(v, str) and v.startswith(f'secret://{ons}/'):
                    errs.append(f'O3 {name}: {field} points into {other.get("name")}\'s namespace')
        if name == 'production':
            if e.get('telemetry') != 'opt_in_aggregate':
                errs.append('O3 production: telemetry must be opt_in_aggregate (§1.6, I-15)')
        elif name in ENV_NAMES:
            if e.get('data') != 'synthetic':
                errs.append(f'O3 {name}: data must be synthetic (no production data outside production)')
            if e.get('provider_mode') == 'live':
                errs.append(f'O3 {name}: provider_mode live outside production')
            if e.get('managed_ai') != 'mock':
                errs.append(f'O3 {name}: managed_ai must be mock (no real spend outside production)')
            if e.get('telemetry') != 'none':
                errs.append(f'O3 {name}: telemetry must be none outside production')
    errs += check_canary(doc.get('canary'), by_name, alerts)
    return errs


def check_canary(canary, by_name, alerts):
    if not isinstance(canary, dict):
        return ['O4 environments.json has no "canary" rollout']
    errs = []
    if canary.get('environment') != 'production' or 'production' not in by_name:
        errs.append('O4 canary.environment must be production')
    stages = canary.get('stages')
    if not isinstance(stages, list) or len(stages) < 2:
        return errs + ['O4 canary needs at least two stages']
    prev = 0
    for i, s in enumerate(stages):
        p = s.get('percent') if isinstance(s, dict) else None
        m = s.get('min_minutes') if isinstance(s, dict) else None
        if isinstance(p, bool) or not isinstance(p, int) or not prev < p <= 100:
            errs.append(f'O4 canary stage {i + 1}: percent {p!r} must rise strictly within 1..100')
        else:
            prev = p
        last = i == len(stages) - 1
        if not last and (isinstance(m, bool) or not isinstance(m, int) or m <= 0):
            errs.append(f'O4 canary stage {i + 1}: needs a soak time (min_minutes > 0)')
    first = stages[0].get('percent') if isinstance(stages[0], dict) else None
    if isinstance(first, int) and first > 5:
        errs.append(f'O4 canary first stage {first} % is over 5 %')
    if prev != 100:
        errs.append('O4 canary must end at 100 %')
    abort = canary.get('abort_on')
    if not isinstance(abort, list) or not abort:
        errs.append('O4 canary.abort_on must list paging alerts')
    else:
        for aid in abort:
            a = alerts.get(aid)
            if a is None:
                errs.append(f'O4 canary aborts on unknown alert {aid!r}')
            elif a.get('severity') != 'page':
                errs.append(f'O4 canary aborts on {aid}, which does not page')
    if not canary.get('rollback'):
        errs.append('O4 canary.rollback missing')
    return errs


def check(root):
    sections = runbook_sections(root)
    errs, catalogue = check_metrics(load(root, METRICS))
    a_errs, alerts = check_alerts(load(root, ALERTS), catalogue, sections)
    errs += a_errs
    errs += check_environments(load(root, ENVIRONMENTS), alerts)
    return errs


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('cmd', choices=['check'])
    ap.add_argument('--root', default=ROOT)
    args = ap.parse_args(argv)
    try:
        errs = check(args.root)
    except InputError as e:
        print(f'FAIL ops:check — {e}')
        return 2
    for e in errs:
        print(f'FAIL {e}')
    if errs:
        return 1
    print('ops:check PASS — metrics, alerts, runbooks, environments, canary')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
