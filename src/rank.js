/**
 * Ranking layer: heat scoring, cross-source grouping, filtering and paging.
 * Pure functions only, so the maths can be unit tested without a server.
 */

import { HEAT_WEIGHTS, RECENCY_TAU_HOURS } from './config.js';

/**
 * Normalise a title into a grouping key (cross-source de-duplication).
 * @param {string} title
 * @returns {string}
 */
export function titleKey(title) {
  if (!title) return '';
  const cleaned = String(title)
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[|—–\-:：·»«“”"'’‘()[\]{}<>《》【】!?！？,，.。;；~_/\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Keep a stable prefix so long headlines still group.
  return cleaned.slice(0, 90);
}

/**
 * Lowercase haystack for keyword matching.
 * @param {object} article
 * @returns {string}
 */
function haystack(article) {
  return `${article.title ?? ''} ${article.summary ?? ''} ${(article.tags ?? []).join(' ')}`.toLowerCase();
}

/**
 * Count keyword hits for an article. Title hits count double.
 * @param {object} article
 * @param {string[]} keywords lowercased active keywords
 * @returns {{hits:number, matched:string[]}}
 */
export function matchKeywords(article, keywords) {
  const hay = haystack(article);
  const title = String(article.title ?? '').toLowerCase();
  const matched = [];
  let score = 0;
  for (const word of keywords) {
    if (!word) continue;
    if (!hay.includes(word)) continue;
    matched.push(word);
    score += title.includes(word) ? 1 : 0.5;
  }
  return { hits: score, matched };
}

/**
 * Compute a 0..100 heat score.
 * @param {object} article normalised article
 * @param {{keywords?:string[], now?:number, weight?:number, engagement?:number}} options
 * @returns {{heat:number, parts:object}}
 */
export function computeHeat(article, options = {}) {
  const keywords = options.keywords ?? [];
  const now = options.now ?? Date.now();
  const weight = options.weight ?? 0.5;

  const publishedMs = Date.parse(article.publishedAt ?? '');
  const ageHours = Number.isFinite(publishedMs)
    ? Math.max(0, (now - publishedMs) / 3600000)
    : RECENCY_TAU_HOURS; // undated items are treated as one tau old
  const recency = HEAT_WEIGHTS.recency * Math.exp(-ageHours / RECENCY_TAU_HOURS);

  const authority = HEAT_WEIGHTS.authority * Math.max(0, Math.min(1, weight));

  const { hits, matched } = matchKeywords(article, keywords);
  const keywordScore = keywords.length ? HEAT_WEIGHTS.keyword * Math.min(1, hits / 2) : 0;

  const engagementRaw = options.engagement ?? 0;
  const engagement = HEAT_WEIGHTS.engagement * Math.min(1, Math.log10(1 + Math.max(0, engagementRaw)) / 2);

  // Additive 0..100 scale. The keyword component only exists once keywords are
  // subscribed, so enabling keywords can raise a score but never lower it.
  const raw = recency + authority + keywordScore + engagement;
  const heat = Math.max(0, Math.min(100, Math.round(raw)));

  return {
    heat,
    parts: {
      recency: Math.round(recency * 10) / 10,
      authority: Math.round(authority * 10) / 10,
      keyword: Math.round(keywordScore * 10) / 10,
      engagement: Math.round(engagement * 10) / 10,
      ageHours: Math.round(ageHours * 10) / 10,
      matched,
    },
  };
}

/**
 * Engagement proxy: HN points plus weighted comments.
 * @param {object} article
 * @returns {number}
 */
export function engagementValue(article) {
  const points = Number(article.points ?? 0) || 0;
  const comments = Number(article.comments ?? 0) || 0;
  return points + comments * 2;
}

/**
 * Group near-identical headlines coming from different sources.
 * The highest-heat member becomes the representative.
 * @param {Array<object>} scored
 * @returns {Array<object>}
 */
export function groupDuplicates(scored) {
  const groups = new Map();
  for (const item of scored) {
    const key = titleKey(item.title);
    const bucket = groups.get(key);
    if (!bucket) {
      groups.set(key, { ...item, alsoIn: [] });
      continue;
    }
    const current = bucket;
    const incoming = item;
    if (incoming.heat > current.heat) {
      groups.set(key, {
        ...incoming,
        alsoIn: [...current.alsoIn, { sourceId: current.sourceId, sourceName: current.sourceName, link: current.link }],
      });
    } else {
      current.alsoIn.push({ sourceId: incoming.sourceId, sourceName: incoming.sourceName, link: incoming.link });
    }
  }
  return [...groups.values()];
}

/**
 * Apply filters and sorting to a scored article list.
 * @param {Array<object>} scored
 * @param {object} options
 * @returns {Array<object>}
 */
export function filterItems(scored, options = {}) {
  const {
    category = 'all',
    language = 'all',
    minHeat = 0,
    timeRange = 'all',
    onlyKeywords = false,
    q = '',
    now = Date.now(),
  } = options;
  const needle = String(q ?? '').trim().toLowerCase();
  const cutoffHours =
    timeRange === '24h' ? 24 : timeRange === '3d' ? 72 : timeRange === '7d' ? 168 : timeRange === '30d' ? 720 : 0;
  const cutoff = cutoffHours ? now - cutoffHours * 3600000 : 0;

  return scored.filter((item) => {
    if (category !== 'all' && item.category !== category) return false;
    if (language !== 'all' && item.language !== language) return false;
    if (item.heat < minHeat) return false;
    if (onlyKeywords && !(item.parts.matched?.length > 0)) return false;
    if (cutoff) {
      const ms = Date.parse(item.publishedAt ?? '');
      if (!Number.isFinite(ms) || ms < cutoff) return false;
    }
    if (needle) {
      const hay = `${item.title} ${item.summary} ${item.sourceName} ${(item.tags ?? []).join(' ')}`.toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

/**
 * Sort a scored list.
 * @param {Array<object>} items
 * @param {'hybrid'|'time'|'heat'} sort
 * @returns {Array<object>}
 */
export function sortItems(items, sort = 'hybrid') {
  const byTime = (a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt);
  const copy = [...items];
  if (sort === 'time') return copy.sort(byTime);
  if (sort === 'heat') return copy.sort((a, b) => b.heat - a.heat || byTime(a, b));
  return copy.sort((a, b) => b.heat - a.heat || byTime(a, b));
}

/**
 * Full pipeline: score -> dedupe -> filter -> sort -> page.
 * @param {Array<object>} articles raw stored articles
 * @param {object} options
 * @returns {{items:Array<object>, total:number, page:number, pageSize:number, pages:number}}
 */
export function buildFeed(articles, options = {}) {
  const {
    keywords = [],
    sourceWeights = {},
    now = Date.now(),
    sort = 'hybrid',
    page = 1,
    pageSize = 20,
    dedupe = true,
  } = options;
  const activeKeywords = keywords.map((k) => String(k).toLowerCase()).filter(Boolean);

  const scored = articles.map((article) => {
    const weight = sourceWeights[article.sourceId] ?? 0.5;
    const { heat, parts } = computeHeat(article, {
      keywords: activeKeywords,
      now,
      weight,
      engagement: engagementValue(article),
    });
    return { ...article, heat, parts };
  });

  const grouped = dedupe ? groupDuplicates(scored) : scored;
  const filtered = filterItems(grouped, { ...options, now });
  const sorted = sortItems(filtered, sort);

  const size = Math.max(1, Math.min(100, Number(pageSize) || 20));
  const pages = Math.max(1, Math.ceil(sorted.length / size));
  const current = Math.max(1, Math.min(pages, Number(page) || 1));
  const start = (current - 1) * size;

  return {
    items: sorted.slice(start, start + size),
    total: sorted.length,
    page: current,
    pageSize: size,
    pages,
  };
}
