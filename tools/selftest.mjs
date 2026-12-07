#!/usr/bin/env node
/**
 * Functional self-test. Three layers:
 *   1. unit  - parser, ranking, URL normalisation, store ingest/dedupe round trip
 *   2. api   - route handlers invoked in-process with fake req/res objects
 *   3. live  - a real server on an ephemeral port, hit over HTTP with fetch
 * Usage: node tools/selftest.mjs [--live] [--offline]
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { handleApi, readJsonBody } from '../src/api.js';
import { candidatesFor, refresh, resolveSource, retryDelayFor } from '../src/collector.js';
import { DEFAULT_SETTINGS, SOURCES } from '../src/config.js';
import { fetchTextWithRetry } from '../src/net.js';
import { buildFeed, computeHeat, groupDuplicates, matchKeywords, sortItems, titleKey } from '../src/rank.js';
import { parseFeed } from '../src/rss.js';
import { Store, normalizeUrl } from '../src/store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const offline = process.argv.includes('--offline');
const live = !offline;

let passed = 0;
const failures = [];

/**
 * Assert a condition.
 * @param {string} name
 * @param {boolean} condition
 * @param {string} [detail]
 */
function ok(name, condition, detail = '') {
  if (condition) {
    passed += 1;
  } else {
    failures.push(`${name}${detail ? ` -> ${detail}` : ''}`);
    console.log(`  FAIL ${name}${detail ? ` -> ${detail}` : ''}`);
  }
}

