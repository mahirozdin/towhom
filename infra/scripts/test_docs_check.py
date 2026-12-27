#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""docs_check.py regression test (proof by violation): `python3 test_docs_check.py` (exit 0 = passed).

Builds a tiny fake repo (git-initialised, untracked files count), asserts it is clean, then injects
one deliberate violation per check (D0–D8), asserts the gate fails with the right code, reverts it
and asserts clean again.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
HDR = '> Last updated: 2026-12-03 — P0.02\n'

BLUEPRINT = """# Blueprint
## 0. How to use
### 0.1 Tags
x
## 1. Vision
### 1.1 Thesis
```text
### 9.9 Not a heading (inside a fence)
## 8. Not a chapter
```
## 2. References
x
"""

ADR = """# ADR-{n}: {title}

- **Status:** Accepted
- **Date:** 2026-12-03

## Context
c
## Decision
d
## Alternatives
a
## Consequences
c
## Enforcement
`docs:check`
"""

PKG = {'name': 'fixture', 'private': True, 'scripts': {'next': 'python3 x.py', 'docs:check': 'python3 y.py'}}

FILES = {
    'AGENTS.md': """# AGENTS
See [docs](docs/README.md) and [line ref](ARCHITECTURE.md:3).
| # | Invariant |
|---|---|
| I-01 | one client |
| I-02 | no client AI |
| Shells | [.claude/rules/shells.md](.claude/rules/shells.md) |
""",
    'CLAUDE.md': '@AGENTS.md\n',
    'TODO.md': '# TODO\n- [x] **P1.01 — Done.**\n- [ ] ⛓P1.01 **P1.02 — Server.** Serve /mcp with per-call scope checks; test. Kritik yol.\n',
    'RUNLOG.md': '# RUNLOG\n',
    'ARCHITECTURE.md': """# Architecture
I-01 holds.
- [ADR-0001](docs/adr/0001-first.md)
- [ADR-0002](docs/adr/0002-second.md#context)
""",
    'docs/README.md': '# Docs\n\n' + HDR + """
[vision](product/vision.md) · [web](https://example.com) · [mail](mailto:a@b.c) · [top](#docs)
`[inline](nope.md)` is code, not a link.
```markdown
[fenced](nope.md)
```
[ref]: product/vision.md
""",
    'docs/product/vision.md': '# Vision\n\n' + HDR + '[back](../README.md)\n',
    'docs/run-log/2026-11.md': '[old](gone.md)\n',
    'docs/todo/archive.md': '[old](gone.md)\n',
    'docs/blueprint/email-client-blueprint-v2.0.md': BLUEPRINT + '[nope](nope.md)\n',
    'docs/reference/blueprint-map.md': '# Map\n\n' + HDR + """
| § | Title | Target | Covered |
|---|---|---|---|
| §0.1 | Tags | [vision](../product/vision.md#tags) | yes |
| §1.1 | Thesis | [vision](../product/vision.md), [docs](../README.md) | yes |
| §2 | References | [vision](../product/vision.md) | yes |
""",
    'docs/adr/README.md': '# ADRs\n- [0001](0001-first.md)\n- [0002](0002-second.md)\n',
    'docs/adr/0001-first.md': ADR.format(n='0001', title='First').replace(
        '- **Status:** Accepted\n', '- **Status:** Accepted — G-01 pass on web; iOS pending MV-01\n'),
    'docs/adr/0002-second.md': ADR.format(n='0002', title='Second').replace(
        '- **Status:** Accepted\n', '- **Status:** Accepted — G-02 fail, fallback B adopted; G-03 pending M05\n'),
    'docs/reference/implementation-plan.md': '# Plan\n\n' + HDR + """
## Feasibility gates

| Gate | Question | Fallback | Outcome | ADR |
|---|---|---|---|---|
| G-01 Shells | One build? | Perf work | **pass** on web; iOS **pending MV-01** | [0001](../adr/0001-first.md) |
| G-02 Store | WASM? | Plugin | **fail** → fallback B adopted | [0002](../adr/0002-second.md) |
| G-03 Sign-in | Entra? | Postpone | **pending M05** | [0002](../adr/0002-second.md) |

## Next
""",
    'docs/development/commands.md': '# Commands\n\n' + HDR + """
| Command | Layer | What it does |
|---|---|---|
| `npm run next` | — | next task |
| `npm run docs:check` | K1 | docs gate |
""",
    'package.json': json.dumps(PKG, indent=2) + '\n',
    '.claude/rules/shells.md': '---\npaths:\n  - "apps/shell-electron/**"\n---\n# Shells\nI-01, I-02.\n',
}


def gate(root):
    return subprocess.run([sys.executable, os.path.join(HERE, 'docs_check.py'), '--root', root],
                          capture_output=True, text=True)


