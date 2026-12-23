# SPDX-License-Identifier: AGPL-3.0-only
"""Acceptance tests for tools/model-fetch (P9.02, ADR-0008: weights are checksum-pinned).

Expected behaviour comes from the rule, not from the tool's output: a file is kept only when its size and
SHA-256 equal the pin; a mismatch deletes it and fails the run (exit 1); a path that leaves the destination is
refused before any request. A local HTTP server stands in for Hugging Face (`/<repo>/resolve/<revision>/<path>`).
"""
from __future__ import annotations

import hashlib
import http.server
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from functools import partial
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
TOOL = HERE.parent
REPO = TOOL.parent.parent
SCRIPT = TOOL / 'model_fetch.py'
REV = '0123456789abcdef0123456789abcdef01234567'
FILES = {
    'model.safetensors': b'weights' * 1000,
    'tokenizer.json': '{"vocab": "türkçe ışğ"}'.encode(),
    'encoder_config/config.json': b'{"hidden": 768}',
}


class Quiet(http.server.SimpleHTTPRequestHandler):
    """Serves files with byte ranges, as Hugging Face does. `log` holds (path, Range) of every request; the first
    `cuts` answers end after half of their body (a download that dies on the way)."""

    log: list = []
    cuts = 0
    pause = 0.0  # seconds between the halves of a body

    def log_message(self, *a):
        pass

    def do_GET(self):
        rng = self.headers.get('Range')
        Quiet.log.append((self.path.rsplit('/', 1)[-1], rng))
        try:
            data = Path(self.translate_path(self.path)).read_bytes()
        except OSError:
            self.send_error(404)
            return
        start = int(rng.removeprefix('bytes=').rstrip('-')) if rng else 0
        self.send_response(206 if rng else 200)
        if rng:
            self.send_header('Content-Range', f'bytes {start}-{len(data) - 1}/{len(data)}')
        body = data[start:]
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        if Quiet.cuts > 0:
            Quiet.cuts -= 1
            body = body[:len(body) // 2]
            self.close_connection = True
        if Quiet.pause:
            half = len(body) // 2
            self.wfile.write(body[:half])
            self.wfile.flush()
            time.sleep(Quiet.pause)
            body = body[half:]
        self.wfile.write(body)


class ModelFetchTest(unittest.TestCase):
    def setUp(self):
        Quiet.log, Quiet.cuts, Quiet.pause = [], 0, 0.0
        self.tmp = Path(tempfile.mkdtemp(prefix='model-fetch-'))
        served = self.tmp / 'served' / 'example' / 'fixture' / 'resolve' / REV
        for rel, data in FILES.items():
            (served / rel).parent.mkdir(parents=True, exist_ok=True)
            (served / rel).write_bytes(data)
        self.served = served
        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0),
                                                      partial(Quiet, directory=str(self.tmp / 'served')))
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f'http://127.0.0.1:{self.server.server_address[1]}'
        self.entry = self.tmp / 'registry' / 'fixture'
        self.entry.mkdir(parents=True)
        self.write_manifest(FILES)
        self.dest = self.tmp / 'out'

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        subprocess.run(['rm', '-rf', str(self.tmp)], check=False)

    def write_manifest(self, pins, paths=None):
        files = [{'path': rel, 'role': 'weights' if rel.endswith('.safetensors') else 'config',
                  'size': len(data), 'sha256': hashlib.sha256(data).hexdigest()} for rel, data in pins.items()]
        if paths:
            for f, p in zip(files, paths):
                f['path'] = p
        (self.entry / 'manifest.json').write_text(json.dumps({
            'schema': 'towhom-model-artifact/1', 'id': 'fixture',
            'source': {'kind': 'huggingface', 'repo': 'example/fixture', 'revision': REV},
            'files': files}))

    def run_tool(self, *extra):
        return subprocess.run([sys.executable, '-I', str(SCRIPT), str(self.entry), str(self.dest),
                               '--base-url', self.base, '--retry-wait', '0', *extra], capture_output=True, text=True, timeout=60)

    def test_a_cache_serves_the_next_run_without_a_request(self):
        # P17.26: the image build keeps the 1.1 GB of weights in a BuildKit cache mount, outside the image layers
        cache = self.tmp / 'cache'
        r = self.run_tool('--cache', str(cache))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(len(Quiet.log), len(FILES))
        subprocess.run(['rm', '-rf', str(self.dest)], check=True)
        Quiet.log = []
        r = self.run_tool('--cache', str(cache))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(Quiet.log, [])
        # only the pinned files, whatever else the cache holds
        self.assertEqual({str(p.relative_to(self.dest)) for p in self.dest.rglob('*') if p.is_file()}, set(FILES))
        for rel, data in FILES.items():
            self.assertEqual((self.dest / rel).read_bytes(), data)

    def test_runs_that_share_a_cache_wait_for_each_other(self):
        # two image builds on one BuildKit daemon share the cache mount: the second must neither write into the first
        # one's unfinished download nor lose it, and finds the file ready instead of downloading it again
        cache = self.tmp / 'cache'
        Quiet.pause = 0.4
        dests = [self.tmp / f'out-{i}' for i in range(3)]
        runs = [subprocess.Popen([sys.executable, '-I', str(SCRIPT), str(self.entry), str(d), '--base-url', self.base,
                                  '--retry-wait', '0', '--cache', str(cache)],
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) for d in dests]
        errors = [r.communicate(timeout=60)[1] for r in runs]
        self.assertEqual([r.returncode for r in runs], [0, 0, 0], errors)
        for dest in dests:
            for rel, data in FILES.items():
                self.assertEqual((dest / rel).read_bytes(), data)
        self.assertEqual(sorted(p for p, _ in Quiet.log), sorted(rel.rsplit('/', 1)[-1] for rel in FILES))

    def test_an_unfinished_download_of_a_script_without_the_lock_is_left_alone(self):
        # P17.32: the script before the lock (7edc80d) writes `<sha256>.part` in the same cache mount, unlocked. While a
        # build of an older checkout is half way through, a build of this one must not continue, rename or delete that file.
        cache = self.tmp / 'cache'
        cache.mkdir()
        data = FILES['model.safetensors']
        kept = cache / hashlib.sha256(data).hexdigest()
        old_part = kept.with_name(kept.name + '.part')
        half = len(data) // 2
        with open(old_part, 'wb') as old:
            old.write(data[:half])
            old.flush()
            r = self.run_tool('--cache', str(cache))
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(Quiet.log[0], ('model.safetensors', None), 'bytes of the other script are not continued')
            self.assertTrue(old_part.exists(), 'the old script renames it when it is done')
            self.assertEqual(old_part.read_bytes(), data[:half])
            old.write(data[half:])
        os.replace(old_part, kept)
        self.assertEqual(kept.read_bytes(), data)
        self.assertEqual((self.dest / 'model.safetensors').read_bytes(), data)

    def test_a_failed_verification_of_an_older_script_does_not_remove_the_file_this_run_verified(self):
        # P17.33: an older script that downloaded a bad copy deletes `<sha256>`, and the one before the lock (7edc80d) does
        # it at any moment: here right after this run verified its file and before it copies it out of the cache
        spec = importlib.util.spec_from_file_location('model_fetch', SCRIPT)
        tool = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(tool)
        cache = self.tmp / 'cache'
        copyfile = tool.shutil.copyfile
        copies = []

        def old_build_fails_first(src, dst):
            for data in FILES.values():
                (cache / hashlib.sha256(data).hexdigest()).unlink(missing_ok=True)
            copies.append(src)
            return copyfile(src, dst)

        with mock.patch.object(tool.shutil, 'copyfile', old_build_fails_first):
            self.assertEqual(tool.fetch(self.entry, self.dest, self.base, cache, 0), 0)
        self.assertEqual(len(copies), len(FILES))
        for rel, data in FILES.items():
            self.assertEqual((self.dest / rel).read_bytes(), data)

    def test_the_finished_files_of_an_older_script_are_used_without_a_request(self):
        # P17 review r1: a host that built an older checkout holds `<sha256>` in the cache mount; a build of this one must
        # work offline from it, and leave it for the older script
        cache = self.tmp / 'cache'
        cache.mkdir()
        old = {cache / hashlib.sha256(data).hexdigest(): data for data in FILES.values()}
        for path, data in old.items():
            path.write_bytes(data)
        r = self.run_tool('--cache', str(cache))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(Quiet.log, [])
        for rel, data in FILES.items():
            self.assertEqual((self.dest / rel).read_bytes(), data)
        for path, data in old.items():
            self.assertEqual(path.read_bytes(), data)
            path.unlink()  # the older script may delete its file later: this one has its own copy
        subprocess.run(['rm', '-rf', str(self.dest)], check=True)
        r = self.run_tool('--cache', str(cache))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(Quiet.log, [])

    def test_a_bad_file_of_an_older_script_is_not_used_and_costs_no_partial_download(self):
        cache = self.tmp / 'cache'
        cache.mkdir()
        data = FILES['model.safetensors']
        old = cache / hashlib.sha256(data).hexdigest()
        old.write_bytes(b'x' * len(data))  # right size, wrong digest
        half = len(data) // 2
        (cache / (old.name + '.locked.part')).write_bytes(data[:half])
        r = self.run_tool('--cache', str(cache))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(Quiet.log[0], ('model.safetensors', f'bytes={half}-'))
        self.assertEqual((self.dest / 'model.safetensors').read_bytes(), data)
        self.assertEqual(old.read_bytes(), b'x' * len(data))
        self.assertEqual([p.name for p in cache.iterdir() if p.name.endswith('.copy')], [])

    def test_an_older_script_that_deletes_its_file_first_only_costs_a_download(self):
        spec = importlib.util.spec_from_file_location('model_fetch', SCRIPT)
        tool = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(tool)
        cache = self.tmp / 'cache'
        cache.mkdir()
        old = {cache / hashlib.sha256(data).hexdigest(): data for data in FILES.values()}
        for path, data in old.items():
            path.write_bytes(data)
        copyfile = tool.shutil.copyfile
        taken = []

        def old_build_deletes_first(src, dst):
            if Path(src) in old:
                Path(src).unlink()
                taken.append(src)
            return copyfile(src, dst)

        with mock.patch.object(tool.shutil, 'copyfile', old_build_deletes_first):
            self.assertEqual(tool.fetch(self.entry, self.dest, self.base, cache, 0), 0)
        self.assertEqual(len(taken), len(FILES))
        for rel, data in FILES.items():
            self.assertEqual((self.dest / rel).read_bytes(), data)

    def test_a_corrupt_cached_file_is_downloaded_again(self):
        cache = self.tmp / 'cache'
        self.run_tool('--cache', str(cache))
        data = FILES['model.safetensors']
        (cache / (hashlib.sha256(data).hexdigest() + '.locked')).write_bytes(b'x' * len(data))
        subprocess.run(['rm', '-rf', str(self.dest)], check=True)
        Quiet.log = []
        r = self.run_tool('--cache', str(cache))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual([p for p, _ in Quiet.log], ['model.safetensors'])
        self.assertEqual((self.dest / 'model.safetensors').read_bytes(), data)

    def test_a_download_that_breaks_off_continues_where_it_stopped(self):
        Quiet.cuts = 1
        r = self.run_tool('--cache', str(self.tmp / 'cache'))
        self.assertEqual(r.returncode, 0, r.stderr)
        half = len(FILES['model.safetensors']) // 2
        self.assertEqual(Quiet.log[:2], [('model.safetensors', None), ('model.safetensors', f'bytes={half}-')])
        self.assertEqual((self.dest / 'model.safetensors').read_bytes(), FILES['model.safetensors'])

    def test_a_run_that_gave_up_leaves_its_part_for_the_next_run_only_in_the_cache(self):
        cache = self.tmp / 'cache'
        Quiet.cuts = 1000
        r = self.run_tool('--cache', str(cache))
        self.assertEqual(r.returncode, 1)
        self.assertEqual([p for p in self.dest.rglob('*') if p.is_file()], [])
        Quiet.log, Quiet.cuts = [], 0
        r = self.run_tool('--cache', str(cache))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIsNotNone(Quiet.log[0][1], 'the second run asks for the rest only')
        self.assertEqual((self.dest / 'model.safetensors').read_bytes(), FILES['model.safetensors'])

    def test_pinned_files_are_fetched_and_kept(self):
        r = self.run_tool()
        self.assertEqual(r.returncode, 0, r.stderr)
        for rel, data in FILES.items():
            self.assertEqual((self.dest / rel).read_bytes(), data)
        self.assertEqual(sorted(p.name for p in self.dest.rglob('*.part')), [])

    def test_a_tampered_file_is_deleted_and_the_run_fails(self):
        tampered = bytearray(FILES['model.safetensors'])
        tampered[3] ^= 1  # same size, other digest
        (self.served / 'model.safetensors').write_bytes(bytes(tampered))
        r = self.run_tool()
        self.assertEqual(r.returncode, 1)
        self.assertIn('model.safetensors', r.stderr)
        self.assertIn('sha256', r.stderr)
        self.assertFalse((self.dest / 'model.safetensors').exists())
        self.assertFalse((self.dest / 'model.safetensors.part').exists())

    def test_a_truncated_file_fails_on_size(self):
        (self.served / 'tokenizer.json').write_bytes(FILES['tokenizer.json'][:5])
        r = self.run_tool()
        self.assertEqual(r.returncode, 1)
        self.assertIn('size', r.stderr)
        self.assertFalse((self.dest / 'tokenizer.json').exists())

    def test_a_missing_file_on_the_server_fails(self):
        (self.served / 'encoder_config' / 'config.json').unlink()
        r = self.run_tool()
        self.assertEqual(r.returncode, 1)
        self.assertIn('encoder_config/config.json', r.stderr)

    def test_an_already_verified_file_is_not_downloaded_again(self):
        self.assertEqual(self.run_tool().returncode, 0)
        (self.served / 'model.safetensors').unlink()  # would fail if re-fetched
        r = self.run_tool()
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_a_tampered_local_copy_is_replaced_by_the_pinned_one(self):
        self.assertEqual(self.run_tool().returncode, 0)
        (self.dest / 'model.safetensors').write_bytes(b'x' * len(FILES['model.safetensors']))
        r = self.run_tool()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.dest / 'model.safetensors').read_bytes(), FILES['model.safetensors'])

    def test_paths_leaving_the_destination_are_refused_before_any_request(self):
        for bad in ('../escape.bin', '/etc/passwd', 'a/../../b', 'x\\y', ''):
            self.write_manifest(FILES, paths=[bad])
            r = self.run_tool()
            self.assertEqual(r.returncode, 2, bad)
            self.assertIn('unsafe path', r.stderr)
        self.assertFalse((self.tmp / 'escape.bin').exists())

    def test_a_branch_name_instead_of_a_commit_is_refused(self):
        m = json.loads((self.entry / 'manifest.json').read_text())
        m['source']['revision'] = 'main'
        (self.entry / 'manifest.json').write_text(json.dumps(m))
        r = self.run_tool()
        self.assertEqual(r.returncode, 2)

    def test_the_committed_registry_entry_is_readable_by_the_tool(self):
        r = subprocess.run([sys.executable, '-I', str(SCRIPT), '--list',
                            str(REPO / 'models' / 'registry' / 'gliner25-multi-decide')],
                           capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('/fastino/GLiNER2.5-multi-Decide/resolve/36e46e4c94b7307e8bd59b23b6dfa36519a23269/'
                      'model.safetensors', r.stdout)
        self.assertIn('9efe0f88c99f2aa794452e9559dc60e98d60d9fa2bf1b60cf2710411b6da5b4e', r.stdout)


if __name__ == '__main__':
    unittest.main()
