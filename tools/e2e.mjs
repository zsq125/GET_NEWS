#!/usr/bin/env node
/**
 * End-to-end test against a running Tiny AI RSS server.
 * Usage: node tools/e2e.mjs [--base http://127.0.0.1:4599]
 * Verifies static assets, API contract, pagination consistency, sorting,
 * filters, keyword CRUD, exports and basic hardening.
 */

const args = process.argv.slice(2);
const baseIndex = args.indexOf('--base');
const BASE = baseIndex >= 0 && args[baseIndex + 1] ? args[baseIndex + 1].replace(/\/$/, '') : 'http://127.0.0.1:4599';

let passed = 0;
const failures = [];
/**
 * Assert a condition.
 * @param {string} name
 * @param {boolean} condition
 * @param {string} [detail]
 */
function ok(name, condition, detail = '') {
  if (condition) passed += 1;
  else {
    failures.push(`${name}${detail ? ` -> ${detail}` : ''}`);
    console.log(`  FAIL ${name}${detail ? ` -> ${detail}` : ''}`);
  }
}

/**
 * GET helper returning status, headers and parsed body.
 * @param {string} path
 * @returns {Promise<{status:number, headers:Headers, body:any, text:string}>}
 */
async function get(path) {
  const response = await fetch(`${BASE}${path}`);
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: response.status, headers: response.headers, body, text };
}

/**
 * JSON request helper.
 * @param {string} method
 * @param {string} path
 * @param {object} [payload]
 * @returns {Promise<{status:number, body:any}>}
 */
async function send(method, path, payload) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: payload ? { 'content-type': 'application/json' } : undefined,
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

console.log(`\nE2E against ${BASE}\n`);

/* ---------------- static ---------------- */
const home = await get('/');
ok('static: index.html served', home.status === 200 && home.text.includes('Tiny AI RSS'), String(home.status));
ok('static: html content-type', (home.headers.get('content-type') ?? '').includes('text/html'), home.headers.get('content-type') ?? '');

const appJs = await get('/app.js');
ok('static: app.js served', appJs.status === 200 && appJs.text.includes('loadArticles'), String(appJs.status));

const css = await get('/style.css');
ok('static: style.css served', css.status === 200 && css.text.includes('--accent'), String(css.status));

const traversal = await get('/../package.json');
ok('static: traversal blocked', !traversal.text.includes('"name": "tiny-ai-rss"'), 'package.json leaked');

/* ---------------- health & stats ---------------- */
const health = await get('/api/health');
ok('api: health', health.status === 200 && health.body?.ok === true, JSON.stringify(health.status));
ok('api: no-store on json', (health.headers.get('cache-control') ?? '').includes('no-store'), health.headers.get('cache-control') ?? '');

const stats = await get('/api/stats');
ok('api: stats', stats.status === 200 && stats.body?.articles >= 0, JSON.stringify(stats.body?.articles));
console.log(
  `  info: ${stats.body?.articles} articles, ${stats.body?.okSources}/${stats.body?.enabledSources} sources ok, ` +
    `${stats.body?.errorSources} failed`,
);

/* ---------------- pagination ---------------- */
const p1 = await get('/api/articles?page=1&pageSize=10&sort=hybrid');
ok('paging: page 1 shape', p1.status === 200 && Array.isArray(p1.body?.items), String(p1.status));
ok('paging: page size honoured', p1.body?.items?.length === 10, String(p1.body?.items?.length));
ok('paging: total present', Number.isFinite(p1.body?.total), String(p1.body?.total));
ok(
  'paging: page count consistent',
  p1.body?.pages === Math.max(1, Math.ceil((p1.body?.total ?? 0) / 10)),
  `${p1.body?.pages} vs ${Math.ceil((p1.body?.total ?? 0) / 10)}`,
);
ok('paging: heat attached', Number.isFinite(p1.body?.items?.[0]?.heat), String(p1.body?.items?.[0]?.heat));

const p2 = await get('/api/articles?page=2&pageSize=10&sort=hybrid');
const p3 = await get('/api/articles?page=3&pageSize=10&sort=hybrid');
const ids = new Set();
let duplicates = 0;
for (const page of [p1, p2, p3]) {
  for (const item of page.body?.items ?? []) {
    if (ids.has(item.id)) duplicates += 1;
    ids.add(item.id);
  }
}
ok('paging: pages do not overlap', duplicates === 0, `${duplicates} duplicates`);

