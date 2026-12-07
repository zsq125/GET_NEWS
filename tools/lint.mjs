#!/usr/bin/env node
/**
 * Static checker for Tiny AI RSS (no dependencies).
 * Runs structural, syntax, hygiene, contract and safety checks in one pass.
 * Usage: node tools/lint.mjs [--quiet]
 * Exit code 1 when any check fails.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quiet = process.argv.includes('--quiet');

const results = [];
/**
 * Record a check result.
 * @param {string} group
 * @param {string} name
 * @param {boolean} ok
 * @param {string} [detail]
 */
function check(group, name, ok, detail = '') {
  results.push({ group, name, ok, detail });
}

/** Read a file as UTF-8, or '' when missing. */
function read(relative) {
  const absolute = path.join(ROOT, relative);
  return fs.existsSync(absolute) ? fs.readFileSync(absolute, 'utf8') : '';
}

/** List files under a directory (recursive, skipping data/ and node_modules/). */
function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'data' || entry.name.startsWith('.')) continue;
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(absolute, out);
    else out.push(absolute);
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 1. Structure
 * ------------------------------------------------------------------ */
const REQUIRED = [
  'package.json',
  'server.js',
  'start.ps1',
  'src/config.js',
  'src/rss.js',
  'src/net.js',
  'src/rank.js',
  'src/store.js',
  'src/collector.js',
  'src/api.js',
  'public/index.html',
  'public/style.css',
  'public/app.js',
  'README.md',
];
for (const file of REQUIRED) {
  const exists = fs.existsSync(path.join(ROOT, file));
  const size = exists ? fs.statSync(path.join(ROOT, file)).size : 0;
  check('structure', `exists: ${file}`, exists && size > 0, exists ? `${size} bytes` : 'missing');
}

let pkg = null;
try {
  pkg = JSON.parse(read('package.json'));
  check('structure', 'package.json parses', true);
  check(
    'structure',
    'zero runtime dependencies',
    Object.keys(pkg.dependencies ?? {}).length === 0,
    JSON.stringify(pkg.dependencies ?? {}),
  );
  check('structure', 'package type is module', pkg.type === 'module', String(pkg.type));
  check('structure', 'start script defined', Boolean(pkg.scripts?.start), String(pkg.scripts?.start));
} catch (error) {
  check('structure', 'package.json parses', false, error.message);
}

/* ------------------------------------------------------------------ *
 * 2. Syntax (`node --check` per file)
 * ------------------------------------------------------------------ */
const codeFiles = walk(ROOT).filter((file) => /\.(js|mjs)$/.test(file));
for (const file of codeFiles) {
  const relative = path.relative(ROOT, file);
  let ok = true;
  let detail = '';
  try {
    const run = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', timeout: 20000 });
    ok = run.status === 0;
    detail = ok ? '' : (run.stderr ?? '').trim().split('\n').slice(0, 3).join(' | ');
  } catch (error) {
    // Fallback: structural balance check when spawning is unavailable.
    const source = fs.readFileSync(file, 'utf8');
    const balance = (a, b) => (source.split(a).length - 1) === (source.split(b).length - 1);
    ok = balance('{', '}') && balance('(', ')') && balance('[', ']');
    detail = ok ? 'spawn unavailable, used balance check' : `unbalanced delimiters (${error.message})`;
  }
  check('syntax', `node --check: ${relative}`, ok, detail);
}

/* ------------------------------------------------------------------ *
 * 3. Text hygiene
 * ------------------------------------------------------------------ */
for (const file of [...codeFiles, path.join(ROOT, 'public/index.html'), path.join(ROOT, 'public/style.css'), path.join(ROOT, 'README.md')]) {
  if (!fs.existsSync(file)) continue;
  const relative = path.relative(ROOT, file);
  const source = fs.readFileSync(file, 'utf8');
  check('hygiene', `no CRLF: ${relative}`, !source.includes('\r'), source.includes('\r') ? 'contains \\r' : '');
  check('hygiene', `no tab indent: ${relative}`, !/^\t/m.test(source), 'tab found');
  check('hygiene', `no BOM: ${relative}`, !source.startsWith('\uFEFF'), 'BOM found');
  if (relative !== 'README.md') {
    const trailing = source.split('\n').filter((line) => /[ \t]+$/.test(line)).length;
    check('hygiene', `no trailing spaces: ${relative}`, trailing === 0, `${trailing} line(s)`);
  }
}

