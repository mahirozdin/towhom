#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""OpenAPI contract lint and client generator (P4.06, I-16).

    python3 infra/scripts/openapi_gen.py gen     # lint contracts/openapi.yaml, write both generated clients
    python3 infra/scripts/openapi_gen.py check   # lint + fail when a generated client differs from a fresh run

`contracts/openapi.yaml` is the source of truth (ADR-0011). From it this script writes
  - apps/client/src/generated/api.ts              TypeScript types + fetch client
  - backend/crates/server-api/src/generated.rs    Rust serde types + a sans-IO client (request builders and
                                                  response decoders; the caller owns the HTTP transport)
Both carry a "generated … do not edit" header. Generation is deterministic: the Rust file is piped through the
pinned rustfmt (root rust-toolchain.toml), the TypeScript file is emitted in its final form.

The lint enforces blueprint §13.2 / .claude/rules/contracts.md on the contract: every operation names its
scope (`x-scope`; `public` ⇔ `security: []`), takes X-Request-Id, mutations take Idempotency-Key, paths are
`/v1/…` (plus `/health`), every operation has a typed default error, the error shape is exactly
{"error": {code, message, retryable, request_id}}, and the status map (403 scope_required, 409 conflict,
410 cursor_expired, 422 invalid_policy, 429 rate_limited + Retry-After, 503 provider_unavailable) is declared.
The generator supports a deliberate subset; anything outside it is a lint error ("unsupported"), never
silently dropped — extend this script in the task that first needs the construct. P5.13 adds path parameters
(`{name}` in the path, required, string/integer), query parameters (string/integer) and a required JSON request
body (`requestBody` → application/json schema $ref to an object) on POST/PUT/PATCH. P6.11 adds redirect
operations: a public GET browser navigation whose only success is `302` with a `Location` header and no content
(TypeScript: a `<operationId>Url(baseUrl, opts)` builder instead of a fetch method; Rust: `<op>_decode` returns
the `Location`). P8.15 adds binary downloads: a GET whose only 2xx response is `application/octet-stream` with a
`{type: string, format: binary}` schema (TypeScript: the method resolves to a `BinaryResponse` with the bytes, the
served type and disposition; Rust: `<op>_decode` returns the body bytes). P12.19 adds binary uploads: a POST whose
required request body is `application/octet-stream` with a `{type: string, format: binary}` schema (TypeScript: the
`body` option is a `Blob | ArrayBuffer | Uint8Array` sent as is; Rust: `<op>_request` takes `body: &[u8]` and the
`Request` carries it in `bytes`). P17.15 adds one text download: a GET whose only 2xx response is
`application/openmetrics-text` with a `{type: string}` schema (the operator metrics scrape) is generated like a binary
download (TypeScript `BinaryResponse`, Rust bytes).
Requires PyYAML.
"""
import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
CONTRACT = 'contracts/openapi.yaml'
OUTPUTS = {
    'ts': 'apps/client/src/generated/api.ts',
    'rust': 'backend/crates/server-api/src/generated.rs',
}
GENERATED_LINE = 'generated from contracts/openapi.yaml by infra/scripts/openapi_gen.py — do not edit (I-16)'

# Blueprint §13.2 status mapping.
REQUIRED_STATUS = {
    'scope_required': 403,
    'conflict': 409,
    'cursor_expired': 410,
    'invalid_policy': 422,
    'rate_limited': 429,
    'provider_unavailable': 503,
}
ERROR_FIELDS = {'code': 'ErrorCode', 'message': 'string', 'retryable': 'boolean', 'request_id': 'RequestId'}
METHODS = ('get', 'post', 'put', 'patch', 'delete')
MUTATIONS = ('post', 'put', 'patch', 'delete')
SCHEMA_KEYS = {'type', 'properties', 'required', 'items', 'enum', '$ref', 'description', 'format', 'minimum',
               'maximum', 'minLength', 'maxLength', 'pattern', 'x-status', 'title'}
TYPES = {'object', 'string', 'integer', 'number', 'boolean', 'array'}
PARAM_LOCATIONS = ('header', 'path', 'query')
BODY_METHODS = ('post', 'put', 'patch')
# P6.11: the one non-JSON success — a public GET browser navigation answering `302` + `Location`.
REDIRECT = 302
# P8.15: the one non-JSON body — a GET download answered as `application/octet-stream`.
BINARY = 'application/octet-stream'
# P17.15: the one text download — the operator scrape answered as OpenMetrics text.
OPENMETRICS = 'application/openmetrics-text'


def binary_content(response):
    content = (response or {}).get('content') or {}
    return (set(content) == {BINARY}
            and (content[BINARY] or {}).get('schema') == {'type': 'string', 'format': 'binary'})


def download_content(response):
    """A raw 2xx download: a binary body (P8.15) or the OpenMetrics text of the operator scrape (P17.15)."""
    content = (response or {}).get('content') or {}
    return binary_content(response) or (set(content) == {OPENMETRICS}
                                        and (content[OPENMETRICS] or {}).get('schema') == {'type': 'string'})
RUST_KEYWORDS = {'type', 'match', 'ref', 'move', 'fn', 'impl', 'mod', 'use', 'self', 'super', 'crate', 'struct',
                 'enum', 'trait', 'where', 'loop', 'async', 'await', 'dyn', 'static', 'const', 'in', 'for'}


def load(path):
    try:
        import yaml
    except ImportError:
        sys.exit('openapi_gen: PyYAML is required (pip install pyyaml / apt install python3-yaml)')
    with open(path, encoding='utf-8') as f:
        return yaml.safe_load(f)


def ref_name(ref, kind):
    prefix = f'#/components/{kind}/'
    return ref[len(prefix):] if isinstance(ref, str) and ref.startswith(prefix) else None


# ── lint ─────────────────────────────────────────────────────────────────────────────────────────────────

def lint_schema(where, s, schemas, problems, top=False):
    if not isinstance(s, dict):
        problems.append(f'{where}: schema must be a mapping')
        return
    extra = sorted(set(s) - SCHEMA_KEYS)
    if extra:
        problems.append(f'{where}: unsupported schema construct {extra} (extend openapi_gen.py)')
        return
    if '$ref' in s:
        name = ref_name(s['$ref'], 'schemas')
        if name not in schemas:
            problems.append(f'{where}: unresolved $ref {s["$ref"]}')
        return
    t = s.get('type')
    if t not in TYPES:
        problems.append(f'{where}: unsupported schema type {t!r} (extend openapi_gen.py)')
        return
    if 'enum' in s and (t != 'string' or not s['enum'] or not all(isinstance(v, str) for v in s['enum'])):
        problems.append(f'{where}: unsupported enum (only non-empty string enums)')
    if 'x-status' in s and not top:
        problems.append(f'{where}: x-status only on a top-level string enum')
    if t == 'array':
        items = s.get('items')
        if not isinstance(items, dict) or items.get('type') in ('object', 'array'):
            problems.append(f'{where}: unsupported array items (use a $ref or a primitive)')
        else:
            lint_schema(f'{where}.items', items, schemas, problems)
    if t == 'object':
        if not top:
            problems.append(f'{where}: unsupported inline object (use a $ref)')
            return
        props = s.get('properties')
        if not isinstance(props, dict) or not props:
            problems.append(f'{where}: object without properties')
            return
        for r in s.get('required', []):
            if r not in props:
                problems.append(f'{where}: required {r!r} is not a property')
        for name, p in props.items():
            if not re.fullmatch(r'[a-z][a-z0-9_]*', name):
                problems.append(f'{where}.{name}: property names are snake_case')
            lint_schema(f'{where}.{name}', p, schemas, problems)


def lint_error_contract(comp, problems):
    schemas = comp.get('schemas', {})
    code = schemas.get('ErrorCode', {})
    enum = code.get('enum') or []
    status = code.get('x-status') or {}
    if not enum:
        problems.append('schemas.ErrorCode: missing string enum')
    if set(status) != set(enum):
        problems.append('schemas.ErrorCode: x-status must give a status for every enum code and nothing else')
    for c, st in status.items():
        if not isinstance(st, int) or not 400 <= st <= 599:
            problems.append(f'schemas.ErrorCode: x-status {c} must be a 4xx/5xx integer')
    for c, st in REQUIRED_STATUS.items():
        if c not in enum:
            problems.append(f'schemas.ErrorCode: §13.2 code {c} missing')
        elif status.get(c) != st:
            problems.append(f'schemas.ErrorCode: §13.2 maps {c} to {st}, contract says {status.get(c)}')
    body = schemas.get('ErrorBody', {})
    props = body.get('properties') or {}
    if set(props) != set(ERROR_FIELDS) or set(body.get('required') or []) != set(ERROR_FIELDS):
        problems.append('schemas.ErrorBody: must be exactly the required fields code, message, retryable, request_id')
    for f, want in ERROR_FIELDS.items():
        p = props.get(f, {})
        got = ref_name(p.get('$ref'), 'schemas') or p.get('type')
        if f in props and got != want:
            problems.append(f'schemas.ErrorBody.{f}: must be {want}')
    err = schemas.get('Error', {})
    if (err.get('required') != ['error'] or set(err.get('properties') or {}) != {'error'}
            or ref_name(err['properties']['error'].get('$ref'), 'schemas') != 'ErrorBody'):
        problems.append('schemas.Error: must be {"error": ErrorBody}')
    responses = comp.get('responses', {})
    by_code = {}
    for name, r in responses.items():
        if ref_name(((r.get('content') or {}).get('application/json') or {}).get('schema', {}).get('$ref'),
                    'schemas') != 'Error':
            problems.append(f'responses.{name}: content must be application/json Error')
        c = r.get('x-error-code')
        if c is not None:
            if c not in enum:
                problems.append(f'responses.{name}: x-error-code {c} is not an ErrorCode')
            by_code[c] = r
    for c in REQUIRED_STATUS:
        if c not in by_code:
            problems.append(f'responses: no response declares x-error-code {c} (§13.2 status map)')
    rl = by_code.get('rate_limited')
    if rl is not None and 'Retry-After' not in (rl.get('headers') or {}):
        problems.append('responses: the rate_limited (429) response must carry the Retry-After header')
    if 'Error' not in responses:
        problems.append('responses.Error: the default typed error response is missing')
    return status, responses


def lint(spec):
    problems = []
    if not str(spec.get('openapi', '')).startswith('3.1.'):
        problems.append('openapi: must be 3.1.x')
    if not re.fullmatch(r'\d+\.\d+\.\d+', str((spec.get('info') or {}).get('version', ''))):
        problems.append('info.version: must be semver')
    comp = spec.get('components') or {}
    schemas = comp.get('schemas') or {}
    params = comp.get('parameters') or {}
    for name, want, req in (('XRequestId', 'X-Request-Id', False), ('IdempotencyKey', 'Idempotency-Key', True),
                            ('IfMatch', 'If-Match', False)):
        p = params.get(name)
        if not p or p.get('name') != want or p.get('in') != 'header' or bool(p.get('required')) != req:
            problems.append(f'parameters.{name}: must be the {"required " if req else ""}{want} header')
    for name, p in params.items():
        loc = p.get('in')
        if loc not in PARAM_LOCATIONS:
            problems.append(f'parameters.{name}: unsupported parameter location {loc!r}')
            continue
        lint_schema(f'parameters.{name}.schema', p.get('schema'), schemas, problems)
        if loc in ('path', 'query'):
            if not re.fullmatch(r'[a-z][a-z0-9_]*', str(p.get('name', ''))):
                problems.append(f'parameters.{name}: {loc} parameter names are snake_case')
            if (p.get('schema') or {}).get('type') not in ('string', 'integer'):
                problems.append(f'parameters.{name}: {loc} parameters are an inline string or integer schema')
        if loc == 'path' and not p.get('required'):
            problems.append(f'parameters.{name}: path parameters are required')
    for name, h in (comp.get('headers') or {}).items():
        lint_schema(f'headers.{name}.schema', h.get('schema'), schemas, problems)
    for name, s in schemas.items():
        if not re.fullmatch(r'[A-Z][A-Za-z0-9]*', name):
            problems.append(f'schemas.{name}: schema names are PascalCase')
        lint_schema(f'schemas.{name}', s, schemas, problems, top=True)
    status, responses = lint_error_contract(comp, problems)

    seen = set()
    for path, item in (spec.get('paths') or {}).items():
        if path != '/health' and not path.startswith('/v1/'):
            problems.append(f'{path}: paths live under the stable /v1 namespace')
        template = re.findall(r'\{([^{}]*)\}', path)
        if any(not re.fullmatch(r'[a-z][a-z0-9_]*', t) for t in template):
            problems.append(f'{path}: path parameters are {{snake_case}} segments')
        for method, op in item.items():
            where = f'{method.upper()} {path}'
            if method not in METHODS:
                problems.append(f'{where}: unsupported path item key {method!r}')
                continue
            oid = op.get('operationId')
            if not isinstance(oid, str) or not re.fullmatch(r'[a-z][A-Za-z0-9]*', oid):
                problems.append(f'{where}: operationId must be lowerCamelCase')
            elif oid in seen:
                problems.append(f'{where}: duplicate operationId {oid}')
            seen.add(oid)
            scope = op.get('x-scope')
            if not isinstance(scope, str) or not scope.strip():
                problems.append(f'{where}: every endpoint names its scope (x-scope)')
            elif (scope == 'public') != (op.get('security') == []):
                problems.append(f'{where}: x-scope public ⇔ security: [] (scope {scope!r})')
            if 'requestBody' in op:
                body = op['requestBody'] or {}
                bref = ref_name(((body.get('content') or {}).get('application/json') or {}).get('schema', {})
                                .get('$ref'), 'schemas')
                if method not in BODY_METHODS:
                    problems.append(f'{where}: requestBody only on POST/PUT/PATCH')
                elif set(body.get('content') or {}) == {BINARY}:
                    if method != 'post' or not binary_content(body):
                        problems.append(f'{where}: a binary upload is a POST whose only body content is {BINARY} '
                                        f'with schema {{type: string, format: binary}}')
                    elif body.get('required') is not True:
                        problems.append(f'{where}: requestBody must be required (optional bodies are unsupported)')
                elif set(body.get('content') or {}) != {'application/json'} or bref not in schemas:
                    problems.append(f'{where}: requestBody must be application/json with a schema $ref')
                elif (schemas[bref] or {}).get('type') != 'object':
                    problems.append(f'{where}: requestBody schema must be an object')
                elif body.get('required') is not True:
                    problems.append(f'{where}: requestBody must be required (optional bodies are unsupported)')
            refs = []
            for p in op.get('parameters') or []:
                n = ref_name(p.get('$ref'), 'parameters')
                if n not in params:
                    problems.append(f'{where}: unsupported inline parameter (use a components.parameters $ref)')
                else:
                    refs.append(n)
            declared = sorted(params[n].get('name') for n in refs if params[n].get('in') == 'path')
            if declared != sorted(template):
                problems.append(f'{where}: path parameters {declared} do not match the template {sorted(template)}')
            if 'XRequestId' not in refs:
                problems.append(f'{where}: missing the X-Request-Id parameter')
            if method in MUTATIONS and 'IdempotencyKey' not in refs:
                problems.append(f'{where}: mutations require the Idempotency-Key parameter')
            rs = op.get('responses') or {}
            if 'default' not in rs:
                problems.append(f'{where}: missing default error response')
            ok = [k for k in rs if str(k).startswith('2')]
            if str(REDIRECT) in {str(k) for k in rs}:
                # P6.11: a browser navigation (authorization flow) answers `302` with `Location` and no body.
                r302 = next(v for k, v in rs.items() if str(k) == str(REDIRECT)) or {}
                if ok:
                    problems.append(f'{where}: a redirect operation has no 2xx response')
                if method != 'get' or op.get('security') != []:
                    problems.append(f'{where}: redirect operations are public GET navigations')
                if 'content' in r302 or 'Location' not in (r302.get('headers') or {}):
                    problems.append(f'{where}: the 302 response carries a Location header and no content')
            elif len(ok) != 1:
                problems.append(f'{where}: exactly one 2xx response is supported')
            elif {BINARY, OPENMETRICS} & set(rs[ok[0]].get('content') or {}):
                if method != 'get' or not download_content(rs[ok[0]]):
                    problems.append(f'{where}: a binary response is a GET whose only content is {BINARY} with schema '
                                    f'{{type: string, format: binary}} or {OPENMETRICS} with {{type: string}}')
            else:
                sch = ((rs[ok[0]].get('content') or {}).get('application/json') or {}).get('schema') or {}
                if ref_name(sch.get('$ref'), 'schemas') not in schemas:
                    problems.append(f'{where}: the 2xx response must be application/json with a schema $ref')
            for k, r in rs.items():
                if str(k).startswith('2') or str(k) == str(REDIRECT):
                    continue
                n = ref_name(r.get('$ref'), 'responses')
                if n not in responses:
                    problems.append(f'{where}: response {k} must $ref a components.responses error')
                    continue
                c = responses[n].get('x-error-code')
                if k != 'default' and (c is None or status.get(c) != int(k)):
                    problems.append(f'{where}: response {k} refs {n}, whose code maps to {status.get(c)}')
    if not seen:
        problems.append('paths: no operations')
    return problems


# ── shared helpers ───────────────────────────────────────────────────────────────────────────────────────

def one_line(text):
    return ' '.join(str(text or '').split())


def pascal(s):
    return ''.join(p[:1].upper() + p[1:] for p in re.split(r'[_\-\s]+', s) if p)


def snake(s):
    return re.sub(r'(?<!^)(?=[A-Z])', '_', s).lower()


def header_parts(name):
    parts = name.split('-')
    if parts[0] == 'X' and len(parts) > 1:
        parts = parts[1:]
    return [p.lower() for p in parts]


def header_key_ts(name):
    p = header_parts(name)
    return p[0] + ''.join(x.capitalize() for x in p[1:])


def header_const_rust(name):
    return '_'.join(p.upper() for p in header_parts(name))


def camel(s):
    parts = s.split('_')
    return parts[0] + ''.join(p.capitalize() for p in parts[1:])


def header_names(spec):
    comp = spec['components']
    names = {p['name'] for p in comp['parameters'].values() if p['in'] == 'header'}
    names |= {h['x-name'] for h in (comp.get('headers') or {}).values() if 'x-name' in h}
    return sorted(names, key=str.lower)


def operations(spec):
    comp = spec['components']
    for path, item in spec['paths'].items():
        for method, op in item.items():
            redirect = str(REDIRECT) in {str(k) for k in op['responses']}
            ok = None if redirect else next(k for k in op['responses'] if str(k).startswith('2'))
            binary = not redirect and download_content(op['responses'][ok])
            ref = None if redirect or binary else op['responses'][ok]['content']['application/json']['schema']['$ref']
            allp = [comp['parameters'][ref_name(p['$ref'], 'parameters')] for p in op.get('parameters') or []]
            ordered = [p for p in allp if p.get('required')] + [p for p in allp if not p.get('required')]
            body = op.get('requestBody')
            yield {
                'path': path, 'method': method.upper(), 'id': op['operationId'], 'scope': op['x-scope'],
                'summary': one_line(op.get('summary') or op['operationId']), 'public': op.get('security') == [],
                'result': None if redirect or binary else ref_name(ref, 'schemas'), 'redirect': redirect,
                'binary': binary,
                'params': [p for p in ordered if p['in'] == 'header'],
                'path_params': [p for p in allp if p['in'] == 'path'],
                'query': [p for p in ordered if p['in'] == 'query'],
                'body': (None if not body or BINARY in body['content']
                         else ref_name(body['content']['application/json']['schema']['$ref'], 'schemas')),
                'upload': bool(body) and BINARY in body['content'],
            }


# ── TypeScript ───────────────────────────────────────────────────────────────────────────────────────────

def ts_doc(text, indent=''):
    t = one_line(text).replace('*/', '*\\/')
    return [f'{indent}/** {t} */'] if t else []


def ts_type(s):
    if '$ref' in s:
        return ref_name(s['$ref'], 'schemas')
    t = s['type']
    if 'enum' in s:
        return ' | '.join(f"'{v}'" for v in s['enum'])
    if t == 'array':
        inner = ts_type(s['items'])
        return f'{inner}[]' if re.fullmatch(r'\w+', inner) else f'({inner})[]'
    return {'string': 'string', 'integer': 'number', 'number': 'number', 'boolean': 'boolean'}[t]


def render_ts(spec):
    schemas = spec['components']['schemas']
    codes = schemas['ErrorCode']['enum']
    status = schemas['ErrorCode']['x-status']
    out = [
        '// SPDX-License-Identifier: AGPL-3.0-only',
        f'// {GENERATED_LINE}',
        '// Regenerate: npm run contracts:gen · check: npm run contracts:check',
        '',
        f"export const API_VERSION = '{spec['info']['version']}';",
        '',
        '/** Header names of the API conventions (blueprint §13.2). */',
        'export const HEADERS = {',
    ]
    out += [f"  {header_key_ts(n)}: '{n}'," for n in header_names(spec)]
    out += ['} as const;', '']
    for name, s in schemas.items():
        out += ts_doc(s.get('description'))
        if s['type'] == 'object':
            out.append(f'export interface {name} {{')
            req = set(s.get('required', []))
            for pname, p in s['properties'].items():
                out += ts_doc(p.get('description'), '  ')
                out.append(f'  {pname}{"" if pname in req else "?"}: {ts_type(p)};')
            out += ['}', '']
        else:
            out += [f'export type {name} = {ts_type(s)};', '']
    out += [
        '/** HTTP status of every error code (blueprint §13.2 status map). */',
        'export const ERROR_STATUS: Readonly<Record<ErrorCode, number>> = {',
    ]
    out += [f'  {c}: {status[c]},' for c in codes]
    out += ['};', '']
    out += TS_RUNTIME.splitlines()
    out.append('')
    opts_names = []
    for op in operations(spec):
        oname = f'{pascal(op["id"])}Options'
        required = (any(p.get('required') for p in op['params'] + op['query']) or bool(op['path_params'])
                    or op['body'] is not None or op['upload'])
        opts_names.append((op, oname, required))
        out.append(f'/** Options of {op["id"]}. */')
        out.append(f'export interface {oname} {{')
        for p in op['path_params'] + op['query']:
            out += ts_doc(p.get('description'), '  ')
            ty = 'number' if p['schema']['type'] == 'integer' else 'string'
            out.append(f'  {camel(p["name"])}{"" if p.get("required") else "?"}: {ty};')
        if op['redirect']:
            out += ['}', '']  # a navigation carries no headers and is not aborted by the client
            continue
        for p in op['params']:
            out += ts_doc(p.get('description'), '  ')
            out.append(f'  {header_key_ts(p["name"])}{"" if p.get("required") else "?"}: string;')
        if op['body']:
            out += ['  /** JSON request body. */', f'  body: {op["body"]};']
        if op['upload']:
            out += ['  /** Raw request body (sent as `application/octet-stream`). */', '  body: Blob | ArrayBuffer | Uint8Array;']
        out += ['  /** Aborts the request. */', '  signal?: AbortSignal;', '}', '']
    for op, oname, _ in [o for o in opts_names if o[0]['redirect']]:
        # P6.11: a browser navigation is never fetched — the client opens this URL in the system browser.
        path = re.sub(r'\{([a-z0-9_]+)\}', lambda m: f'${{encodeURIComponent(opts.{camel(m.group(1))})}}',
                      op['path'])
        qs = ', '.join(f"['{p['name']}', opts.{camel(p['name'])}]" for p in op['query'])
        url = f'`{path}`' + (f' + query([{qs}])' if op['query'] else '')
        out += [f'/** URL of {op["summary"]} `{op["method"]} {op["path"]}` (opened in the browser, answers 302). */',
                f'export function {op["id"]}Url(baseUrl: string, opts: {oname}): string {{',
                f"  return baseUrl.replace(/\\/+$/, '') + {url};", '}', '']
    opts_names = [o for o in opts_names if not o[0]['redirect']]
    out += ['/** One method per contract operation. */', 'export interface ApiClient {']
    for op, oname, required in opts_names:
        out.append(f'  /** {op["summary"]} `{op["method"]} {op["path"]}` · scope `{op["scope"]}`. */')
        result = 'BinaryResponse' if op['binary'] else op['result']
        out.append(f'  {op["id"]}(options{"" if required else "?"}: {oname}): Promise<{result}>;')
    out += ['}', '', '/** Creates a client bound to one ToWhom backend (I-03, I-12). */',
            'export function createApiClient(options: ApiClientOptions): ApiClient {', '  return {']
    for op, oname, required in opts_names:
        out.append(f'    {op["id"]}(opts{"" if required else " = {}"}) {{')
        out.append('      const headers: Record<string, string> = {')
        out.append(f"        [HEADERS.requestId]: opts.requestId ?? newRequestId(),")
        out.append('      };')
        for p in op['params']:
            k = header_key_ts(p['name'])
            if k == 'requestId':
                continue
            if p.get('required'):
                out.append(f'      headers[HEADERS.{k}] = opts.{k};')
            else:
                out.append(f'      if (opts.{k} !== undefined) headers[HEADERS.{k}] = opts.{k};')
        path = re.sub(r'\{([a-z0-9_]+)\}', lambda m: f'${{encodeURIComponent(opts.{camel(m.group(1))})}}',
                      op['path'])
        qs = ', '.join(f"['{p['name']}', opts.{camel(p['name'])}]" for p in op['query'])
        url = f'`{path}`' + (f' + query([{qs}])' if op['query'] else '')
        body = ('{ binary: opts.body }' if op['upload'] else 'opts.body' if op['body'] else 'undefined')
        if op['binary']:
            out.append(f"      return callBinary(options, '{op['method']}', {url}, headers, "
                       f"{'false' if op['public'] else 'true'}, opts.signal);")
        else:
            out.append(f"      return call<{op['result']}>(options, '{op['method']}', {url}, headers, "
                       f"{'false' if op['public'] else 'true'}, opts.signal, {body});")
        out.append('    },')
    out += ['  };', '}', '']
    return '\n'.join(out)


TS_RUNTIME = r"""/** Error code of a response that is not the typed JSON error (or not JSON at all). */
export type UnexpectedCode = 'unexpected_response';

