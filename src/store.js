/**
 * Persistence layer: one JSON document, atomic writes, debounced flushes.
 * Keeping everything in memory keeps the page instant; the JSON file only
 * makes restarts cheap (no full re-crawl on boot).
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CATEGORY_LABELS, DEFAULT_KEYWORDS, DEFAULT_SETTINGS, LIMITS, SOURCES, VERSION } from './config.js';
import { buildFeed } from './rank.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.join(ROOT, 'data');

/**
 * Stable article id from link (or title + source).
 * @param {string} link
 * @param {string} title
 * @param {string} sourceId
 * @returns {string}
 */
export function articleId(link, title, sourceId) {
  const base = link ? normalizeUrl(link) : `${sourceId}::${title}`;
  return createHash('sha1').update(base).digest('hex').slice(0, 16);
}

/**
 * Normalise a URL: drop tracking params, fragments and trailing slashes.
 * @param {string} url
 * @returns {string}
 */
export function normalizeUrl(url) {
  if (!url) return '';
  const raw = String(url).trim();
  try {
    const parsed = new URL(raw);
    const drop = [];
    for (const key of parsed.searchParams.keys()) {
      if (/^(utm_|ref$|ref_|source$|fbclid$|gclid$|mc_cid$|mc_eid$|spm$|from$)/i.test(key)) drop.push(key);
    }
    for (const key of drop) parsed.searchParams.delete(key);
    parsed.hash = '';
    let out = parsed.toString();
    if (out.endsWith('/') && parsed.pathname !== '/') out = out.slice(0, -1);
    return out;
  } catch {
    return raw.replace(/#.*$/, '').replace(/\/$/, '');
  }
}

/** Empty in-memory state. */
function emptyState() {
  return {
    version: VERSION,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastRefreshAt: '',
    lastRefreshSummary: null,
    settings: { ...DEFAULT_SETTINGS },
    keywords: DEFAULT_KEYWORDS.map((k) => ({ ...k })),
    sourceStates: {},
    customSources: [],
    feeds: {},
    articles: [],
  };
}

export class Store {
  /**
   * @param {{dataDir?:string}} [options] override the storage directory (used by tests)
   */
  constructor(options = {}) {
    this.state = emptyState();
    this.startedAt = new Date().toISOString();
    this.index = new Map();
    this.timer = null;
    this.writePending = false;
    this.dataDir = options.dataDir ?? DATA_DIR;
    this.dataFile = path.join(this.dataDir, 'state.json');
  }

  /** Load persisted state (tolerating a missing or corrupt file). */
  load() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    if (fs.existsSync(this.dataFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.dataFile, 'utf8'));
        this.state = {
          ...emptyState(),
          ...parsed,
          settings: { ...DEFAULT_SETTINGS, ...(parsed.settings ?? {}) },
          keywords: Array.isArray(parsed.keywords) && parsed.keywords.length ? parsed.keywords : emptyState().keywords,
          articles: Array.isArray(parsed.articles) ? parsed.articles : [],
          feeds: parsed.feeds && typeof parsed.feeds === 'object' ? parsed.feeds : {},
          sourceStates: parsed.sourceStates && typeof parsed.sourceStates === 'object' ? parsed.sourceStates : {},
          customSources: Array.isArray(parsed.customSources)
            ? parsed.customSources.filter((s) => s && typeof s.id === 'string' && typeof s.url === 'string')
            : [],
        };
      } catch (error) {
        // Corrupt file: keep a backup and start clean rather than crash.
        const backup = `${this.dataFile}.corrupt-${Date.now()}`;
        try {
          fs.renameSync(this.dataFile, backup);
        } catch {
          /* ignore */
        }
        this.state = emptyState();
        this.lastError = `state.json unreadable (${error.message}); started empty`;
      }
    }
    this.reindex();
    this.clampFutureDates();
    this.trim();
    return this;
  }

  /**
   * Repair articles stored before the ingest-side clamp, so a stale future date
   * cannot pin an item above genuinely fresh news.
   * @returns {number} how many articles were corrected
   */
  clampFutureDates() {
    const ceiling = Date.now() + 10 * 60 * 1000;
    let fixed = 0;
    for (const article of this.state.articles) {
      const published = Date.parse(article?.publishedAt ?? '');
      if (Number.isFinite(published) && published > ceiling) {
        article.publishedAt = article.firstSeenAt ?? new Date().toISOString();
        article.dateClamped = true;
        fixed += 1;
      }
    }
    return fixed;
  }

  /** Rebuild the id index from the article array. */
  reindex() {
    this.index = new Map();
    for (const article of this.state.articles) {
      if (article?.id) this.index.set(article.id, article);
    }
  }

  /** Keep the run bounded in memory and on disk. */
  trim() {
    const max = LIMITS.maxArticles;
    if (this.state.articles.length <= max) return 0;
    const sorted = [...this.state.articles].sort(
      (a, b) => Date.parse(b.publishedAt ?? 0) - Date.parse(a.publishedAt ?? 0),
    );
    const kept = sorted.slice(0, max);
    this.state.articles = kept;
    this.index = new Map(kept.map((a) => [a.id, a]));
    return sorted.length - kept.length;
  }

  /** Every source: the built-in catalogue plus the user's own feeds. */
  allSourceDefinitions() {
    return [...SOURCES, ...(this.state.customSources ?? [])];
  }

  /** Source catalogue merged with persisted on/off state and fetch telemetry. */
  sources() {
    return this.allSourceDefinitions().map((source) => {
      const meta = this.state.feeds[source.id] ?? {};
      const override = this.state.sourceStates[source.id];
      return {
        ...source,
        custom: Boolean(source.custom),
        enabled: typeof override === 'boolean' ? override : source.enabled,
        status: meta.status ?? 'idle',
        lastFetchAt: meta.lastFetchAt ?? '',
        lastOkAt: meta.lastOkAt ?? '',
        lastError: meta.lastError ?? '',
        itemCount: meta.itemCount ?? 0,
        totalSeen: meta.totalSeen ?? 0,
        consecutiveErrors: meta.consecutiveErrors ?? 0,
        via: meta.via ?? '',
        usedUrl: meta.usedUrl ?? '',
        retryAfterAt: meta.retryAfterAt ?? '',
      };
    });
  }

  /** Look up one source definition by id. */
  source(id) {
    return this.sources().find((s) => s.id === id) ?? null;
  }

  /** Map of sourceId -> authority weight (built-in and custom). */
  weights() {
    const map = {};
    for (const source of this.allSourceDefinitions()) map[source.id] = source.weight;
    return map;
  }

  /**
   * Register a user supplied feed.
   * Throws with a user facing message when the input is unusable.
   * @param {{name?:string, url?:string, category?:string, lang?:string, weight?:number|string}} input
   * @returns {object} the created source
   */
  addSource(input = {}) {
    const name = String(input.name ?? '').trim().slice(0, 60);
    const rawUrl = String(input.url ?? '').trim().slice(0, 500);
    if (!name) throw new Error('请填写信源名称');
    if (!/^https?:\/\//i.test(rawUrl)) throw new Error('RSS 地址需以 http:// 或 https:// 开头');

    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('RSS 地址格式不正确');
    }
    if (!parsed.hostname.includes('.')) throw new Error('RSS 地址缺少有效域名');

    const category = Object.keys(CATEGORY_LABELS).includes(String(input.category))
      ? String(input.category)
      : 'custom';
    const weight = Math.min(1, Math.max(0.1, Number(input.weight) || 0.6));
    const lang = String(input.lang) === 'zh' ? 'zh' : 'en';
    const custom = this.state.customSources ?? [];
    if (custom.length >= LIMITS.maxCustomSources) {
      throw new Error(`自定义信源最多 ${LIMITS.maxCustomSources} 个`);
    }
    const duplicate = this.sources().find(
      (s) => s.url.toLowerCase() === rawUrl.toLowerCase() || s.name.toLowerCase() === name.toLowerCase(),
    );
    if (duplicate) throw new Error(`已订阅过：${duplicate.name}`);

    const id = `custom-${createHash('sha1').update(rawUrl.toLowerCase()).digest('hex').slice(0, 10)}`;
    const entry = {
      id,
      name,
      url: rawUrl,
      home: parsed.origin,
      category,
      lang,
      weight,
      enabled: true,
      custom: true,
      note: '我添加的信源',
    };
    this.state.customSources = [...custom, entry];
    this.state.sourceStates[id] = true;
    this.saveSoon();
    return this.source(id);
  }

  /**
   * Remove a user supplied feed and its articles. Built-in sources are kept.
   * @param {string} id
   * @returns {boolean} true when something was removed
   */
  removeSource(id) {
    const custom = this.state.customSources ?? [];
    if (!custom.some((s) => s.id === id)) return false;
    this.state.customSources = custom.filter((s) => s.id !== id);
    delete this.state.sourceStates[id];
    delete this.state.feeds[id];
    const before = this.state.articles.length;
    this.state.articles = this.state.articles.filter((a) => a.sourceId !== id);
    if (this.state.articles.length !== before) this.reindex();
    this.saveSoon();
    return true;
  }

  /**
   * Insert parsed items for one source.
   * @param {string} sourceId
   * @param {Array<object>} items
   * @returns {{added:number, updated:number, skipped:number}}
   */
  ingest(sourceId, items) {
    const source = this.source(sourceId);
    if (!source) return { added: 0, updated: 0, skipped: 0 };
    let added = 0;
    let updated = 0;
    let skipped = 0;
    const nowIso = new Date().toISOString();

    for (const item of items) {
      const link = normalizeUrl(item.link ?? '');
      if (!link && !item.title) {
        skipped += 1;
        continue;
      }
      const id = articleId(link, item.title, sourceId);
      const existing = this.index.get(id);
      if (existing) {
        // Refresh volatile fields, keep the original firstSeenAt.
        existing.points = Math.max(existing.points ?? 0, item.points ?? 0);
        existing.comments = Math.max(existing.comments ?? 0, item.comments ?? 0);
        if (item.summary && (item.summary.length > (existing.summary ?? '').length)) existing.summary = item.summary;
        existing.lastSeenAt = nowIso;
        updated += 1;
        continue;
      }
      // Feeds occasionally date items in the future (wrong timezone in the
      // publisher's template, or pre-scheduled posts). Trusting that would park
      // them above genuinely fresh news forever, so cap it at "now".
      const rawPublished = Date.parse(item.publishedAt ?? '');
      const skewMs = 10 * 60 * 1000;
      let publishedAt = item.publishedAt ?? nowIso;
      let dateClamped = false;
      if (Number.isFinite(rawPublished) && rawPublished > Date.now() + skewMs) {
        publishedAt = nowIso;
        dateClamped = true;
      }
      const article = {
        id,
        title: item.title,
        link,
        summary: item.summary ?? '',
        author: item.author ?? '',
        tags: Array.isArray(item.tags) ? item.tags : [],
        points: item.points ?? 0,
        comments: item.comments ?? 0,
        publishedAt,
        publishedFallback: Boolean(item.publishedFallback),
        dateClamped,
        firstSeenAt: nowIso,
        lastSeenAt: nowIso,
        sourceId,
        sourceName: source.name,
        category: source.category,
        language: source.lang,
      };
      this.state.articles.push(article);
      this.index.set(id, article);
      added += 1;
    }
    return { added, updated, skipped };
  }

  /**
   * Persist fetch telemetry for one source.
   * @param {string} sourceId
   * @param {{ok:boolean, error?:string, itemCount?:number, etag?:string, lastModified?:string, notModified?:boolean, via?:string, usedUrl?:string, added?:number, retryAfterAt?:string}} result
   */
  recordFetch(sourceId, result) {
    const prev = this.state.feeds[sourceId] ?? {};
    const nowIso = new Date().toISOString();
    const errors = result.ok ? 0 : (prev.consecutiveErrors ?? 0) + 1;
    this.state.feeds[sourceId] = {
      ...prev,
      lastFetchAt: nowIso,
      lastOkAt: result.ok ? nowIso : prev.lastOkAt ?? '',
      status: result.ok ? (result.notModified ? 'cached' : 'ok') : 'error',
      lastError: result.ok ? '' : String(result.error ?? 'unknown error').slice(0, 200),
      itemCount: result.itemCount ?? prev.itemCount ?? 0,
      totalSeen: (prev.totalSeen ?? 0) + (result.added ?? 0),
      consecutiveErrors: errors,
      etag: result.etag || prev.etag || '',
      lastModified: result.lastModified || prev.lastModified || '',
      via: result.via ?? prev.via ?? '',
      usedUrl: result.usedUrl || prev.usedUrl || '',
      retryAfterAt: result.ok ? '' : result.retryAfterAt ?? prev.retryAfterAt ?? '',
    };
  }

  /**
   * Query the aggregated feed.
   * @param {object} query
   * @returns {{items:Array<object>, total:number, page:number, pageSize:number, pages:number}}
   */
  query(query = {}) {
    const settings = { ...this.state.settings, ...(query.settings ?? {}) };
    const enabledSet = new Set(this.sources().filter((s) => s.enabled).map((s) => s.id));
    const pool = settings.onlyEnabledSources
      ? this.state.articles.filter((a) => enabledSet.has(a.sourceId))
      : this.state.articles;
    const keywords = (this.state.keywords ?? []).filter((k) => k.enabled !== false).map((k) => k.word);

    return buildFeed(pool, {
      keywords,
      sourceWeights: this.weights(),
      sort: query.sort ?? settings.sort,
      page: query.page ?? 1,
      pageSize: query.pageSize ?? settings.pageSize,
      dedupe: settings.dedupeTitle,
      category: query.category ?? settings.category ?? 'all',
      language: query.language ?? settings.language ?? 'all',
      minHeat: Number(query.minHeat ?? settings.minHeat ?? 0),
      timeRange: query.timeRange ?? 'all',
      onlyKeywords: String(query.onlyKeywords ?? '') === '1' || query.onlyKeywords === true,
      q: query.q ?? '',
      keywordMode: settings.keywordMode,
    });
  }

  /** Aggregate counters for the dashboard header. */
  stats() {
    const sources = this.sources();
    const byCategory = {};
    for (const article of this.state.articles) {
      byCategory[article.category] = (byCategory[article.category] ?? 0) + 1;
    }
    const now = Date.now();
    const last24h = this.state.articles.filter((a) => now - Date.parse(a.publishedAt) < 86400000).length;
    const okSources = sources.filter((s) => s.status === 'ok' || s.status === 'cached').length;
    return {
      articles: this.state.articles.length,
      last24h,
      sources: sources.length,
      enabledSources: sources.filter((s) => s.enabled).length,
      okSources,
      errorSources: sources.filter((s) => s.status === 'error').length,
      byCategory,
      keywords: (this.state.keywords ?? []).filter((k) => k.enabled !== false).length,
      lastRefreshAt: this.state.lastRefreshAt,
      lastRefreshSummary: this.state.lastRefreshSummary,
      startedAt: this.startedAt,
      dataFile: path.relative(ROOT, this.dataFile),
      uptimeSec: Math.round(process.uptime()),
    };
  }

  /** Merge a settings patch. */
  setSettings(patch = {}) {
    this.state.settings = { ...this.state.settings, ...patch };
    this.saveSoon();
    return this.state.settings;
  }

  /**
   * Replace the keyword list.
   * @param {Array<{word:string, enabled?:boolean}>|string[]} list
   */
  setKeywords(list) {
    const normalised = [];
    const seen = new Set();
    for (const entry of Array.isArray(list) ? list : []) {
      const word = String(typeof entry === 'string' ? entry : entry?.word ?? '').trim();
      if (!word || word.length > 40) continue;
      const key = word.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      normalised.push({ word, enabled: typeof entry === 'object' && entry.enabled === false ? false : true });
    }
    this.state.keywords = normalised.slice(0, 60);
    this.saveSoon();
    return this.state.keywords;
  }

  /** Turn a source on or off. */
  setSourceEnabled(id, enabled) {
    if (!this.allSourceDefinitions().some((s) => s.id === id)) return null;
    this.state.sourceStates[id] = Boolean(enabled);
    this.saveSoon();
    return this.source(id);
  }

  /** Remove one day-old-plus noise when the corpus explodes (called after refresh). */
  prune({ maxAgeDays = 45 } = {}) {
    const cutoff = Date.now() - maxAgeDays * 86400000;
    const before = this.state.articles.length;
    this.state.articles = this.state.articles.filter((a) => {
      const ms = Date.parse(a.publishedAt ?? a.firstSeenAt ?? 0);
      return !Number.isFinite(ms) || ms >= cutoff;
    });
    if (this.state.articles.length !== before) this.reindex();
    return before - this.state.articles.length;
  }

  /** Serialise the whole state to disk atomically. */
  saveNow() {
    this.writePending = false;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      this.state.updatedAt = new Date().toISOString();
      const payload = JSON.stringify(this.state);
      const tmp = `${this.dataFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, this.dataFile);
      return true;
    } catch (error) {
      this.lastError = `save failed: ${error.message}`;
      return false;
    }
  }

  /** Debounced save. */
  saveSoon(delayMs = 800) {
    if (this.timer) return;
    this.writePending = true;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.saveNow();
    }, delayMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  /** Mark a refresh run in state. */
  recordRefresh(summary) {
    this.state.lastRefreshAt = new Date().toISOString();
    this.state.lastRefreshSummary = summary;
    this.saveSoon();
  }
}
