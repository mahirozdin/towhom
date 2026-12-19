#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""The client type-check of the backend image's web stage (P17 review r1): `python3 test_client_image_typecheck.py`.

infra/images/backend.Dockerfile installs only `--filter client...` and runs `pnpm --filter client run build`, which
type-checks the e2e harnesses too. The `electron` package belongs to apps/shell-electron, so in the image it is not
installed and Playwright's `ElectronApplication.evaluate` callbacks see `typeof import('electron')` as `any`. This
test type-checks the client exactly so: its own tsconfig with `electron` resolved to an untyped module. A harness
that leans on Electron's typings (an implicit-any callback parameter, `process.versions.electron` as a plain string)
passes the full workspace check and breaks the image build.
"""

import json
import os
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
CLIENT = os.path.join(ROOT, 'apps', 'client')
TSC = os.path.join(CLIENT, 'node_modules', '.bin', 'tsc')


class ClientImageTypecheck(unittest.TestCase):
    def test_client_typechecks_without_electron_typings(self):
        self.assertTrue(os.path.exists(TSC), f'{TSC} missing: run pnpm install')
        # Under the client's node_modules: the `types` entries (node, vite/client) resolve upwards from the config.
        cache = os.path.join(CLIENT, 'node_modules', '.cache')
        os.makedirs(cache, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='towhom-image-tsc-', dir=cache) as tmp:
            stub = os.path.join(tmp, 'electron.d.ts')
            with open(stub, 'w') as f:
                f.write('declare const electron: any;\nexport = electron;\n')
            cfg = os.path.join(tmp, 'tsconfig.json')
            with open(cfg, 'w') as f:
                json.dump({'extends': os.path.join(CLIENT, 'tsconfig.json'),
                           'compilerOptions': {'paths': {'electron': [stub]}}}, f)
            p = subprocess.run([TSC, '--noEmit', '-p', cfg], cwd=CLIENT, capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, f'client type-check without electron typings failed:\n{p.stdout}{p.stderr}')


if __name__ == '__main__':
    unittest.main(verbosity=1)