/** Section header. */
function section(title) {
  console.log(`\n== ${title} ==`);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tiny-ai-rss-test-'));

/* ------------------------------------------------------------------ *
 * 1. Parser
 * ------------------------------------------------------------------ */
section('parser');

const RSS_SAMPLE = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>Test Feed</title>
    <link>https://example.com/</link>
    <item>
      <title><![CDATA[OpenAI ships <b>GPT-5</b> &amp; more]]></title>
      <link>https://example.com/a?utm_source=rss&amp;id=1</link>
      <description><![CDATA[<p>Model &amp; pricing details.</p><script>alert(1)</script>]]></description>
      <pubDate>Tue, 06 Jan 2026 08:30:00 GMT</pubDate>
      <dc:creator>Jane Doe</dc:creator>
      <category>release</category>
    </item>
    <item>
      <title>Second story &#8212; no date</title>
      <link>https://example.com/b</link>
      <description>Plain description.</description>
    </item>
  </channel>
</rss>`;

const rssParsed = parseFeed(RSS_SAMPLE, { sourceId: 'test', maxItems: 10, maxSummaryChars: 200 });
ok('rss: kind detected', rssParsed.kind === 'rss', rssParsed.kind);
ok('rss: channel title', rssParsed.title === 'Test Feed', rssParsed.title);
ok('rss: site url', rssParsed.siteUrl === 'https://example.com/', rssParsed.siteUrl);
ok('rss: item count', rssParsed.items.length === 2, String(rssParsed.items.length));
ok('rss: cdata + entity decoded', rssParsed.items[0].title === 'OpenAI ships GPT-5 & more', rssParsed.items[0].title);
ok('rss: script stripped from summary', !rssParsed.items[0].summary.includes('alert'), rssParsed.items[0].summary);
ok('rss: entity in summary decoded', rssParsed.items[0].summary.includes('&'), rssParsed.items[0].summary);
ok('rss: date parsed', rssParsed.items[0].publishedAt === '2026-01-06T08:30:00.000Z', rssParsed.items[0].publishedAt);
ok('rss: author from dc:creator', rssParsed.items[0].author === 'Jane Doe', rssParsed.items[0].author);
ok('rss: tags captured', rssParsed.items[0].tags.includes('release'), JSON.stringify(rssParsed.items[0].tags));
ok('rss: numeric entity decoded', rssParsed.items[1].title.includes('—'), rssParsed.items[1].title);
ok('rss: fallback date flagged', rssParsed.items[1].publishedFallback === true, 'expected true');

const ATOM_SAMPLE = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Atom Feed</title>
  <link href="https://atom.example.com/" rel="alternate"/>
  <entry>
    <title>Agent framework 1.0</title>
    <link rel="alternate" href="https://atom.example.com/post/1"/>
    <summary>An agent framework with tools.</summary>
    <published>2026-01-05T10:00:00Z</published>
    <author><name>Ann Author</name></author>
    <category term="agents"/>
  </entry>
</feed>`;

const atomParsed = parseFeed(ATOM_SAMPLE, { sourceId: 'atom-test', maxItems: 5 });
ok('atom: kind detected', atomParsed.kind === 'atom', atomParsed.kind);
ok('atom: item count', atomParsed.items.length === 1, String(atomParsed.items.length));
ok('atom: alternate link', atomParsed.items[0].link === 'https://atom.example.com/post/1', atomParsed.items[0].link);
ok('atom: author name', atomParsed.items[0].author === 'Ann Author', atomParsed.items[0].author);
ok('atom: term category', atomParsed.items[0].tags.includes('agents'), JSON.stringify(atomParsed.items[0].tags));
ok('atom: published date', atomParsed.items[0].publishedAt === '2026-01-05T10:00:00.000Z', atomParsed.items[0].publishedAt);

const HN_SAMPLE = `<rss version="2.0"><channel><title>HN</title>
<item><title>Show HN: MCP server</title><link>https://news.ycombinator.com/item?id=1</link>
<description>&lt;p&gt;Article URL: &lt;a href="https://example.com/target"&gt;https://example.com/target&lt;/a&gt;&lt;/p&gt;&lt;p&gt;Comments URL: &lt;a href="https://news.ycombinator.com/item?id=1"&gt;thread&lt;/a&gt;&lt;/p&gt;&lt;p&gt;Points: 128&lt;/p&gt;&lt;p&gt;# Comments: 43&lt;/p&gt;</description>
<pubDate>Tue, 06 Jan 2026 09:00:00 GMT</pubDate></item></channel></rss>`;
const hnParsed = parseFeed(HN_SAMPLE, { sourceId: 'hn-test', maxItems: 5 });
ok('hn: points extracted', hnParsed.items[0].points === 128, String(hnParsed.items[0].points));
ok('hn: comments extracted', hnParsed.items[0].comments === 43, String(hnParsed.items[0].comments));
ok('hn: article url lifted', hnParsed.items[0].link === 'https://example.com/target', hnParsed.items[0].link);
ok('hn: boilerplate removed', !/Comments URL|Points:/.test(hnParsed.items[0].summary), hnParsed.items[0].summary);

const ESCAPED_SAMPLE = `<rss><channel><title>Escaped</title>
<item><title>Escaped markup</title><link>https://e.com/1</link>
<description>&lt;p&gt;Hello &lt;b&gt;world&lt;/b&gt; &amp;amp; more&lt;/p&gt;</description></item></channel></rss>`;
const escapedParsed = parseFeed(ESCAPED_SAMPLE, {});
ok('edge: escaped markup stripped', !/[<>]/.test(escapedParsed.items[0].summary), escapedParsed.items[0].summary);
ok('edge: escaped text kept', escapedParsed.items[0].summary.includes('Hello world'), escapedParsed.items[0].summary);

const CDATA_SAMPLE = `<rss><channel><title>CDATA</title>
<item><title>Cdata item</title><link>https://c.com/1</link>
<description><![CDATA[<p>Body text only</p>]]></description></item></channel></rss>`;
const cdataParsed = parseFeed(CDATA_SAMPLE, {});
ok(
  'edge: cdata wrapper removed',
  cdataParsed.items[0].summary === 'Body text only',
  cdataParsed.items[0].summary,
);

const EMPTY = parseFeed('<rss><channel><title>Empty</title></channel></rss>', {});
ok('edge: empty feed returns no items', EMPTY.items.length === 0, String(EMPTY.items.length));
ok('edge: non-xml input tolerated', parseFeed('not xml at all', {}).items.length === 0);
ok('edge: null input tolerated', parseFeed(null, {}).items.length === 0);

/* ------------------------------------------------------------------ *
 * 2. Ranking
 * ------------------------------------------------------------------ */
section('ranking');

const NOW = Date.parse('2026-01-06T12:00:00Z');
const fresher = { title: 'Fresh AI news', summary: '', publishedAt: '2026-01-06T11:00:00Z', tags: [] };
const older = { title: 'Old AI news', summary: '', publishedAt: '2025-12-20T11:00:00Z', tags: [] };
const heatFresh = computeHeat(fresher, { now: NOW, weight: 0.5 }).heat;
const heatOld = computeHeat(older, { now: NOW, weight: 0.5 }).heat;
ok('heat: fresh beats old', heatFresh > heatOld, `${heatFresh} vs ${heatOld}`);
ok('heat: bounded 0..100', heatFresh <= 100 && heatOld >= 0, `${heatFresh}/${heatOld}`);

const heavy = computeHeat(fresher, { now: NOW, weight: 1 }).heat;
const light = computeHeat(fresher, { now: NOW, weight: 0.2 }).heat;
ok('heat: authority raises score', heavy > light, `${heavy} vs ${light}`);

const kwArticle = { title: 'MCP server released', summary: 'an MCP tool for agents', publishedAt: '2026-01-06T11:00:00Z' };
const matches = matchKeywords(kwArticle, ['mcp', 'agent', 'nonexistent']);
ok('keyword: case-insensitive match', matches.matched.includes('mcp') && matches.matched.includes('agent'), JSON.stringify(matches));
ok('keyword: misses excluded', !matches.matched.includes('nonexistent'));
const withKw = computeHeat(kwArticle, { now: NOW, weight: 0.5, keywords: ['mcp'] }).heat;
const withoutKw = computeHeat(kwArticle, { now: NOW, weight: 0.5, keywords: [] }).heat;
ok('keyword: boosts heat', withKw > withoutKw, `${withKw} vs ${withoutKw}`);

ok('dedupe: same headline keys equal', titleKey('OpenAI ships GPT-5!') === titleKey('openai ships gpt 5'), titleKey('OpenAI ships GPT-5!'));

const grouped = groupDuplicates([
  { title: 'Same Story Here', heat: 50, sourceId: 'a', sourceName: 'A', link: 'https://a/1' },
  { title: 'Same story here', heat: 70, sourceId: 'b', sourceName: 'B', link: 'https://b/1' },
]);
ok('dedupe: collapses to one card', grouped.length === 1, String(grouped.length));
ok('dedupe: keeps hottest as representative', grouped[0].sourceId === 'b', grouped[0].sourceId);
ok('dedupe: records the other source', grouped[0].alsoIn.length === 1 && grouped[0].alsoIn[0].sourceId === 'a');

const articles = Array.from({ length: 45 }, (_, i) => ({
  id: `id${i}`,
  title: `Story number ${i}`,
  link: `https://example.com/${i}`,
  summary: i % 10 === 0 ? 'mentions MCP here' : 'plain text',
  publishedAt: new Date(NOW - i * 3600000).toISOString(),
  sourceId: 'openai',
  sourceName: 'OpenAI',
  category: 'official',
  language: 'en',
  tags: [],
  points: i === 3 ? 500 : 0,
  comments: 0,
}));

const page1 = buildFeed(articles, { now: NOW, page: 1, pageSize: 10, sort: 'hybrid', keywords: ['mcp'], sourceWeights: { openai: 1 } });
ok('page: size honoured', page1.items.length === 10, String(page1.items.length));
ok('page: total counted', page1.total === 45, String(page1.total));
ok('page: pages computed', page1.pages === 5, String(page1.pages));
ok('page: first page starts at newest/hottest', page1.items[0].title === 'Story number 0' || page1.items[0].title === 'Story number 3', page1.items[0].title);

const page5 = buildFeed(articles, { now: NOW, page: 5, pageSize: 10, sort: 'hybrid', keywords: ['mcp'], sourceWeights: { openai: 1 } });
ok('page: last page partial', page5.items.length === 5, String(page5.items.length));

const overflow = buildFeed(articles, { now: NOW, page: 99, pageSize: 10, sort: 'hybrid', sourceWeights: { openai: 1 } });
ok('page: overflow clamps to last page', overflow.page === 5, String(overflow.page));

const timeSorted = buildFeed(articles, { now: NOW, page: 1, pageSize: 50, sort: 'time', sourceWeights: { openai: 1 } });
const timeDescending = timeSorted.items.every(
  (item, index) => index === 0 || Date.parse(timeSorted.items[index - 1].publishedAt) >= Date.parse(item.publishedAt),
);
ok('sort: time order is monotonic', timeDescending);

const heatSorted = buildFeed(articles, { now: NOW, page: 1, pageSize: 50, sort: 'heat', sourceWeights: { openai: 1 } });
const heatDescending = heatSorted.items.every((item, index) => index === 0 || heatSorted.items[index - 1].heat >= item.heat);
ok('sort: heat order is monotonic', heatDescending);
ok('heat: engagement lifts the top story', heatSorted.items.slice(0, 3).some((i) => i.points === 500), JSON.stringify(heatSorted.items.slice(0, 3).map((i) => i.points)));

const filtered = buildFeed(articles, { now: NOW, page: 1, pageSize: 50, sort: 'hybrid', category: 'media', sourceWeights: { openai: 1 } });
ok('filter: category mismatch returns nothing', filtered.total === 0, String(filtered.total));

const keywordOnly = buildFeed(articles, {
  now: NOW,
  page: 1,
  pageSize: 50,
  sort: 'hybrid',
  keywords: ['mcp'],
  onlyKeywords: true,
  sourceWeights: { openai: 1 },
});
ok('filter: onlyKeywords keeps hits', keywordOnly.total === 5, String(keywordOnly.total));

const timeRange = buildFeed(articles, { now: NOW, page: 1, pageSize: 50, sort: 'time', timeRange: '24h', sourceWeights: { openai: 1 } });
ok('filter: timeRange 24h', timeRange.total === 25, String(timeRange.total));

const searched = buildFeed(articles, { now: NOW, page: 1, pageSize: 50, sort: 'time', q: 'story number 7', sourceWeights: { openai: 1 } });
ok('filter: free text search', searched.total === 1, String(searched.total));

ok('sort: helper keeps all items', sortItems(articles, 'hybrid').length === articles.length);

/* ------------------------------------------------------------------ *
 * 3. Store
 * ------------------------------------------------------------------ */
section('store');

ok('url: utm stripped', normalizeUrl('https://a.com/x?utm_source=rss&id=2#frag') === 'https://a.com/x?id=2', normalizeUrl('https://a.com/x?utm_source=rss&id=2#frag'));
ok('url: trailing slash trimmed', normalizeUrl('https://a.com/x/') === 'https://a.com/x', normalizeUrl('https://a.com/x/'));
ok('url: root slash kept', normalizeUrl('https://a.com/') === 'https://a.com/', normalizeUrl('https://a.com/'));

const store = new Store({ dataDir: tmpDir }).load();
ok('store: starts empty of articles', store.state.articles.length === 0, String(store.state.articles.length));
ok('store: default keywords seeded', store.state.keywords.length >= 5, String(store.state.keywords.length));
ok('store: source catalogue loaded', store.sources().length === SOURCES.length, String(store.sources().length));

const ingest1 = store.ingest('openai', rssParsed.items);
ok('store: ingest adds items', ingest1.added === 2, JSON.stringify(ingest1));
const ingest2 = store.ingest('openai', rssParsed.items);
ok('store: re-ingest is idempotent', ingest2.added === 0 && ingest2.updated === 2, JSON.stringify(ingest2));
ok('store: article count stable', store.state.articles.length === 2, String(store.state.articles.length));

const stats = store.stats();
ok('store: stats articles', stats.articles === 2, JSON.stringify(stats.articles));
ok('store: stats enabled sources', stats.enabledSources > 20, String(stats.enabledSources));

const queryResult = store.query({ page: 1, pageSize: 10 });
ok('store: query returns items', queryResult.items.length === 2, String(queryResult.items.length));
ok('store: query attaches heat', Number.isFinite(queryResult.items[0].heat), String(queryResult.items[0].heat));

store.setKeywords(['MCP', 'mcp', '  ', 'Agent']);
ok('store: keywords deduped and trimmed', store.state.keywords.length === 2, JSON.stringify(store.state.keywords));
store.setSettings({ sort: 'time' });
ok('store: settings patched', store.state.settings.sort === 'time', store.state.settings.sort);
store.setSourceEnabled('openai', false);
ok('store: source toggle off', store.sources().find((s) => s.id === 'openai').enabled === false);
ok('store: toggle is reflected in query', store.query({ page: 1, pageSize: 10 }).items.length === 0, 'expected 0 with only enabled sources');
store.setSourceEnabled('openai', true);
ok('store: source toggle on', store.sources().find((s) => s.id === 'openai').enabled === true);
ok('store: unknown source rejected', store.setSourceEnabled('nope', true) === null);

store.recordFetch('openai', { ok: true, itemCount: 2, added: 2, etag: 'W/"abc"' });
const feedMeta = store.state.feeds.openai;
ok('store: fetch telemetry recorded', feedMeta.status === 'ok' && feedMeta.itemCount === 2, JSON.stringify(feedMeta));
ok('store: etag cached', feedMeta.etag === 'W/"abc"', feedMeta.etag);
store.recordFetch('openai', { ok: false, error: 'HTTP 500' });
ok('store: error increments counter', store.state.feeds.openai.consecutiveErrors === 1, String(store.state.feeds.openai.consecutiveErrors));
ok('store: error status set', store.state.feeds.openai.status === 'error');

ok('store: save writes file', store.saveNow() === true);
const reloaded = new Store({ dataDir: tmpDir }).load();
ok('store: reload keeps articles', reloaded.state.articles.length === 2, String(reloaded.state.articles.length));
ok('store: reload keeps keywords', reloaded.state.keywords.length === 2, JSON.stringify(reloaded.state.keywords));
ok('store: reload keeps settings', reloaded.state.settings.sort === 'time', reloaded.state.settings.sort);
ok('store: reload keeps telemetry', reloaded.state.feeds.openai?.lastError === 'HTTP 500', JSON.stringify(reloaded.state.feeds.openai));

const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tiny-ai-rss-corrupt-'));
fs.writeFileSync(path.join(corruptDir, 'state.json'), '{ not json', 'utf8');
const recovered = new Store({ dataDir: corruptDir }).load();
ok('store: corrupt state recovers', recovered.state.articles.length === 0 && typeof recovered.lastError === 'string', String(recovered.lastError));

// Publishers sometimes stamp items in the future (timezone bug or scheduled
// post); those must not outrank genuinely fresh news.
const clampDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tiny-ai-rss-clamp-'));
const clampStore = new Store({ dataDir: clampDir }).load();
const futureIso = new Date(Date.now() + 30 * 86400000).toISOString();
const clampedIngest = clampStore.ingest('openai', [
  { title: 'Future item', link: 'https://example.com/future', publishedAt: futureIso },
]);
const futureArticle = clampStore.state.articles[0];
ok('store: ingest counts the future item', clampedIngest.added === 1, JSON.stringify(clampedIngest));
ok(
  'store: future date clamped on ingest',
  Date.parse(futureArticle.publishedAt) <= Date.now() + 60000,
  futureArticle.publishedAt,
);
ok('store: clamp is flagged', futureArticle.dateClamped === true, String(futureArticle.dateClamped));

clampStore.state.articles.push({
  id: 'legacyfuture',
  title: 'Legacy future item',
  link: 'https://example.com/legacy',
  publishedAt: futureIso,
  firstSeenAt: new Date().toISOString(),
  sourceId: 'openai',
  sourceName: 'OpenAI',
});
clampStore.saveNow();
const clampReload = new Store({ dataDir: clampDir }).load();
const legacy = clampReload.state.articles.find((a) => a.id === 'legacyfuture');
ok(
  'store: legacy future date repaired on load',
  Boolean(legacy) && Date.parse(legacy.publishedAt) <= Date.now() + 60000,
  legacy?.publishedAt,
);

/* ------------------------------------------------------------------ *
 * 4. API handlers (in-process)
 * ------------------------------------------------------------------ */
section('api');
/** Fake request emitting an optional JSON body. */
function fakeReq(body) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')];
  return {
    on(event, handler) {
      if (event === 'data') for (const chunk of chunks) handler(chunk);
      if (event === 'end') handler();
      return this;
    },
    destroy() {},
  };
}