const ERROR_CODES: ReadonlySet<string> = new Set(Object.keys(ERROR_STATUS));

/** A typed API error ({"error": {code, message, retryable, request_id}}) or an unexpected response. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode | UnexpectedCode;
  readonly retryable: boolean;
  readonly requestId: string | undefined;
  /** Seconds from Retry-After (429). */
  readonly retryAfterSeconds: number | undefined;

  constructor(init: {
    status: number;
    code: ErrorCode | UnexpectedCode;
    message: string;
    retryable: boolean;
    requestId: string | undefined;
    retryAfterSeconds: number | undefined;
  }) {
    super(init.message);
    this.name = 'ApiError';
    this.status = init.status;
    this.code = init.code;
    this.retryable = init.retryable;
    this.requestId = init.requestId;
    this.retryAfterSeconds = init.retryAfterSeconds;
  }
}

/** Where and how the client calls the backend. */
export interface ApiClientOptions {
  /** Backend origin or prefix, e.g. https://mail.example.org or /api. */
  baseUrl: string;
  /** fetch implementation (default: the global fetch). */
  fetch?: typeof fetch;
  /** Bearer product token for non-public endpoints. */
  token?: () => string | undefined;
}

function newRequestId(): string {
  return `req_${crypto.randomUUID()}`;
}