const overflow = await get('/api/articles?page=9999&pageSize=10');
ok('paging: overflow clamps', overflow.body?.page === overflow.body?.pages, `${overflow.body?.page}/${overflow.body?.pages}`);

const bad = await get('/api/articles?page=xx&pageSize=xyz');
ok('paging: invalid params tolerated', bad.status === 200 && bad.body?.page === 1, String(bad.status));

/* ---------------- sorting ---------------- */
const byTime = await get('/api/articles?page=1&pageSize=20&sort=time');
const timeOk = (byTime.body?.items ?? []).every(
  (item, index, list) => index === 0 || Date.parse(list[index - 1].publishedAt) >= Date.parse(item.publishedAt),
);
ok('sort: time descending', timeOk);

const byHeat = await get('/api/articles?page=1&pageSize=20&sort=heat');
const heatOk = (byHeat.body?.items ?? []).every((item, index, list) => index === 0 || list[index - 1].heat >= item.heat);
ok('sort: heat descending', heatOk);

const hybrid = await get('/api/articles?page=1&pageSize=20&sort=hybrid');
const hybridOk = (hybrid.body?.items ?? []).every((item, index, list) => index === 0 || list[index - 1].heat >= item.heat);
ok('sort: hybrid orders by heat', hybridOk);

/* ---------------- filters ---------------- */
const cnOnly = await get('/api/articles?page=1&pageSize=20&category=cn');
ok('filter: category cn', (cnOnly.body?.items ?? []).every((item) => item.category === 'cn'), JSON.stringify(cnOnly.body?.total));

const recent = await get('/api/articles?page=1&pageSize=20&timeRange=24h&sort=time');
const within24h = (recent.body?.items ?? []).every((item) => Date.now() - Date.parse(item.publishedAt) <= 86400000 + 60000);
ok('filter: 24h window', (recent.body?.items ?? []).length === 0 || within24h);

const zhOnly = await get('/api/articles?page=1&pageSize=20&language=zh');
ok('filter: language zh', (zhOnly.body?.items ?? []).every((item) => item.language === 'zh'));

const searched = await get('/api/articles?page=1&pageSize=20&q=openai');
const searchOk = (searched.body?.items ?? []).every((item) =>
  `${item.title} ${item.summary} ${item.sourceName} ${(item.tags ?? []).join(' ')}`.toLowerCase().includes('openai'),
);
ok('filter: free text search', searchOk, `${searched.body?.total} hits`);

/* ---------------- keyword subscription ---------------- */
const kwBefore = await get('/api/keywords');
ok('keywords: list readable', Array.isArray(kwBefore.body?.items), JSON.stringify(kwBefore.body?.items?.length));

const added = await send('POST', '/api/keywords', { word: 'AI' });
ok('keywords: add', added.status === 200 && added.body?.items?.some((k) => k.word === 'AI'), String(added.status));

const kwFiltered = await get('/api/articles?page=1&pageSize=20&onlyKeywords=1');
const allMatched = (kwFiltered.body?.items ?? []).every((item) => (item.parts?.matched ?? []).length > 0);
ok('keywords: onlyKeywords filter works', (kwFiltered.body?.items ?? []).length > 0 && allMatched, `${kwFiltered.body?.total} hits`);
ok('keywords: heat raised on hits', (kwFiltered.body?.items ?? []).every((item) => item.heat > 0));

const removed = await send('DELETE', '/api/keywords?word=ai');
ok('keywords: delete', removed.status === 200 && !removed.body?.items?.some((k) => k.word === 'AI'), String(removed.status));