const call = (method, url, body) => handleApi(store, method, new URL(url, 'http://localhost'), fakeReq(body));

/** Fake request streaming one raw string chunk (or an oversized buffer). */
function rawReq(raw) {
  const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
  return {
    on(event, handler) {
      if (event === 'data') handler(chunk);
      if (event === 'end') handler();
      return this;
    },
  };
}

/** Resolve the rejection reason of a promise, or null when it resolves. */
async function rejection(promiseFactory) {
  try {
    await promiseFactory();
    return null;
  } catch (error) {
    return error;
  }
}

const parsedBody = await readJsonBody(rawReq('{"a":1}'));
ok('api: body parsed', parsedBody.a === 1, JSON.stringify(parsedBody));
const badJson = await rejection(() => readJsonBody(rawReq('{oops')));
ok('api: malformed JSON -> 400', badJson?.status === 400, String(badJson?.status));
const tooBig = await rejection(() => readJsonBody(rawReq(Buffer.alloc(300 * 1024, 0x61))));
ok('api: oversized body -> 413', tooBig?.status === 413, String(tooBig?.status));

let res = await call('GET', '/api/health');
ok('api: health 200', res.status === 200 && res.body.ok === true, JSON.stringify(res.status));

res = await call('GET', '/api/stats');
ok('api: stats 200', res.status === 200 && res.body.articles === 2, JSON.stringify(res.body.articles));