/* ------------------------------------------------------------------ *
 * 4. Contract checks (frontend <-> backend, DOM ids)
 * ------------------------------------------------------------------ */
const apiSource = read('src/api.js');
const appSource = read('public/app.js');
const serverSource = read('server.js');
const htmlSource = read('public/index.html');
const cssSource = read('public/style.css');

const backendRoutes = new Set([...apiSource.matchAll(/['"](\/api[^'"]*)['"]/g)].map((m) => m[1]));
const frontendCalls = new Set([...appSource.matchAll(/\/api\/[a-z]+/g)].map((m) => m[0]));
const missingRoutes = [...frontendCalls].filter((route) => !backendRoutes.has(route) && !backendRoutes.has(`${route}`));
check(
  'contract',
  'frontend calls map to backend routes',
  missingRoutes.length === 0,
  missingRoutes.length ? `unknown: ${missingRoutes.join(', ')}` : `${frontendCalls.size} routes checked`,
);

// Ids that app.js creates at runtime rather than shipping in index.html.
const DYNAMIC_IDS = new Set(['jumpInput']);
const htmlIds = new Set([...htmlSource.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
const selectorIds = new Set([...appSource.matchAll(/['"]#([A-Za-z][\w-]*)/g)].map((m) => m[1]));
const missingIds = [...selectorIds].filter((id) => !htmlIds.has(id) && !DYNAMIC_IDS.has(id));
check('contract', 'app.js selectors exist in index.html', missingIds.length === 0, missingIds.length ? `missing: ${missingIds.join(', ')}` : `${selectorIds.size} ids checked`);

const duplicatedIds = [...htmlSource.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
const dupes = duplicatedIds.filter((id, index) => duplicatedIds.indexOf(id) !== index);
check('contract', 'no duplicate DOM ids', dupes.length === 0, dupes.join(', '));

const cssClasses = new Set([...cssSource.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1]));
const usedClasses = new Set([
  ...[...htmlSource.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/)),
  ...[...appSource.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1].replace(/\$\{[^}]*\}/g, '').split(/\s+/)),
]);
const undefinedClasses = [...usedClasses].filter(
  (cls) => cls && !cls.endsWith('-') && !cls.startsWith('-') && !cssClasses.has(cls),
);
check('contract', 'used classes are styled', undefinedClasses.length === 0, undefinedClasses.join(', '));

const importTargets = [...new Set([...codeFiles].flatMap((file) => {
  const source = fs.readFileSync(file, 'utf8');
  return [...source.matchAll(/from\s+'(\.[^']+)'/g)].map((m) => ({
    file: path.relative(ROOT, file),
    target: m[1],
  }));
}))];
const badImports = importTargets.filter(({ file, target }) => {
  const resolved = path.resolve(path.dirname(path.join(ROOT, file)), target);
  return !fs.existsSync(resolved);
});
check('contract', 'relative imports resolve', badImports.length === 0, badImports.map((i) => `${i.file} -> ${i.target}`).join(', '));

/* ------------------------------------------------------------------ *
 * 5. Safety / portability
 * ------------------------------------------------------------------ */
