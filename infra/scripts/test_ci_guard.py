#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""ci_guard.py regresyon testi: `python3 test_ci_guard.py` (çıkış 0 = geçti)."""
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
GOOD = """on: [push]
jobs:
  test:
    runs-on: [self-hosted, linux, proje-ci]
    steps:
      - run: npm test
      - uses: actions/upload-artifact@v4
        with:
          name: x
          retention-days: 1
  local:
    uses: ./.github/workflows/reuse.yml
"""
BAD = {
    'hosted.yml': "jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: [{run: x}]\n",
    'fallback.yml': "jobs:\n  a:\n    runs-on: ${{ vars.R && fromJSON(vars.R) || 'ubuntu-latest' }}\n    steps: [{run: x}]\n",
    'mac.yml': "jobs:\n  a:\n    runs-on: [self-hosted, mac]\n    steps:\n      - run: xcodebuild -scheme App test\n",
    'remote.yml': "jobs:\n  a:\n    uses: someorg/ci/.github/workflows/build.yml@main\n",
    'list.yml': "jobs:\n  a:\n    runs-on:\n      - linux\n      - x64\n    steps: [{run: x}]\n",
}


def run(root):
    return subprocess.run([sys.executable, os.path.join(HERE, 'ci_guard.py'), '--root', root],
                          capture_output=True, text=True)


def main():
    with tempfile.TemporaryDirectory() as d:
        wf = os.path.join(d, '.github', 'workflows')
        os.makedirs(wf)
        open(os.path.join(wf, 'ci.yml'), 'w').write(GOOD)
        r = run(d)
        assert r.returncode == 0, r.stdout
        for name, body in BAD.items():
            p = os.path.join(wf, name)
            open(p, 'w').write(body)
            r = run(d)
            assert r.returncode == 6 and name in r.stdout, (name, r.stdout)
            os.remove(p)
        open(os.path.join(wf, 'rel.yml'), 'w').write(
            "# ci-guard: allow-mobile-build — release imzası yalnız bu runner'da\n" + BAD['mac.yml'])
        assert run(d).returncode == 0
    print('ci_guard.py testleri geçti')


if __name__ == '__main__':
    main()