res = await call('GET', '/api/articles?page=1&pageSize=1&sort=time');
ok('api: articles paging', res.status === 200 && res.body.items.length === 1 && res.body.pages === 2, JSON.stringify({ n: res.body.items.length, pages: res.body.pages }));

res = await call('GET', '/api/articles?page=abc&pageSize=9999');
ok('api: invalid params coerced', res.status === 200 && res.body.page === 1 && res.body.pageSize <= 100, JSON.stringify({ page: res.body.page, size: res.body.pageSize }));

res = await call('PUT', '/api/keywords', { items: ['Claude', 'Gemini'] });
ok('api: keywords replaced', res.status === 200 && store.state.keywords.length === 2, JSON.stringify(store.state.keywords.map((k) => k.word)));

res = await call('POST', '/api/keywords', { word: 'Qwen' });
ok('api: keyword appended', res.status === 200 && store.state.keywords.length === 3, String(store.state.keywords.length));

res = await call('DELETE', '/api/keywords?word=qwen');
ok('api: keyword deleted', res.status === 200 && store.state.keywords.length === 2, String(store.state.keywords.length));

res = await call('DELETE', '/api/keywords');
ok('api: keyword delete without word rejected', res.status === 400, String(res.status));

res = await call('PUT', '/api/settings', { sort: 'heat', pageSize: 30, keywordMode: 'filter', minHeat: 10 });
ok('api: settings patched', res.status === 200 && store.state.settings.sort === 'heat' && store.state.settings.pageSize === 30, JSON.stringify(store.state.settings));

