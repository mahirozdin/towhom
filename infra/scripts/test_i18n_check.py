#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""i18n_check.py regression test (P4.08): `python3 test_i18n_check.py` (exit 0 = passed).

I-14: every user-facing string exists in English and Turkish. Proves the key-parity gate: the real
catalogues are clean, and a missing Turkish key, an extra Turkish key, an empty value, a non-string value
and a placeholder mismatch each turn it red; the CLI exits 1 on a repository copy with a missing TR key.
"""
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

import i18n_check  # noqa: E402

EN = {'app.name': 'ToWhom', 'inbox.unread': '{count} unread', 'greeting': 'Hello, {name}'}
TR = {'app.name': 'ToWhom', 'inbox.unread': '{count} okunmamış', 'greeting': 'Merhaba, {name}'}


class ParityTest(unittest.TestCase):
    def test_real_catalogues_are_clean(self):
        self.assertEqual(i18n_check.check_dir(os.path.join(ROOT, i18n_check.LOCALES_DIR)), [])

    def test_real_catalogues_are_english_and_turkish(self):
        names = sorted(os.listdir(os.path.join(ROOT, i18n_check.LOCALES_DIR)))
        self.assertEqual(names, ['en.json', 'tr.json'])

    def test_matching_catalogues_pass(self):
        self.assertEqual(i18n_check.check({'en': EN, 'tr': TR}), [])

    def test_missing_turkish_key_fails(self):
        tr = dict(TR)
        del tr['greeting']
        errors = i18n_check.check({'en': EN, 'tr': tr})
        self.assertEqual(len(errors), 1)
        self.assertIn('tr', errors[0])
        self.assertIn('missing key "greeting"', errors[0])

    def test_extra_turkish_key_fails(self):
        errors = i18n_check.check({'en': EN, 'tr': {**TR, 'stale.key': 'Eski'}})
        self.assertEqual(errors, ['tr.json: extra key "stale.key" (not in en.json)'])

    def test_missing_english_catalogue_fails(self):
        self.assertTrue(i18n_check.check({'tr': TR}))

    def test_missing_turkish_catalogue_fails(self):
        self.assertTrue(any('tr.json' in e for e in i18n_check.check({'en': EN})))

    def test_empty_value_fails(self):
        errors = i18n_check.check({'en': EN, 'tr': {**TR, 'app.name': '   '}})
        self.assertEqual(errors, ['tr.json: "app.name" is empty'])

    def test_non_string_value_fails(self):
        errors = i18n_check.check({'en': EN, 'tr': {**TR, 'app.name': {'nested': 'x'}}})
        self.assertEqual(errors, ['tr.json: "app.name" is not a string'])

    def test_placeholder_mismatch_fails(self):
        errors = i18n_check.check({'en': EN, 'tr': {**TR, 'greeting': 'Merhaba, {isim}'}})
        self.assertEqual(len(errors), 1)
        self.assertIn('placeholders', errors[0])

    def test_turkish_characters_are_fine(self):
        tr = {**TR, 'app.name': 'Şüphe çığlık ĞÖİı'}
        self.assertEqual(i18n_check.check({'en': EN, 'tr': tr}), [])


class CliTest(unittest.TestCase):
    def run_cli(self, mutate=None):
        tmp = tempfile.mkdtemp()
        try:
            shutil.copytree(os.path.join(ROOT, i18n_check.LOCALES_DIR), os.path.join(tmp, i18n_check.LOCALES_DIR))
            if mutate:
                mutate(os.path.join(tmp, i18n_check.LOCALES_DIR))
            return subprocess.run([sys.executable, os.path.join(HERE, 'i18n_check.py'), '--root', tmp],
                                  capture_output=True, text=True, timeout=60)
        finally:
            shutil.rmtree(tmp)

    def test_cli_passes_on_real_catalogues(self):
        res = self.run_cli()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)

    def test_cli_fails_on_missing_turkish_key(self):
        def drop(d):
            p = os.path.join(d, 'tr.json')
            data = json.load(open(p, encoding='utf-8'))
            data.pop(sorted(data)[0])
            json.dump(data, open(p, 'w', encoding='utf-8'), ensure_ascii=False)
        res = self.run_cli(drop)
        self.assertEqual(res.returncode, 1)
        self.assertIn('missing key', res.stdout)

    def test_cli_fails_on_invalid_json(self):
        res = self.run_cli(lambda d: open(os.path.join(d, 'tr.json'), 'w').write('{"a": '))
        self.assertEqual(res.returncode, 1)


if __name__ == '__main__':
    unittest.main()
