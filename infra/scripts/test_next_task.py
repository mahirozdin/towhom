#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""next_task.py için küçük regresyon testi: `python3 test_next_task.py` (çıkış 0 = geçti).

Senaryo (2026-10 P9 vakası): P2'nin kalanı yalnız manuel işe (⏸ ya da ⛓ zinciriyle) bağlı;
P3 P2'ye faz bağımlılığıyla bağlı. Faz bağımlılığı yumuşak olduğu için P3 ajanın işidir ve
--summary / --list ile seçici aynı şeyi söylemelidir. P4 hem P3'e bağlı → P3 bitene kadar bekler.
"""
import json
import os
import subprocess
import sys
import tempfile

TODO = """# T

## P2 — Dış yığın
- **Bağımlılık:** —
- [ ] ⏸M01 **P2.01 — Hesap.** x
- [ ] ⛓P2.01 **P2.02 — Değerlendirme.** x

## P3 — Yayın
- **Bağımlılık:** P2
- [ ] **P3.01 — Servis.** Kritik yol.
- [ ] **P3.02 — Test.** x

## P4 — Pilot
- **Bağımlılık:** P3
- [ ] **P4.01 — Liste.** x

## Manuel işler
| # | İş | Neden | Bloke | Durum |
|---|---|---|---|---|
| M01 | Hesap aç | x | P2.01 | OPEN |
"""

HERE = os.path.dirname(os.path.abspath(__file__))


def run(*args):
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, 'TODO.md')
        open(p, 'w').write(TODO)
        r = subprocess.run([sys.executable, os.path.join(HERE, 'next_task.py'), '--todo', p, '--json', *args],
                           capture_output=True, text=True)
        return r.returncode, json.loads(r.stdout)


def main():
    rc, nxt = run()
    assert rc == 0 and nxt['tasks'][0]['id'] == 'P3.01', nxt
    rc, s = run('--summary')
    assert s['actionable'] == 3, f"summary actionable={s['actionable']} (beklenen 3: P3.01, P3.02, P4.01)"
    rc, l = run('--list')
    got = {r['phase']: [t['id'] for t in r['tasks']] for r in l['phases']}
    assert got == {'P3': ['P3.01', 'P3.02'], 'P4': ['P4.01']}, got
    p3 = next(r for r in l['phases'] if r['phase'] == 'P3')
    assert p3['tasks'][0]['critical'] and p3['tasks'][0]['ready']
    p4 = next(r for r in l['phases'] if r['phase'] == 'P4')
    assert not p4['tasks'][0]['ready'] and p4['tasks'][0]['waits'] == ['P3'], p4
    print('next_task.py testleri geçti')


if __name__ == '__main__':
    main()
