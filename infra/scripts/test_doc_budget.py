#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""doc_budget.py regresyon testi: `python3 test_doc_budget.py` (çıkış 0 = geçti)."""
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
TODO = """# T

## Durum özeti
x

## P0 — Bitti
- [x] **P0.01 — A.** x
- [~] **P0.02 — B.** x

## P1 — Açık
- **Bağımlılık:** P0.01
- [ ] **P1.01 — C.** x

## P2 — Kapandı ama faz bitmedi
- **Durum:** IN_PROGRESS
- [x] **P2.01 — D.** x

## Manuel işler
| # | İş | Neden | Bloke | Durum |
|---|---|---|---|---|
"""


def run(root, *args):
    return subprocess.run([sys.executable, os.path.join(HERE, 'doc_budget.py'), '--root', root, *args],
                          capture_output=True, text=True)


def main():
    with tempfile.TemporaryDirectory() as d:
        open(os.path.join(d, 'AGENTS.md'), 'w').write('# A\n' + 'x\n' * 130)
        open(os.path.join(d, 'CLAUDE.md'), 'w').write('# C\n')
        open(os.path.join(d, 'TODO.md'), 'w').write(TODO)
        rows = ''.join(f'| 2026-0{1 + i % 2}-01T00:00Z | t | P0.01 | DONE | {"y" * 900} | K1 PASS | — | — | Next |\n'
                       for i in range(80))
        open(os.path.join(d, 'RUNLOG.md'), 'w').write('# R\n\n| UTC | a | b | c | d | e | f | g | h |\n' + rows)
        r = run(d)
        assert r.returncode == 5 and 'AGENTS.md: 131 satır' in r.stdout and '@AGENTS.md' in r.stdout, r.stdout
        assert run(d, '--archive-phases', '--rotate-runlog').returncode == 0
        todo = open(os.path.join(d, 'TODO.md')).read()
        assert '[x] **P0.01' not in todo and 'docs/todo/archive.md#p0' in todo and 'P1.01' in todo, todo
        assert 'P0.01 — A' in open(os.path.join(d, 'docs/todo/archive.md')).read()
        # bütün işleri kapalı ama Durum'u DONE olmayan faz (K2/review bekliyor) yerinde kalır
        assert '[x] **P2.01 — D.**' in todo and 'archive.md#p2' not in todo, todo
        kept = open(os.path.join(d, 'RUNLOG.md')).read().count('| 2026-')
        archived = sum(open(os.path.join(d, 'docs/run-log', f)).read().count('| 2026-')
                       for f in os.listdir(os.path.join(d, 'docs/run-log')))
        assert kept + archived == 80 and 10 <= kept < 80, (kept, archived)
        assert os.path.getsize(os.path.join(d, 'RUNLOG.md')) <= 31 * 1024 + 2000
        before = open(os.path.join(d, 'TODO.md')).read()
        run(d, '--archive-phases', '--rotate-runlog')
        assert open(os.path.join(d, 'TODO.md')).read() == before, 'idempotent değil'
        # yeni sonraki iş seçimi arşivden etkilenmez: P1.01'in P0.01 bağımlılığı kapalı sayılır
        n = subprocess.run([sys.executable, os.path.join(HERE, 'next_task.py'), '--todo',
                            os.path.join(d, 'TODO.md'), '--json'], capture_output=True, text=True)
        assert n.returncode == 0 and '"P1.01"' in n.stdout, n.stdout
    print('doc_budget.py testleri geçti')


if __name__ == '__main__':
    main()
