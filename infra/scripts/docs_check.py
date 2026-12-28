#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Documentation consistency gate for ToWhom (part of `npm run docs:check`).

Checks (stable codes, printed with every failure):
  D0  required input missing (a missing input is a failure, never a pass)
  D1  broken relative Markdown links / images, link targets with a space
  D2  blueprint traceability matrix (docs/reference/blueprint-map.md): one row per blueprint
      section, every row links to existing target files and is marked `yes` -> "loss = 0"
  D3  ADR consistency: docs/adr/NNNN-*.md == docs/adr/README.md links == ARCHITECTURE.md links;
      numbers unique and contiguous from 0001; title, Status line and the five required headings
  D4  docs/development/commands.md command table == package.json "scripts" (both directions)
  D5  living-doc header `> Last updated: YYYY-MM-DD — <task>` within the first 8 lines
  D6  root contract: .claude/rules/*.md have a `paths:` frontmatter list and are linked from
      AGENTS.md; every invariant ID used in rules/ARCHITECTURE.md is defined in AGENTS.md
  D7  feasibility gate outcomes (docs/reference/implementation-plan.md "## Feasibility gates"): gate IDs
      contiguous from G-01; every gate has an Outcome cell with pass, fail + fallback or "pending M.."
      (an M/MV row, never a bare "pending"); every gate row links its ADR, whose Status line names the
      gate and follows the same outcome rule
  D8  open TODO.md tasks state their work: a `- [ ] **Pn.nn — Title.**` line carries a description
      beyond `Kritik yol.`/`Kaynak:` and a bare `See [..](..)` pointer (a deferral is never an empty stub)

Usage: docs_check.py [--root DIR]      Exit: 0 clean · 1 violation(s)
Stdlib only.
"""
import argparse
import json
import os
import re
import subprocess
import sys
from urllib.parse import unquote

BLUEPRINT = 'docs/blueprint/email-client-blueprint-v2.0.md'
BLUEPRINT_MAP = 'docs/reference/blueprint-map.md'
REQUIRED = [
    'AGENTS.md', 'CLAUDE.md', 'TODO.md', 'RUNLOG.md', 'ARCHITECTURE.md', 'docs/README.md',
    BLUEPRINT_MAP, 'docs/adr/README.md', 'docs/development/commands.md', 'package.json',
]
# D1 never scans these (frozen or archived text; links there are historical)
D1_SKIP_PREFIXES = ('docs/run-log/', '.setup/', 'node_modules/', '.faz/')
D1_SKIP_FILES = {BLUEPRINT, 'docs/todo/archive.md'}
WALK_SKIP_DIRS = {'.git', 'node_modules', '.setup', '.faz', 'target', 'dist', 'build'}
# D5 scope
D5_EXCLUDE = ('docs/blueprint/', 'docs/adr/', 'docs/run-log/', 'docs/todo/')
HEADER_RE = re.compile(r'^> Last updated: \d{4}-\d{2}-\d{2} — \S+')
ADR_FILE_RE = re.compile(r'^docs/adr/(\d{4})-[^/]+\.md$')
GATE_PLAN = 'docs/reference/implementation-plan.md'
GATE_ID_RE = re.compile(r'^\**(G-(\d{2}))\b')
PASS_RE = re.compile(r'\bpass(?:es|ed)?\b', re.I)
FAIL_RE = re.compile(r'\bfail(?:s|ed)?\b', re.I)
PENDING_M_RE = re.compile(r'\bpending\**\s+\**MV?-?\d{2}\b', re.I)
BARE_PENDING_RE = re.compile(r'\bpending\b(?!\**\s+\**MV?-?\d{2}\b)', re.I)
ADR_HEADINGS = ['## Context', '## Decision', '## Alternatives', '## Consequences', '## Enforcement']

FENCE_RE = re.compile(r'^\s*(```|~~~)')
INLINE_CODE_RE = re.compile(r'`+[^`]*`+')
LINK_RE = re.compile(r'!?\[(?:[^\[\]]|\[[^\]]*\])*\]\(\s*<?([^)\s>]+)>?(?:\s+["\'(][^)]*)?\)')
# `[text](a b)`: a space ends the target, so Markdown shows this as plain text and LINK_RE does not see it
SPACED_LINK_RE = re.compile(r'\]\(\s*(?!<)([^)\s]+\s+[^)\s"\'(][^)]*)\)')
REFDEF_RE = re.compile(r'^\s{0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s+.*)?$')
SCHEME_RE = re.compile(r'^[a-zA-Z][a-zA-Z0-9+-]*:(?!\d)')  # http:, mailto:, … but not `file.md:12`
LINE_SUFFIX_RE = re.compile(r':(?:L?\d+)(?:[-:]L?\d+)?$')


def default_root():
    return os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))


def read(path):
    with open(path, encoding='utf-8', errors='replace') as f:
        return f.read()


def list_files(root):
    """Tracked + untracked-not-ignored files (git); directory walk outside git."""
    try:
        r = subprocess.run(['git', '-C', root, 'ls-files', '-co', '--exclude-standard', '-z'],
                           capture_output=True, text=True)
        top = subprocess.run(['git', '-C', root, 'rev-parse', '--show-toplevel'],
                             capture_output=True, text=True)
        if r.returncode == 0 and top.returncode == 0 and \
                os.path.realpath(top.stdout.strip()) == os.path.realpath(root):
            files = [f for f in r.stdout.split('\0') if f]
            return sorted({f for f in files if os.path.isfile(os.path.join(root, f))})
    except OSError:
        pass
    out = []
    for d, dirs, files in os.walk(root):
        dirs[:] = [x for x in dirs if x not in WALK_SKIP_DIRS]
        for f in files:
            out.append(os.path.relpath(os.path.join(d, f), root).replace(os.sep, '/'))
    return sorted(out)


def iter_link_lines(text):
    """Yield (lineno, line-without-inline-code) outside fenced code blocks."""
    fence = None
    for n, line in enumerate(text.splitlines(), 1):
        m = FENCE_RE.match(line)
        if m:
            if fence is None:
                fence = m.group(1)
            elif m.group(1) == fence:
                fence = None
            continue
        if fence is None:
            yield n, INLINE_CODE_RE.sub('', line)


def extract_links(text):
    for n, line in iter_link_lines(text):
        for m in LINK_RE.finditer(line):
            yield n, m.group(1)
        m = REFDEF_RE.match(line)
        if m:
            yield n, m.group(1)


def resolve(root, src_rel, target):
    """Return the repo-relative resolved path of a local link, or None if it is not local."""
    t = target.strip()
    if not t or t.startswith('#') or SCHEME_RE.match(t):
        return None
    t = t.split('#', 1)[0].split('?', 1)[0]
    if not t:
        return None
    t = LINE_SUFFIX_RE.sub('', unquote(t))
    if t.startswith('/'):
        path = os.path.normpath(os.path.join(root, t.lstrip('/')))
    else:
        path = os.path.normpath(os.path.join(root, os.path.dirname(src_rel), t))
    return path


class Report:
    def __init__(self):
        self.failures = []
        self.lines = []

    def ok(self, code, msg):
        self.lines.append(f'✓ {code} {msg}')

    def fail(self, code, title, items):
        self.lines.append(f'✗ {code} {title}')
        for it in items:
            self.lines.append(f'    ✗ {code} {it}')
        self.failures.append(code)


def check_required(root, rep):
    missing = [p for p in REQUIRED if not os.path.isfile(os.path.join(root, p))]
    if missing:
        rep.fail('D0', f'{len(missing)} required input(s) missing', [f'{p}: missing' for p in missing])
    else:
        rep.ok('D0', f'all {len(REQUIRED)} required inputs present')
    return set(missing)


def check_links(root, files, rep):
    md = [f for f in files if f.endswith('.md') and f not in D1_SKIP_FILES
          and not f.startswith(D1_SKIP_PREFIXES) and '/node_modules/' not in f]
    bad, count = [], 0
    for f in md:
        text = read(os.path.join(root, f))
        for n, line in iter_link_lines(text):
            for m in SPACED_LINK_RE.finditer(line):
                bad.append(f'{f}:{n}: link target with a space → {m.group(1)}')
        for n, target in extract_links(text):
            path = resolve(root, f, target)
            if path is None:
                continue
            count += 1
            if not os.path.exists(path):
                bad.append(f'{f}:{n}: broken link → {target}')
    if bad:
        rep.fail('D1', f'{len(bad)} broken relative link(s)', bad)
    else:
        rep.ok('D1', f'{count} relative links resolve in {len(md)} Markdown files')


def blueprint_keys(text):
    """Required matrix keys: every `### N.M` heading; every `## N.` heading without `###` children."""
    keys, chapters, fence = [], [], None
    has_child = {}
    for line in text.splitlines():
        m = FENCE_RE.match(line)
        if m:
            fence = m.group(1) if fence is None else (None if m.group(1) == fence else fence)
            continue
        if fence:
            continue
        m = re.match(r'^##\s+(\d+)\.\s+(.+?)\s*$', line)
        if m:
            chapters.append(m.group(1))
            has_child.setdefault(m.group(1), False)
            keys.append(('chapter', m.group(1)))
            continue
        m = re.match(r'^###\s+(\d+)\.(\d+)\s+(.+?)\s*$', line)
        if m:
            has_child[m.group(1)] = True
            keys.append(('section', f'{m.group(1)}.{m.group(2)}'))
    out = []
    for kind, k in keys:
        if kind == 'section' or not has_child.get(k):
            out.append(f'§{k}')
    return out


def split_row(line):
    s = line.strip()
    if not s.startswith('|'):
        return None
    s = s[1:]
    if s.endswith('|'):
        s = s[:-1]
    return [c.strip() for c in re.split(r'(?<!\\)\|', s)]


def check_matrix(root, rep, missing):
    if BLUEPRINT_MAP in missing:
        rep.fail('D2', 'traceability matrix missing', [f'{BLUEPRINT_MAP}: missing'])
        return
    bp = os.path.join(root, BLUEPRINT)
    if not os.path.isfile(bp):
        rep.fail('D2', 'frozen blueprint missing', [f'{BLUEPRINT}: missing'])
        return
    required = blueprint_keys(read(bp))
    if not required:
        rep.fail('D2', 'no sections parsed from the blueprint', [f'{BLUEPRINT}: no `## N.` / `### N.M` headings'])
        return
    rows, errors = {}, []
    for n, line in enumerate(read(os.path.join(root, BLUEPRINT_MAP)).splitlines(), 1):
        cells = split_row(line)
        if not cells:
            continue
        key = cells[0].strip('*` ')
        if not re.fullmatch(r'§\d+(?:\.\d+)?', key):
            continue
        if key in rows:
            errors.append(f'{BLUEPRINT_MAP}:{n}: {key} duplicated (first at line {rows[key]})')
            continue
        rows[key] = n
        if len(cells) < 4:
            errors.append(f'{BLUEPRINT_MAP}:{n}: {key} row has {len(cells)} cells, expected ≥4')
            continue
        links = [t for c in cells[2:-1] for _, t in extract_links(c)]
        local = [t for t in links if resolve(root, BLUEPRINT_MAP, t) is not None]
        if not local:
            errors.append(f'{BLUEPRINT_MAP}:{n}: {key} has no link to a target file')
        for t in local:
            if not os.path.exists(resolve(root, BLUEPRINT_MAP, t)):
                errors.append(f'{BLUEPRINT_MAP}:{n}: {key} target does not exist → {t}')
        if cells[-1].strip('*` ').lower() != 'yes':
            errors.append(f'{BLUEPRINT_MAP}:{n}: {key} last cell is "{cells[-1]}", expected "yes"')
    for k in required:
        if k not in rows:
            errors.append(f'{BLUEPRINT_MAP}: {k} missing (blueprint section has no row)')
    for k, n in rows.items():
        if k not in required:
            errors.append(f'{BLUEPRINT_MAP}:{n}: {k} is not a section of the frozen blueprint')
    if errors:
        rep.fail('D2', f'traceability matrix incomplete ({len(errors)} problem(s))', errors)
    else:
        rep.ok('D2', f'traceability: {len(required)} blueprint sections mapped, loss = 0')


def linked_adrs(root, src_rel):
    out = set()
    for _, t in extract_links(read(os.path.join(root, src_rel))):
        p = resolve(root, src_rel, t)
        if p is None:
            continue
        rel = os.path.relpath(p, root).replace(os.sep, '/')
        if ADR_FILE_RE.match(rel):
            out.add(rel)
    return out


def check_adrs(root, files, rep, missing):
    errors = []
    adr_dir = os.path.join(root, 'docs', 'adr')
    on_disk = set()
    if os.path.isdir(adr_dir):
        on_disk = {f'docs/adr/{f}' for f in os.listdir(adr_dir) if ADR_FILE_RE.match(f'docs/adr/{f}')}
    if not on_disk:
        errors.append('docs/adr/: no NNNN-*.md ADR files')
    sources = {}
    for src in ('docs/adr/README.md', 'ARCHITECTURE.md'):
        if src in missing:
            errors.append(f'{src}: missing')
        else:
            sources[src] = linked_adrs(root, src)
    for src, linked in sources.items():
        for f in sorted(on_disk - linked):
            errors.append(f'{src}: does not link {f}')
        for f in sorted(linked - on_disk):
            errors.append(f'{src}: links {f}, which does not exist')
    nums = {}
    for f in sorted(on_disk):
        num = ADR_FILE_RE.match(f).group(1)
        nums.setdefault(num, []).append(f)
    for num, fs in sorted(nums.items()):
        if len(fs) > 1:
            errors.append(f'ADR number {num} used by {len(fs)} files: {", ".join(fs)}')
    expected = [f'{i:04d}' for i in range(1, len(nums) + 1)]
    if sorted(nums) != expected and nums:
        gaps = sorted(set(expected) - set(nums))
        errors.append(f'ADR numbers not contiguous from 0001 (missing {", ".join(gaps) or "—"}; '
                      f'found {", ".join(sorted(nums))})')
    for f in sorted(on_disk):
        num = ADR_FILE_RE.match(f).group(1)
        text = read(os.path.join(root, f))
        lines = text.splitlines()
        title = next((l for l in lines if l.startswith('# ')), None)
        m = re.match(r'^# ADR-(\d{4}):\s*\S', title or '')
        if not m:
            errors.append(f'{f}: first title must be "# ADR-{num}: <Title>" (found {title!r})')
        elif m.group(1) != num:
            errors.append(f'{f}: title says ADR-{m.group(1)}, file number is {num}')
        if not re.search(r'^\s*(?:[-*]\s*)?\*\*Status:\*\*\s*\S', text, re.M):
            errors.append(f'{f}: missing "**Status:**" line')
        stripped = {l.rstrip() for l in lines}
        for h in ADR_HEADINGS:
            if h not in stripped:
                errors.append(f'{f}: missing heading "{h}"')
    if errors:
        rep.fail('D3', f'ADR set inconsistent ({len(errors)} problem(s))', errors)
    else:
        rep.ok('D3', f'{len(on_disk)} ADRs consistent across docs/adr/, docs/adr/README.md and ARCHITECTURE.md')


def check_commands(root, rep, missing):
    errors = []
    if 'package.json' in missing or 'docs/development/commands.md' in missing:
        rep.fail('D4', 'inputs missing', [f'{p}: missing' for p in ('package.json', 'docs/development/commands.md')
                                          if p in missing])
        return
    try:
        scripts = set((json.loads(read(os.path.join(root, 'package.json'))).get('scripts') or {}).keys())
    except ValueError as e:
        rep.fail('D4', 'package.json is not valid JSON', [str(e)])
        return
    documented = {}
    for n, line in enumerate(read(os.path.join(root, 'docs/development/commands.md')).splitlines(), 1):
        cells = split_row(line)
        if not cells:
            continue
        m = re.fullmatch(r'`npm run ([^\s`]+)[^`]*`', cells[0])
        if m:
            if m.group(1) in documented:
                errors.append(f'docs/development/commands.md:{n}: `npm run {m.group(1)}` listed twice')
            documented.setdefault(m.group(1), n)
    for s in sorted(scripts - set(documented)):
        errors.append(f'package.json script "{s}" is not documented in docs/development/commands.md')
    for s in sorted(set(documented) - scripts):
        errors.append(f'docs/development/commands.md:{documented[s]}: `npm run {s}` is not a package.json script')
    if errors:
        rep.fail('D4', 'commands.md and package.json disagree', errors)
    else:
        rep.ok('D4', f'{len(scripts)} package.json scripts == commands.md table')


def check_headers(root, files, rep):
    docs = [f for f in files if f.startswith('docs/') and f.endswith('.md') and not f.startswith(D5_EXCLUDE)]
    bad = []
    for f in docs:
        head = read(os.path.join(root, f)).splitlines()[:8]
        if not any(HEADER_RE.match(l) for l in head):
            bad.append(f'{f}: no "> Last updated: YYYY-MM-DD — <task>" line in the first 8 lines')
    if bad:
        rep.fail('D5', f'{len(bad)} living doc(s) without a header', bad)
    else:
        rep.ok('D5', f'{len(docs)} living docs carry a "Last updated" header')


def frontmatter_paths(text):
    lines = text.splitlines()
    if not lines or lines[0].strip() != '---':
        return None
    try:
        end = next(i for i in range(1, len(lines)) if lines[i].strip() == '---')
    except StopIteration:
        return None
    block = lines[1:end]
    try:
        import yaml  # optional
        data = yaml.safe_load('\n'.join(block)) or {}
        if isinstance(data, dict):
            p = data.get('paths')
            if isinstance(p, str):
                return [p] if p.strip() else []
            return [x for x in (p or []) if isinstance(x, str) and x.strip()]
    except Exception:
        pass
    items = []
    for i, l in enumerate(block):
        m = re.match(r'^paths:\s*(.*)$', l)
        if not m:
            continue
        inline = m.group(1).strip()
        if inline.startswith('['):
            return [x.strip().strip('"\'') for x in inline.strip('[]').split(',') if x.strip().strip('"\'')]
        if inline:
            return [inline.strip('"\'')]
        for nl in block[i + 1:]:
            mm = re.match(r'^\s+-\s*(.+?)\s*$', nl)
            if not mm:
                break
            v = mm.group(1).strip('"\'')
            if v:
                items.append(v)
        return items
    return []


def check_root_contract(root, rep, missing):
    errors = []
    rules_dir = os.path.join(root, '.claude', 'rules')
    rules = sorted(f'.claude/rules/{f}' for f in os.listdir(rules_dir) if f.endswith('.md')) \
        if os.path.isdir(rules_dir) else []
    if not rules:
        errors.append('.claude/rules/: no rule files (the critical-path table needs them)')
    agents_links, defined = set(), set()
    if 'AGENTS.md' in missing:
        errors.append('AGENTS.md: missing')
    else:
        agents = read(os.path.join(root, 'AGENTS.md'))
        for _, t in extract_links(agents):
            p = resolve(root, 'AGENTS.md', t)
            if p:
                agents_links.add(os.path.relpath(p, root).replace(os.sep, '/'))
        defined = set(re.findall(r'^\|\s*\**(I-\d{2})\**\s*\|', agents, re.M))
        if not defined:
            errors.append('AGENTS.md: no invariant table rows ("| I-NN | …")')
    for r in rules:
        text = read(os.path.join(root, r))
        paths = frontmatter_paths(text)
        if paths is None:
            errors.append(f'{r}: must start with YAML frontmatter (---)')
        elif not paths:
            errors.append(f'{r}: frontmatter has no non-empty "paths:" list')
        if 'AGENTS.md' not in missing and r not in agents_links:
            errors.append(f'{r}: not linked from AGENTS.md')
    used = {}
    for src in rules + ['ARCHITECTURE.md']:
        p = os.path.join(root, src)
        if not os.path.isfile(p):
            continue
        for n, line in enumerate(read(p).splitlines(), 1):
            for inv in re.findall(r'\bI-\d{2}\b', line):
                used.setdefault(inv, f'{src}:{n}')
    if defined:
        for inv, where in sorted(used.items()):
            if inv not in defined:
                errors.append(f'{where}: invariant {inv} is not defined in the AGENTS.md table')
    if errors:
        rep.fail('D6', f'root contract references broken ({len(errors)} problem(s))', errors)
    else:
        rep.ok('D6', f'{len(rules)} rule files with paths: + linked from AGENTS.md; '
                     f'{len(used)} invariant IDs used, all defined')


def outcome_problems(text):
    """Problems with one outcome statement (D7): pass, fail + fallback or "pending M.."."""
    plain = INLINE_CODE_RE.sub('', text)
    out = []
    if not (PASS_RE.search(plain) or FAIL_RE.search(plain) or PENDING_M_RE.search(plain)):
        out.append('no outcome (pass, fail + fallback or "pending M..")')
    if BARE_PENDING_RE.search(plain):
        out.append('"pending" without an M row (write "pending M05", "pending MV-01", …)')
    if FAIL_RE.search(plain) and 'fallback' not in plain.lower():
        out.append('"fail" without the fallback it triggers')
    return out


def check_gates(root, rep):
    errors = []
    path = os.path.join(root, GATE_PLAN)
    if not os.path.isfile(path):
        rep.fail('D7', 'gate plan missing', [f'{GATE_PLAN}: missing'])
        return
    lines = read(path).splitlines()
    start = next((i for i, l in enumerate(lines) if l.strip() == '## Feasibility gates'), None)
    if start is None:
        rep.fail('D7', 'no gate table', [f'{GATE_PLAN}: no "## Feasibility gates" section'])
        return
    header, rows = None, []
    for n in range(start + 1, len(lines)):
        line = lines[n]
        if line.startswith('## '):
            break
        cells = split_row(line)
        if cells is None:
            if header is not None:
                break
            continue
        if header is None:
            header = [c.lower() for c in cells]
        elif not all(re.fullmatch(r':?-+:?', c) for c in cells):
            rows.append((n + 1, cells))
    if header is None:
        rep.fail('D7', 'no gate table', [f'{GATE_PLAN}: no table under "## Feasibility gates"'])
        return
    col = {name: next((i for i, h in enumerate(header) if h.startswith(name)), None)
           for name in ('gate', 'outcome', 'adr')}
    for name, i in col.items():
        if i is None:
            errors.append(f'{GATE_PLAN}: gate table has no "{name.capitalize()}" column')
    if errors:
        rep.fail('D7', 'gate table incomplete', errors)
        return
    seen = []
    for n, cells in rows:
        where = f'{GATE_PLAN}:{n}'
        cells += [''] * (len(header) - len(cells))
        m = GATE_ID_RE.match(cells[col['gate']])
        if not m:
            errors.append(f'{where}: first cell is not a gate ID (G-NN)')
            continue
        gate = m.group(1)
        seen.append(int(m.group(2)))
        for p in outcome_problems(cells[col['outcome']]):
            errors.append(f'{where}: {gate} outcome: {p}')
        adrs = []
        for _, t in extract_links(cells[col['adr']]):
            target = resolve(root, GATE_PLAN, t)
            rel = os.path.relpath(target, root).replace(os.sep, '/') if target else None
            if rel and ADR_FILE_RE.match(rel) and os.path.isfile(target):
                adrs.append(rel)
        if not adrs:
            errors.append(f'{where}: {gate} links no existing ADR in its ADR cell')
        for rel in adrs:
            sm = re.search(r'^\s*(?:[-*]\s*)?\*\*Status:\*\*\s*(.+)$', read(os.path.join(root, rel)), re.M)
            status = sm.group(1) if sm else ''
            if not re.search(rf'\b{gate}\b', status):
                errors.append(f'{rel}: Status line does not name {gate} ({where})')
                continue
            for p in outcome_problems(status):
                errors.append(f'{rel}: Status line ({gate}): {p}')
    if not seen:
        errors.append(f'{GATE_PLAN}: gate table has no G-NN rows')
    elif seen != list(range(1, len(seen) + 1)):
        errors.append(f'{GATE_PLAN}: gate IDs not contiguous from G-01 '
                      f'(found {", ".join(f"G-{x:02d}" for x in seen)})')
    if errors:
        rep.fail('D7', f'feasibility gate outcomes incomplete ({len(errors)} problem(s))', errors)
    else:
        rep.ok('D7', f'{len(seen)} feasibility gates carry pass, fail + fallback or "pending M.." '
                     f'in the plan and their ADRs')


OPEN_TASK = re.compile(r'^- \[ \] (?:⛓\S+ )*\*\*(P\d+\.\d+) — [^*]*\*\*(.*)$')


def task_description_problem(rest):
    """Why an open task's text after the bold title is not a description (D8), or None."""
    text = re.sub(r'\bKaynak:[^.]*\.', '', rest)
    text = re.sub(r'\bKritik yol\.', '', text).strip()
    if not text:
        return 'no description'
    if re.fullmatch(r'See (?:\[[^\]]*\]\([^)]*\)(?:,\s*|\s+and\s+)?)+\.?', text):
        return 'only a pointer elsewhere, no acceptance wording'
    return None


def check_todo_tasks(root, rep):
    path = os.path.join(root, 'TODO.md')
    if not os.path.isfile(path):
        return
    bad, count = [], 0
    for n, line in enumerate(read(path).splitlines(), 1):
        m = OPEN_TASK.match(line)
        if not m:
            continue
        count += 1
        problem = task_description_problem(m.group(2))
        if problem:
            bad.append(f'TODO.md:{n}: {m.group(1)} {problem}')
    if bad:
        rep.fail('D8', f'{len(bad)} open task(s) without a stated scope', bad)
    else:
        rep.ok('D8', f'{count} open tasks state their work')


def main():
    ap = argparse.ArgumentParser(description='ToWhom documentation consistency gate (D0–D8)')
    ap.add_argument('--root', default=default_root())
    a = ap.parse_args()
    root = os.path.abspath(a.root)
    rep = Report()
    files = list_files(root)
    missing = check_required(root, rep)
    check_links(root, files, rep)
    check_matrix(root, rep, missing)
    check_adrs(root, files, rep, missing)
    check_commands(root, rep, missing)
    check_headers(root, files, rep)
    check_root_contract(root, rep, missing)
    check_gates(root, rep)
    check_todo_tasks(root, rep)
    print('\n'.join(rep.lines))
    if rep.failures:
        print(f'✗ docs:check FAILED: {", ".join(sorted(set(rep.failures)))}')
        return 1
    print('✓ docs:check passed (D0–D8)')
    return 0


if __name__ == '__main__':
    sys.exit(main())
