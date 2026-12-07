/**
 * JSON API surface. Kept separate from the HTTP server so routes can be
 * exercised by the self-test without binding a port.
 */

import { CATEGORY_LABELS, DEFAULT_SETTINGS, VERSION } from './config.js';
import { isRefreshing, refresh } from './collector.js';

/**
 * Parse an integer query value with bounds.
 * @param {string|null} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function int(value, fallback, min, max) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/**
 * Read and parse a JSON request body.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} limitBytes
 * @returns {Promise<object>}
 */
export function readJsonBody(req, limitBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return; // keep draining so the client can read our error reply
      size += chunk.length;
      if (size > limitBytes) {
        settled = true;
        const error = new Error(`payload too large (limit ${limitBytes} bytes)`);
        // @ts-expect-error - carried to the HTTP layer
        error.status = 413;
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        const error = new Error('invalid JSON body');
        // @ts-expect-error - carried to the HTTP layer
        error.status = 400;
        reject(error);
      }
    });
    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

/**
 * Build the OPML document for the current source selection (import into
 * Feedly / Inoreader / FreshRSS if you outgrow this app).
 * @param {import('./store.js').Store} store
 * @returns {string}
 */
function buildOpml(store) {
  const escape = (value) =>
    String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const groups = new Map();
  for (const source of store.sources()) {
    if (!source.enabled) continue;
    const label = CATEGORY_LABELS[source.category] ?? source.category;
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(source);
  }
  const outlines = [...groups.entries()]
    .map(([label, list]) => {
      const children = list
        .map(
          (s) =>
            `      <outline type="rss" text="${escape(s.name)}" title="${escape(s.name)}" xmlUrl="${escape(
              s.url,
            )}" htmlUrl="${escape(s.home ?? '')}" />`,
        )
        .join('\n');
      return `    <outline text="${escape(label)}" title="${escape(label)}">\n${children}\n    </outline>`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head>
    <title>Tiny AI RSS subscriptions</title>
    <dateCreated>${new Date().toUTCString()}</dateCreated>
  </head>
  <body>
${outlines}
  </body>
</opml>
`;
}

/**
 * Dispatch one API request.
 * @param {import('./store.js').Store} store
 * @param {string} method
 * @param {URL} url
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<{status:number, body:any, type?:string}>}
 */
export async function handleApi(store, method, url, req) {
  const route = url.pathname.replace(/\/+$/, '') || '/api';
  const q = url.searchParams;

  if (route === '/api/health' && method === 'GET') {
    return {
      status: 200,
      body: {
        ok: true,
        app: 'tiny-ai-rss',
        version: VERSION,
        uptimeSec: Math.round(process.uptime()),
        refreshing: isRefreshing(),
        articles: store.state.articles.length,
        node: process.version,
      },
    };
  }

  if (route === '/api/stats' && method === 'GET') {
    const stats = store.stats();
    return { status: 200, body: { ...stats, refreshing: isRefreshing(), categories: CATEGORY_LABELS } };
  }

  if (route === '/api/sources' && method === 'GET') {
    return { status: 200, body: { items: store.sources(), categories: CATEGORY_LABELS } };
  }

  if (route === '/api/sources' && (method === 'POST' || method === 'PUT')) {
    const body = await readJsonBody(req);

    // Add a user supplied feed: {name, url, category?, lang?, weight?}
    if (body.url || body.action === 'add') {
      try {
        const created = store.addSource(body);
        // Validate immediately so a typo is visible right away instead of at the
        // next scheduled crawl; a failed probe keeps the source but reports why.
        const summary = await refresh(store, { force: true, sourceIds: [created.id], concurrency: 1 });
        const failed = summary.errors[0]?.error ?? '';
        return {
          status: 200,
          body: {
            ok: true,
            source: store.source(created.id),
            probe: { items: summary.added + summary.updated, error: failed },
            warning: failed ? `已添加，但首次抓取失败：${failed}` : '',
          },
        };
      } catch (error) {
        return { status: 400, body: { error: error instanceof Error ? error.message : String(error) } };
      }
    }

    const id = String(body.id ?? '');
    const updated = store.setSourceEnabled(id, body.enabled !== false);
    if (!updated) return { status: 404, body: { error: `unknown source: ${id || '(empty)'}` } };
    return { status: 200, body: { ok: true, source: updated } };
  }

  if (route === '/api/sources' && method === 'DELETE') {
    const id = String(q.get('id') ?? '');
    if (!id) return { status: 400, body: { error: 'id is required' } };
    const builtIn = store.source(id);
    if (builtIn && !builtIn.custom) return { status: 400, body: { error: '内置信源不可删除，只能停用' } };
    if (!store.removeSource(id)) return { status: 404, body: { error: `unknown source: ${id}` } };
    return { status: 200, body: { ok: true, removed: id } };
  }

  if (route === '/api/articles' && method === 'GET') {
    const result = store.query({
      page: int(q.get('page'), 1, 1, 100000),
      pageSize: int(q.get('pageSize'), store.state.settings.pageSize, 1, 100),
      sort: ['hybrid', 'time', 'heat'].includes(String(q.get('sort'))) ? String(q.get('sort')) : undefined,
      category: q.get('category') ?? undefined,
      language: q.get('language') ?? undefined,
      minHeat: q.get('minHeat') ?? undefined,
      timeRange: q.get('timeRange') ?? undefined,
      onlyKeywords: q.get('onlyKeywords') ?? undefined,
      q: q.get('q') ?? '',
    });
    const keywords = (store.state.keywords ?? []).filter((k) => k.enabled !== false).map((k) => k.word);
    return {
      status: 200,
      body: {
        ...result,
        keywords,
        refreshedAt: store.state.lastRefreshAt,
        refreshing: isRefreshing(),
      },
    };
  }

  if (route === '/api/keywords' && method === 'GET') {
    return { status: 200, body: { items: store.state.keywords ?? [], mode: store.state.settings.keywordMode } };
  }

  if (route === '/api/keywords' && (method === 'PUT' || method === 'POST')) {
    const body = await readJsonBody(req);
    const replace = body.items ?? body.keywords;
    if (Array.isArray(replace)) {
      return { status: 200, body: { ok: true, items: store.setKeywords(replace) } };
    }
    // Single-word POST appends instead of replacing the whole list.
    if (body.word) {
      const current = store.state.keywords ?? [];
      return { status: 200, body: { ok: true, items: store.setKeywords([...current, { word: body.word }]) } };
    }
    return { status: 400, body: { error: 'items array or word string is required' } };
  }

  if (route === '/api/keywords' && method === 'DELETE') {
    const word = String(q.get('word') ?? '').trim().toLowerCase();
    if (!word) return { status: 400, body: { error: 'word is required' } };
    const next = (store.state.keywords ?? []).filter((k) => k.word.toLowerCase() !== word);
    const saved = store.setKeywords(next);
    return { status: 200, body: { ok: true, items: saved } };
  }

  if (route === '/api/settings' && method === 'GET') {
    return { status: 200, body: { settings: store.state.settings, defaults: DEFAULT_SETTINGS } };
  }

  if (route === '/api/settings' && (method === 'PUT' || method === 'POST')) {
    const body = await readJsonBody(req);
    const patch = {};
    if (['hybrid', 'time', 'heat'].includes(body.sort)) patch.sort = body.sort;
    if (Number.isFinite(Number(body.pageSize))) patch.pageSize = Math.min(100, Math.max(1, Number(body.pageSize)));
    if (['off', 'highlight', 'filter'].includes(body.keywordMode)) patch.keywordMode = body.keywordMode;
    if (Number.isFinite(Number(body.minHeat))) patch.minHeat = Math.min(100, Math.max(0, Number(body.minHeat)));
    if (typeof body.onlyEnabledSources === 'boolean') patch.onlyEnabledSources = body.onlyEnabledSources;
    if (typeof body.dedupeTitle === 'boolean') patch.dedupeTitle = body.dedupeTitle;
    if (typeof body.category === 'string') patch.category = body.category;
    if (typeof body.language === 'string') patch.language = body.language;
    if (Number.isFinite(Number(body.refreshMinutes))) {
      patch.refreshMinutes = Math.min(1440, Math.max(5, Number(body.refreshMinutes)));
    }
    const settings = store.setSettings(patch);
    return { status: 200, body: { ok: true, settings } };
  }

  if (route === '/api/refresh' && method === 'POST') {
    if (isRefreshing()) return { status: 202, body: { ok: true, busy: true, message: 'refresh already running' } };
    const body = await readJsonBody(req).catch(() => ({}));
    // `sources: ['id', ...]` retries only those feeds — handy for a source that
    // just came back online without spending the whole quota budget at once.
    const sourceIds = Array.isArray(body.sources) ? body.sources.map(String).slice(0, 60) : null;
    const summary = await refresh(store, { force: body.force !== false, sourceIds });
    return { status: 200, body: { ok: true, summary } };
  }

  if (route === '/api/opml' && method === 'GET') {
    return { status: 200, body: buildOpml(store), type: 'text/x-opml; charset=utf-8' };
  }

  if (route === '/api/export' && method === 'GET') {
    const payload = {
      exportedAt: new Date().toISOString(),
      settings: store.state.settings,
      keywords: store.state.keywords,
      sources: store.sources(),
    };
    return {
      status: 200,
      body: JSON.stringify(payload, null, 2),
      type: 'application/json; charset=utf-8',
    };
  }

  return { status: 404, body: { error: `no route for ${method} ${url.pathname}` } };
}