function asErrorBody(body: unknown): ErrorBody | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const e = (body as { error?: unknown }).error;
  if (typeof e !== 'object' || e === null) return undefined;
  const { code, message, retryable, request_id } = e as Record<string, unknown>;
  if (typeof code !== 'string' || typeof message !== 'string' || typeof retryable !== 'boolean') return undefined;
  if (typeof request_id !== 'string') return undefined;
  return { code: code as ErrorCode, message, retryable, request_id };
}

/** `?a=1&b=x` from the defined query parameters (percent-encoded), or '' when none is set. */
function query(params: ReadonlyArray<readonly [string, string | number | undefined]>): string {
  const parts = params
    .filter((p): p is readonly [string, string | number] => p[1] !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return parts.length ? `?${parts.join('&')}` : '';
}

/** A binary download: the bytes and the type and disposition the server declared. */
export interface BinaryResponse {
  bytes: Uint8Array;
  /** `Content-Type` as served ('application/octet-stream' when absent). */
  contentType: string;
  /** `Content-Disposition` as served, if any. */
  contentDisposition: string | undefined;
}

function authorize(options: ApiClientOptions, h: Headers, authenticated: boolean): void {
  if (!authenticated) return;
  const token = options.token?.();
  if (token) h.set('Authorization', `Bearer ${token}`);
}

async function fail(res: Response, text: string): Promise<never> {
  let body: unknown;
  let json = true;
  try {
    body = JSON.parse(text);
  } catch {
    json = false;
  }
  const retryAfter = res.headers.get(HEADERS.retryAfter);
  const retryAfterSeconds = retryAfter !== null && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) : undefined;
  const err = json ? asErrorBody(body) : undefined;
  if (!err) {
    throw new ApiError({
      status: res.status,
      code: 'unexpected_response',
      message: `Unexpected ${res.status} response`,
      retryable: false,
      requestId: res.headers.get(HEADERS.requestId) ?? undefined,
      retryAfterSeconds,
    });
  }
  throw new ApiError({
    status: res.status,
    code: ERROR_CODES.has(err.code) ? err.code : 'unexpected_response',
    message: err.message,
    retryable: err.retryable,
    requestId: err.request_id,
    retryAfterSeconds,
  });
}

