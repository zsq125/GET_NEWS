/**
 * Dependency-free RSS 2.0 / Atom 1.0 / RDF reader.
 * A small tag extractor is enough for feeds; it degrades gracefully on
 * malformed XML instead of throwing, which is what aggregation needs.
 */

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  minus: '−',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  sbquo: '‚',
  bdquo: '„',
  middot: '·',
  bull: '•',
  dagger: '†',
  prime: '′',
  times: '×',
  divide: '÷',
  plusmn: '±',
  ne: '≠',
  le: '≤',
  ge: '≥',
  copy: '©',
  reg: '®',
  trade: '™',
  deg: '°',
  micro: 'µ',
  para: '¶',
  sect: '§',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
  rarr: '→',
  larr: '←',
  harr: '↔',
  rArr: '⇒',
  hearts: '♥',
  frac12: '½',
  frac14: '¼',
  frac34: '¾',
  star: '☆',
  check: '✓',
  shy: '',
  zwj: '',
  zwnj: '',
};

/**
 * Decode XML/HTML character references.
 * @param {string} input
 * @returns {string}
 */
export function decodeEntities(input) {
  if (!input) return '';
  return String(input).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,9});/g, (raw, body) => {
    if (body[0] === '#') {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const code = parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '';
      try {
        return String.fromCodePoint(code);
      } catch {
        return '';
      }
    }
    const hit = NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()];
    return hit === undefined ? raw : hit;
  });
}

/**
 * Remove markup from a feed field and normalise whitespace.
 * Entities are decoded before the tags are stripped, so escaped markup
 * (`&lt;p&gt;`) and stray CDATA markers can never leak into the UI text.
 * @param {string} html
 * @param {number} maxChars
 * @returns {string}
 */
