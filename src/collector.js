/**
 * Collector: fan out to every enabled feed, parse, ingest, record telemetry.
 * One in-flight refresh at a time; conditional GET keeps repeat runs cheap.
 *
 * Each source may declare several ways to be reached:
 *   url        primary feed address
 *   alternates mirrors tried in order (mirror hosts, RSSHub instances)
 *   proxy      when true, last-resort public fetch proxies are tried afterwards
 * A source is only marked failed when every candidate fails.
 */

import { LIMITS, PROXY_TEMPLATES, SOURCES } from './config.js';
import { fetchTextWithRetry, pool } from './net.js';
import { parseFeed } from './rss.js';

/** Proxy calls are slower than direct fetches; keep them bounded. */
const PROXY_TIMEOUT_MS = 20000;

/**
 * Public proxies answer with 429 as soon as they see a burst, so they are
 * serialized and paced globally: one request in flight, a gap between calls.
 */
const PROXY_MIN_GAP_MS = 900;
/** After a proxy host answers 429 it is left alone for a while — per host, not globally. */
const PROXY_COOLDOWN_MS = 20 * 60 * 1000;
/** Retry ladder for a failing source, indexed by consecutive failures. */
const RETRY_BACKOFF_MS = [5 * 60 * 1000, 15 * 60 * 1000, 45 * 60 * 1000, 2 * 3600 * 1000, 4 * 3600 * 1000];

/** @type {Map<string,number>} proxy host -> millisecond timestamp when it may be used again */
const proxyCooldown = new Map();
/** @type {Promise<unknown>} */
let proxyGate = Promise.resolve();

/**
 * Host name of a URL, used to scope proxy cooldowns.
 * @param {string} url
 * @returns {string}
 */