async function callBinary(
  options: ApiClientOptions,
  method: string,
  path: string,
  headers: Record<string, string>,
  authenticated: boolean,
  signal: AbortSignal | undefined,
): Promise<BinaryResponse> {
  const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
  const h = new Headers(headers);
  h.set('Accept', 'application/octet-stream, application/json');
  authorize(options, h, authenticated);
  const init: RequestInit = { method, headers: h };
  if (signal) init.signal = signal;
  const res = await fetchFn(options.baseUrl.replace(/\/+$/, '') + path, init);
  if (!res.ok) return fail(res, await res.text());
  return {
    bytes: new Uint8Array(await res.arrayBuffer()),
    contentType: res.headers.get('Content-Type') ?? 'application/octet-stream',
    contentDisposition: res.headers.get('Content-Disposition') ?? undefined,
  };
}

/** A raw upload body (P12.19), as opposed to a JSON body. */
interface Upload {
  binary: Blob | ArrayBuffer | Uint8Array;
}

function isUpload(b: unknown): b is Upload {
  return typeof b === 'object' && b !== null && Object.keys(b).length === 1 && 'binary' in b
    && (b.binary instanceof Uint8Array || b.binary instanceof ArrayBuffer
      || (typeof Blob !== 'undefined' && b.binary instanceof Blob));
}