export function stripHtml(html, maxChars = 0) {
  if (!html) return '';
  let text = String(html)
    .replace(/<!\[CDATA\[/gi, ' ')
    .replace(/\]\]>/g, ' ')
    .replace(/<\s*(script|style)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, ' ');
  text = decodeEntities(text)
    .replace(/<\s*br\s*\/?>/gi, ' ')
    .replace(/<\s*\/\s*(p|div|li|h[1-6]|tr|blockquote)\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ');
  text = decodeEntities(text)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (maxChars > 0 && text.length > maxChars) {
    text = `${text.slice(0, maxChars - 1).trimEnd()}…`;
  }
  return text;
}

/** Escape a raw string for use inside a RegExp. */
function esc(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Read the inner text of the first matching tag inside a block.
 * Handles CDATA sections, nested markup and attribute noise.
 * @param {string} block
 * @param {string[]} tags tag names, may contain a namespace colon
 * @returns {string} raw (still encoded) inner text, '' when absent
 */
function inner(block, tags) {
  for (const tag of tags) {
    const re = new RegExp(`<${esc(tag)}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${esc(tag)}\\s*>`, 'i');
    const m = re.exec(block);
    if (m && m[1].trim() !== '') return m[1].trim();
  }
  return '';
}

/**
 * Read a tag as plain text (CDATA unwrapped, entities decoded, markup stripped).
 * @param {string} block
 * @param {string[]} tags
 * @returns {string}
 */
function text(block, tags) {
  const raw = inner(block, tags);
  if (!raw) return '';
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(raw);
  const payload = cdata ? cdata[1] : raw;
  return stripHtml(payload);
}

/**
 * Read a link out of an RSS <link> or an Atom <link href=""> element.
 * @param {string} block
 * @returns {string}
 */
function link(block) {
  // Atom: prefer rel="alternate"
  const atomAlt = /<link\b[^>]*rel\s*=\s*["']alternate["'][^>]*>/i.exec(block);
  if (atomAlt) {
    const href = /href\s*=\s*["']([^"']+)["']/i.exec(atomAlt[0]);
    if (href) return decodeEntities(href[1].trim());
  }
  const anyHref = /<link\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*\/?>/i.exec(block);
  if (anyHref) return decodeEntities(anyHref[1].trim());
  const plain = text(block, ['link', 'guid', 'id']);
  if (plain && /^(https?:)?\/\//i.test(plain)) return plain;
  return plain;
}

/**
 * Parse a date field into a Date, tolerating RFC822, RFC3339 and loose ISO.
 * @param {string} block
 * @returns {Date|null}
 */
function date(block) {
  const candidates = [
    inner(block, ['pubDate']),
    inner(block, ['published']),
    inner(block, ['updated']),
    inner(block, ['dc:date']),
    inner(block, ['date']),
    inner(block, ['created']),
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    const value = decodeEntities(raw).trim();
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return new Date(ms);
    // "2026-01-02 03:04:05" (no timezone) -> treat as UTC
    const isoish = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)$/.exec(value);
    if (isoish) {
      const alt = Date.parse(`${isoish[1]}T${isoish[2]}Z`);
      if (Number.isFinite(alt)) return new Date(alt);
    }
  }
  return null;
}

/**
 * Parse an author-ish field.
 * @param {string} block
 * @returns {string}
 */
function author(block) {
  const dcCreator = text(block, ['dc:creator']);
  if (dcCreator) return dcCreator;
  const atomAuthor = inner(block, ['author']);
  if (atomAuthor) {
    const name = text(atomAuthor, ['name']);
    if (name) return name;
    const plain = stripHtml(atomAuthor);
    if (plain) return plain;
  }
  return text(block, ['author', 'creator']);
}

/**
 * Extract engagement hints when the feed exposes them (hnrss.org style).
 * @param {string} rawDescription
 * @returns {{points:number, comments:number}}
 */
export function extractEngagement(rawDescription) {
  const out = { points: 0, comments: 0 };
  if (!rawDescription) return out;
  const plain = stripHtml(rawDescription);
  const points = /points?\s*[:=]\s*(\d{1,6})/i.exec(plain);
  const comments = /(?:#|number of\s*)?comments?\s*[:=]\s*(\d{1,6})/i.exec(plain);
  if (points) out.points = Number(points[1]);
  if (comments) out.comments = Number(comments[1]);
  return out;
}

/**
 * Split a document into item blocks.
 * @param {string} xml
 * @returns {{kind:string, blocks:string[]}}
 */
function splitItems(xml) {
  const atomEntries = xml.match(/<entry\b[\s\S]*?<\/entry\s*>/gi);
  if (atomEntries && atomEntries.length) return { kind: 'atom', blocks: atomEntries };
  const rssItems = xml.match(/<item\b[\s\S]*?<\/item\s*>/gi);
  if (rssItems && rssItems.length) return { kind: 'rss', blocks: rssItems };
  return { kind: 'unknown', blocks: [] };
}

/**
 * Detect the document flavour for telemetry / debugging.
 * @param {string} xml
 * @returns {'atom'|'rss'|'rdf'|'json'|'unknown'}
 */
export function detectKind(xml) {
  const head = String(xml ?? '').trimStart();
  if (head.startsWith('{')) return 'json';
  if (/<rdf:RDF\b/i.test(xml)) return 'rdf';
  if (/<feed\b[^>]*xmlns\s*=\s*["'][^"']*Atom/i.test(xml) || /<feed\b/i.test(xml)) return 'atom';
  if (/<rss\b/i.test(xml)) return 'rss';
  return 'unknown';
}

/**
 * Parse a JSON feed document: JSON Feed 1.x, plus the rss2json.com envelope.
 * Both shapes are used as fallbacks when a feed cannot be reached directly.
 * @param {string} text
 * @param {{sourceId?:string, maxItems?:number, maxSummaryChars?:number}} options
 * @returns {{kind:string, title:string, siteUrl:string, items:Array<object>}}
 */
export function parseJsonFeed(text, options = {}) {
  const maxItems = options.maxItems ?? 60;
  const maxSummaryChars = options.maxSummaryChars ?? 600;
  const result = { kind: 'json', title: '', siteUrl: '', items: [] };
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return result;
  }
  if (!doc || typeof doc !== 'object') return result;

  const feed = doc.feed ?? doc;
  result.title = String(feed.title ?? '');
  result.siteUrl = String(feed.link ?? feed.home_page_url ?? feed.url ?? '');
  const list = Array.isArray(doc.items) ? doc.items : Array.isArray(feed.items) ? feed.items : [];

  for (const entry of list.slice(0, maxItems)) {
    if (!entry || typeof entry !== 'object') continue;
    const title = stripHtml(String(entry.title ?? ''));
    const link = String(entry.link ?? entry.url ?? entry.id ?? '').trim();
    const rawContent =
      entry.content_html ?? entry.content_text ?? entry.description ?? entry.summary ?? entry.content ?? '';
    const summary = typeof rawContent === 'string' ? stripHtml(rawContent, maxSummaryChars) : '';
    const dateRaw = entry.pubDate ?? entry.date_published ?? entry.published ?? entry.updated ?? entry.date_modified;
    const parsedDate = Date.parse(String(dateRaw ?? ''));
    const authors = Array.isArray(entry.authors)
      ? entry.authors
          .map((a) => (typeof a === 'string' ? a : a?.name ?? ''))
          .filter(Boolean)
          .join(', ')
      : String(entry.author ?? '');
    const categories = Array.isArray(entry.categories) ? entry.categories.map(String) : [];
    const engagement = extractEngagement(summary);

    result.items.push({
      title: title || summary.slice(0, 120) || '(untitled)',
      link,
      summary,
      publishedAt: Number.isFinite(parsedDate) ? new Date(parsedDate).toISOString() : new Date().toISOString(),
      publishedFallback: !Number.isFinite(parsedDate),
      author: String(authors).slice(0, 120),
      tags: categories.slice(0, 8),
      points: engagement.points,
      comments: engagement.comments,
      sourceId: options.sourceId ?? '',
    });
  }
  return result;
}

/**
 * Parse a feed document.
 * @param {string} xml raw feed text
 * @param {{sourceId?:string, maxItems?:number, maxSummaryChars?:number}} options
 * @returns {{kind:string, title:string, siteUrl:string, items:Array<object>}}
 */
export function parseFeed(xml, options = {}) {
  const maxItems = options.maxItems ?? 60;
  const maxSummaryChars = options.maxSummaryChars ?? 600;
  const result = { kind: 'unknown', title: '', siteUrl: '', items: [] };
  if (!xml || typeof xml !== 'string') return result;

  const doc = xml.replace(/^\uFEFF/, '').trim();
  result.kind = detectKind(doc);
  if (result.kind === 'json') return parseJsonFeed(doc, { ...options, sourceId: options.sourceId });
  const { blocks } = splitItems(doc);

  // Feed-level metadata: look at the part before the first item.
  const headEnd = blocks.length ? doc.indexOf(blocks[0]) : -1;
  const head = headEnd > 0 ? doc.slice(0, headEnd) : doc;
  const channelHead = /<channel\b[\s\S]*/i.exec(head)?.[0] ?? head;
  result.title = text(channelHead, ['title']);
  result.siteUrl = link(channelHead);

  const seen = new Set();
  for (const block of blocks.slice(0, maxItems)) {
    const title = text(block, ['title']).replace(/\s+/g, ' ').trim();
    let url = link(block);
    const rawDesc = inner(block, ['content:encoded', 'description', 'summary', 'content']);
    let summary = stripHtml(rawDesc, maxSummaryChars);

    // hnrss.org puts the real target inside the description: lift it out and
    // drop the "Article URL / Comments URL / Points" boilerplate.
    const hnTarget = /Article URL:\s*(https?:\/\/\S+)/i.exec(summary);
    if (hnTarget) {
      url = hnTarget[1].replace(/[.,;)]+$/, '');
      summary = summary
        .replace(/Article URL:\s*\S*/i, '')
        .replace(/Comments URL:\s*\S*/i, '')
        .replace(/Points:\s*\d+/i, '')
        .replace(/#?\s*Comments:\s*\d+/i, '')
        .replace(/\s+/g, ' ')
        .trim();
    }
    const published = date(block);
    const cats = [...block.matchAll(/<category\b[^>]*>([\s\S]*?)<\/category\s*>/gi)]
      .map((m) => stripHtml(m[1]))
      .filter(Boolean);
    const termCats = [...block.matchAll(/<category\b[^>]*term\s*=\s*["']([^"']+)["'][^>]*\/?>/gi)]
      .map((m) => decodeEntities(m[1]).trim())
      .filter(Boolean);
    const tags = [...new Set([...cats, ...termCats])].slice(0, 8);
    const engagement = extractEngagement(rawDesc);

    const item = {
      title: title || summary.slice(0, 120) || '(untitled)',
      link: url,
      summary,
      publishedAt: (published ?? new Date()).toISOString(),
      publishedFallback: published === null,
      author: author(block).slice(0, 120),
      tags,
      points: engagement.points,
      comments: engagement.comments,
      sourceId: options.sourceId ?? '',
    };
    if (!item.link && !item.title) continue;
    const key = `${item.link}|${item.title}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.items.push(item);
  }
  return result;
}
