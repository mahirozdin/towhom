#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Sıradaki işi TODO.md'den makineyle seçer (blueprint-system, workflow düzeni).

Neden script: seçim kuralı sohbette yaşarsa bir compact'ta kaybolur; her turda TODO.md'nin
tamamını okumak da yüz binlerce token tutar. Script yalnızca gereken dilimi basar.

Kullanım:
  next_task.py                  sıradaki hazır iş + fazın kabul/doğrulama bloğu
  next_task.py --batch 5        aynı fazdan en fazla 5 hazır iş (bir öbek)
  next_task.py --summary        faz bazında durum (hazır / manuel bekleyen)
  next_task.py --list           ajanın yapabileceği bütün işler, faz bazında, kritik yol işaretli
  next_task.py --check-budget   TODO.md boyut bütçesi (docs kapısına bağlanır)
  next_task.py --json           makine okunur çıktı
  next_task.py --todo yol/TODO.md
  next_task.py --phase P15      yalnız bu faz(lar) (P15,P16); çıkış kodları kapsama göre
  next_task.py --only P15.21,P15.24   yalnız bu işler (döngü kapsamını dondurmak için)

Çıkış kodları:
  0  yapılacak iş var
  3  yalnızca manuel/bloke iş kaldı (ajanın kodlama işi bitti)
  4  hiç açık iş yok (proje tamam)
  5  bütçe aşıldı (--check-budget)
  1  hata

TODO.md sözleşmesi (reference/todo-format.md):
  ## P<n> — <Tema>                      faz başlığı
  - **Bağımlılık:** P<x>, P<y>.<zz>     faz bağımlılıkları (yok / — da olur)
  - [ ] **P<n>.<nn> — <Başlık>.** …     açık iş        [x] bitti   [~] gerekçeyle atlandı
  - [ ] ⏸M04,M07 **P<n>.<nn> — …**      manuel işe bağlı iş (M04/M07 OPEN iken sıraya girmez)
  | M04 | … | … | … | OPEN |            manuel işler tablosu; son hücre durum
