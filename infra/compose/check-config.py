#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Checks the production compose settings against their schema before start (P16.10, blueprint §15.2 "config schema").

    python3 infra/compose/check-config.py [--env-file infra/compose/.env] [--schema FILE]

The settings are the `TOWHOM_*` values of the env file, overridden by the process environment (Docker Compose's
precedence); an empty value counts as unset. They are checked against `config.schema.json` (JSON Schema 2020-12,
the subset this script implements: `type: string`, `pattern`, `enum`, `maxLength`, `propertyNames.pattern`,
`additionalProperties: false`, `dependentRequired`, plus `x-towhom-secret-files` and `x-towhom-format: cidr-list`,
a list of CIDRs separated by commas or whitespace, each parsed exactly as the api/worker parse it (egress `IpCidr`):
`addr/prefix` with 1-3 digits or a bare address, prefix at most 32/128, host bits zero, an IPv4-mapped network at
least /96 — so a list the backend would refuse at start is refused here first — and `x-towhom-format: cors-origins`,
`none` or comma-separated exact origins parsed as the api parses them (server-api `parse_cors_origins`): unknown `TOWHOM_*` names are refused
(typos), other names ignored. Then every secret file the schema lists must exist in `TOWHOM_SECRETS_DIR` (relative
paths are relative to the compose directory, like Compose resolves them) and be non-empty: there are no default
passwords, so a missing secret is an error, never a fallback.

Exit 0 = valid, 2 = invalid (one line per problem), 1 = the schema or env file cannot be read. Messages name the
variable or file, never a value.
"""

import ipaddress
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SCHEMA = os.path.join(HERE, 'config.schema.json')
SUPPORTED_ROOT = {'$schema', '$id', 'title', 'description', 'type', 'propertyNames', 'additionalProperties',
                  'properties', 'dependentRequired', 'x-towhom-secret-files'}
SUPPORTED_PROPERTY = {'type', 'description', 'default', 'pattern', 'enum', 'maxLength', 'x-towhom-format'}
FORMATS = {'cidr-list', 'cors-origins'}
DESKTOP_SHELL_ORIGIN = 'app://towhom'
IOS_SHELL_ORIGIN = 'capacitor://localhost'  # the official iOS app's WebView origin (P16.30)
LINE = re.compile(r'^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$')


def load_schema(path):
    with open(path, encoding='utf-8') as f:
        schema = json.load(f)
    unknown = set(schema) - SUPPORTED_ROOT
    if unknown or schema.get('type') != 'object' or schema.get('additionalProperties') is not False:
        raise ValueError(f'unsupported schema keywords or shape: {sorted(unknown)}')
    for name, prop in schema['properties'].items():
        extra = set(prop) - SUPPORTED_PROPERTY
        if extra or prop.get('type') != 'string':
            raise ValueError(f'{name}: unsupported property keywords {sorted(extra)}')
        if 'x-towhom-format' in prop and prop['x-towhom-format'] not in FORMATS:
            raise ValueError(f'{name}: unsupported x-towhom-format')
    return schema


def valid_cidr(entry):
    """Mirrors `egress::IpCidr::from_str` (backend/crates/egress/src/addr.rs)."""
    addr, slash, prefix = entry.partition('/')
    if slash and (not prefix or len(prefix) > 3 or not all(c in '0123456789' for c in prefix)):
        return False
    if not addr or not all(c in '0123456789abcdefABCDEF:.' for c in addr):
        return False  # no zone ids or other forms the backend's address parser refuses
    try:
        ip = ipaddress.ip_address(addr)
    except ValueError:
        return False
    bits = 32 if ip.version == 4 else 128
    length = int(prefix) if slash else bits
    if length > bits:
        return False
    if ip.version == 6 and ip.ipv4_mapped is not None and length < 96:
        return False
    host_mask = (1 << (bits - length)) - 1
    return int(ip) & host_mask == 0


def valid_cidr_list(value):
    return all(valid_cidr(e) for e in re.split(r'[,\s]+', value) if e)


ASCII_LOWER = str.maketrans('ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')


def ascii_lower(text):
    """Rust's `to_ascii_lowercase`: only A-Z change. `str.lower` would also fold e.g. a Kelvin sign (U+212A) to
    `k`, accepting an origin the api refuses at start."""
    return text.translate(ASCII_LOWER)


def valid_origin(raw):
    """Mirrors `parse_origin` of server-api (backend/crates/server-api/src/cors.rs)."""
    lower = ascii_lower(raw)
    if lower in (DESKTOP_SHELL_ORIGIN, IOS_SHELL_ORIGIN):
        return True
    scheme, sep, rest = lower.partition('://')
    if not sep or scheme not in ('https', 'http'):
        return False
    if not rest or any(c in rest for c in '/?#@*'):
        return False
    if rest.startswith('['):
        inside, bracket, tail = rest[1:].partition(']')
        if not bracket:
            return False
        host = f'[{inside}]'
        if tail and not tail.startswith(':'):
            return False
        port = tail[1:] if tail else None
    else:
        host, colon, port = rest.partition(':')
        port = port if colon else None
    if host != '[::1]':
        if not host or len(host) > 253:
            return False
        for label in host.split('.'):
            if (not label or len(label) > 63 or label[0] == '-' or label[-1] == '-'
                    or not all(c in 'abcdefghijklmnopqrstuvwxyz0123456789-' for c in label)):
                return False
    if port is not None:
        if not port or not all(c in '0123456789' for c in port) or not 1 <= int(port) <= 65535:
            return False
    return scheme == 'https' or host in ('localhost', '127.0.0.1', '[::1]')


def valid_cors_origins(value):
    """Mirrors `parse_cors_origins`: `none`, or comma-separated origins with at least one entry."""
    if ascii_lower(value.strip()) == 'none':
        return True
    entries = [e.strip() for e in value.split(',') if e.strip()]
    return bool(entries) and all(valid_origin(e) for e in entries)


def read_env_file(path):
    """`KEY=VALUE` lines (optional `export`, `#` comments, matching single or double quotes)."""
    values, problems = {}, []
    with open(path, encoding='utf-8') as f:
        for n, raw in enumerate(f, 1):
            line = raw.strip()
            if not line or line.startswith('#'):
                continue
            m = LINE.match(line)
            if not m:
                problems.append(f'{os.path.basename(path)} line {n}: expected NAME=VALUE')
                continue
            key, value = m.group(1), m.group(2).strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in '"\'':
                value = value[1:-1]
            elif ' #' in value:
                value = value.split(' #', 1)[0].rstrip()
            values[key] = value
    return values, problems


def effective(file_values, environ):
    merged = {k: v for k, v in file_values.items() if k.startswith('TOWHOM_')}
    merged.update({k: v for k, v in environ.items() if k.startswith('TOWHOM_')})
    return {k: v for k, v in merged.items() if v.strip() != ''}


def check(settings, schema, compose_dir=HERE):
    """Problems of `settings` (name → non-empty value) against `schema`; empty list = valid."""
    problems = []
    props = schema['properties']
    name_pattern = re.compile(schema.get('propertyNames', {}).get('pattern', ''))
    for name in sorted(settings):
        if not name_pattern.search(name):
            continue
        if name not in props:
            problems.append(f'{name}: unknown setting (see config.schema.json)')
            continue
        value, prop = settings[name], props[name]
        if 'enum' in prop and value not in prop['enum']:
            problems.append(f'{name}: must be one of {", ".join(repr(e) for e in prop["enum"] if e)}')
        if 'pattern' in prop and not re.search(prop['pattern'], value):
            problems.append(f'{name}: has the wrong format ({prop["description"]})')
        if prop.get('x-towhom-format') == 'cidr-list' and not valid_cidr_list(value):
            problems.append(f'{name}: an entry is not a CIDR the backend accepts ({prop["description"]})')
        if prop.get('x-towhom-format') == 'cors-origins' and not valid_cors_origins(value):
            problems.append(f'{name}: an entry is not an origin the api accepts ({prop["description"]})')
        if 'maxLength' in prop and len(value) > prop['maxLength']:
            problems.append(f'{name}: longer than {prop["maxLength"]} characters')
    for name, required in schema.get('dependentRequired', {}).items():
        if name in settings:
            for other in required:
                if other not in settings:
                    problems.append(f'{other}: required when {name} is set')
    secrets_dir = settings.get('TOWHOM_SECRETS_DIR', props['TOWHOM_SECRETS_DIR'].get('default', './secrets'))
    if not os.path.isabs(secrets_dir):
        secrets_dir = os.path.join(compose_dir, secrets_dir)
    for f in schema.get('x-towhom-secret-files', []):
        path = os.path.join(secrets_dir, f)
        if not os.path.isfile(path):
            problems.append(f'secret file {f}: missing in TOWHOM_SECRETS_DIR (run infra/compose/init-secrets.sh)')
        elif os.path.getsize(path) == 0 or not open(path, 'rb').read().strip():
            problems.append(f'secret file {f}: empty')
    return problems


def main(argv):
    env_file, schema_path = None, SCHEMA
    args = list(argv)
    while args:
        flag = args.pop(0)
        if flag in ('--env-file', '--schema') and args:
            if flag == '--env-file':
                env_file = args.pop(0)
            else:
                schema_path = args.pop(0)
        else:
            print('usage: check-config.py [--env-file FILE] [--schema FILE]', file=sys.stderr)
            return 2
    try:
        schema = load_schema(schema_path)
    except (OSError, ValueError) as e:
        print(f'check-config: cannot use the schema: {e}', file=sys.stderr)
        return 1
    file_values, problems = {}, []
    if env_file is not None:
        try:
            file_values, problems = read_env_file(env_file)
        except OSError:
            print('check-config: cannot read the env file', file=sys.stderr)
            return 1
    settings = effective(file_values, os.environ)
    problems += check(settings, schema)
    if problems:
        for p in problems:
            print(f'check-config: {p}', file=sys.stderr)
        print(f'check-config: FAIL ({len(problems)} problem(s))', file=sys.stderr)
        return 2
    print(f'check-config: OK ({len(settings)} setting(s), {len(schema.get("x-towhom-secret-files", []))} secret files)')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