class Repo:
    def __init__(self, root):
        self.root = root

    def path(self, rel):
        return os.path.join(self.root, rel)

    def write(self, rel, text):
        os.makedirs(os.path.dirname(self.path(rel)) or self.root, exist_ok=True)
        with open(self.path(rel), 'w', encoding='utf-8') as f:
            f.write(text)

    def read(self, rel):
        with open(self.path(rel), encoding='utf-8') as f:
            return f.read()


def edit(rel, old, new):
    def apply(repo):
        text = repo.read(rel)
        assert old in text, (rel, old)
        repo.write(rel, text.replace(old, new, 1))
    return apply


def add(rel, text):
    return lambda repo: repo.write(rel, text)


def remove(rel):
    return lambda repo: os.remove(repo.path(rel))


def pkg_with(**scripts):
    p = json.loads(json.dumps(PKG))
    p['scripts'].update(scripts)
    return add('package.json', json.dumps(p))


VIOLATIONS = [
    ('D0', 'required TODO.md missing', [remove('TODO.md')]),
    ('D0', 'required docs/README.md missing', [remove('docs/README.md')]),
    ('D1', 'broken relative link', [edit('docs/README.md', '[top](#docs)', '[x](product/missing.md)')]),
    ('D1', 'broken image', [edit('docs/product/vision.md', '[back]', '![img](img/none.png) [back]')]),
    ('D1', 'link target cut by a sentence', [edit('docs/README.md', '(product/vision.md)', '(product/vis. v2 (P1.01) adds `x` (plain).ion.md)')]),
    ('D1', 'broken :line link', [edit('AGENTS.md', 'ARCHITECTURE.md:3', 'ARCH.md:3')]),
    ('D2', 'blueprint section without a row', [edit('docs/reference/blueprint-map.md',
                                                    '| §2 | References | [vision](../product/vision.md) | yes |\n', '')]),
    ('D2', 'duplicated row', [edit('docs/reference/blueprint-map.md', '| §2 |',
                                   '| §1.1 | Thesis | [docs](../README.md) | yes |\n| §2 |')]),
    ('D2', 'row without a link', [edit('docs/reference/blueprint-map.md',
                                       '| §2 | References | [vision](../product/vision.md) |', '| §2 | References | vision |')]),
    ('D2', 'link to a missing target', [edit('docs/reference/blueprint-map.md', '[vision](../product/vision.md) | yes |\n',
                                             '[vision](../product/gone.md) | yes |\n')]),
    ('D2', 'row not marked yes', [edit('docs/reference/blueprint-map.md', '| §0.1 | Tags | [vision](../product/vision.md#tags) | yes |',
                                       '| §0.1 | Tags | [vision](../product/vision.md#tags) | partial |')]),
    ('D2', 'row for a section the blueprint lacks', [edit('docs/reference/blueprint-map.md', '| §2 |',
                                                          '| §9.9 | Fake | [docs](../README.md) | yes |\n| §2 |')]),
    ('D3', 'ADR not linked from README', [add('docs/adr/0003-third.md', ADR.format(n='0003', title='Third')),
                                          edit('ARCHITECTURE.md', '- [ADR-0001]', '- [ADR-0003](docs/adr/0003-third.md)\n- [ADR-0001]')]),
    ('D3', 'ADR not linked from ARCHITECTURE.md', [edit('ARCHITECTURE.md', '- [ADR-0002](docs/adr/0002-second.md#context)\n', '')]),
    ('D3', 'ADR numbers not contiguous', [remove('docs/adr/0002-second.md'),
                                          add('docs/adr/0004-fourth.md', ADR.format(n='0004', title='Fourth')),
                                          edit('docs/adr/README.md', '0002-second.md', '0004-fourth.md'),
                                          edit('ARCHITECTURE.md', '0002-second.md', '0004-fourth.md')]),
    ('D3', 'duplicate ADR number', [add('docs/adr/0002-dupe.md', ADR.format(n='0002', title='Dupe')),
                                    edit('docs/adr/README.md', '- [0002]', '- [dupe](0002-dupe.md)\n- [0002]'),
                                    edit('ARCHITECTURE.md', '- [ADR-0001]', '- [d](docs/adr/0002-dupe.md)\n- [ADR-0001]')]),
    ('D3', 'title number mismatch', [edit('docs/adr/0002-second.md', '# ADR-0002:', '# ADR-0007:')]),
    ('D3', 'missing Status line', [edit('docs/adr/0001-first.md', '- **Status:** Accepted — G-01 pass on web; iOS pending MV-01\n', '')]),
    ('D3', 'missing Enforcement heading', [edit('docs/adr/0001-first.md', '## Enforcement', '## Notes')]),
    ('D4', 'script not documented', [pkg_with(**{'verify:task': 'bash v.sh'})]),
    ('D4', 'documented command is not a script', [edit('docs/development/commands.md', '| `npm run next` |',
                                                       '| `npm run lint` | K1 | lint |\n| `npm run next` |')]),
    ('D5', 'living doc without header', [edit('docs/product/vision.md', HDR, '')]),
    ('D5', 'header with wrong format', [edit('docs/product/vision.md', HDR, '> Last updated: 3 Dec 2026\n')]),
    ('D6', 'rule without frontmatter', [add('.claude/rules/shells.md', '# Shells\nI-01\n')]),
    ('D6', 'rule with empty paths', [add('.claude/rules/shells.md', '---\npaths: []\n---\n# Shells\n')]),
    ('D6', 'rule not linked from AGENTS.md', [add('.claude/rules/extra.md', '---\npaths:\n  - "x/**"\n---\n# X\n')]),
    ('D6', 'undefined invariant ID', [edit('ARCHITECTURE.md', 'I-01 holds.', 'I-01 and I-99 hold.')]),
    ('D8', 'open task that only points elsewhere', [edit('TODO.md', 'Serve /mcp with per-call scope checks; test.', 'See [docs](docs/README.md).')]),
    ('D8', 'open task without a description', [edit('TODO.md', ' Serve /mcp with per-call scope checks; test. Kritik yol.', '')]),
    ('D7', 'gate plan missing', [remove('docs/reference/implementation-plan.md')]),
    ('D7', 'gate table without Outcome column', [edit('docs/reference/implementation-plan.md', '| Fallback | Outcome | ADR |', '| Fallback | Notes | ADR |')]),
    ('D7', 'gate without an outcome', [edit('docs/reference/implementation-plan.md', '**pending M05**', '—')]),
    ('D7', 'pending without an M row', [edit('docs/reference/implementation-plan.md', '**pending M05**', 'pending G-03')]),
    ('D7', 'fail without a fallback', [edit('docs/reference/implementation-plan.md', '**fail** → fallback B adopted', '**fail**')]),
    ('D7', 'gate IDs not contiguous', [edit('docs/reference/implementation-plan.md', '| G-02 Store |', '| G-04 Store |')]),
    ('D7', 'gate row without an ADR link', [edit('docs/reference/implementation-plan.md', '| [0002](../adr/0002-second.md) |\n\n', '| ADR-0002 |\n\n')]),
    ('D7', 'ADR status does not name its gate', [edit('docs/adr/0002-second.md', 'G-03 pending M05', 'Microsoft pending M05')]),
    ('D7', 'ADR status pending a gate, not an M row', [edit('docs/adr/0001-first.md',
                                                              'G-01 pass on web; iOS pending MV-01', 'evidence pending G-01')]),
]