"""
import argparse
import json
import os
import re
import sys

PHASE_RE = re.compile(r'^##\s+(P\d+)\s*[—–-]\s*(.+?)\s*$')
TASK_RE = re.compile(r'^\s*[-*]\s+\[( |x|X|~)\]\s+(.*)$')
TASK_ID_RE = re.compile(r'\*\*\s*(P\d+\.\d+[a-z]?)\s*[—–-]\s*(.+?)\*\*')
MARK_RE = re.compile(r'⏸\s*((?:M?\d+\s*,?\s*)+)')
# Aynı anlamda kullanılan metin içi gösterim: **BLOCKED(M10)**, BLOKE(M10, M23), BLOCKED(P7.02)
BLOCKED_RE = re.compile(r'\b(?:BLOCKED|BLOKE)\s*\(([^)]*)\)', re.IGNORECASE)
INLINE_DEP_RE = re.compile(r'(?:⛓\s*|\(bağımlı:\s*)((?:P\d+\.\d+[a-z]?\s*,?\s*)+)\)?', re.IGNORECASE)
DEP_TOKEN_RE = re.compile(r'\bP\d+(?:\.\d+[a-z]?)?\b')
MANUAL_ROW_RE = re.compile(r'^\|\s*\**\s*(M\d+)\s*\**\s*\|(.*)\|\s*$')
SUBHEAD_RE = re.compile(r'^###\s+(.+?)\s*$')
FIELD_RE = re.compile(r'^\s*[-*]\s+\*\*(Durum|Bağımlılık|Amaç)\:?\*\*\:?\s*(.*)$')

BUDGET_TOTAL_KB = 60       # TODO.md toplam (kapanan fazlar doc_budget.py --archive-phases ile arşive)
BUDGET_LINE_BYTES = 2000   # tek satır (tablo satırları dahil)
BUDGET_RUNLOG_ROWS = 40    # TODO.md içinde kalan Run Log satırı


def find_todo(explicit):
    if explicit:
        return explicit
    d = os.getcwd()
    while True:
        cand = os.path.join(d, 'TODO.md')
        if os.path.isfile(cand):
            return cand
        if os.path.isdir(os.path.join(d, '.git')) or os.path.dirname(d) == d:
            return os.path.join(os.getcwd(), 'TODO.md')
        d = os.path.dirname(d)


def norm_marks(raw):
    out = []
    for tok in re.split(r'[\s,]+', raw.strip()):
        if not tok:
            continue
        tok = tok if tok.upper().startswith('M') else 'M' + tok
        out.append('M' + str(int(re.sub(r'\D', '', tok))).zfill(2))
    return out


def manual_status(cell):
    c = re.sub(r'[`*_]', '', cell).strip().upper()
    if any(w in c for w in ('DONE', 'KAPANDI', 'TAMAM', 'CLOSED')):
        return 'DONE'
    if any(w in c for w in ('OPEN', 'AÇIK', 'ACIK', 'BEKLİYOR', 'ERTELEND')):
        return 'OPEN'
    return c or 'OPEN'


def parse(path):
    lines = open(path, encoding='utf-8').read().split('\n')
    phases, tasks, manual = [], [], {}
    cur = None
    sub = None
    for i, line in enumerate(lines, 1):
        m = PHASE_RE.match(line)
        if m:
            cur = dict(id=m.group(1), title=m.group(2), line=i, deps=[], status='', blocks={})
            phases.append(cur)
            sub = None
            continue
        if line.startswith('## '):
            cur, sub = None, None
            continue
        mr = MANUAL_ROW_RE.match(line)
        if mr:
            cells = [c.strip() for c in mr.group(2).split('|')]
            mid = 'M' + str(int(mr.group(1)[1:])).zfill(2)
            manual[mid] = dict(id=mid, title=re.sub(r'\s+', ' ', cells[0])[:120] if cells else '',
                               status=manual_status(cells[-1] if cells else ''), line=i)
            continue
        if cur is None:
            continue
        ms = SUBHEAD_RE.match(line)
        if ms:
            sub = ms.group(1).strip()
            cur['blocks'].setdefault(sub, [])
            continue
        if sub is not None:
            cur['blocks'][sub].append(line)
        mf = FIELD_RE.match(line)
        if mf and sub is None:
            if mf.group(1) == 'Bağımlılık':
                cur['deps'] = DEP_TOKEN_RE.findall(mf.group(2))
            elif mf.group(1) == 'Durum':
                cur['status'] = re.sub(r'[`*]', '', mf.group(2)).strip()
        mt = TASK_RE.match(line)
        if mt:
            body = mt.group(2)
            mi = TASK_ID_RE.search(body)
            if not mi:
                continue
            marks, deps = [], []
            for mk in MARK_RE.finditer(body):
                marks += norm_marks(mk.group(1))
            for mb in BLOCKED_RE.finditer(body):
                inner = mb.group(1)
                marks += norm_marks(','.join(re.findall(r'M\d+', inner))) if re.search(r'M\d+', inner) else []
                deps += re.findall(r'P\d+\.\d+[a-z]?', inner)
            for md in INLINE_DEP_RE.finditer(body):
                deps += re.findall(r'P\d+\.\d+[a-z]?', md.group(1))
            box = mt.group(1).lower()
            tasks.append(dict(id=mi.group(1), title=mi.group(2).rstrip('.').strip(), phase=cur['id'],
                              line=i, state={' ': 'open', 'x': 'done', '~': 'skipped'}[box],
                              marks=sorted(set(marks)), task_deps=sorted(set(deps) - {mi.group(1)}),
                              text=body.strip()))
    return lines, phases, tasks, manual


def analyze(phases, tasks, manual):
    by_id = {t['id']: t for t in tasks}
    by_phase = {}
    for t in tasks:
        by_phase.setdefault(t['phase'], []).append(t)
    pdeps = {p['id']: p['deps'] for p in phases}

    def manual_block(t):
        return [m for m in t['marks'] if manual.get(m, {}).get('status', 'OPEN') != 'DONE']

    def closed(tid):
        t = by_id.get(tid)
        return t is None or t['state'] != 'open'

    for t in tasks:
        t['manual_block'] = manual_block(t) if t['state'] == 'open' else []
        phase_level = [d for d in pdeps.get(t['phase'], []) if d != t['phase']]
        t['strict_deps'] = [d for d in phase_level if '.' in d] + t['task_deps']
        t['phase_deps'] = sorted({d for d in phase_level if '.' not in d})

    def phase_ok(ph):
        # Faz bağımlılığı sıralama içindir: fazın kalan işleri yalnızca insan bekliyorsa
        # bağımlı faz ilerleyebilir — dış bağımlılık bağımsız işi dondurmaz (lessons.md).
        return all(closed(x['id']) or x['id'] in parked for x in by_phase.get(ph, []))

    # "Park" = insan işi bitmeden ilerleyemez: doğrudan manuel işe bağlı ya da katı bağımlılığı
    # (⛓ / faz satırındaki P<n>.<nn>) park edilmiş bir işe dayanıyor; sabit noktaya kadar yayılır.
    # Faz bağımlılığı (P<n>) park ETMEZ: yumuşaktır — bağımlı olunan fazın kalanı yalnız insan
    # bekliyorsa phase_ok() zaten geçer. Eskiden burada faz kuralı da vardı ve --summary, seçicinin
    # hazır gördüğü işleri "manuel bekliyor" sayıyordu (iki kural çelişiyordu; bkz. lessons.md).
    parked = {t['id'] for t in tasks if t['manual_block']}
    while True:
        grown = {t['id'] for t in tasks if t['state'] == 'open' and t['id'] not in parked
                 and any(d in parked for d in t['strict_deps'])}
        if not grown:
            break
        parked |= grown

    for t in tasks:
        if t['state'] != 'open':
            t['dep_wait'], t['ready'] = [], False
            continue
        t['dep_wait'] = [d for d in t['strict_deps'] if not closed(d)] + \
                        [d for d in t['phase_deps'] if not phase_ok(d)]
        t['ready'] = not t['manual_block'] and not t['dep_wait']
        t['parked'] = t['id'] in parked
    return by_phase


def phase_block(phase, names, limit=40):
    out = []
    for key, body in phase['blocks'].items():
        if any(key.lower().startswith(n) for n in names):
            body = [l for l in body if l.strip()]
            out.extend(body[:limit])
            if len(body) > limit:
                out.append(f'  … (+{len(body) - limit} satır, TODO.md:{phase["line"]})')
    return out


def check_budget(path, lines):
    size_kb = os.path.getsize(path) / 1024
    problems = []
    if size_kb > BUDGET_TOTAL_KB:
        problems.append(f'TODO.md {size_kb:.0f} KB > {BUDGET_TOTAL_KB} KB bütçe')
    long_lines = [(i, len(l.encode())) for i, l in enumerate(lines, 1) if len(l.encode()) > BUDGET_LINE_BYTES]
    if long_lines:
        worst = sorted(long_lines, key=lambda x: -x[1])[:5]
        problems.append(f'{len(long_lines)} satır > {BUDGET_LINE_BYTES} bayt (en uzunlar: '
                        + ', '.join(f'satır {i}={b // 1024} KB' for i, b in worst) + ')')
    in_log, rows = False, 0
    for l in lines:
        if l.startswith('## '):
            in_log = l[3:].strip().lower().startswith('run log')
            continue
        if in_log and l.startswith('|') and not re.match(r'^\|\s*-', l) and 'UTC' not in l[:12]:
            rows += 1
    if rows > BUDGET_RUNLOG_ROWS:
        problems.append(f'TODO.md içinde {rows} Run Log satırı > {BUDGET_RUNLOG_ROWS} '
                        f'(RUNLOG.md\'ye taşı, TODO.md\'de yalnız bağlantı kalsın)')
    return size_kb, problems


CRITICAL_RE = re.compile(r'kritik yol', re.IGNORECASE)


def print_list(phases, by_phase, scoped, open_manual, as_json):
    """Ajanın yapabileceği (park edilmemiş) açık işler: hazır olanlar ve yalnız başka bir ajan
    işini bekleyenler. Fazlar arası bağımlılık da basılır ki hangi fazların bağımsız olduğu görülsün."""
    ids = {t['id'] for t in scoped}
    pdeps = {p['id']: p['deps'] for p in phases}
    out = []
    for p in phases:
        ts = [t for t in by_phase.get(p['id'], []) if t['id'] in ids and t['state'] == 'open']
        doable = [t for t in ts if not t.get('parked')]
        if not doable:
            continue
        out.append(dict(
            phase=p['id'], title=p['title'],
            depends_on=sorted({d.split('.')[0] for d in pdeps.get(p['id'], []) if d.split('.')[0] != p['id']}),
            parked=[t['id'] for t in ts if t.get('parked')],
            tasks=[dict(id=t['id'], title=t['title'], ready=t['ready'], waits=t['dep_wait'],
                        critical=bool(CRITICAL_RE.search(t['text']))) for t in doable]))
    if as_json:
        print(json.dumps(dict(phases=out, open_manual=sorted(open_manual)), ensure_ascii=False))
        return 0 if out else 3
    if not out:
        print('⏸ Ajanın yapabileceği iş yok — kalan işler manuel işleri bekliyor (`next --summary`).')
        return 3
    active = {r['phase'] for r in out}
    for r in out:
        deps = [d for d in r['depends_on'] if d in active]
        head = f"{r['phase']} — {r['title']}  ({len(r['tasks'])} iş"
        head += f"; önce: {', '.join(deps)})" if deps else '; bağımsız)'
        print(head)
        for t in r['tasks']:
            mark = '⚠ ' if t['critical'] else '  '
            wait = '' if t['ready'] else f"  ⛓ bekler: {', '.join(t['waits'])}"
            print(f"  {mark}{t['id']} — {t['title'][:70]}{wait}")
        if r['parked']:
            print(f"    (manuel bekleyen: {', '.join(r['parked'])})")
    print('\n⚠ = kritik yol · "önce" = aynı listede bekleyen faz bağımlılığı (sırayla yapılmalı)')
    if open_manual:
        print('Açık manuel işler: ' + ', '.join(sorted(open_manual)))
    return 0


def main():
    ap = argparse.ArgumentParser(description='Sıradaki işi TODO.md\'den seçer.')
    ap.add_argument('--todo')
    ap.add_argument('--batch', type=int, default=1, help='aynı fazdan en fazla N hazır iş')
    ap.add_argument('--cross-phase', action='store_true', help='öbek faz sınırını geçebilir')
    ap.add_argument('--summary', action='store_true')
    ap.add_argument('--list', action='store_true',
                    help='ajanın yapabileceği bütün işler, faz bazında (/isler bunu kullanır)')
    ap.add_argument('--check-budget', action='store_true')
    ap.add_argument('--json', action='store_true')
    ap.add_argument('--phase', help='yalnız bu faz(lar): P15 ya da P15,P16')
    ap.add_argument('--only', help='yalnız bu işler: P15.21,P15.24')
    a = ap.parse_args()
    phases_f = {('P' + p.strip().lstrip('Pp')) for p in a.phase.split(',') if p.strip()} if a.phase else None
    only_f = {x.strip() for x in a.only.split(',') if x.strip()} if a.only else None

    path = find_todo(a.todo)
    if not os.path.isfile(path):
        print(f'TODO.md bulunamadı: {path}', file=sys.stderr)
        return 1
    try:
        lines, phases, tasks, manual = parse(path)
    except Exception as e:  # ayrıştırma hatası sessizce "iş yok" demesin
        print(f'TODO.md ayrıştırılamadı: {e}', file=sys.stderr)
        return 1
    if not tasks:
        print('TODO.md içinde "- [ ] **P<n>.<nn> — …**" biçiminde iş bulunamadı.', file=sys.stderr)
        return 1

    if a.check_budget:
        size_kb, problems = check_budget(path, lines)
        if a.json:
            print(json.dumps(dict(size_kb=round(size_kb, 1), problems=problems), ensure_ascii=False))
        elif problems:
            print('TODO.md bütçe aşımı — her tur bu dosyayı okuyan ajan için doğrudan hız/maliyet kaybı:')
            for p in problems:
                print(f'  ✗ {p}')
        else:
            print(f'✓ TODO.md bütçe içinde ({size_kb:.0f} KB)')
        return 5 if problems else 0

    by_phase = analyze(phases, tasks, manual)
    if phases_f and not phases_f & {p['id'] for p in phases}:
        print(f"Faz bulunamadı: {','.join(sorted(phases_f))} (mevcut: {', '.join(p['id'] for p in phases)})",
              file=sys.stderr)
        return 1

    def in_scope(t):
        return (not phases_f or t['phase'] in phases_f) and (not only_f or t['id'] in only_f)

    scoped = [t for t in tasks if in_scope(t)]
    open_tasks = [t for t in scoped if t['state'] == 'open']
    ready = [t for t in scoped if t['ready']]
    open_manual = {k: v for k, v in manual.items() if v['status'] != 'DONE'}
    if only_f or (phases_f and len(phases_f) > 1):
        a.cross_phase = True

    if a.summary:
        rows = []
        for p in phases:
            ts = [t for t in by_phase.get(p['id'], []) if in_scope(t)]
            if not ts:
                continue
            rows.append(dict(phase=p['id'], title=p['title'], done=sum(t['state'] != 'open' for t in ts),
                             open=sum(t['state'] == 'open' for t in ts), ready=sum(t['ready'] for t in ts),
                             manual_blocked=sum(bool(t.get('parked')) for t in ts)))
        actionable = len([t for t in open_tasks if not t.get('parked')])
        if a.json:
            print(json.dumps(dict(phases=rows, open=len(open_tasks), actionable=actionable,
                                  open_manual=sorted(open_manual)), ensure_ascii=False))
        else:
            print(f'Açık iş: {len(open_tasks)} · ajanın yapabileceği: {actionable} · '
                  f'manuel bekleyen: {len(open_tasks) - actionable}')
            for r in rows:
                if r['open']:
                    print(f"  {r['phase']:5} {r['title'][:48]:48} açık {r['open']:3}  hazır {r['ready']:3}  "
                          f"⏸ {r['manual_blocked']:3}  bitti {r['done']:3}")
            if open_manual:
                print('Açık manuel işler: ' + ', '.join(sorted(open_manual)))
            if actionable:
                # Yalnız şu an hazır fazları önermek bağımlı fazları dışarıda bırakıyordu (2026-10 ölçümü:
                # 113 /isler'in 79'u). Zincir sırasını /faz kendisi hesaplar (chain_plan.py).
                print('Öneri: zincir planı için /isler; workflow ile: /faz zincir (bağımlı fazlar dahil, sırayı /faz hesaplar)')
        return 0 if ready else (3 if open_tasks else 4)

    if a.list:
        return print_list(phases, by_phase, scoped, open_manual, a.json)

    if not open_tasks:
        msg = '✓ Açık iş kalmadı — proje tamam.'
        print(json.dumps(dict(status='done'), ensure_ascii=False) if a.json else msg)
        return 4

    if not ready:
        waiting = [t for t in open_tasks if t['manual_block'] or t['dep_wait']]
        if a.json:
            print(json.dumps(dict(status='manual_only', waiting=[
                dict(id=t['id'], manual=t['manual_block'], deps=t['dep_wait']) for t in waiting],
                open_manual=[dict(id=k, title=v['title']) for k, v in sorted(open_manual.items())]),
                ensure_ascii=False))
        else:
            print(f'⏸ Ajanın yapabileceği iş kalmadı — {len(waiting)} iş manuel işleri bekliyor.')
            for t in waiting:
                why = ', '.join(t['manual_block'] + [f'bağımlılık {d}' for d in t['dep_wait']])
                print(f"  {t['id']} — {t['title'][:70]}  → {why}")
            if open_manual:
                print('Çözülmesi gereken manuel işler:')
                for k, v in sorted(open_manual.items()):
                    print(f"  {k} — {v['title']}")
            print('Manuel iş bitince tablodaki durumu OPEN → DONE yap; bağlı işler kendiliğinden sıraya girer.')
        return 3

    first = ready[0]
    batch = [first]
    for t in ready[1:]:
        if len(batch) >= max(1, a.batch):
            break
        if t['phase'] != first['phase'] and not a.cross_phase:
            break
        batch.append(t)
    phase = next(p for p in phases if p['id'] == first['phase'])
    if a.json:
        print(json.dumps(dict(status='ready', phase=dict(id=phase['id'], title=phase['title']),
                              tasks=[dict(id=t['id'], title=t['title'], line=t['line'], text=t['text'])
                                     for t in batch],
                              acceptance=phase_block(phase, ('kabul',)),
                              verification=phase_block(phase, ('doğrulama', 'dogrulama')),
                              open=len(open_tasks), ready=len(ready)), ensure_ascii=False))
        return 0
    label = 'SIRADAKİ ÖBEK' if len(batch) > 1 else 'SIRADAKİ İŞ'
    print(f"{label} — {phase['id']} {phase['title']}")
    for t in batch:
        print(f"\n• {t['id']} — {t['title']}  (TODO.md:{t['line']})")
        print('  ' + re.sub(r'^\s*⏸[^*]*', '', t['text']))
    acc = phase_block(phase, ('kabul',))
    ver = phase_block(phase, ('doğrulama', 'dogrulama'))
    if acc:
        print(f"\nKabul kriterleri ({phase['id']}):")
        print('\n'.join('  ' + l.strip() for l in acc))
    if ver:
        print(f"\nDoğrulama bloğu ({phase['id']}) — faz sonunda K2 ile birlikte:")
        print('\n'.join('  ' + l for l in ver if not l.strip().startswith('```')))
    waiting = len(open_tasks) - len(ready)
    print(f'\nAçık iş: {len(open_tasks)} · hazır: {len(ready)} · bekleyen (⏸/bağımlılık): {waiting}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
