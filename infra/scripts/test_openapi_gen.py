#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""openapi_gen.py regression test (P4.06): `python3 test_openapi_gen.py` (exit 0 = passed).

Proves the contract lint on contracts/openapi.yaml: the real contract is clean, and each §13.2 rule
(scope on every operation, X-Request-Id, Idempotency-Key on mutations, the typed error shape, the status
map with Retry-After on 429) turns red on a planted defect. Also proves the committed TypeScript and Rust
clients equal a fresh generation, generation is deterministic, and constructs outside the generator subset
are rejected instead of silently dropped. Expected values come from blueprint §13.2 / docs/api/rest.md.
"""
import copy
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)

import openapi_gen  # noqa: E402

SPEC = openapi_gen.load(os.path.join(ROOT, 'contracts', 'openapi.yaml'))

# Blueprint §13.2 status mapping (docs/api/rest.md "Status mapping").
STATUS_MAP = {
    'scope_required': 403,
    'conflict': 409,
    'cursor_expired': 410,
    'invalid_policy': 422,
    'rate_limited': 429,
    'provider_unavailable': 503,
}


def lint(mutate):
    spec = copy.deepcopy(SPEC)
    mutate(spec)
    return openapi_gen.lint(spec)


def has(problems, needle):
    return any(needle in p for p in problems)


def mutation_op(params):
    return {
        'operationId': 'createThing',
        'x-scope': 'things:write',
        'parameters': params,
        'responses': {
            '202': {'description': 'accepted',
                    'content': {'application/json': {'schema': {'$ref': '#/components/schemas/Operation'}}}},
            'default': {'$ref': '#/components/responses/Error'},
        },
    }


class ContractLint(unittest.TestCase):
    def test_real_contract_is_clean(self):
        self.assertEqual(openapi_gen.lint(SPEC), [])

    def test_contract_declares_capabilities_and_health(self):
        self.assertEqual(SPEC['paths']['/v1/capabilities']['get']['operationId'], 'getCapabilities')
        self.assertEqual(SPEC['paths']['/v1/capabilities']['get']['x-scope'], 'public')
        self.assertIn('/health', SPEC['paths'])

    def test_status_map_matches_blueprint(self):
        status = SPEC['components']['schemas']['ErrorCode']['x-status']
        for code, expected in STATUS_MAP.items():
            self.assertEqual(status.get(code), expected, code)

    def test_missing_scope_is_red(self):
        problems = lint(lambda s: s['paths']['/v1/capabilities']['get'].pop('x-scope'))
        self.assertTrue(has(problems, 'x-scope'), problems)

    def test_public_scope_without_empty_security_is_red(self):
        problems = lint(lambda s: s['paths']['/v1/capabilities']['get'].pop('security'))
        self.assertTrue(has(problems, 'security'), problems)

    def test_missing_request_id_is_red(self):
        problems = lint(lambda s: s['paths']['/v1/capabilities']['get'].update(parameters=[]))
        self.assertTrue(has(problems, 'X-Request-Id'), problems)

    def test_mutation_without_idempotency_key_is_red(self):
        ref = {'$ref': '#/components/parameters/XRequestId'}
        problems = lint(lambda s: s['paths'].update({'/v1/things': {'delete': mutation_op([ref])}}))
        self.assertTrue(has(problems, 'Idempotency-Key'), problems)
        idem = {'$ref': '#/components/parameters/IdempotencyKey'}
        problems = lint(lambda s: s['paths'].update({'/v1/things': {'delete': mutation_op([ref, idem])}}))
        self.assertEqual(problems, [])

    def test_path_outside_v1_is_red(self):
        problems = lint(lambda s: s['paths'].update({'/v2/x': copy.deepcopy(s['paths']['/health'])}))
        self.assertTrue(has(problems, '/v1'), problems)

    def test_error_shape_missing_retryable_is_red(self):
        def drop(s):
            body = s['components']['schemas']['ErrorBody']
            body['required'].remove('retryable')
            body['properties'].pop('retryable')
        self.assertTrue(has(lint(drop), 'retryable'))

    def test_wrong_status_mapping_is_red(self):
        problems = lint(lambda s: s['components']['schemas']['ErrorCode']['x-status'].update(conflict=412))
        self.assertTrue(has(problems, 'conflict'), problems)

    def test_missing_cursor_expired_response_is_red(self):
        problems = lint(lambda s: s['components']['responses'].pop('CursorExpired'))
        self.assertTrue(has(problems, 'cursor_expired'), problems)

    def test_rate_limited_without_retry_after_is_red(self):
        problems = lint(lambda s: s['components']['responses']['RateLimited']['headers'].pop('Retry-After'))
        self.assertTrue(has(problems, 'Retry-After'), problems)

    def test_operation_without_error_response_is_red(self):
        problems = lint(lambda s: s['paths']['/health']['get']['responses'].pop('default'))
        self.assertTrue(has(problems, 'default'), problems)

    def test_duplicate_operation_id_is_red(self):
        def dup(s):
            s['paths']['/health']['get']['operationId'] = 'getCapabilities'
        self.assertTrue(has(lint(dup), 'duplicate operationId'))

    def test_unsupported_construct_is_red(self):
        def one_of(s):
            s['components']['schemas']['Health']['properties']['provider'] = {'oneOf': [{'type': 'string'}]}
        self.assertTrue(has(lint(one_of), 'unsupported'))
        def body(s):
            s['paths']['/health']['get']['requestBody'] = {'content': {}}
        self.assertTrue(has(lint(body), 'requestBody'))

    # P5.13: path parameters, query parameters and JSON request bodies.
    def test_contract_declares_the_p5_13_operations(self):
        ops = {op['id']: op for op in openapi_gen.operations(SPEC)}
        expected = {  # docs/api/rest.md endpoint map
            'getMe': ('GET', '/v1/me', 'profile:read'),
            'getAccountSnapshot': ('GET', '/v1/accounts/{account_id}/snapshot', 'sync:read'),
            'getAccountChanges': ('GET', '/v1/accounts/{account_id}/changes', 'sync:read'),
            'createAction': ('POST', '/v1/actions', 'mail:modify'),
            'getOperation': ('GET', '/v1/operations/{operation_id}', 'operation:read'),
        }
        for op_id, (method, path, scope) in expected.items():
            self.assertEqual((ops[op_id]['method'], ops[op_id]['path'], ops[op_id]['scope']),
                             (method, path, scope), op_id)
            self.assertFalse(ops[op_id]['public'], op_id)
        self.assertEqual(ops['createAction']['body'], 'MailActionRequest')
        self.assertEqual([p['name'] for p in ops['getAccountChanges']['query']], ['cursor', 'limit'])
        self.assertEqual(SPEC['paths']['/v1/accounts/{account_id}/changes']['get']['responses']['410']['$ref'],
                         '#/components/responses/CursorExpired')
        self.assertEqual(SPEC['paths']['/v1/actions']['post']['responses']['409']['$ref'],
                         '#/components/responses/Conflict')

    def test_path_template_without_parameter_is_red(self):
        def drop(s):
            s['paths']['/v1/operations/{operation_id}']['get']['parameters'].pop()
        self.assertTrue(has(lint(drop), 'do not match the template'))

    def test_path_parameter_without_template_is_red(self):
        def extra(s):
            s['paths']['/v1/me']['get']['parameters'].append({'$ref': '#/components/parameters/AccountId'})
        self.assertTrue(has(lint(extra), 'do not match the template'))

    def test_optional_path_parameter_is_red(self):
        problems = lint(lambda s: s['components']['parameters']['AccountId'].update(required=False))
        self.assertTrue(has(problems, 'path parameters are required'), problems)

    def test_cookie_parameter_is_red(self):
        problems = lint(lambda s: s['components']['parameters']['PageToken'].update({'in': 'cookie'}))
        self.assertTrue(has(problems, 'unsupported parameter location'), problems)

    def test_request_body_rules_are_red(self):
        op = lambda s: s['paths']['/v1/actions']['post']  # noqa: E731
        self.assertTrue(has(lint(lambda s: op(s)['requestBody'].update(required=False)), 'must be required'))
        self.assertTrue(has(lint(lambda s: op(s)['requestBody']['content']['application/json'].update(
            schema={'$ref': '#/components/schemas/ErrorCode'})), 'must be an object'))
        self.assertTrue(has(lint(lambda s: op(s)['requestBody'].update(content={'text/plain': {}})),
                            'application/json'))
        def on_get(s):
            s['paths']['/v1/me']['get']['requestBody'] = copy.deepcopy(op(s)['requestBody'])
        self.assertTrue(has(lint(on_get), 'only on POST/PUT/PATCH'))

    def test_rust_request_builders_encode_path_query_and_body(self):
        rust = openapi_gen.render_rust(SPEC)
        self.assertIn('pub fn get_account_changes_request(\n    account_id: &str,\n    cursor: &str,\n'
                      '    limit: Option<i64>,', rust)
        self.assertIn('encode_component(account_id)', rust)
        self.assertIn('pub fn create_action_request(', rust)
        self.assertIn('body: &MailActionRequest', rust)

    def test_ts_methods_take_path_query_and_body(self):
        ts = openapi_gen.render_ts(SPEC)
        self.assertIn('`/v1/accounts/${encodeURIComponent(opts.accountId)}/changes` + '
                      "query([['cursor', opts.cursor], ['limit', opts.limit]])", ts)
        self.assertIn('  body: MailActionRequest;', ts)
        self.assertIn("call<Operation>(options, 'POST', `/v1/actions`, headers, true, opts.signal, opts.body)", ts)

    # P6.11: product sign-in — two 302 browser navigations and the token endpoint.
    def test_contract_declares_the_p6_11_sign_in_operations(self):
        ops = {op['id']: op for op in openapi_gen.operations(SPEC)}
        expected = {  # docs/api/rest.md "Product sign-in"
            'authorizeSignIn': ('GET', '/v1/auth/authorize', True),
            'signInCallback': ('GET', '/v1/auth/callback', True),
            'requestToken': ('POST', '/v1/auth/token', False),
        }
        for op_id, (method, path, redirect) in expected.items():
            self.assertEqual((ops[op_id]['method'], ops[op_id]['path'], ops[op_id]['redirect']),
                             (method, path, redirect), op_id)
            self.assertTrue(ops[op_id]['public'], op_id)
        # P16.10 adds the optional `bootstrap_code` (the admin bootstrap code of a fresh instance, KR42), P20 review
        # r1 the optional `prompt` ("Sign in again" for a step-up).
        self.assertEqual([p['name'] for p in ops['authorizeSignIn']['query']],
                         ['response_type', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state',
                          'device_id', 'platform', 'bootstrap_code', 'prompt'])
        for optional in ops['authorizeSignIn']['query'][-2:]:
            self.assertFalse(optional.get('required', False))
        self.assertEqual(ops['requestToken']['body'], 'TokenRequest')
        self.assertEqual(ops['requestToken']['result'], 'TokenResponse')

    # P6.18 (P6 review): the superseded-sibling exception the backend implements (migration
    # 20261209000014_token_retry, auth tests a_superseded_sibling_is_refused_once_without_revocation): the
    # refused refresh retried with the same Idempotency-Key within the window is refused with 401 again and the
    # session lives; only a refresh under another key, or after the window, is reuse.
    def test_token_contract_documents_the_superseded_sibling_retry(self):
        text = ' '.join(SPEC['paths']['/v1/auth/token']['post']['description'].split())
        self.assertIn('superseded sibling', text)
        self.assertIn('retried with the same Idempotency-Key within 300 s is refused with 401 again without '
                      'revoking the session', text)
        self.assertIn('Another refresh with the superseded pair, under another key or after the window, is reuse',
                      text)
        self.assertNotIn('a second refresh with it is reuse', text)

    def test_redirect_rules_are_red(self):
        op = lambda s: s['paths']['/v1/auth/authorize']['get']  # noqa: E731
        def with_2xx(s):
            op(s)['responses']['200'] = copy.deepcopy(s['paths']['/health']['get']['responses']['200'])
        self.assertTrue(has(lint(with_2xx), 'no 2xx'))
        self.assertTrue(has(lint(lambda s: op(s).update(security=[{'bearer': []}], **{'x-scope': 'x:y'})),
                            'public GET navigations'))
        self.assertTrue(has(lint(lambda s: op(s)['responses']['302'].pop('headers')), 'Location'))
        self.assertTrue(has(lint(lambda s: op(s)['responses']['302'].update(content={'application/json': {}})),
                            'no content'))
        def on_post(s):
            s['paths']['/v1/auth/authorize']['post'] = s['paths']['/v1/auth/authorize'].pop('get')
        self.assertTrue(has(lint(on_post), 'public GET navigations'))

    def test_redirects_are_url_builders_not_fetches(self):
        ts = openapi_gen.render_ts(SPEC)
        self.assertIn('export function authorizeSignInUrl(baseUrl: string, opts: AuthorizeSignInOptions): string {',
                      ts)
        api = ts.split('export interface ApiClient {', 1)[1].split('\n}\n', 1)[0]
        self.assertNotIn('authorizeSignIn(', api)
        self.assertIn('requestToken(options: RequestTokenOptions): Promise<TokenResponse>;', api)
        rust = openapi_gen.render_rust(SPEC)
        self.assertIn("pub fn authorize_sign_in_decode(response: &Response<'_>) -> Result<String, ClientError> {\n"
                      '    decode_redirect(response)', rust)

    def test_binary_download_rules_are_red(self):
        # P8.15: the attachment stream is the one binary response — a GET whose only content is
        # application/octet-stream with a string/binary schema.
        path = '/v1/accounts/{account_id}/messages/{message_id}/attachments/{part_id}'
        op = lambda s: s['paths'][path]['get']  # noqa: E731
        self.assertEqual(lint(lambda s: None), [])
        def as_json_too(s):
            op(s)['responses']['200']['content']['application/json'] = {
                'schema': {'$ref': '#/components/schemas/Operation'}}
        self.assertTrue(has(lint(as_json_too), 'binary response'))
        def wrong_schema(s):
            op(s)['responses']['200']['content']['application/octet-stream']['schema'] = {'type': 'string'}
        self.assertTrue(has(lint(wrong_schema), 'binary response'))
        def on_post(s):
            moved = s['paths'][path].pop('get')
            moved['parameters'].append({'$ref': '#/components/parameters/IdempotencyKey'})
            s['paths'][path]['post'] = moved
        self.assertTrue(has(lint(on_post), 'binary response'))
        # P17.15: the operator scrape is the one text download — OpenMetrics with a plain string schema, on a GET.
        def openmetrics(s):
            op(s)['responses']['200']['content'] = {'application/openmetrics-text': {'schema': {'type': 'string'}}}
        self.assertEqual(lint(openmetrics), [])
        def openmetrics_binary(s):
            op(s)['responses']['200']['content'] = {
                'application/openmetrics-text': {'schema': {'type': 'string', 'format': 'binary'}}}
        self.assertTrue(has(lint(openmetrics_binary), 'binary response'))
        def openmetrics_and_json(s):
            openmetrics(s)
            op(s)['responses']['200']['content']['application/json'] = {
                'schema': {'$ref': '#/components/schemas/Operation'}}
        self.assertTrue(has(lint(openmetrics_and_json), 'binary response'))

    def test_binary_downloads_return_bytes(self):
        ops = {o['id']: o for o in openapi_gen.operations(SPEC)}
        self.assertTrue(ops['getAttachment']['binary'])
        self.assertFalse(ops['getMessageBody']['binary'])
        ts = openapi_gen.render_ts(SPEC)
        api = ts.split('export interface ApiClient {', 1)[1].split('\n}\n', 1)[0]
        self.assertIn('getAttachment(options: GetAttachmentOptions): Promise<BinaryResponse>;', api)
        self.assertIn('getMessageBody(options: GetMessageBodyOptions): Promise<MessageBodyContent>;', api)
        self.assertIn('return callBinary(options, ', ts)
        rust = openapi_gen.render_rust(SPEC)
        self.assertIn("pub fn get_attachment_decode(response: &Response<'_>) -> Result<Vec<u8>, ClientError> {\n"
                      '    decode_binary(response)', rust)


    def test_binary_upload_rules_are_red(self):
        # P12.19: the draft attachment upload is the one binary request body — a POST whose only body content is
        # application/octet-stream with a string/binary schema, required.
        path = '/v1/drafts/{draft_id}/attachments'
        body = lambda s: s['paths'][path]['post']['requestBody']  # noqa: E731
        def with_json(s):
            body(s)['content']['application/json'] = {'schema': {'$ref': '#/components/schemas/Draft'}}
        self.assertTrue(has(lint(with_json), 'requestBody'))
        def wrong_schema(s):
            body(s)['content']['application/octet-stream']['schema'] = {'type': 'string'}
        self.assertTrue(has(lint(wrong_schema), 'binary upload'))
        def optional(s):
            body(s)['required'] = False
        self.assertTrue(has(lint(optional), 'must be required'))
        def on_patch(s):
            s['paths'][path]['patch'] = s['paths'][path].pop('post')
        self.assertTrue(has(lint(on_patch), 'binary upload'))

    def test_binary_uploads_send_raw_bytes(self):
        ops = {o['id']: o for o in openapi_gen.operations(SPEC)}
        self.assertTrue(ops['addDraftAttachment']['upload'])
        self.assertIsNone(ops['addDraftAttachment']['body'])
        self.assertFalse(ops['createDraft']['upload'])
        ts = openapi_gen.render_ts(SPEC)
        self.assertIn('  body: Blob | ArrayBuffer | Uint8Array;', ts)
        self.assertIn("headers, true, opts.signal, { binary: opts.body });", ts)
        self.assertIn("h.set('Content-Type', 'application/octet-stream');", ts)
        rust = openapi_gen.render_rust(SPEC)
        self.assertIn('body: &[u8],\n) -> Request {', rust)
        self.assertIn('bytes: Some(body.to_vec()),', rust)


class Generation(unittest.TestCase):
    def test_committed_clients_match_fresh_generation(self):
        outputs = openapi_gen.generate(SPEC)
        self.assertEqual(sorted(outputs), sorted(openapi_gen.OUTPUTS.values()))
        for rel, text in outputs.items():
            with open(os.path.join(ROOT, rel), encoding='utf-8') as f:
                self.assertEqual(f.read(), text, f'{rel} drifted: run npm run contracts:gen')

    def test_generation_is_deterministic(self):
        self.assertEqual(openapi_gen.generate(SPEC), openapi_gen.generate(copy.deepcopy(SPEC)))

    def test_rust_operation_table_lists_every_operation(self):
        # P5.04: the cross-tenant harness reads OPERATIONS; an operation missing from it would escape the
        # "unchecked route fails" rule.
        spec = copy.deepcopy(SPEC)
        spec['paths']['/v1/things'] = {'post': mutation_op([
            {'$ref': '#/components/parameters/XRequestId'}, {'$ref': '#/components/parameters/IdempotencyKey'}])}
        rust = openapi_gen.render_rust(spec)
        table = rust.split('pub const OPERATIONS: &[OperationSpec] = &[', 1)[1].split('];', 1)[0]
        for op_id, path, scope, public in [('getHealth', '/health', 'public', 'true'),
                                           ('getCapabilities', '/v1/capabilities', 'public', 'true'),
                                           ('createThing', '/v1/things', 'things:write', 'false')]:
            entry = (f'id: "{op_id}",', f'path: "{path}",', f'scope: "{scope}",', f'public: {public},')
            self.assertTrue(all(e in table for e in entry), f'{op_id} missing from OPERATIONS')
        self.assertEqual(table.count('OperationSpec {'), len(list(openapi_gen.operations(SPEC))) + 1)

    def test_outputs_carry_do_not_edit_header(self):
        for text in openapi_gen.generate(SPEC).values():
            self.assertIn('generated from contracts/openapi.yaml', text.splitlines()[1])
            self.assertIn('do not edit', text.splitlines()[1])

    def test_check_mode_detects_hand_edit(self):
        with tempfile.TemporaryDirectory(dir=os.environ.get('TMPDIR')) as tmp:
            for rel, text in openapi_gen.generate(SPEC).items():
                path = os.path.join(tmp, rel)
                os.makedirs(os.path.dirname(path), exist_ok=True)
                with open(path, 'w', encoding='utf-8') as f:
                    f.write(text)
            self.assertEqual(openapi_gen.drift(SPEC, tmp), [])
            ts = os.path.join(tmp, openapi_gen.OUTPUTS['ts'])
            with open(ts, 'a', encoding='utf-8') as f:
                f.write('// hand edit\n')
            self.assertEqual(openapi_gen.drift(SPEC, tmp), [openapi_gen.OUTPUTS['ts']])


class DriftGateCli(unittest.TestCase):
    """P4.07: the real `openapi_gen.py check` entry point (what contracts:check and K2 run) on a copy of the
    repository turns red when either committed generated client is hand-edited, and green again after gen."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(dir=os.environ.get('TMPDIR'))
        self.root = self._tmp.name
        for rel in ['infra/scripts/openapi_gen.py', openapi_gen.CONTRACT, 'rust-toolchain.toml',
                    *openapi_gen.OUTPUTS.values()]:
            dst = os.path.join(self.root, rel)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy(os.path.join(ROOT, rel), dst)

    def tearDown(self):
        self._tmp.cleanup()

    def cli(self, mode):
        return subprocess.run([sys.executable, os.path.join(self.root, 'infra/scripts/openapi_gen.py'), mode],
                              capture_output=True, text=True, cwd=self.root, timeout=120)

    def hand_edit(self, rel, old, new):
        path = os.path.join(self.root, rel)
        with open(path, encoding='utf-8') as f:
            text = f.read()
        self.assertIn(old, text)
        with open(path, 'w', encoding='utf-8') as f:
            f.write(text.replace(old, new, 1))

    def test_clean_copy_is_green(self):
        r = self.cli('check')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_hand_edit_of_rust_client_is_red(self):
        rel = openapi_gen.OUTPUTS['rust']
        self.hand_edit(rel, 'pub ', 'pub(crate) ')
        r = self.cli('check')
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn(f'FAIL {rel}', r.stdout)
        self.assertNotIn(openapi_gen.OUTPUTS['ts'], r.stdout)

    def test_hand_edit_of_ts_client_is_red_until_regenerated(self):
        rel = openapi_gen.OUTPUTS['ts']
        self.hand_edit(rel, 'export ', 'export /* tweak */ ')
        r = self.cli('check')
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn(f'FAIL {rel}', r.stdout)
        self.assertEqual(self.cli('gen').returncode, 0)
        r = self.cli('check')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_contract_change_without_regeneration_is_red(self):
        self.hand_edit(openapi_gen.CONTRACT, 'getCapabilities', 'getServerCapabilities')
        r = self.cli('check')
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        for rel in openapi_gen.OUTPUTS.values():
            self.assertIn(f'FAIL {rel}', r.stdout)


if __name__ == '__main__':
    result = unittest.main(exit=False, verbosity=1).result
    sys.exit(0 if result.wasSuccessful() else 1)
