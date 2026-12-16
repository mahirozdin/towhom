#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Her oturumda/her ajanda okunan dosyaların boyut kapısı + büyüyen dosyaların rotasyonu
(blueprint-system v3).

Neden: kök sözleşme dosyaları (AGENTS.md, CLAUDE.md, path kuralları) her oturuma ve her
workflow ajanına yeniden yüklenir; @import maliyeti düşürmez. Claude Code dosya başına <200
satır önerir, Codex kök→çalışma dizini zincirini toplam 32 KiB'ta keser. Şişen dosya hem
maliyet hem talimat uyumu kaybıdır; elle tutulan bütçe tutulmaz — kapı tutar.

Kullanım (proje kökünde):
  doc_budget.py                   kontrol; aşım varsa çıkış 5 (docs:check'e bağlanır)
  doc_budget.py --json
  doc_budget.py --rotate-runlog   RUNLOG.md'de en yeni ~30 KB'ı bırakır, eskileri
                                  docs/run-log/<YYYY-MM>.md dosyalarına (satırın tarihine göre) taşır
  doc_budget.py --archive-phases  TODO.md'de bütün işleri kapalı ([x]/[~]) ve Durum'u DONE fazları
                                  docs/todo/archive.md'ye taşır, yerinde tek satırlık bağlantı bırakır

Çıkış: 0 bütçe içinde / işlem yapıldı · 5 bütçe aşımı · 1 hata
"""
import argparse
import json
import os
import re
import sys

# (dosya, en fazla satır, en fazla KB) — None = sınır yok
BUDGETS = [
    ('AGENTS.md', 120, 10),
    ('CLAUDE.md', 20, 2),
    ('GEMINI.md', 20, 2),
    ('TODO.md', None, 60),
    ('RUNLOG.md', None, 40),
]
RULE_GLOB_DIR = '.claude/rules'
RULE_MAX_LINES = 60
LINE_MAX_BYTES = 2000          # TODO.md / RUNLOG.md içinde tek satır
ROOT_CHAIN_KB = 24             # AGENTS.md (+ import edilenler) toplamı: Codex 32 KiB zincirine pay
RUNLOG_KEEP_KB = 30           # rotasyon sonrası RUNLOG.md hedefi
RUNLOG_MIN_ROWS = 10
ROW_DATE_RE = re.compile(r'^\|\s*(\d{4})-(\d{2})-\d{2}')
PHASE_RE = re.compile(r'^##\s+(P\d+)\s*[—–-]\s*(.+?)\s*$')
TASK_RE = re.compile(r'^\s*[-*]\s+\[( |x|X|~)\]\s+')
STATUS_RE = re.compile(r'^\s*[-*]\s+\*\*Durum:\*\*\s*([A-Z_]+)')


def read(path):
    with open(path, encoding='utf-8') as f:
        return f.read()


def write(path, text):
    d = os.path.dirname(path)
    if d:
        os.makedirs(d, exist_ok=True)
    with open(path, 'w', encoding='utf-8') as f:
        f.write(text)


def check(root):
    problems, sizes = [], {}
    for name, max_lines, max_kb in BUDGETS:
        p = os.path.join(root, name)
        if not os.path.isfile(p):
            continue
        text = read(p)
        lines = text.splitlines()
        kb = len(text.encode()) / 1024
        sizes[name] = dict(lines=len(lines), kb=round(kb, 1))
        if max_lines and len(lines) > max_lines:
            problems.append(f'{name}: {len(lines)} satır > {max_lines}')
        if max_kb and kb > max_kb:
            problems.append(f'{name}: {kb:.0f} KB > {max_kb} KB')
        if name in ('TODO.md', 'RUNLOG.md'):
            long = [i for i, l in enumerate(lines, 1) if len(l.encode()) > LINE_MAX_BYTES]
            if long:
                problems.append(f'{name}: {len(long)} satır > {LINE_MAX_BYTES} bayt (ilk: {long[:3]})')
    agents = os.path.join(root, 'AGENTS.md')
    if os.path.isfile(agents):
        chain = len(read(agents).encode())
        for imp in re.findall(r'^@(\S+)', read(agents), re.M):
            ip = os.path.join(root, imp)
            if os.path.isfile(ip):
                chain += os.path.getsize(ip)
        if chain / 1024 > ROOT_CHAIN_KB:
            problems.append(f'AGENTS.md + importlar {chain / 1024:.0f} KB > {ROOT_CHAIN_KB} KB')
    claude = os.path.join(root, 'CLAUDE.md')
    if os.path.isfile(claude) and os.path.isfile(agents):
        if not re.search(r'^@AGENTS\.md\s*$', read(claude), re.M):
            problems.append('CLAUDE.md: "@AGENTS.md" import satırı yok')
    rdir = os.path.join(root, RULE_GLOB_DIR)
    if os.path.isdir(rdir):
        for fn in sorted(os.listdir(rdir)):
            if fn.endswith('.md'):
                n = len(read(os.path.join(rdir, fn)).splitlines())
                sizes[f'{RULE_GLOB_DIR}/{fn}'] = dict(lines=n)
                if n > RULE_MAX_LINES:
                    problems.append(f'{RULE_GLOB_DIR}/{fn}: {n} satır > {RULE_MAX_LINES}')
    return sizes, problems


def rotate_runlog(root, keep_kb):
    """En yeni satırlar ~keep_kb'a sığacak kadar kalır (en az RUNLOG_MIN_ROWS); gerisi arşive."""
    p = os.path.join(root, 'RUNLOG.md')
    lines = read(p).splitlines()
    rows = [i for i, l in enumerate(lines) if ROW_DATE_RE.match(l)]
    budget, kept = keep_kb * 1024, 0
    for n, i in enumerate(reversed(rows)):
        budget -= len(lines[i].encode()) + 1
        if budget < 0 and n >= RUNLOG_MIN_ROWS:
            break
        kept += 1
    if kept >= len(rows):
        return 0
    move = rows[:len(rows) - kept]
    header = None
    for l in lines:  # tablo başlığı + ayraç: arşiv dosyalarına da yazılır
        if l.startswith('| UTC') or l.startswith('|UTC'):
            header = l
            break
    sep = '|' + '---|' * (header.count('|') - 1) if header else None
    by_month = {}
    for i in move:
        y, m = ROW_DATE_RE.match(lines[i]).groups()
        by_month.setdefault(f'{y}-{m}', []).append(lines[i])
    for month, rws in by_month.items():
        ap = os.path.join(root, 'docs', 'run-log', f'{month}.md')
        if os.path.isfile(ap):
            body = read(ap).rstrip('\n') + '\n' + '\n'.join(rws) + '\n'
        else:
            body = f'# RUNLOG arşivi — {month}\n\n' + (f'{header}\n{sep}\n' if header else '') + '\n'.join(rws) + '\n'
        write(ap, body)
    moved = set(move)
    out = [l for i, l in enumerate(lines) if i not in moved]
    note = '> Eski satırlar: [docs/run-log/](docs/run-log/) (ay bazında; `doc_budget.py --rotate-runlog`).'
    if note not in out:
        # başlıktaki ilk boş satırdan sonra bağlantı
        idx = next((i for i, l in enumerate(out) if not l.strip()), 0)
        out.insert(idx + 1, note)
    write(p, '\n'.join(out) + '\n')
    return len(move)


def archive_phases(root):
    p = os.path.join(root, 'TODO.md')
    lines = read(p).splitlines()
    starts = [(i, PHASE_RE.match(l)) for i, l in enumerate(lines) if PHASE_RE.match(l)]
    if not starts:
        return []
    bounds = []
    for k, (i, m) in enumerate(starts):
        end = starts[k + 1][0] if k + 1 < len(starts) else len(lines)
        for j in range(i + 1, end):  # faz bloğu bir sonraki "## " başlığında biter
            if lines[j].startswith('## ') and not PHASE_RE.match(lines[j]):
                end = j
                break
        bounds.append((i, end, m.group(1), m.group(2)))
    archived, out, cur = [], [], 0
    blocks = []
    for i, end, pid, title in bounds:
        body = lines[i:end]
        tasks = [l for l in body if TASK_RE.match(l)]
        # Durum satırı varsa yalnız DONE faz taşınır: işleri kapalı ama K2/review bekleyen faz yerinde kalır
        status = next((l for l in body if STATUS_RE.match(l)), None)
        if status and STATUS_RE.match(status).group(1) != 'DONE':
            continue
        if tasks and all(not re.match(r'^\s*[-*]\s+\[ \]', l) for l in tasks):
            out.extend(lines[cur:i])
            out.append(f'## {pid} — {title}')
            out.append('')
            out.append(f'- **Durum:** DONE · {len(tasks)} iş · ayrıntı: [docs/todo/archive.md](docs/todo/archive.md#{pid.lower()})')
            out.append('')
            blocks.append(body)
            archived.append(pid)
            cur = end
    if not archived:
        return []
    out.extend(lines[cur:])
    ap = os.path.join(root, 'docs', 'todo', 'archive.md')
    prev = read(ap).rstrip('\n') + '\n\n' if os.path.isfile(ap) else (
        '# TODO arşivi — kapanmış fazlar\n\n> Taşıyan: `doc_budget.py --archive-phases`. '
        'İş kimlikleri burada yaşar; `next` arşivdeki işleri kapalı sayar.\n\n')
    write(ap, prev + '\n\n'.join('\n'.join(b).rstrip() for b in blocks) + '\n')
    write(p, '\n'.join(out) + '\n')
    return archived


def main():
    ap = argparse.ArgumentParser(description='Kök doküman bütçesi ve rotasyon.')
    ap.add_argument('--root', default='.')
    ap.add_argument('--json', action='store_true')
    ap.add_argument('--rotate-runlog', action='store_true')
    ap.add_argument('--keep-kb', type=int, default=RUNLOG_KEEP_KB)
    ap.add_argument('--archive-phases', action='store_true')
    a = ap.parse_args()
    root = os.path.abspath(a.root)
    if a.rotate_runlog or a.archive_phases:
        if a.rotate_runlog and os.path.isfile(os.path.join(root, 'RUNLOG.md')):
            print(f'RUNLOG.md: {rotate_runlog(root, a.keep_kb)} satır arşive taşındı')
        if a.archive_phases and os.path.isfile(os.path.join(root, 'TODO.md')):
            done = archive_phases(root)
            print(f"TODO.md: arşive taşınan fazlar: {', '.join(done) or 'yok'}")
        return 0
    sizes, problems = check(root)
    if a.json:
        print(json.dumps(dict(sizes=sizes, problems=problems), ensure_ascii=False))
    elif problems:
        print('Doküman bütçesi aşıldı — bu dosyalar her oturumda/ajanda okunur:')
        for p in problems:
            print(f'  ✗ {p}')
        print('Düzeltme: ayrıntıyı docs/ ya da .claude/rules/ altına taşı; RUNLOG/TODO için '
              '--rotate-runlog / --archive-phases.')
    else:
        print('✓ Doküman bütçesi içinde: ' + ', '.join(
            f"{k} {v.get('lines', '?')} satır" + (f"/{v['kb']} KB" if 'kb' in v else '') for k, v in sizes.items()))
    return 5 if problems else 0


if __name__ == '__main__':
    sys.exit(main())