async function call<T>(
  options: ApiClientOptions,
  method: string,
  path: string,
  headers: Record<string, string>,
  authenticated: boolean,
  signal: AbortSignal | undefined,
  requestBody: unknown,
): Promise<T> {
  const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
  const h = new Headers(headers);
  h.set('Accept', 'application/json');
  if (authenticated) {
    const token = options.token?.();
    if (token) h.set('Authorization', `Bearer ${token}`);
  }
  const init: RequestInit = { method, headers: h };
  if (isUpload(requestBody)) {
    h.set('Content-Type', 'application/octet-stream');
    init.body = requestBody.binary as BodyInit;
  } else if (requestBody !== undefined) {
    h.set('Content-Type', 'application/json');
    init.body = JSON.stringify(requestBody);
  }
  if (signal) init.signal = signal;
  const res = await fetchFn(options.baseUrl.replace(/\/+$/, '') + path, init);
  const text = await res.text();
  let body: unknown;
  let json = true;
  try {
    body = JSON.parse(text);
  } catch {
    json = false;
  }
  if (res.ok) {
    if (json) return body as T;
    throw new ApiError({
      status: res.status,
      code: 'unexpected_response',
      message: 'Response body is not JSON',
      retryable: false,
      requestId: res.headers.get(HEADERS.requestId) ?? undefined,
      retryAfterSeconds: undefined,
    });
  }
  const retryAfter = res.headers.get(HEADERS.retryAfter);
  const retryAfterSeconds = retryAfter !== null && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) : undefined;
  const err = json ? asErrorBody(body) : undefined;
  if (!err) {
    throw new ApiError({
      status: res.status,
      code: 'unexpected_response',
      message: `Unexpected ${res.status} response`,
      retryable: false,
      requestId: res.headers.get(HEADERS.requestId) ?? undefined,
      retryAfterSeconds,
    });
  }
  throw new ApiError({
    status: res.status,
    code: ERROR_CODES.has(err.code) ? err.code : 'unexpected_response',
    message: err.message,
    retryable: err.retryable,
    requestId: err.request_id,
    retryAfterSeconds,
  });
}"""


# ── Rust ─────────────────────────────────────────────────────────────────────────────────────────────────

def rs_doc(text, fallback, indent=''):
    return [f'{indent}/// {one_line(text) or fallback}']


def rs_ident(name):
    return f'r#{name}' if name in RUST_KEYWORDS else name


def rs_type(s, owner, prop, inline):
    if '$ref' in s:
        return ref_name(s['$ref'], 'schemas')
    t = s['type']
    if 'enum' in s:
        name = owner + pascal(prop)
        inline.append((name, s))
        return name
    if t == 'array':
        return f'Vec<{rs_type(s["items"], owner, prop + "_item", inline)}>'
    return {'string': 'String', 'integer': 'i64', 'number': 'f64', 'boolean': 'bool'}[t]


def rs_enum(name, s):
    out = rs_doc(s.get('description'), f'`{name}` enumeration.')
    out += ['#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]', f'pub enum {name} {{']
    for v in s['enum']:
        out += [f'    /// `{v}`', f'    #[serde(rename = "{v}")]', f'    {pascal(v)},']
    out += ['}', '', f'impl {name} {{', '    /// The wire value.', '    pub const fn as_str(self) -> &\'static str {',
            '        match self {']
    out += [f'            {name}::{pascal(v)} => "{v}",' for v in s['enum']]
    out += ['        }', '    }']
    if 'x-status' in s:
        out += ['', '    /// HTTP status of this code (blueprint §13.2 status map).',
                '    pub const fn status(self) -> u16 {', '        match self {']
        out += [f'            {name}::{pascal(v)} => {s["x-status"][v]},' for v in s['enum']]
        out += ['        }', '    }']
    out += ['}', '']
    return out


def rs_result(op):
    if op['binary']:
        return 'Vec<u8>'
    return op['result'] or 'String'


def render_rust(spec):
    schemas = spec['components']['schemas']
    out = [
        '// SPDX-License-Identifier: AGPL-3.0-only',
        f'// {GENERATED_LINE}',
        '// Regenerate: npm run contracts:gen · check: npm run contracts:check',
        '//! Wire types and a transport-agnostic client generated from `contracts/openapi.yaml` (I-16).',
        '//!',
        '//! The client is sans-IO: `<operation>_request` describes the HTTP request, the caller sends it with its',
        '//! own transport, and `<operation>_decode` turns the response into the typed result or a [`ClientError`].',
        '',
        'use serde::de::DeserializeOwned;',
        'use serde::{Deserialize, Serialize};',
        '',
        '/// Version of the contract these types were generated from.',
        f'pub const API_VERSION: &str = "{spec["info"]["version"]}";',
        '',
        '/// Header names of the API conventions (blueprint §13.2).',
        'pub mod headers {',
    ]
    for n in header_names(spec):
        out += [f'    /// `{n}`', f'    pub const {header_const_rust(n)}: &str = "{n}";']
    out += ['}', '']
    inline = []
    for name, s in schemas.items():
        if s['type'] == 'object':
            out += rs_doc(s.get('description'), f'`{name}` object.')
            out += ['#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]', f'pub struct {name} {{']
            req = set(s.get('required', []))
            for pname, p in s['properties'].items():
                ty = rs_type(p, name, pname, inline)
                out += rs_doc(p.get('description'), f'`{pname}`', '    ')
                if pname in req:
                    out.append(f'    pub {rs_ident(pname)}: {ty},')
                else:
                    out.append('    #[serde(default, skip_serializing_if = "Option::is_none")]')
                    out.append(f'    pub {rs_ident(pname)}: Option<{ty}>,')
            out += ['}', '']
        elif 'enum' in s:
            out += rs_enum(name, s)
        else:
            out += rs_doc(s.get('description'), f'`{name}`.')
            out += [f'pub type {name} = {rs_type(s, name, "", inline)};', '']
    for name, s in inline:
        out += rs_enum(name, s)
    out += RUST_RUNTIME.splitlines()
    # The operation table: the server's route table must declare an authorization for exactly these (I-09).
    out += ['', '/// Every operation of the contract. The server route table must declare an authorization for each',
            '/// (cross-tenant harness, I-09); an operation without one fails the harness.',
            'pub const OPERATIONS: &[OperationSpec] = &[']
    for op in operations(spec):
        out += ['    OperationSpec {', f'        id: "{op["id"]}",', f'        method: "{op["method"]}",',
                f'        path: "{op["path"]}",', f'        scope: "{op["scope"]}",',
                f'        public: {"true" if op["public"] else "false"},', '    },']
    out.append('];')
    for op in operations(spec):
        fn = snake(op['id'])
        args = []
        for p in op['params']:
            arg = '_'.join(header_parts(p['name']))
            args.append((arg, p))

        def rty(p):
            base = 'i64' if p['schema']['type'] == 'integer' else '&str'
            return base if p.get('required') else f'Option<{base}>'
        sig = [f'{rs_ident(p["name"])}: {rty(p)}' for p in op['path_params'] + op['query']]
        sig += [f'{a}: &str' if p.get('required') else f'{a}: Option<&str>' for a, p in args]
        if op['body']:
            sig.append(f'body: &{op["body"]}')
        if op['upload']:
            sig.append('body: &[u8]')
        out += ['', f'/// {op["summary"]} `{op["method"]} {op["path"]}` · scope `{op["scope"]}`.']
        if len(sig) > 7:  # one argument per contract parameter (P6.11 authorize has eight)
            out.append('#[allow(clippy::too_many_arguments)]')
        out.append(f'pub fn {fn}_request({", ".join(sig)}) -> Request {{')
        req_items = [f'(headers::{header_const_rust(p["name"])}, {a}.to_string())' for a, p in args if p.get('required')]
        opt = [(a, p) for a, p in args if not p.get('required')]
        init = f'vec![{", ".join(req_items)}]' if req_items else 'Vec::new()'
        out.append(f'    let {"mut " if opt else ""}hdrs: Vec<(&\'static str, String)> = {init};')
        for a, p in opt:
            out += [f'    if let Some(v) = {a} {{',
                    f'        hdrs.push((headers::{header_const_rust(p["name"])}, v.to_string()));', '    }']
        kinds = {p['name']: p['schema']['type'] for p in op['path_params']}
        fmt = re.sub(r'\{([a-z0-9_]+)\}', '{}', op['path'])
        fargs = [f'encode_component({rs_ident(n)})' if kinds[n] == 'string'
                 else f'encode_component(&{rs_ident(n)}.to_string())'
                 for n in re.findall(r'\{([a-z0-9_]+)\}', op['path'])]
        if op['query']:
            req_q = [f'("{p["name"]}", {rs_ident(p["name"])}.to_string())' for p in op['query'] if p.get('required')]
            opt_q = [p for p in op['query'] if not p.get('required')]
            qinit = f'vec![{", ".join(req_q)}]' if req_q else 'Vec::new()'
            out.append(f'    let {"mut " if opt_q else ""}q: Vec<(&\'static str, String)> = {qinit};')
            for p in opt_q:
                out += [f'    if let Some(v) = {rs_ident(p["name"])} {{',
                        f'        q.push(("{p["name"]}", v.to_string()));', '    }']
            fmt += '{}'
            fargs.append('query_string(&q)')
        path_expr = f'format!("{fmt}", {", ".join(fargs)})' if fargs else f'"{op["path"]}".to_string()'
        body_expr = ('Some(serde_json::to_string(body).expect("generated request bodies serialize"))'
                     if op['body'] else 'None')
        out += ['    Request {', f'        method: "{op["method"]}",', f'        path: {path_expr},',
                '        headers: hdrs,', f'        body: {body_expr},',
                f'        bytes: {"Some(body.to_vec())" if op["upload"] else "None"},',
                f'        authenticated: {"false" if op["public"] else "true"},', '    }',
                '}', '', f'/// Decodes the response of [`{fn}_request`].',
                f'pub fn {fn}_decode(response: &Response<\'_>) -> Result<{rs_result(op)}, ClientError> {{',
                ('    decode_redirect(response)' if op['redirect']
                 else '    decode_binary(response)' if op['binary'] else '    decode(response)'), '}']
    out.append('')
    return rustfmt('\n'.join(out))


RUST_RUNTIME = r"""/// One operation of the contract: `operationId`, method, path template, scope (`x-scope`) and whether it
/// is public (`security: []`, no token).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OperationSpec {
    /// `operationId`.
    pub id: &'static str,
    /// HTTP method.
    pub method: &'static str,
    /// Path template.
    pub path: &'static str,
    /// Scope named by `x-scope`.
    pub scope: &'static str,
    /// `true` when the operation needs no token.
    pub public: bool,
}

