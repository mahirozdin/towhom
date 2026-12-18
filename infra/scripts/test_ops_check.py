#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""ops_check.py regression test (P17.06, blueprint §18.3, I-15): `python3 test_ops_check.py` (exit 0 = passed).

The repository's own metrics, alerts, runbooks, environments and canary rollout pass; each rule is proven red by
one mutation of a copy: an alert on an unknown metric, an expression that does not fit the instrument, grouping
by tenant, a required §18.3 alert class missing, a runbook section missing or not naming its alert, a content
label in the catalogue, two environments sharing a database or a key, a secret outside its namespace, real data
or live providers or real AI spend or telemetry outside production, production telemetry not opt-in, and a
canary that starts too wide, falls, skips the soak, never reaches 100 % or aborts on an unknown or non-paging
alert. Expected values come from the rules (docs/operations/observability.md), not from the tool's output.
"""
import copy
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)

import ops_check as oc  # noqa: E402


class Repo:
    def __init__(self):
        self.dir = tempfile.mkdtemp(prefix='ops-check-')
        for rel in (oc.METRICS, oc.ALERTS, oc.ENVIRONMENTS, oc.RUNBOOKS):
            dst = os.path.join(self.dir, rel)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy(os.path.join(ROOT, rel), dst)

    def read(self, rel):
        with open(os.path.join(self.dir, rel), encoding='utf-8') as f:
            return json.load(f)

    def write(self, rel, doc):
        with open(os.path.join(self.dir, rel), 'w', encoding='utf-8') as f:
            json.dump(doc, f)

    def edit(self, rel, fn):
        doc = self.read(rel)
        fn(doc)
        self.write(rel, doc)

    def errors(self):
        return oc.check(self.dir)

    def close(self):
        shutil.rmtree(self.dir, ignore_errors=True)


def alert(doc, aid):
    return next(a for a in doc['alerts'] if a['id'] == aid)


def env(doc, name):
    return next(e for e in doc['environments'] if e['name'] == name)


class RealRepository(unittest.TestCase):
    def test_repository_passes(self):
        self.assertEqual(oc.check(ROOT), [])

    def test_cli_exit_codes(self):
        ok = subprocess.run([sys.executable, os.path.join(HERE, 'ops_check.py'), 'check'], capture_output=True, text=True)
        self.assertEqual(ok.returncode, 0, ok.stdout + ok.stderr)
        empty = tempfile.mkdtemp(prefix='ops-check-empty-')
        try:
            r = subprocess.run([sys.executable, os.path.join(HERE, 'ops_check.py'), 'check', '--root', empty],
                               capture_output=True, text=True)
            self.assertEqual(r.returncode, 2, 'a missing input is an error, never a pass')
        finally:
            shutil.rmtree(empty)

    def test_every_required_class_is_alerted(self):
        with open(os.path.join(ROOT, oc.ALERTS), encoding='utf-8') as f:
            doc = json.load(f)
        self.assertTrue({'queue_age', 'quota_exhaustion', 'security_anomaly', 'budget_spike'}
                        <= {a['class'] for a in doc['alerts']})


class Mutations(unittest.TestCase):
    def setUp(self):
        self.repo = Repo()

    def tearDown(self):
        self.repo.close()

    def assertFails(self, code, needle):
        errs = self.repo.errors()
        self.assertTrue(any(e.startswith(code) and needle in e for e in errs), f'{code} {needle!r} not in {errs}')

    # O1
    def test_content_label_in_catalogue(self):
        self.repo.edit(oc.METRICS, lambda d: d['metrics'][0]['labels'].append('subject'))
        self.assertFails('O1', 'outside the allowlist')

    def test_duplicate_metric(self):
        self.repo.edit(oc.METRICS, lambda d: d['metrics'].append(copy.deepcopy(d['metrics'][0])))
        self.assertFails('O1', 'listed twice')

    # O2
    def test_unknown_metric(self):
        self.repo.edit(oc.ALERTS, lambda d: alert(d, 'queue_age_high').update(metric='towhom.queue.oldest'))
        self.assertFails('O2', 'is not in')

    def test_expression_must_fit_instrument(self):
        self.repo.edit(oc.ALERTS, lambda d: alert(d, 'queue_age_high').update(expr='rate'))
        self.assertFails('O2', 'needs a counter')

    def test_group_by_tenant(self):
        self.repo.edit(oc.ALERTS, lambda d: alert(d, 'quota_exhaustion_burst').update(by=['tenant']))
        self.assertFails('O2', 'grouping by tenant')

    def test_group_by_absent_label(self):
        self.repo.edit(oc.ALERTS, lambda d: alert(d, 'queue_age_high').update(by=['preset']))
        self.assertFails('O2', "has no label 'preset'")

    def test_required_class_missing(self):
        self.repo.edit(oc.ALERTS, lambda d: d.update(alerts=[a for a in d['alerts'] if a['class'] != 'security_anomaly']))
        self.assertFails('O2', 'required §18.3 class security_anomaly')

    def test_runbook_missing(self):
        self.repo.edit(oc.ALERTS, lambda d: alert(d, 'sync_lag_high').update(runbook='no-such-runbook'))
        self.assertFails('O2', 'runbook section "no-such-runbook" missing')

    def test_runbook_must_name_its_alert(self):
        path = os.path.join(self.repo.dir, oc.RUNBOOKS)
        with open(path, encoding='utf-8') as f:
            text = f.read().replace('`sync_lag_high`', 'the sync alert')
        with open(path, 'w', encoding='utf-8') as f:
            f.write(text)
        self.assertFails('O2', 'does not name `sync_lag_high`')

    def test_bad_severity(self):
        self.repo.edit(oc.ALERTS, lambda d: alert(d, 'sync_lag_high').update(severity='email'))
        self.assertFails('O2', 'severity')

    # O3
    def test_shared_database(self):
        self.repo.edit(oc.ENVIRONMENTS, lambda d: env(d, 'staging').update(database=env(d, 'production')['database']))
        self.assertFails('O3', 'database')

    def test_shared_tenant_hash_key(self):
        def mut(d):
            env(d, 'staging')['tenant_hash_key_ref'] = env(d, 'production')['tenant_hash_key_ref']
        self.repo.edit(oc.ENVIRONMENTS, mut)
        self.assertFails('O3', "points into production's namespace")

    def test_secret_outside_namespace(self):
        self.repo.edit(oc.ENVIRONMENTS, lambda d: env(d, 'development').update(kek_ref='secret://shared/kek'))
        self.assertFails('O3', 'outside its secret namespace')

    def test_production_data_in_staging(self):
        self.repo.edit(oc.ENVIRONMENTS, lambda d: env(d, 'staging').update(data='real'))
        self.assertFails('O3', 'staging: data must be synthetic')

    def test_live_provider_outside_production(self):
        self.repo.edit(oc.ENVIRONMENTS, lambda d: env(d, 'development').update(provider_mode='live'))
        self.assertFails('O3', 'provider_mode live')

    def test_real_ai_spend_outside_production(self):
        self.repo.edit(oc.ENVIRONMENTS, lambda d: env(d, 'staging').update(managed_ai='live'))
        self.assertFails('O3', 'managed_ai must be mock')

    def test_telemetry_outside_production(self):
        self.repo.edit(oc.ENVIRONMENTS, lambda d: env(d, 'staging').update(telemetry='opt_in_aggregate'))
        self.assertFails('O3', 'telemetry must be none')

    def test_production_telemetry_must_be_opt_in(self):
        self.repo.edit(oc.ENVIRONMENTS, lambda d: env(d, 'production').update(telemetry='always'))
        self.assertFails('O3', 'opt_in_aggregate')

    def test_missing_environment(self):
        self.repo.edit(oc.ENVIRONMENTS, lambda d: d.update(environments=[e for e in d['environments'] if e['name'] != 'staging']))
        self.assertFails('O3', 'exactly')

    # O4
    def test_canary_starts_too_wide(self):
        self.repo.edit(oc.ENVIRONMENTS, lambda d: d['canary']['stages'][0].update(percent=25))
        self.assertFails('O4', 'over 5 %')

    def test_canary_must_rise(self):
        self.repo.edit(oc.ENVIRONMENTS, lambda d: d['canary']['stages'][2].update(percent=5))
        self.assertFails('O4', 'must rise strictly')

    def test_canary_needs_soak(self):
        self.repo.edit(oc.ENVIRONMENTS, lambda d: d['canary']['stages'][1].update(min_minutes=0))
        self.assertFails('O4', 'soak time')

    def test_canary_must_end_at_full(self):
        self.repo.edit(oc.ENVIRONMENTS, lambda d: d['canary'].update(stages=d['canary']['stages'][:-1]))
        self.assertFails('O4', 'end at 100')

    def test_canary_abort_on_unknown_or_non_paging_alert(self):
        self.repo.edit(oc.ENVIRONMENTS, lambda d: d['canary'].update(abort_on=['nope', 'sync_lag_high']))
        self.assertFails('O4', "unknown alert 'nope'")
        self.assertFails('O4', 'sync_lag_high, which does not page')

    def test_canary_outside_production(self):
        self.repo.edit(oc.ENVIRONMENTS, lambda d: d['canary'].update(environment='staging'))
        self.assertFails('O4', 'must be production')


if __name__ == '__main__':
    unittest.main(verbosity=1)
