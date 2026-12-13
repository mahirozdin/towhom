#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Local packaging/signing for the five packaged targets — never in CI (I-18).
//   node scripts/sign.mjs <macos|windows|linux|ios|android|all> [--mode unsigned|signed] [--dry-run] [--json]
//                         [--app DIR] [--out DIR]
// Default mode is unsigned. Signed mode reads credentials from TOWHOM_* variables (see lib/plan.mjs SIGNED_ENV);
// their values are never printed. Exit: 0 ok · 1 a step failed · 2 usage · 3 CI refused · 4 credentials ·
// 5 wrong host · 6 store-review preflight blockers (signed run).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TARGETS, MODES, buildPlan, renderStep, resolveStep, hostOk, ciMarker, PlanError } from '../lib/plan.mjs';
import { preflightApp } from '../lib/preflight.mjs';
import { collectArtifacts, writeSums } from '../lib/checksums.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const USAGE = 'usage: sign.mjs <macos|windows|linux|ios|android|all> [--mode unsigned|signed] [--dry-run] [--json] [--app DIR] [--out DIR]';

function die(code, msg) { process.stderr.write(`sign: ${msg}\n`); process.exit(code); }

function parse(argv) {
  const o = { target: null, mode: 'unsigned', dryRun: false, json: false, app: path.join(REPO, 'spikes', 'G-01'), out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) die(2, `${a} needs a value\n${USAGE}`); return argv[++i]; };
    if (a === '--mode') o.mode = val();
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--json') o.json = true;
    else if (a === '--app') o.app = path.resolve(val());
    else if (a === '--out') o.out = path.resolve(val());
    else if (a.startsWith('-')) die(2, `unknown option ${a}\n${USAGE}`);
    else if (o.target) die(2, `one target only\n${USAGE}`);
    else o.target = a;
  }
  if (!o.target) die(2, USAGE);
  if (o.target !== 'all' && !TARGETS.includes(o.target)) die(2, `unknown target "${o.target}"\n${USAGE}`);
  if (!MODES.includes(o.mode)) die(2, `unknown mode "${o.mode}"\n${USAGE}`);
  if (o.out && o.target === 'all') die(2, '--out needs a single target');
  return o;
}

function exportOptions(file, team) {
  fs.writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>app-store-connect</string>
  <key>signingStyle</key><string>automatic</string>
  <key>teamID</key><string>${team.replace(/[^A-Za-z0-9]/g, '')}</string>
  <key>uploadSymbols</key><true/>
</dict>
</plist>
`);
}

async function execute(plan, env) {
  fs.mkdirSync(plan.outDir, { recursive: true });
  for (const s of plan.steps) {
    process.stdout.write(`$ ${renderStep(s)}\n`);
    const { argv, env: add } = resolveStep(s, env);
    const abs = (p) => path.resolve(plan.appDir, p);
    if (argv[0] === '@copy') { fs.copyFileSync(abs(argv[1]), abs(argv[2])); continue; }
    if (argv[0] === '@export-options') { exportOptions(abs(argv[1]), argv[2]); continue; }
    if (argv[0] === '@checksums') {
      const files = collectArtifacts(argv[1], argv.slice(2));
      if (!files.length) die(1, `${plan.target}: no artifact matched ${argv.slice(2).join(' ')} in ${argv[1]}`);
      await writeSums(files, path.join(argv[1], 'SHA256SUMS'));
      continue;
    }
    const r = spawnSync(argv[0], argv.slice(1), { cwd: plan.appDir, stdio: 'inherit', env: { ...env, ...add } });
    if (r.status !== 0) die(1, `${plan.target}: step ${s.id} failed (${r.error ? r.error.message : `exit ${r.status}`})`);
  }
}

const o = parse(process.argv.slice(2));
const env = process.env;
const ci = ciMarker(env);
if (ci) die(3, `refused: ${ci} is set — packaging and signing run locally, never in CI (I-18, ADR-0018)`);

const targets = o.target === 'all' ? TARGETS : [o.target];
let plans;
try {
  plans = targets.map((t) => buildPlan(t, { mode: o.mode, env, repoRoot: REPO, appDir: o.app, outDir: o.out }));
} catch (e) {
  if (!(e instanceof PlanError)) throw e;
  die(e.code === 'CI' ? 3 : 4, `${e.message}${e.details.length ? ` [${e.details.join(', ')}]` : ''}`);
}
const MOBILE = ['ios', 'android'];
const preflight = preflightApp(o.app, {
  capacitor: targets.some((t) => MOBILE.includes(t)),
  electron: targets.some((t) => !MOBILE.includes(t)),
});

if (o.dryRun) {
  if (o.json) {
    const out = plans.map((p) => ({ ...p, hostOk: hostOk(p, process.platform), commands: p.steps.map(renderStep) }));
    process.stdout.write(`${JSON.stringify({ host: process.platform, plans: out, preflight }, null, 2)}\n`);
  } else {
    for (const p of plans) {
      const here = hostOk(p, process.platform) ? 'this host' : `not this host (${process.platform})`;
      process.stdout.write(`== ${p.target} (${p.mode}) — runs on ${p.hosts.join('/')}: ${here}\n`);
      if (p.requiredEnv.length) process.stdout.write(`   credentials: ${p.requiredEnv.join(', ')}\n`);
      for (const s of p.steps) process.stdout.write(`   ${s.signing ? '[sign] ' : ''}${renderStep(s)}\n`);
    }
    process.stdout.write(`== store-review preflight of ${path.relative(REPO, o.app) || '.'}: ${preflight.blockers} blocker(s)\n`);
    for (const x of [...preflight.capacitor, ...preflight.electron]) process.stdout.write(`   ${x.severity} ${x.id}: ${x.message}\n`);
    process.stdout.write('dry run: nothing executed\n');
  }
  process.exit(0);
}

for (const p of plans) if (!hostOk(p, process.platform)) die(5, `${p.target} needs host ${p.hosts.join(' or ')}, this is ${process.platform}`);
if (o.mode === 'signed' && preflight.blockers) {
  die(6, `store-review preflight: ${preflight.blockers} blocker(s) — fix them before a signed build (run --dry-run to list)`);
}
for (const p of plans) await execute(p, env);
process.stdout.write('done\n');