/// An HTTP request to send with the caller's transport.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    /// HTTP method.
    pub method: &'static str,
    /// Path below the backend base URL.
    pub path: String,
    /// Headers to send (name, value).
    pub headers: Vec<(&'static str, String)>,
    /// JSON request body (send with `Content-Type: application/json`), if the operation has one.
    pub body: Option<String>,
    /// Raw upload body (send with `Content-Type: application/octet-stream`), if the operation takes one (P12.19).
    pub bytes: Option<Vec<u8>>,
    /// Whether the bearer product token must be attached.
    pub authenticated: bool,
}

/// Percent-encodes one path segment or query component (RFC 3986 unreserved characters stay).
pub fn encode_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn query_string(params: &[(&'static str, String)]) -> String {
    if params.is_empty() {
        return String::new();
    }
    let parts: Vec<String> = params
        .iter()
        .map(|(k, v)| format!("{}={}", encode_component(k), encode_component(v)))
        .collect();
    format!("?{}", parts.join("&"))
}

impl Request {
    /// Absolute URL below `base_url` (a trailing slash is ignored).
    pub fn url(&self, base_url: &str) -> String {
        format!("{}{}", base_url.trim_end_matches('/'), self.path)
    }
}

/// A received HTTP response, borrowed from the caller's transport.
#[derive(Debug, Clone, Copy)]
pub struct Response<'a> {
    /// HTTP status code.
    pub status: u16,
    /// Response headers (name, value); names compare case-insensitively.
    pub headers: &'a [(String, String)],
    /// Raw body bytes.
    pub body: &'a [u8],
}

impl Response<'_> {
    /// First header value with this name (case-insensitive).
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// A failed API call.
#[derive(Debug, Clone, PartialEq)]
pub enum ClientError {
    /// The typed JSON error of the contract.
    Api {
        /// HTTP status code.
        status: u16,
        /// The error body.
        error: ErrorBody,
        /// Seconds from `Retry-After` (429).
        retry_after: Option<u64>,
    },
    /// A typed JSON error whose `code` this client does not know yet. Codes are additive, so the envelope
    /// is kept and the caller treats it by its status (the TypeScript client's `unexpected_response` rule).
    UnknownCode {
        /// HTTP status code.
        status: u16,
        /// The unknown wire code, e.g. `quota_exceeded`.
        code: String,
        /// Human-readable message.
        message: String,
        /// Whether a retry can succeed.
        retryable: bool,
        /// Correlation ID of the failed request.
        request_id: String,
        /// Seconds from `Retry-After` (429).
        retry_after: Option<u64>,
    },
    /// A response that does not match the contract.
    Unexpected {
        /// HTTP status code.
        status: u16,
        /// Why it did not match.
        reason: String,
    },
}

impl std::fmt::Display for ClientError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ClientError::Api { status, error, .. } => {
                write!(f, "{status} {}: {}", error.code.as_str(), error.message)
            }
            ClientError::UnknownCode {
                status,
                code,
                message,
                ..
            } => write!(f, "{status} {code}: {message}"),
            ClientError::Unexpected { status, reason } => write!(f, "{status}: {reason}"),
        }
    }
}