/* ---------------- settings round trip ---------------- */
const before = await get('/api/settings');
const original = before.body?.settings ?? {};
const patched = await send('PUT', '/api/settings', { pageSize: 30, sort: 'time', keywordMode: 'highlight' });
ok('settings: patch accepted', patched.status === 200 && patched.body?.settings?.pageSize === 30, String(patched.status));
const after = await get('/api/settings');
ok('settings: persisted', after.body?.settings?.pageSize === 30, String(after.body?.settings?.pageSize));
await send('PUT', '/api/settings', {
  pageSize: original.pageSize ?? 20,
  sort: original.sort ?? 'hybrid',
  keywordMode: original.keywordMode ?? 'highlight',
});
const restored = await get('/api/settings');
ok('settings: restored', restored.body?.settings?.pageSize === (original.pageSize ?? 20), String(restored.body?.settings?.pageSize));

/* ---------------- sources & exports ---------------- */
const sources = await get('/api/sources');
ok('sources: list', (sources.body?.items ?? []).length > 20, String(sources.body?.items?.length));
ok('sources: telemetry present', (sources.body?.items ?? []).some((s) => s.lastFetchAt), 'no lastFetchAt');

const toggle = await send('POST', '/api/sources', { id: 'ifanr', enabled: false });
ok('sources: toggle off', toggle.status === 200 && toggle.body?.source?.enabled === false, String(toggle.status));
await send('POST', '/api/sources', { id: 'ifanr', enabled: true });
const toggledBack = await get('/api/sources');
ok('sources: toggle on', (toggledBack.body?.items ?? []).find((s) => s.id === 'ifanr')?.enabled === true);

/* ---------------- custom source: add -> verify -> delete ---------------- */
const CUSTOM_URL = 'https://export.arxiv.org/rss/cs.CV?e2e=1';
const addSrc = await send('POST', '/api/sources', {
  name: 'E2E 临时信源',
  url: CUSTOM_URL,
  category: 'academic',
  lang: 'en',
  weight: 0.6,
});
ok(
  'sources: add custom feed',
  addSrc.status === 200 && addSrc.body?.source?.custom === true,
  `${addSrc.status} ${addSrc.body?.error ?? ''}`,
);
const addedId = addSrc.body?.source?.id ?? '';
if (addedId) {
  const listed = await get('/api/sources');
  const found = (listed.body?.items ?? []).find((s) => s.id === addedId);
  ok('sources: custom feed listed', Boolean(found), addedId);
  ok('sources: custom feed name kept', found?.name === 'E2E 临时信源', String(found?.name));
  ok(
    'sources: custom feed probed on add',
    (addSrc.body?.probe?.items ?? 0) > 0 || Boolean(addSrc.body?.warning),
    JSON.stringify(addSrc.body?.probe),
  );

  const customOpml = await get('/api/opml');
  ok('sources: custom feed in opml', customOpml.text.includes(CUSTOM_URL.split('?')[0]), 'opml missing custom feed');

  const delSrc = await send('DELETE', `/api/sources?id=${addedId}`);
  ok('sources: delete custom feed', delSrc.status === 200 && delSrc.body?.removed === addedId, String(delSrc.status));
  const afterDelete = await get('/api/sources');
  ok('sources: custom feed gone', !(afterDelete.body?.items ?? []).some((s) => s.id === addedId));

  const delBuiltIn = await send('DELETE', '/api/sources?id=openai');
  ok('sources: built-in delete refused', delBuiltIn.status === 400, String(delBuiltIn.status));
}

const opml = await get('/api/opml');
ok('export: opml', opml.status === 200 && opml.text.includes('<opml') && opml.text.includes('xmlUrl='), String(opml.status));
ok('export: opml content type', (opml.headers.get('content-type') ?? '').includes('opml'), opml.headers.get('content-type') ?? '');

const config = await get('/api/export');
ok('export: json config', config.status === 200 && Array.isArray(config.body?.sources), String(config.status));

/* ---------------- errors ---------------- */
const missing = await get('/api/does-not-exist');
ok('errors: unknown api 404', missing.status === 404, String(missing.status));

const badSource = await send('POST', '/api/sources', { id: 'nope', enabled: true });
ok('errors: unknown source 404', badSource.status === 404, String(badSource.status));

/* ---------------- report ---------------- */
const total = passed + failures.length;
console.log(`\n${failures.length === 0 ? 'E2E PASS' : 'E2E FAIL'} — ${passed}/${total} assertions passed`);
if (failures.length) {
  for (const failure of failures) console.log(` - ${failure}`);
  process.exitCode = 1;
}