def main():
    tmp = tempfile.mkdtemp(prefix='towhom-docs-check-')
    try:
        root = os.path.join(tmp, 'repo')
        os.makedirs(root)
        subprocess.run(['git', 'init', '-q', root], check=True)
        repo = Repo(root)
        for rel, text in FILES.items():
            repo.write(rel, text)
        r = gate(root)
        assert r.returncode == 0, 'clean fixture must pass:\n' + r.stdout + r.stderr
        assert 'loss = 0' in r.stdout and '3 blueprint sections' in r.stdout, r.stdout
        snapshot = os.path.join(tmp, 'snap')
        shutil.copytree(root, snapshot, ignore=shutil.ignore_patterns('.git'))
        for code, desc, steps in VIOLATIONS:
            for step in steps:
                step(repo)
            r = gate(root)
            assert r.returncode != 0, f'{code} ({desc}) not caught:\n{r.stdout}'
            assert f'✗ {code} ' in r.stdout, f'{code} ({desc}) failed under another code:\n{r.stdout}'
            # revert: restore the snapshot over the working tree
            for d, dirs, files in os.walk(root):
                dirs[:] = [x for x in dirs if x != '.git']
                for f in files:
                    p = os.path.join(d, f)
                    if not os.path.exists(os.path.join(snapshot, os.path.relpath(p, root))):
                        os.remove(p)
            shutil.copytree(snapshot, root, dirs_exist_ok=True)
            r = gate(root)
            assert r.returncode == 0, f'not clean again after reverting {code} ({desc}):\n{r.stdout}'
        # outside git the directory-walk fallback must find the same problems
        shutil.rmtree(os.path.join(root, '.git'))
        assert gate(root).returncode == 0
        edit('docs/README.md', '[top](#docs)', '[x](product/missing.md)')(repo)
        r = gate(root)
        assert r.returncode != 0 and '✗ D1 ' in r.stdout, r.stdout
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(f'docs_check.py tests passed ({len(VIOLATIONS)} violations caught: D0–D8)')


if __name__ == '__main__':
    main()
