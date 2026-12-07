#!/usr/bin/env node
/**
 * Live probe of every configured feed: reachability, parser output, latency.
 * Usage: node tools/probe-sources.mjs [--timeout 12000] [--only id1,id2]
 */

import { SOURCES } from '../src/config.js';
import { resolveSource } from '../src/collector.js';
import { pool } from '../src/net.js';

const args = process.argv.slice(2);
const getArg = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const timeoutMs = Number(getArg('timeout', '12000'));
const only = getArg('only', '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const targets = SOURCES.filter((source) => (only.length ? only.includes(source.id) : true));

/**
 * Probe one source through the same candidate chain the collector uses.
 * @param {object} source
 * @returns {Promise<object>}
 */
async function probe(source) {
  const resolved = await resolveSource(source, { timeoutMs, maxSummaryChars: 200 });
  if (!resolved.ok) {
    return {
      id: source.id,
      name: source.name,
      ok: false,
      status: resolved.status,
      error: resolved.error,
      attempts: resolved.attempts.length,
      ms: resolved.ms,
    };
  }
  return {
    id: source.id,
    name: source.name,
    ok: true,
    status: resolved.response.status,
    kind: resolved.parsed.kind,
    items: resolved.parsed.items.length,
    via: resolved.via,
    ms: resolved.ms,
    bytes: resolved.response.text.length,
    sample: resolved.parsed.items[0]?.title?.slice(0, 78) ?? '',
    error: '',
  };
}

const started = Date.now();
const rows = await pool(
  targets.map((source) => () => probe(source)),
  8,
);

console.log(`\nprobe: ${targets.length} sources, timeout ${timeoutMs}ms, total ${Date.now() - started}ms\n`);
const pad = (value, width) => String(value).padEnd(width).slice(0, width);
console.log(`${pad('ID', 20)}${pad('OK', 4)}${pad('MS', 6)}${pad('ITEMS', 7)}${pad('KIND', 8)}${pad('VIA', 8)}NAME`);
for (const row of rows) {
  console.log(
    `${pad(row.id, 20)}${pad(row.ok ? 'Y' : 'N', 4)}${pad(row.ms ?? '', 6)}${pad(row.items ?? 0, 7)}${pad(
      row.kind ?? '-',
      8,
    )}${pad(row.via ?? '-', 8)}${row.name}${row.ok ? '' : `  <- ${row.error}`}`,
  );
}
const ok = rows.filter((r) => r.ok);
console.log(`\nsuccess ${ok.length}/${rows.length}`);
const detailed = args.includes('--samples');
if (detailed) {
  for (const row of ok) console.log(`  ${row.id}: ${row.sample}`);
}
const dead = rows.filter((r) => !r.ok);
if (dead.length) {
  console.log('\nfailed:');
  for (const row of dead) console.log(`  - ${row.id} (${row.status ?? 0}) ${row.error}`);
}
process.exit(0);
