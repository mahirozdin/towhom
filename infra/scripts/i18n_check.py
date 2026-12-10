#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""i18n key-parity gate (P4.08, I-14): `npm run i18n:check` (exit 0 = clean, 1 = violations).

The client's message catalogues live in apps/client/src/i18n/locales/<locale>.json as flat
{"dotted.key": "text"} objects. English (en) is the reference; Turkish (tr) must hold exactly the same
keys, every value must be a non-empty string, and each translation must use the same {placeholder}
names as English. Hard-coded JSX strings are caught by the client lint (apps/client/eslint.config.js).
"""
import argparse
import json
import os
import re
import sys

LOCALES_DIR = os.path.join('apps', 'client', 'src', 'i18n', 'locales')
REFERENCE = 'en'
REQUIRED = ('en', 'tr')  # D-02: English and Turkish from day one
PLACEHOLDER = re.compile(r'\{([A-Za-z_][A-Za-z0-9_]*)\}')


def placeholders(text):
    return sorted(set(PLACEHOLDER.findall(text)))


def check(catalogues):
    """catalogues: {locale: parsed JSON}. Returns a list of error strings (empty = clean)."""
    errors = []
    for loc in REQUIRED:
        if loc not in catalogues:
            errors.append(f'{loc}.json: catalogue missing')
    for loc in sorted(catalogues):
        data = catalogues[loc]
        if not isinstance(data, dict):
            errors.append(f'{loc}.json: top level must be an object of "key": "text"')
            continue
        for key in sorted(data):
            val = data[key]
            if not isinstance(val, str):
                errors.append(f'{loc}.json: "{key}" is not a string')
            elif not val.strip():
                errors.append(f'{loc}.json: "{key}" is empty')
    ref = catalogues.get(REFERENCE)
    if not isinstance(ref, dict):
        return errors
    for loc in sorted(catalogues):
        data = catalogues[loc]
        if loc == REFERENCE or not isinstance(data, dict):
            continue
        for key in sorted(set(ref) - set(data)):
            errors.append(f'{loc}.json: missing key "{key}" (present in {REFERENCE}.json)')
        for key in sorted(set(data) - set(ref)):
            errors.append(f'{loc}.json: extra key "{key}" (not in {REFERENCE}.json)')
        for key in sorted(set(ref) & set(data)):
            a, b = ref[key], data[key]
            if isinstance(a, str) and isinstance(b, str) and placeholders(a) != placeholders(b):
                errors.append(f'{loc}.json: "{key}" placeholders {placeholders(b)} differ from '
                              f'{REFERENCE}.json {placeholders(a)}')
    return errors


def check_dir(path):
    catalogues, errors = {}, []
    if not os.path.isdir(path):
        return [f'{path}: locales directory missing']
    for name in sorted(os.listdir(path)):
        if not name.endswith('.json'):
            continue
        try:
            with open(os.path.join(path, name), encoding='utf-8') as fh:
                catalogues[name[:-5]] = json.load(fh)
        except (OSError, ValueError) as exc:
            errors.append(f'{name}: cannot read JSON ({exc})')
            catalogues[name[:-5]] = {}
    return errors + check(catalogues)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument('--root', default=os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
    args = ap.parse_args(argv)
    errors = check_dir(os.path.join(args.root, LOCALES_DIR))
    for e in errors:
        print(f'i18n: {e}')
    if errors:
        print(f'i18n:check FAIL — {len(errors)} problem(s); fix the catalogues in {LOCALES_DIR}')
        return 1
    print('i18n:check PASS — en and tr catalogues have the same keys and placeholders')
    return 0


if __name__ == '__main__':
    sys.exit(main())