res = await call('PUT', '/api/settings', { sort: 'bogus', pageSize: 9999 });
ok('api: invalid settings ignored/clamped', store.state.settings.sort === 'heat' && store.state.settings.pageSize === 100, JSON.stringify({ sort: store.state.settings.sort, size: store.state.settings.pageSize }));

res = await call('POST', '/api/sources', { id: 'gh-trending', enabled: false });
ok('api: source toggle', res.status === 200 && store.sources().find((s) => s.id === 'gh-trending').enabled === false);
await call('POST', '/api/sources', { id: 'gh-trending', enabled: true });

res = await call('POST', '/api/sources', { id: 'does-not-exist', enabled: true });
ok('api: unknown source 404', res.status === 404, String(res.status));

res = await call('GET', '/api/opml');
ok('api: opml export', res.status === 200 && res.body.includes('<opml') && res.body.includes('openai'), String(res.status));

res = await call('GET', '/api/export');
ok('api: config export', res.status === 200 && JSON.parse(res.body).sources.length === SOURCES.length);

res = await call('GET', '/api/nope');
ok('api: unknown route 404', res.status === 404, String(res.status));

/* ------------------------------------------------------------------ *
 * 5. Live HTTP + real network, running inside the test server bound to
 *    the real app but with an isolated data directory.
 * ------------------------------------------------------------------ */
/* ------------------------------------------------------------------ *
 * 5. Custom sources (add / validate / collect / persist / remove)
 * ------------------------------------------------------------------ */
section('custom sources');

// Dates must be recent: the collector prunes anything older than 45 days.
const fixtureDate = (hoursAgo) => new Date(Date.now() - hoursAgo * 3600000).toUTCString();
const FIXTURE_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Fixture Feed</title><link>http://127.0.0.1/</link>
<item><title>Fixture story one</title><link>http://127.0.0.1/1</link>
<description>First fixture item about MCP.</description>
<pubDate>${fixtureDate(2)}</pubDate></item>
<item><title>Fixture story two</title><link>http://127.0.0.1/2</link>
<description>Second fixture item.</description>
<pubDate>${fixtureDate(5)}</pubDate></item>
</channel></rss>`;

const fixture = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' });
  res.end(FIXTURE_RSS);
});
await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
const fixturePort = fixture.address().port;
const fixtureUrl = `http://127.0.0.1:${fixturePort}/feed.xml`;