function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * Run one proxy request behind the global gate.
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
function throughProxyGate(task) {
  const run = proxyGate.then(async () => {
    const started = Date.now();
    try {
      return await task();
    } finally {
      const wait = PROXY_MIN_GAP_MS - (Date.now() - started);
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    }
  });
  proxyGate = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** @type {Promise<object>|null} */
let inFlight = null;

/**
 * Build the ordered candidate list for a source.
 * @param {object} source
 * @returns {Array<{url:string, via:'direct'|'mirror'|'proxy'}>}
 */
export function candidatesFor(source) {
  /** @type {Array<{url:string, via:'direct'|'mirror'|'proxy'}>} */
  const list = [{ url: source.url, via: 'direct' }];
  for (const url of source.alternates ?? []) {
    if (url && url !== source.url) list.push({ url, via: 'mirror' });
  }
  if (source.proxy) {
    for (const template of PROXY_TEMPLATES) {
      let url = template.replace('{url}', encodeURIComponent(source.url));
      // rss2json's free anonymous tier is ~10 calls/hour per IP; a free API key
      // raises that to thousands per day. Set RSS2JSON_KEY to use it.
      const key = process.env.RSS2JSON_KEY ?? '';
      if (key && url.includes('api.rss2json.com')) url += `&api_key=${encodeURIComponent(key)}`;
      list.push({ url, via: 'proxy' });
    }
  }
  return list;
}

/**
 * Try every candidate address until one yields a parsable feed.
 * Never throws; the returned object describes what happened.
 * @param {object} source
 * @param {{etag?:string, lastModified?:string, timeoutMs?:number, maxItems?:number, maxSummaryChars?:number}} options
 * @returns {Promise<object>}
 */
export async function resolveSource(source, options = {}) {
  const timeoutMs = options.timeoutMs ?? LIMITS.timeoutMs;
  const maxItems = options.maxItems ?? LIMITS.maxItemsPerFeed;
  const maxSummaryChars = options.maxSummaryChars ?? LIMITS.maxSummaryChars;
  /** @type {Array<object>} */
  const attempts = [];
  let totalMs = 0;

  for (const candidate of candidatesFor(source)) {
    const isProxy = candidate.via === 'proxy';
    const proxyHost = isProxy ? hostOf(candidate.url) : '';
    if (isProxy && (proxyCooldown.get(proxyHost) ?? 0) > Date.now()) {
      attempts.push({ url: candidate.url, via: candidate.via, status: 429, error: `${proxyHost} cooling down` });
      continue;
    }
    // Cached validators belong to the primary URL only.
    const isPrimary = candidate.url === source.url;
    const request = () =>
      fetchTextWithRetry(candidate.url, {
        timeoutMs: isProxy ? Math.max(timeoutMs, PROXY_TIMEOUT_MS) : timeoutMs,
        etag: isPrimary ? options.etag : '',
        lastModified: isPrimary ? options.lastModified : '',
        retryDelayMs: isProxy ? 3000 : 600,
      });
    const response = isProxy ? await throughProxyGate(request) : await request();
    totalMs += response.ms ?? 0;
    if (isProxy && response.status === 429) proxyCooldown.set(proxyHost, Date.now() + PROXY_COOLDOWN_MS);

    if (response.notModified) {
      return { ok: true, notModified: true, via: candidate.via, url: candidate.url, response, parsed: null, attempts, ms: totalMs };
    }
    if (!response.ok) {
      attempts.push({ url: candidate.url, via: candidate.via, status: response.status, error: response.error });
      continue;
    }

    const parsed = parseFeed(response.text, { sourceId: source.id, maxItems, maxSummaryChars });
    if (!parsed.items.length) {
      attempts.push({ url: candidate.url, via: candidate.via, status: response.status, error: 'feed contains no items' });
      continue;
    }
    return { ok: true, notModified: false, via: candidate.via, url: candidate.url, response, parsed, attempts, ms: totalMs };
  }

  // Report the last real failure: a "cooling down" skip says nothing about the feed.
  const realAttempts = attempts.filter((attempt) => !/cooling down$/.test(attempt.error ?? ''));
  const last = (realAttempts.length ? realAttempts : attempts).at(-1);
  return {
    ok: false,
    notModified: false,
    via: '',
    url: source.url,
    response: null,
    parsed: null,
    attempts,
    ms: totalMs,
    status: last?.status ?? 0,
    error: last?.error ?? 'unreachable',
  };
}

/**
 * Backoff delay for a source with this many consecutive failures.
 * @param {number} consecutiveFailures
 * @returns {number} milliseconds
 */
export function retryDelayFor(consecutiveFailures = 0) {
  const index = Math.min(Math.max(0, Math.floor(consecutiveFailures)), RETRY_BACKOFF_MS.length - 1);
  return RETRY_BACKOFF_MS[index];
}

/**
 * Fetch and store a single source.
 * @param {import('./store.js').Store} store
 * @param {object} source
 * @param {{force:boolean}} options
 * @returns {Promise<object>}
 */
async function collectOne(store, source, options) {
  const meta = store.state.feeds[source.id] ?? {};

  // A source that keeps failing is retried on a widening ladder instead of
  // burning a request (and proxy quota) on every refresh cycle.
  const retryAtMs = Date.parse(meta.retryAfterAt ?? '');
  if (!options.force && Number.isFinite(retryAtMs) && Date.now() < retryAtMs) {
    return { sourceId: source.id, name: source.name, status: 'skipped', reason: 'backoff', added: 0, ms: 0 };
  }

  const ttl = meta.via === 'proxy' ? LIMITS.proxyCacheTtlMs : LIMITS.cacheTtlMs;
  const lastFetchMs = Date.parse(meta.lastFetchAt ?? '');
  const fresh = Number.isFinite(lastFetchMs) && Date.now() - lastFetchMs < ttl;

  if (!options.force && fresh && meta.status !== 'error') {
    return { sourceId: source.id, name: source.name, status: 'skipped', added: 0, ms: 0 };
  }

  const resolved = await resolveSource(source, {
    etag: options.force ? '' : meta.etag,
    lastModified: options.force ? '' : meta.lastModified,
  });

  if (!resolved.ok) {
    const delay = retryDelayFor(meta.consecutiveErrors ?? 0);
    const tried = resolved.attempts.length;
    const reason = tried > 1 ? `${resolved.error}（${tried} 条线路均失败）` : resolved.error;
    store.recordFetch(source.id, {
      ok: false,
      error: reason,
      retryAfterAt: new Date(Date.now() + delay).toISOString(),
    });
    return {
      sourceId: source.id,
      name: source.name,
      status: 'error',
      error: reason,
      retryInMs: delay,
      attempts: tried,
      added: 0,
      ms: resolved.ms,
    };
  }

  if (resolved.notModified) {
    store.recordFetch(source.id, {
      ok: true,
      notModified: true,
      itemCount: meta.itemCount ?? 0,
      etag: resolved.response.etag,
      lastModified: resolved.response.lastModified,
      via: resolved.via,
      usedUrl: resolved.url,
    });
    return { sourceId: source.id, name: source.name, status: 'cached', via: resolved.via, added: 0, ms: resolved.ms };
  }

  const parsed = resolved.parsed;
  const { added, updated } = store.ingest(source.id, parsed.items);
  store.recordFetch(source.id, {
    ok: true,
    itemCount: parsed.items.length,
    added,
    etag: resolved.via === 'direct' ? resolved.response.etag : '',
    lastModified: resolved.via === 'direct' ? resolved.response.lastModified : '',
    via: resolved.via,
    usedUrl: resolved.url,
  });

  return {
    sourceId: source.id,
    name: source.name,
    status: 'ok',
    added,
    updated,
    items: parsed.items.length,
    kind: parsed.kind,
    via: resolved.via,
    ms: resolved.ms,
  };
}

/**
 * Refresh every enabled source (or an explicit subset).
 * @param {import('./store.js').Store} store
 * @param {{force?:boolean, sourceIds?:string[]|null, concurrency?:number}} options
 * @returns {Promise<object>} run summary
 */
export async function refresh(store, options = {}) {
  if (inFlight) return inFlight;

  const force = Boolean(options.force);
  const wanted = new Set(options.sourceIds ?? []);
  const targets = store
    .sources()
    .filter((s) => s.enabled)
    .filter((s) => (wanted.size ? wanted.has(s.id) : true));

  const started = Date.now();
  const tasks = targets.map((source) => () => collectOne(store, source, { force }));

  inFlight = (async () => {
    const results = await pool(tasks, options.concurrency ?? LIMITS.concurrency);
    const summary = {
      startedAt: new Date(started).toISOString(),
      durationMs: Date.now() - started,
      requested: targets.length,
      ok: results.filter((r) => r.status === 'ok').length,
      cached: results.filter((r) => r.status === 'cached').length,
      skipped: results.filter((r) => r.status === 'skipped').length,
      failed: results.filter((r) => r.status === 'error').length,
      viaMirror: results.filter((r) => r.via === 'mirror' || r.via === 'proxy').length,
      added: results.reduce((sum, r) => sum + (r.added ?? 0), 0),
      updated: results.reduce((sum, r) => sum + (r.updated ?? 0), 0),
      errors: results.filter((r) => r.status === 'error').map((r) => ({ id: r.sourceId, name: r.name, error: r.error })),
    };
    store.recordRefresh(summary);
    store.prune({ maxAgeDays: 45 });
    store.trim();
    store.saveNow();
    inFlight = null;
    return summary;
  })();

  try {
    return await inFlight;
  } finally {
    inFlight = null;
  }
}

/** True while a refresh is running. */
export function isRefreshing() {
  return inFlight !== null;
}

/** Source definitions (used by the probe tool). */
export function allSources() {
  return SOURCES;
}
