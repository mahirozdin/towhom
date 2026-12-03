#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""GitHub Actions dakika kapısı (blueprint-system v3).

Kural (kullanıcı kararı 2026-10-18): CI ve deploy yalnız self-hosted runner'larda koşar; GitHub-hosted
runner (ubuntu-*, macos-*, windows-*, larger runner) hiç kullanılmaz → Actions dakikası harcanmaz.
Mobil/Apple derleme testleri CI'a girmez; emülatör/cihaz testi geliştirme sırasında yapılır, merge kapısı değildir.

Denetler (.github/workflows/*.yml|yaml):
  E1  Her job'ın runs-on'u literal ve "self-hosted" içerir. ${{ … }} ifadesi yasak — ör.
      `${{ vars.X || 'ubuntu-latest' }}` değişken boşken sessizce hosted runner'a düşer.
  E2  GitHub-hosted etiket (ubuntu-*, macos-*, windows-*) hiçbir yerde geçmez.
  E3  Başka depodan reusable workflow (`jobs.<id>.uses: owner/repo/...`) yok — runner'ı denetlenemez.
      Yerel `./.github/workflows/x.yml` serbest (o dosya da taranır).
  E4  Mobil/Apple derlemesi yok (xcodebuild, flutter build/test --device, fastlane, gradlew assemble/bundle,
      pod install, simctl). Bilinçli istisna: dosyada `# ci-guard: allow-mobile-build — <gerekçe>`.
  W1  actions/upload-artifact `retention-days` ≤ 3 değilse uyarı (depolama kotası).

Kullanım: ci_guard.py [--root .] [--json]   Çıkış: 0 temiz · 6 ihlal · 1 hata
"""
import argparse
import glob
import json
import os
import re
import sys

HOSTED_RE = re.compile(r'\b(ubuntu|macos|windows)-(latest|\d[\w.-]*)\b', re.I)
MOBILE_RE = re.compile(r'\b(xcodebuild|xcrun\s+simctl|fastlane|pod\s+install|flutter\s+build\s+(ios|ipa|apk|appbundle|macos)'
                       r'|gradlew\S*\s+(assemble|bundle)\w*)', re.I)
ALLOW_MOBILE = re.compile(r'#\s*ci-guard:\s*allow-mobile-build\s*[—–-]\s*\S')


def load_yaml(text):
    try:
        import yaml  # PyYAML varsa tam ayrıştırma
    except ImportError:
        return None
    try:
        data = yaml.safe_load(text)
    except Exception as e:  # bozuk YAML sessiz geçmesin
        raise ValueError(f'YAML ayrıştırılamadı: {e}')
    return data if isinstance(data, dict) else {}


def jobs_from_text(text):
    """PyYAML yoksa: 'jobs:' altındaki 2 boşluk girintili anahtarlar ve onların runs-on/uses satırları."""
    jobs, cur, in_jobs = {}, None, False
    lines = text.splitlines()
    for i, l in enumerate(lines):
        if re.match(r'^jobs:\s*$', l):
            in_jobs = True
            continue
        if in_jobs and re.match(r'^\S', l):
            in_jobs = False
        if not in_jobs:
            continue
        m = re.match(r'^  ([\w-]+):\s*$', l)
        if m:
            cur = m.group(1)
            jobs[cur] = {}
            continue
        if cur is None:
            continue
        m = re.match(r'^    runs-on:\s*(.*)$', l)
        if m:
            val = m.group(1).strip()
            if not val:  # çok satırlı liste
                items = []
                for nl in lines[i + 1:]:
                    mm = re.match(r'^\s{6,}-\s*(.+)$', nl)
                    if not mm:
                        break
                    items.append(mm.group(1).strip().strip('"\''))
                val = items
            jobs[cur]['runs-on'] = val
        m = re.match(r'^    uses:\s*(\S+)', l)
        if m:
            jobs[cur]['uses'] = m.group(1)
    return jobs


def runs_on_labels(val):
    if isinstance(val, dict):  # runs-on: {group: …, labels: …}
        labels = val.get('labels', [])
        return [labels] if isinstance(labels, str) else list(labels)
    if isinstance(val, list):
        return [str(x) for x in val]
    s = str(val).strip()
    if s.startswith('['):
        return [x.strip().strip('"\'') for x in s.strip('[]').split(',') if x.strip()]
    return [s.strip('"\'')]


def check_file(path):
    text = open(path, encoding='utf-8').read()
    rel = os.path.relpath(path)
    errors, warnings = [], []
    data = load_yaml(text)
    jobs = (data or {}).get('jobs') if data is not None else jobs_from_text(text)
    jobs = jobs or {}
    for jid, job in jobs.items():
        job = job or {}
        uses = job.get('uses')
        if uses:
            if not str(uses).startswith('./'):
                errors.append(f'{rel}: job "{jid}" başka depodan reusable workflow çağırıyor ({uses}) — runner denetlenemez (E3)')
            continue
        if 'runs-on' not in job:
            errors.append(f'{rel}: job "{jid}" runs-on tanımsız (E1)')
            continue
        raw = job['runs-on']
        if '${{' in json.dumps(raw):
            errors.append(f'{rel}: job "{jid}" runs-on ifade kullanıyor ({raw}) — literal self-hosted etiket olmalı (E1)')
            continue
        labels = runs_on_labels(raw)
        if not any(l.lower() == 'self-hosted' for l in labels):
            errors.append(f'{rel}: job "{jid}" self-hosted değil (runs-on: {labels}) (E1)')
    for n, l in enumerate(text.splitlines(), 1):
        code = l.split('#', 1)[0]
        if HOSTED_RE.search(code):
            errors.append(f'{rel}:{n}: GitHub-hosted etiket: {HOSTED_RE.search(code).group(0)} (E2)')
        if MOBILE_RE.search(code) and not ALLOW_MOBILE.search(text):
            errors.append(f'{rel}:{n}: mobil/Apple derlemesi CI\'da: {MOBILE_RE.search(code).group(0)} — '
                          f'mobil derleme CI\'a girmez, cihazda/geliştirmede test edilir (E4)')
    for m in re.finditer(r'actions/upload-artifact@\S+', text):
        tail = text[m.end():m.end() + 400]
        rd = re.search(r'retention-days:\s*(\d+)', tail)
        if not rd or int(rd.group(1)) > 3:
            warnings.append(f'{rel}: upload-artifact retention-days ≤ 3 değil (W1)')
    return errors, warnings


def main():
    ap = argparse.ArgumentParser(description='GitHub Actions self-hosted/dakika kapısı')
    ap.add_argument('--root', default='.')
    ap.add_argument('--json', action='store_true')
    a = ap.parse_args()
    files = sorted(glob.glob(os.path.join(a.root, '.github', 'workflows', '*.y*ml')))
    errors, warnings = [], []
    try:
        for f in files:
            e, w = check_file(f)
            errors += e
            warnings += w
    except (OSError, ValueError) as ex:
        print(f'ci_guard: {ex}', file=sys.stderr)
        return 1
    if a.json:
        print(json.dumps(dict(files=len(files), errors=errors, warnings=warnings), ensure_ascii=False))
    else:
        for w in warnings:
            print(f'  ! {w}')
        if errors:
            print('CI kapısı: GitHub-hosted dakika harcayabilecek ya da kurala aykırı iş akışı:')
            for e in errors:
                print(f'  ✗ {e}')
        else:
            print(f'✓ CI kapısı: {len(files)} iş akışı yalnız self-hosted runner kullanıyor')
    return 6 if errors else 0


if __name__ == '__main__':
    sys.exit(main())
