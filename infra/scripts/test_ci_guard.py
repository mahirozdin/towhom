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


def test_project_ci_jobs():
    """P4.12: the project's own ci.yml runs real jobs — bootstrap + gates lane, Rust lane, client lane and the
    run test — each on the literal self-hosted label, manual dispatch only; ci_guard is green on it."""
    import re
    root = os.path.abspath(os.path.join(HERE, '..', '..'))
    text = open(os.path.join(root, '.github', 'workflows', 'ci.yml'), encoding='utf-8').read()
    code = '\n'.join(l.split(' #', 1)[0] for l in text.splitlines() if not l.lstrip().startswith('#'))
    on = code.split('\non:', 1)[1].split('\n\n', 1)[0]
    assert set(re.findall(r'^  ([\w-]+):', on, re.M)) == {'workflow_dispatch', 'workflow_call'}, on
    jobs_text = code.split('\njobs:\n', 1)[1]
    jobs = dict(re.findall(r'^  ([\w-]+):\n(.*?)(?=^  [\w-]+:\n|\Z)', jobs_text, re.M | re.S))
    assert set(jobs) == {'gates', 'rust', 'client', 'smoke'}, sorted(jobs)
    want = {'gates': ['bash infra/scripts/bootstrap.sh --no-services', 'bash infra/scripts/verify.sh batch gates'],
            'rust': ['bash infra/scripts/verify.sh batch rust'],
            'client': ['bash infra/scripts/verify.sh batch client'],
            'smoke': ['bash infra/scripts/bootstrap.sh --no-services', 'npm run verify:smoke']}
    for jid, body in jobs.items():
        assert 'runs-on: [self-hosted, linux, towhom-ci]' in body, (jid, body)
        assert re.search(r'timeout-minutes: \d+', body), (jid, 'every job is bounded')
        for cmd in want[jid]:
            assert f'run: {cmd}' in body, (jid, cmd, body)
    assert re.search(r'needs: \[gates, rust, client\]', jobs['smoke']), jobs['smoke']
    r = run(root)
    assert r.returncode == 0, r.stdout


def main():
    test_project_ci_jobs()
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