impl std::error::Error for ClientError {}

fn decode<T: DeserializeOwned>(response: &Response<'_>) -> Result<T, ClientError> {
    let status = response.status;
    if (200..300).contains(&status) {
        return serde_json::from_slice(response.body).map_err(|e| ClientError::Unexpected {
            status,
            reason: format!("body does not match the contract: {e}"),
        });
    }
    let retry_after = response
        .header(headers::RETRY_AFTER)
        .and_then(|v| v.trim().parse().ok());
    // The typed JSON error is an object whose `error` is an object: serde would otherwise read a JSON array
    // positionally into the struct fields (`{"error":["code","msg",true,"req"]}`), which is not the contract.
    // Only the `error` object is decoded; other top-level fields are skipped unparsed, so an extra field the
    // number model cannot hold (`"diagnostic":1e400`) does not hide a valid envelope or its `Retry-After`.
    // A derived struct also accepts a JSON array positionally, so the body must open as an object.
    // The typed structs are then read from the bytes, never through `serde_json::Value`: a `Value` keeps the
    // last of two equal keys, while a derived struct rejects a repeated field (`{"error":[],"error":{...}}`).
    let body = response.body;
    let is_envelope = body.trim_ascii_start().starts_with(b"{")
        && serde_json::from_slice::<ErrorEnvelope>(body).is_ok_and(|e| e.error.is_object());
    if !is_envelope {
        return Err(ClientError::Unexpected {
            status,
            reason: "error response is not the typed JSON error".to_string(),
        });
    }
    if let Ok(typed) = serde_json::from_slice::<Error>(body) {
        return Err(ClientError::Api {
            status,
            error: typed.error,
            retry_after,
        });
    }
    match serde_json::from_slice::<OpenError>(body) {
        Ok(OpenError { error: e }) if !e.code.is_empty() => Err(ClientError::UnknownCode {
            status,
            code: e.code,
            message: e.message,
            retryable: e.retryable,
            request_id: e.request_id,
            retry_after,
        }),
        _ => Err(ClientError::Unexpected {
            status,
            reason: "error response is not the typed JSON error".to_string(),
        }),
    }
}