const serverFiles = codeFiles.filter(
  (file) => !file.includes(`${path.sep}public${path.sep}`) && !file.includes(`${path.sep}tools${path.sep}`),
);
for (const file of serverFiles) {
  const relative = path.relative(ROOT, file);
  const source = fs.readFileSync(file, 'utf8');
  check('safety', `no browser globals: ${relative}`, !/\b(window|localStorage|sessionStorage)\b/.test(source), 'browser global found');
}
for (const file of codeFiles.filter((f) => f.includes(`${path.sep}public${path.sep}`))) {
  const relative = path.relative(ROOT, file);
  const source = fs.readFileSync(file, 'utf8');
  check('safety', `no node builtins in browser code: ${relative}`, !/from\s+'node:/.test(source), 'node builtin import found');
}
for (const file of codeFiles) {
  const relative = path.relative(ROOT, file);
  const source = fs.readFileSync(file, 'utf8');
  check('safety', `no eval/new Function: ${relative}`, !/\beval\s*\(|new Function\s*\(/.test(source), 'dynamic eval found');
}
check('safety', 'path traversal guard in server', /startsWith\(PUBLIC_DIR\)/.test(serverSource), 'guard missing');

const psBuffer = fs.existsSync(path.join(ROOT, 'start.ps1')) ? fs.readFileSync(path.join(ROOT, 'start.ps1')) : Buffer.alloc(0);
const psText = psBuffer.toString('utf8');
check(
  'safety',
  'start.ps1 is UTF-8 with BOM (Windows PowerShell 5.1 needs it)',
  psBuffer[0] === 0xef && psBuffer[1] === 0xbb && psBuffer[2] === 0xbf,
  'BOM missing: PowerShell 5.1 would mis-parse the Chinese text',
);
check(
  'safety',
  'start.ps1 refuses the reserved ports',
  /3080/.test(psText) && /7863/.test(psText),
  'reserved port guard missing',
);
check('safety', 'start.ps1 checks port availability', /Get-NetTCPConnection/.test(psText), 'no preflight port check');
check(
  'domain',
  'launcher default port matches server default',
  (/\[int\]\$Port = (\d+)/.exec(psText)?.[1] ?? '') === (/process\.env\.PORT \?\? '(\d+)'/.exec(serverSource)?.[1] ?? 'x'),
  `ps=${/\[int\]\$Port = (\d+)/.exec(psText)?.[1]} server=${/process\.env\.PORT \?\? '(\d+)'/.exec(serverSource)?.[1]}`,
);
check(
  'safety',
  'no hardcoded credentials',
  !/(api[_-]?key|secret|password|token)\s*[:=]\s*['"][^'"]{8,}['"]/i.test([serverSource, apiSource, appSource].join('\n')),
  'possible secret literal',
);
check(
  'safety',
  'no absolute local paths in source',
  !/[A-Za-z]:\\\\|\/Users\/|\/home\/[a-z]+/.test([serverSource, apiSource, appSource, read('src/store.js')].join('\n')),
  'absolute path literal',
);

/* ------------------------------------------------------------------ *
 * 6. Domain consistency
 * ------------------------------------------------------------------ */
const configSource = read('src/config.js');
const sourceIds = [...configSource.matchAll(/\{\s*id:\s*'([^']+)'/g)].map((m) => m[1]);
check('domain', 'source ids unique', sourceIds.length === new Set(sourceIds).size, `${sourceIds.length} sources`);
check('domain', 'source catalogue non-trivial', sourceIds.length >= 25, `${sourceIds.length} sources`);
check(
  'domain',
  'every source has url + category',
  [...configSource.matchAll(/\{\s*id:[^\n]*\}/g)].every((m) => /url:\s*'https?:\/\//.test(m[0]) && /category:\s*'/.test(m[0])),
  'missing url/category',
);
check('domain', 'heat weights sum to 100', (() => {
  const numbers = [...configSource.matchAll(/recency:\s*(\d+)|authority:\s*(\d+)|keyword:\s*(\d+)|engagement:\s*(\d+)/g)]
    .map((m) => Number(m[1] ?? m[2] ?? m[3] ?? m[4]))
    .filter(Number.isFinite);
  return numbers.slice(0, 4).reduce((a, b) => a + b, 0) === 100;
})(), 'weights must total 100');
check(
  'domain',
  'package.json version matches config',
  pkg?.version === (/export const VERSION = '([^']+)'/.exec(configSource)?.[1] ?? ''),
  `pkg=${pkg?.version}`,
);

/* ------------------------------------------------------------------ *
 * Report
 * ------------------------------------------------------------------ */
const failed = results.filter((r) => !r.ok);
const groups = [...new Set(results.map((r) => r.group))];
if (!quiet) {
  for (const group of groups) {
    const items = results.filter((r) => r.group === group);
    const bad = items.filter((r) => !r.ok);
    console.log(`\n[${group}] ${items.length - bad.length}/${items.length} passed`);
    for (const item of items.filter((r) => !r.ok)) {
      console.log(`  FAIL ${item.name}${item.detail ? ` -> ${item.detail}` : ''}`);
    }
  }
}
console.log(
  `\n${failed.length === 0 ? 'LINT PASS' : 'LINT FAIL'} — ${results.length - failed.length}/${results.length} checks passed`,
);
if (failed.length) {
  for (const item of failed) console.log(` - [${item.group}] ${item.name}${item.detail ? `: ${item.detail}` : ''}`);
  process.exit(1);
}