const customStore = new Store({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tiny-ai-rss-custom-')) }).load();
const created = customStore.addSource({
  name: '本地测试源',
  url: fixtureUrl,
  category: 'custom',
  lang: 'zh',
  weight: 0.9,
});
ok(
  'custom: source created',
  Boolean(created?.id) && created.custom === true && created.enabled === true,
  JSON.stringify(created?.id),
);
ok('custom: listed in catalogue', customStore.sources().some((s) => s.id === created.id));
ok('custom: weight registered', customStore.weights()[created.id] === 0.9, String(customStore.weights()[created.id]));
ok('custom: category kept', created.category === 'custom', created.category);

/** Return the thrown message, or '' when the call succeeded. */
function thrownMessage(fn) {
  try {
    fn();
    return '';
  } catch (error) {
    return error.message;
  }
}

ok('custom: duplicate url rejected', Boolean(thrownMessage(() => customStore.addSource({ name: '重复', url: fixtureUrl }))));
ok(
  'custom: duplicate name rejected',
  Boolean(thrownMessage(() => customStore.addSource({ name: '本地测试源', url: `${fixtureUrl}?x=1` }))),
);
ok('custom: non-http url rejected', Boolean(thrownMessage(() => customStore.addSource({ name: 'x', url: 'ftp://a.com/feed' }))));
ok('custom: empty name rejected', Boolean(thrownMessage(() => customStore.addSource({ url: 'http://a.com/feed' }))));
ok('custom: garbage url rejected', Boolean(thrownMessage(() => customStore.addSource({ name: 'y', url: 'http://nodomain' }))));

const customRun = await refresh(customStore, { force: true, sourceIds: [created.id], concurrency: 1 });
ok('custom: collected via collector', customRun.ok === 1, JSON.stringify(customRun));
ok('custom: items ingested', customStore.state.articles.length === 2, String(customStore.state.articles.length));
ok('custom: telemetry recorded', customStore.state.feeds[created.id]?.status === 'ok', String(customStore.state.feeds[created.id]?.status));

const customQuery = customStore.query({ page: 1, pageSize: 10 });
ok('custom: appears in feed', customQuery.items.length === 2, String(customQuery.items.length));
ok('custom: heat computed with custom weight', customQuery.items.every((item) => item.heat > 0), String(customQuery.items[0]?.heat));

customStore.saveNow();
const customReload = new Store({ dataDir: customStore.dataDir }).load();
ok('custom: persisted across restart', customReload.sources().some((s) => s.id === created.id));
ok('custom: enabled state persisted', customReload.source(created.id)?.enabled === true);

ok('custom: can be disabled', customStore.setSourceEnabled(created.id, false)?.enabled === false);
ok('custom: disabled source hidden from feed', customStore.query({ page: 1, pageSize: 10 }).items.length === 0);
customStore.setSourceEnabled(created.id, true);

const apiAdd = await handleApi(
  customStore,
  'POST',
  new URL('/api/sources', 'http://localhost'),
  fakeReq({ name: 'API 添加的源', url: `${fixtureUrl}?api=1`, category: 'media', lang: 'en', weight: 0.7 }),
);
ok('api: add source 200', apiAdd.status === 200 && apiAdd.body?.source?.custom === true, JSON.stringify(apiAdd.status));
ok('api: add source probed immediately', (apiAdd.body?.probe?.items ?? 0) === 2, JSON.stringify(apiAdd.body?.probe));
ok('api: add source without warning', !apiAdd.body?.warning, String(apiAdd.body?.warning));

const apiAddBad = await handleApi(
  customStore,
  'POST',
  new URL('/api/sources', 'http://localhost'),
  fakeReq({ name: '坏地址', url: 'not-a-url' }),
);
ok('api: add invalid url 400', apiAddBad.status === 400, String(apiAddBad.status));

const apiDelete = await handleApi(
  customStore,
  'DELETE',
  new URL(`/api/sources?id=${apiAdd.body.source.id}`, 'http://localhost'),
  fakeReq(),
);
ok(
  'api: delete custom source',
  apiDelete.status === 200 && apiDelete.body?.removed === apiAdd.body.source.id,
  String(apiDelete.status),
);

const apiDeleteBuiltIn = await handleApi(
  customStore,
  'DELETE',
  new URL('/api/sources?id=openai', 'http://localhost'),
  fakeReq(),
);
ok('api: built-in source not deletable', apiDeleteBuiltIn.status === 400, String(apiDeleteBuiltIn.status));

ok('custom: removal works', customStore.removeSource(created.id) === true);
ok('custom: removal drops articles', customStore.state.articles.length === 0, String(customStore.state.articles.length));
ok('custom: built-in not removable', customStore.removeSource('openai') === false);

await new Promise((resolve) => fixture.close(resolve));

/* ------------------------------------------------------------------ *
 * 6. Fallback chain: primary URL -> alternates -> proxy templates
 * ------------------------------------------------------------------ */
section('fallback chain');

const RSS2JSON_SAMPLE = JSON.stringify({
  status: 'ok',
  feed: { title: 'Proxy Feed', link: 'https://www.reddit.com/r/test/' },
  items: [
    {
      title: 'Proxy item one',
      link: 'https://www.reddit.com/r/test/1',
      pubDate: '2026-01-06 09:00:00',
      description: '<p>Body of proxy item</p>',
      author: 'someone',
    },
    { title: 'Proxy item two', link: 'https://www.reddit.com/r/test/2', pubDate: '', description: 'undated body' },
  ],
});
const rss2jsonParsed = parseFeed(RSS2JSON_SAMPLE, { sourceId: 'json-test', maxItems: 5 });
ok('json: kind detected', rss2jsonParsed.kind === 'json', rss2jsonParsed.kind);
ok('json: items parsed', rss2jsonParsed.items.length === 2, String(rss2jsonParsed.items.length));
ok('json: channel title', rss2jsonParsed.title === 'Proxy Feed', rss2jsonParsed.title);
ok('json: site url', rss2jsonParsed.siteUrl === 'https://www.reddit.com/r/test/', rss2jsonParsed.siteUrl);
ok('json: html stripped', rss2jsonParsed.items[0].summary === 'Body of proxy item', rss2jsonParsed.items[0].summary);
ok('json: link kept', rss2jsonParsed.items[0].link === 'https://www.reddit.com/r/test/1', rss2jsonParsed.items[0].link);
ok('json: date parsed', rss2jsonParsed.items[0].publishedAt.startsWith('2026-01-06'), rss2jsonParsed.items[0].publishedAt);
ok('json: missing date flagged', rss2jsonParsed.items[1].publishedFallback === true, String(rss2jsonParsed.items[1].publishedFallback));

const JSON_FEED_SAMPLE = JSON.stringify({
  version: 'https://jsonfeed.org/version/1.1',
  title: 'JSON Feed test',
  home_page_url: 'https://json.example.com/',
  items: [
    {
      id: '1',
      url: 'https://json.example.com/1',
      title: 'JSON feed item',
      content_text: 'Plain body text',
      date_published: '2026-01-07T08:00:00Z',
      authors: [{ name: 'Jo Writer' }],
    },
  ],
});
const jsonFeedParsed = parseFeed(JSON_FEED_SAMPLE, {});
ok('jsonfeed: kind detected', jsonFeedParsed.kind === 'json', jsonFeedParsed.kind);
ok('jsonfeed: item parsed', jsonFeedParsed.items.length === 1, String(jsonFeedParsed.items.length));
ok('jsonfeed: author joined', jsonFeedParsed.items[0].author === 'Jo Writer', jsonFeedParsed.items[0].author);
ok('jsonfeed: site url', jsonFeedParsed.siteUrl === 'https://json.example.com/', jsonFeedParsed.siteUrl);
ok('jsonfeed: text body kept', jsonFeedParsed.items[0].summary === 'Plain body text', jsonFeedParsed.items[0].summary);

const chainSource = {
  id: 'chain',
  name: 'Chain',
  url: 'http://primary.invalid/feed.xml',
  alternates: ['http://mirror.invalid/feed.xml'],
  proxy: true,
};
const chainCandidates = candidatesFor(chainSource);
ok(
  'chain: direct candidate first',
  chainCandidates[0].via === 'direct' && chainCandidates[0].url === chainSource.url,
  JSON.stringify(chainCandidates[0]),
);
ok(
  'chain: mirror candidate second',
  chainCandidates[1].via === 'mirror' && chainCandidates[1].url === chainSource.alternates[0],
  JSON.stringify(chainCandidates[1]),
);
ok('chain: proxies appended last', chainCandidates.slice(2).every((c) => c.via === 'proxy'), JSON.stringify(chainCandidates.map((c) => c.via)));
ok('chain: proxy url encodes target', chainCandidates[2].url.includes(encodeURIComponent(chainSource.url)), chainCandidates[2].url);
ok('chain: no proxy when disabled', candidatesFor({ url: 'http://x.invalid/f' }).length === 1);
ok(
  'chain: duplicate alternate skipped',
  candidatesFor({ url: 'http://a.invalid/f', alternates: ['http://a.invalid/f'] }).length === 1,
);

const chainServer = http.createServer((req, res) => {
  if (req.url === '/good.xml') {
    res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' });
    res.end(FIXTURE_RSS);
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});
await new Promise((resolve) => chainServer.listen(0, '127.0.0.1', resolve));
const chainBase = `http://127.0.0.1:${chainServer.address().port}`;

const directResolved = await resolveSource({ id: 'chain-direct', url: `${chainBase}/good.xml` }, { timeoutMs: 5000 });
ok('chain: healthy feed uses direct', directResolved.ok && directResolved.via === 'direct', `${directResolved.ok}/${directResolved.via}`);

const mirrorResolved = await resolveSource(
  { id: 'chain-mirror', url: `${chainBase}/missing.xml`, alternates: [`${chainBase}/good.xml`] },
  { timeoutMs: 5000 },
);
ok('chain: falls back to mirror', mirrorResolved.ok && mirrorResolved.via === 'mirror', `${mirrorResolved.ok}/${mirrorResolved.via}`);
ok('chain: mirror items parsed', mirrorResolved.parsed.items.length === 2, String(mirrorResolved.parsed.items.length));
ok(
  'chain: failed candidate recorded',
  mirrorResolved.attempts.length === 1 && mirrorResolved.attempts[0].status === 404,
  JSON.stringify(mirrorResolved.attempts),
);

const deadResolved = await resolveSource(
  { id: 'chain-dead', url: `${chainBase}/missing.xml`, alternates: [`${chainBase}/also-missing.xml`] },
  { timeoutMs: 5000 },
);
ok('chain: all candidates failing reports error', deadResolved.ok === false && deadResolved.error === 'HTTP 404', deadResolved.error);
ok('chain: every candidate attempted', deadResolved.attempts.length === 2, String(deadResolved.attempts.length));

const viaStore = new Store({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tiny-ai-rss-via-')) }).load();
viaStore.recordFetch('openai', { ok: true, itemCount: 3, via: 'proxy', usedUrl: 'https://api.rss2json.com/x' });
const viaSource = viaStore.sources().find((s) => s.id === 'openai');
ok('telemetry: via persisted', viaSource.via === 'proxy', String(viaSource.via));
ok('telemetry: used url persisted', viaSource.usedUrl.includes('rss2json'), viaSource.usedUrl);
ok('telemetry: cleared on failure', (() => {
  viaStore.recordFetch('openai', { ok: false, error: 'HTTP 503' });
  const after = viaStore.sources().find((s) => s.id === 'openai');
  return after.status === 'error' && after.via === 'proxy';
})());

ok('backoff: first failure waits 5 minutes', retryDelayFor(0) === 5 * 60 * 1000, String(retryDelayFor(0)));
ok('backoff: ladder widens', retryDelayFor(2) === 45 * 60 * 1000, String(retryDelayFor(2)));
ok('backoff: capped at four hours', retryDelayFor(99) === 4 * 3600 * 1000, String(retryDelayFor(99)));

const backoffStore = new Store({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tiny-ai-rss-backoff-')) }).load();
const retryAt = new Date(Date.now() + 60000).toISOString();
backoffStore.recordFetch('openai', { ok: false, error: 'HTTP 429', retryAfterAt: retryAt });
ok('backoff: retry time persisted', backoffStore.source('openai').retryAfterAt === retryAt, backoffStore.source('openai').retryAfterAt);
backoffStore.recordFetch('openai', { ok: true, itemCount: 1 });
ok('backoff: cleared after success', backoffStore.source('openai').retryAfterAt === '', backoffStore.source('openai').retryAfterAt);
ok('backoff: consecutive errors reset', backoffStore.source('openai').consecutiveErrors === 0, String(backoffStore.source('openai').consecutiveErrors));

await new Promise((resolve) => chainServer.close(resolve));

/* ------------------------------------------------------------------ *
 * 7. Live HTTP + real network, running inside the test server bound to
 *    the real app but with an isolated data directory.
 * ------------------------------------------------------------------ */
section('live');

if (fs.existsSync(path.join(ROOT, 'data'))) {
  ok('live: data dir already exists (informational)', true);
}

const liveStore = new Store({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tiny-ai-rss-live-')) }).load();
liveStore.setKeywords(['AI', 'Agent']);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (!url.pathname.startsWith('/api/')) {
    res.writeHead(404);
    res.end();
    return;
  }
  const result = await handleApi(liveStore, req.method, url, req);
  const payload = typeof result.body === 'string' ? result.body : JSON.stringify(result.body);
  res.writeHead(result.status, { 'content-type': result.type ?? 'application/json; charset=utf-8' });
  res.end(payload);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

let httpRes = await fetch(`${base}/api/health`);
let httpJson = await httpRes.json();
ok('live: http health', httpRes.status === 200 && httpJson.ok === true, String(httpRes.status));

httpRes = await fetch(`${base}/api/articles?page=1&pageSize=5`);
httpJson = await httpRes.json();
ok('live: http articles shape', httpRes.status === 200 && Array.isArray(httpJson.items) && httpJson.pageSize === 5, JSON.stringify(httpJson.pageSize));

if (live) {
  // Real network: fetch a stable feed through the production network stack.
  const feedUrl = 'https://openai.com/news/rss.xml';
  const fetched = await fetchTextWithRetry(feedUrl, { timeoutMs: 15000 });
  ok('live: network fetch', fetched.ok === true, fetched.error || `status ${fetched.status}`);
  if (fetched.ok) {
    const parsed = parseFeed(fetched.text, { sourceId: 'openai', maxItems: 20 });
    ok('live: real feed parses', parsed.items.length > 0, `${parsed.items.length} items`);
    ok('live: real item has title + link', Boolean(parsed.items[0]?.title) && /^https?:/.test(parsed.items[0]?.link ?? ''), JSON.stringify(parsed.items[0]?.link));
    const ingest = liveStore.ingest('openai', parsed.items);
    ok('live: ingest real items', ingest.added > 0, JSON.stringify(ingest));
    const refreshLike = liveStore.query({ page: 1, pageSize: 10, sort: 'hybrid' });
    ok('live: query after ingest', refreshLike.items.length > 0, String(refreshLike.items.length));
    ok('live: heat computed on real data', Number.isFinite(refreshLike.items[0].heat), String(refreshLike.items[0].heat));
  }
  if (!offline) {
    // Full collector run over three real feeds.
    const summary = await refresh(liveStore, { force: true, sourceIds: ['openai', 'qbitai', 'hn-ai'], concurrency: 3 });
    ok('live: collector ran', summary.requested === 3, JSON.stringify(summary.requested));
    ok('live: collector produced results', summary.ok + summary.cached > 0, JSON.stringify(summary));
    ok('live: collector stored articles', liveStore.state.articles.length > 0, String(liveStore.state.articles.length));
    ok('live: collector telemetry written', Object.keys(liveStore.state.feeds).length === 3, JSON.stringify(Object.keys(liveStore.state.feeds)));
  }
}

await new Promise((resolve) => server.close(resolve));

/* ------------------------------------------------------------------ *
 * Report
 * ------------------------------------------------------------------ */
fs.rmSync(tmpDir, { recursive: true, force: true });
const total = passed + failures.length;
console.log(`\n${failures.length === 0 ? 'SELFTEST PASS' : 'SELFTEST FAIL'} — ${passed}/${total} assertions passed`);
if (failures.length) {
  for (const failure of failures) console.log(` - ${failure}`);
  process.exitCode = 1;
}