/// The `Location` of a `302` answer (a browser-navigation operation); any other answer is an error.
#[allow(dead_code)]
fn decode_redirect(response: &Response<'_>) -> Result<String, ClientError> {
    let status = response.status;
    if status == 302 {
        return response
            .header("Location")
            .map(str::to_owned)
            .ok_or(ClientError::Unexpected {
                status,
                reason: "redirect without Location".to_string(),
            });
    }
    if (200..400).contains(&status) {
        return Err(ClientError::Unexpected {
            status,
            reason: "expected a 302 redirect".to_string(),
        });
    }
    decode::<serde::de::IgnoredAny>(response).map(|_| String::new())
}

/// The body bytes of a `2xx` binary download; any other answer is decoded as the typed error.
#[allow(dead_code)]
fn decode_binary(response: &Response<'_>) -> Result<Vec<u8>, ClientError> {
    if (200..300).contains(&response.status) {
        return Ok(response.body.to_vec());
    }
    decode::<serde::de::IgnoredAny>(response).map(|_| Vec::new())
}

/// The top-level error object: only `error` is read, every other field is skipped without being parsed.
#[derive(Deserialize)]
struct ErrorEnvelope {
    error: serde_json::Value,
}

/// The typed JSON error with an open `code`, read when the closed [`ErrorCode`] does not know the code.
#[derive(Deserialize)]
struct OpenError {
    error: OpenErrorBody,
}

#[derive(Deserialize)]
struct OpenErrorBody {
    code: String,
    message: String,
    retryable: bool,
    request_id: String,
}"""


def rustfmt(text):
    try:
        r = subprocess.run(['rustfmt', '--edition', '2024', '--emit', 'stdout'], input=text, capture_output=True,
                           text=True, cwd=ROOT, check=False)
    except FileNotFoundError:
        sys.exit('openapi_gen: rustfmt not found (pinned toolchain: eval "$(python3 infra/scripts/toolchain.py env)")')
    if r.returncode != 0:
        raise RuntimeError(f'rustfmt failed on the generated Rust client:\n{r.stderr}')
    return r.stdout


# ── entry points ─────────────────────────────────────────────────────────────────────────────────────────

def generate(spec):
    problems = lint(spec)
    if problems:
        raise ValueError('contract lint failed:\n  ' + '\n  '.join(problems))
    return {OUTPUTS['ts']: render_ts(spec), OUTPUTS['rust']: render_rust(spec)}


def drift(spec, root=ROOT):
    stale = []
    for rel, text in generate(spec).items():
        try:
            with open(os.path.join(root, rel), encoding='utf-8') as f:
                current = f.read()
        except OSError:
            current = None
        if current != text:
            stale.append(rel)
    return stale


def main(argv):
    mode = argv[1] if len(argv) > 1 else ''
    if mode not in ('gen', 'check'):
        print('usage: openapi_gen.py gen|check', file=sys.stderr)
        return 2
    spec = load(os.path.join(ROOT, CONTRACT))
    problems = lint(spec)
    if problems:
        for p in problems:
            print(f'FAIL {CONTRACT}: {p}')
        return 1
    if mode == 'gen':
        for rel, text in generate(spec).items():
            path = os.path.join(ROOT, rel)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, 'w', encoding='utf-8') as f:
                f.write(text)
            print(f'wrote {rel}')
        return 0
    stale = drift(spec)
    for rel in stale:
        print(f'FAIL {rel} differs from a fresh generation of {CONTRACT} (hand edit? run npm run contracts:gen)')
    if not stale:
        print(f'PASS {CONTRACT} lint and generated clients up to date')
    return 1 if stale else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
