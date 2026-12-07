/**
 * Tiny AI RSS - browser client (vanilla ES module, no build step).
 * Responsibilities: state, API calls, list rendering, pagination, keyword UI.
 */

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

const state = {
  page: 1,
  pageSize: 20,
  sort: 'hybrid',
  timeRange: 'all',
  category: 'all',
  language: 'all',
  minHeat: 0,
  onlyKeywords: false,
  q: '',
  keywords: [],
  keywordMode: 'highlight',
  dedupeTitle: true,
  onlyEnabledSources: true,
  total: 0,
  pages: 1,
  items: [],
  loading: false,
  busy: false,
  reloadQueued: false,
  categories: {},
  sources: [],
};

const SORT_LABELS = { hybrid: '综合热度', time: '最新优先', heat: '热度优先' };

/** How a feed was reached: direct, mirror host or public proxy. */
const VIA_LABELS = { mirror: '镜像', proxy: '代理' };
const SORT_HINTS = {
  hybrid: '热度 = 时间衰减 55% + 信源权重 20% + 关键词命中 15% + 互动量 10%',
  time: '严格按发布时间倒序，适合快速补齐最新动态',
  heat: '只按热度排序，适合挖掘长尾高价值内容',
};

/* ------------------------------ helpers ------------------------------ */

/**
 * Escape text for safe innerHTML interpolation.
 * @param {unknown} value
 * @returns {string}
 */
function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Escape a string for use inside a RegExp. */
function escRe(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Active (enabled) keywords in lower case. */
function activeKeywords() {
  return state.keywords.filter((k) => k.enabled !== false).map((k) => k.word.toLowerCase()).filter(Boolean);
}

/**
 * Escape text and wrap keyword hits in <mark>.
 * @param {string} text
 * @returns {string}
 */
function highlight(text) {
  const safe = esc(text ?? '');
  if (state.keywordMode === 'off') return safe;
  const words = activeKeywords();
  if (!words.length) return safe;
  const pattern = new RegExp(`(${words.map(escRe).join('|')})`, 'gi');
  return safe.replace(pattern, '<mark>$1</mark>');
}

/**
 * Relative time in Chinese.
 * @param {string} iso
 * @returns {string}
 */
function relTime(iso) {
  const ms = Date.parse(iso ?? '');
  if (!Number.isFinite(ms)) return '未知时间';
  const diff = Date.now() - ms;
  const min = Math.round(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hours = Math.round(min / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Date(ms).toLocaleDateString('zh-CN');
}

/**
 * Absolute timestamp for tooltips.
 * @param {string} iso
 * @returns {string}
 */
function absTime(iso) {
  const ms = Date.parse(iso ?? '');
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

/**
 * Fetch JSON with a friendly error path.
 * @param {string} url
 * @param {RequestInit} [options]
 * @returns {Promise<any>}
 */
async function api(url, options = {}) {
  const response = await fetch(url, {
    headers: options.body ? { 'content-type': 'application/json' } : undefined,
    ...options,
  });
  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = { error: text.slice(0, 200) };
  }
  if (!response.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`);
  return payload;
}

/**
 * Show a transient toast.
 * @param {string} message
 * @param {boolean} [isError]
 */
let toastTimer = null;
function toast(message, isError = false) {
  const node = $('#toast');
  node.textContent = message;
  node.classList.toggle('error', isError);
  node.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.hidden = true;
  }, 3200);
}

/* ------------------------------ loading ------------------------------ */

/** Pull persisted settings + keywords + source catalogue, then first page. */
async function bootstrap() {
  try {
    const [settingsPayload, keywordPayload, sourcePayload] = await Promise.all([
      api('/api/settings'),
      api('/api/keywords'),
      api('/api/sources'),
    ]);
    const s = settingsPayload.settings ?? {};
    state.sort = SORT_LABELS[s.sort] ? s.sort : 'hybrid';
    state.pageSize = Number(s.pageSize) || 20;
    state.keywordMode = s.keywordMode ?? 'highlight';
    state.minHeat = Number(s.minHeat) || 0;
    state.dedupeTitle = s.dedupeTitle !== false;
    state.onlyEnabledSources = s.onlyEnabledSources !== false;
    state.language = s.language ?? 'all';
    state.categories = sourcePayload.categories ?? {};
    state.sources = sourcePayload.items ?? [];
    state.keywords = keywordPayload.items ?? [];
  } catch (error) {
    toast(`初始化失败：${error.message}`, true);
  }

  syncControls();
  renderCategories();
  renderKeywords();
  await loadArticles();
}

/** Reflect state into the sidebar widgets. */
function syncControls() {
  $$('#sortChips .chip').forEach((button) => {
    button.classList.toggle('active', button.dataset.sort === state.sort);
  });
  $$('#timeChips .chip').forEach((button) => {
    button.classList.toggle('active', button.dataset.time === state.timeRange);
  });
  $('#sortHint').textContent = SORT_HINTS[state.sort] ?? '';
  $('#kwMode').value = state.keywordMode;
  $('#pageSize').value = String(state.pageSize);
  $('#minHeat').value = String(state.minHeat);
  $('#minHeatVal').textContent = String(state.minHeat);
  $('#language').value = state.language;
  $('#dedupeTitle').checked = state.dedupeTitle;
  $('#onlyEnabled').checked = state.onlyEnabledSources;
  $('#onlyKeywords').checked = state.onlyKeywords;
  const search = $('#search');
  if (search.value !== state.q) search.value = state.q;
}

/** Build the category chips from the API catalogue. */
function renderCategories() {
  const entries = [['all', '全部'], ...Object.entries(state.categories)];
  $('#catChips').innerHTML = entries
    .map(
      ([key, label]) =>
        `<button class="chip${key === state.category ? ' active' : ''}" data-cat="${esc(key)}">${esc(label)}</button>`,
    )
    .join('');
  $$('#catChips .chip').forEach((button) => {
    button.addEventListener('click', () => {
      state.category = button.dataset.cat;
      state.page = 1;
      renderCategories();
      loadArticles();
    });
  });
}

/** Save keyword list on the server. */
async function persistKeywords() {
  try {
    const payload = await api('/api/keywords', {
      method: 'PUT',
      body: JSON.stringify({ items: state.keywords }),
    });
    state.keywords = payload.items ?? state.keywords;
    renderKeywords();
    await loadArticles();
  } catch (error) {
    toast(`关键词保存失败：${error.message}`, true);
  }
}

/** Render the keyword subscription list. */
function renderKeywords() {
  const list = $('#kwList');
  if (!state.keywords.length) {
    list.innerHTML = '<li class="off"><span class="kw-word">暂无关键词</span></li>';
    return;
  }
  const seen = countKeywordHits();
  list.innerHTML = state.keywords
    .map(
      (keyword) => `
      <li class="${keyword.enabled === false ? 'off' : ''}" data-word="${esc(keyword.word)}">
        <span class="kw-word" title="点击启用/停用">${esc(keyword.word)}</span>
        <span class="kw-count" title="当前页命中条数">${seen[keyword.word.toLowerCase()] ?? 0}</span>
        <button class="kw-del" title="删除">✕</button>
      </li>`,
    )
    .join('');

  $$('#kwList li[data-word]').forEach((row) => {
    const word = row.dataset.word;
    row.querySelector('.kw-word').addEventListener('click', () => {
      const target = state.keywords.find((k) => k.word === word);
      if (!target) return;
      target.enabled = target.enabled === false;
      persistKeywords();
    });
    row.querySelector('.kw-del').addEventListener('click', () => {
      state.keywords = state.keywords.filter((k) => k.word !== word);
      persistKeywords();
    });
  });
}

/** Count how many visible items mention each keyword (current page). */
function countKeywordHits() {
  const counts = {};
  for (const keyword of state.keywords) {
    const word = keyword.word.toLowerCase();
    counts[word] = state.items.filter((item) =>
      `${item.title} ${item.summary}`.toLowerCase().includes(word),
    ).length;
  }
  return counts;
}

/* ------------------------------ article list ------------------------------ */

/** Fetch the current page from the API. */
async function loadArticles() {
  // A click during an in-flight request must not be dropped (and must not be
  // overwritten by the older response), so queue one follow-up render.
  if (state.loading) {
    state.reloadQueued = true;
    return;
  }
  state.loading = true;
  renderSkeleton();
  const params = new URLSearchParams({
    page: String(state.page),
    pageSize: String(state.pageSize),
    sort: state.sort,
    category: state.category,
    language: state.language,
    timeRange: state.timeRange,
    minHeat: String(state.minHeat),
    onlyKeywords: state.onlyKeywords ? '1' : '0',
    q: state.q,
  });
  try {
    const payload = await api(`/api/articles?${params.toString()}`);
    state.items = payload.items ?? [];
    state.total = payload.total ?? 0;
    state.pages = payload.pages ?? 1;
    state.page = payload.page ?? 1;
    renderList();
    renderPager();
    renderSummary(payload);
    renderKeywords();
  } catch (error) {
    $('#list').innerHTML = `<div class="empty">加载失败：${esc(error.message)}</div>`;
    $('#pager').innerHTML = '';
    toast(`加载失败：${error.message}`, true);
  } finally {
    state.loading = false;
    if (state.reloadQueued) {
      state.reloadQueued = false;
      loadArticles();
    }
  }
}

/** Placeholder cards while the request is in flight. */
function renderSkeleton() {
  $('#list').innerHTML = Array.from({ length: 5 }, () => '<div class="skeleton"></div>').join('');
}

/**
 * One article card.
 * @param {object} item
 * @returns {string}
 */
function cardHtml(item) {
  const hot = item.heat >= 70;
  const alsoIn = (item.alsoIn ?? [])
    .slice(0, 3)
    .map((other) => `<a href="${esc(other.link)}" target="_blank" rel="noreferrer">${esc(other.sourceName)}</a>`)
    .join('、');
  const matched = (item.parts?.matched ?? []).slice(0, 4);
  return `
    <article class="card${hot ? ' hot' : ''}">
      <div class="heatbar"></div>
      <div class="card-body">
        <h3 class="card-title">
          <a href="${esc(item.link)}" target="_blank" rel="noreferrer">${highlight(item.title)}</a>
        </h3>
        <div class="card-meta">
          <span class="badge cat-${esc(item.category)}">${esc(item.sourceName)}</span>
          <span class="badge heat" title="热度 = 时间 + 信源权重 + 关键词 + 互动">热度 ${esc(item.heat)}</span>
          <span title="${esc(absTime(item.publishedAt))}">${esc(relTime(item.publishedAt))}</span>
          ${item.author ? `<span>· ${esc(item.author)}</span>` : ''}
          ${item.points ? `<span>· ${esc(item.points)} 分</span>` : ''}
          ${item.comments ? `<span>· ${esc(item.comments)} 评论</span>` : ''}
          ${matched.length ? `<span class="tag">命中 ${esc(matched.join(', '))}</span>` : ''}
        </div>
        ${item.summary ? `<p class="card-summary">${highlight(item.summary)}</p>` : ''}
        ${alsoIn ? `<div class="also-in">同题另见：${alsoIn}</div>` : ''}
      </div>
    </article>`;
}

/** Render the list, or the empty state. */
function renderList() {
  const list = $('#list');
  if (!state.items.length) {
    list.innerHTML = `<div class="empty">当前条件下没有内容。<br />试试放宽时间范围、降低热度阈值，或点右上角「刷新」抓取最新文章。</div>`;
    return;
  }
  list.innerHTML = state.items.map(cardHtml).join('');
}

/**
 * Header summary line + active filter tags.
 * @param {object} payload
 */
function renderSummary(payload) {
  const from = state.total === 0 ? 0 : (state.page - 1) * state.pageSize + 1;
  const to = Math.min(state.total, state.page * state.pageSize);
  $('#summary').innerHTML = `共 <b>${state.total}</b> 条 · 显示第 <b>${from}-${to}</b> 条 · 第 <b>${state.page}</b>/${
    state.pages
  } 页 · 排序：${esc(SORT_LABELS[state.sort] ?? state.sort)}`;
  const tags = [];
  if (state.category !== 'all') tags.push(`分类：${state.categories[state.category] ?? state.category}`);
  if (state.timeRange !== 'all') tags.push(`时间：${state.timeRange}`);
  if (state.language !== 'all') tags.push(`语言：${state.language === 'zh' ? '中文' : '英文'}`);
  if (state.minHeat > 0) tags.push(`热度 ≥ ${state.minHeat}`);
  if (state.onlyKeywords) tags.push('仅关键词命中');
  if (state.q) tags.push(`搜索：${state.q}`);
  $('#activeFilters').innerHTML = tags.map((tag) => `<span class="tag">${esc(tag)}</span>`).join('');

  if (payload?.refreshedAt) {
    $('#stats').innerHTML = `<span>共 <b>${state.total}</b> 条</span><span>更新：${esc(relTime(payload.refreshedAt))}</span>`;
  }
}

/* ------------------------------ pagination ------------------------------ */

/**
 * Build the page number window with ellipses.
 * @param {number} current
 * @param {number} total
 * @returns {Array<number|string>}
 */
function pageWindow(current, total) {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const pages = new Set([1, total, current, current - 1, current + 1, current - 2, current + 2]);
  const sorted = [...pages].filter((p) => p >= 1 && p <= total).sort((a, b) => a - b);
  const out = [];
  let previous = 0;
  for (const page of sorted) {
    if (previous && page - previous > 1) out.push('…');
    out.push(page);
    previous = page;
  }
  return out;
}

/** Render pagination controls. */
function renderPager() {
  const pager = $('#pager');
  if (state.total === 0) {
    pager.innerHTML = '';
    return;
  }
  const buttons = [`<button data-page="${state.page - 1}" ${state.page <= 1 ? 'disabled' : ''}>上一页</button>`];
  for (const entry of pageWindow(state.page, state.pages)) {
    if (entry === '…') {
      buttons.push('<span class="ellipsis">…</span>');
    } else {
      buttons.push(
        `<button data-page="${entry}" class="${entry === state.page ? 'active' : ''}">${entry}</button>`,
      );
    }
  }
  buttons.push(
    `<button data-page="${state.page + 1}" ${state.page >= state.pages ? 'disabled' : ''}>下一页</button>`,
  );
  buttons.push(
    `<span class="jump">跳至 <input id="jumpInput" type="number" min="1" max="${state.pages}" value="${state.page}" /> / ${state.pages} 页</span>`,
  );
  pager.innerHTML = buttons.join('');

  $$('#pager button[data-page]').forEach((button) => {
    button.addEventListener('click', () => {
      const target = Number(button.dataset.page);
      if (!Number.isFinite(target) || target < 1 || target > state.pages || target === state.page) return;
      state.page = target;
      loadArticles();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });
  const jump = $('#jumpInput');
  if (jump) {
    jump.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      const target = Number(jump.value);
      if (Number.isFinite(target) && target >= 1 && target <= state.pages) {
        state.page = target;
        loadArticles();
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    });
  }
}

/* ------------------------------ actions ------------------------------ */

/** Force a server-side refresh, then reload the list. */
async function doRefresh() {
  if (state.busy) return;
  state.busy = true;
  const button = $('#refreshBtn');
  button.disabled = true;
  button.textContent = '抓取中…';
  try {
    const payload = await api('/api/refresh', { method: 'POST', body: JSON.stringify({ force: true }) });
    if (payload.busy) {
      // A background or concurrent crawl owns the lock: say so instead of
      // reporting a fake "0 added".
      toast('后台正在抓取，稍后再看结果');
      return;
    }
    const summary = payload.summary ?? {};
    toast(`抓取完成：新增 ${summary.added ?? 0} 条，成功 ${summary.ok ?? 0}/${summary.requested ?? 0} 个信源`);
    if (summary.errors?.length) {
      const names = summary.errors.slice(0, 3).map((e) => e.name).join('、');
      toast(`部分信源失败：${names}${summary.errors.length > 3 ? ' 等' : ''}`, true);
    }
    state.page = 1;
    await loadArticles();
    await loadSources();
  } catch (error) {
    toast(`抓取失败：${error.message}`, true);
  } finally {
    state.busy = false;
    button.disabled = false;
    button.textContent = '刷新';
  }
}

/** Load sources and render the health drawer. */
async function loadSources() {
  try {
    const payload = await api('/api/sources');
    state.sources = payload.items ?? [];
    state.categories = payload.categories ?? state.categories;
    populateSrcCategories();
    renderSources();
  } catch (error) {
    toast(`信源加载失败：${error.message}`, true);
  }
}

/** Render the source drawer rows. */
function renderSources() {
  const container = $('#sourceList');
  if (!container) return;
  const groups = new Map();
  for (const source of state.sources) {
    const label = state.categories[source.category] ?? source.category;
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(source);
  }
  const okCount = state.sources.filter((s) => s.status === 'ok' || s.status === 'cached').length;
  const errCount = state.sources.filter((s) => s.status === 'error').length;
  const header = `<p class="hint">共 ${state.sources.length} 个信源 · 正常 ${okCount} · 失败 ${errCount} · 已启用 ${
    state.sources.filter((s) => s.enabled).length
  }</p>`;
  container.innerHTML =
    header +
    [...groups.entries()]
      .map(([label, list]) => {
        const rows = list
          .map(
            (source) => `
        <div class="source-row">
          <div>
            <div class="source-name"><span class="dot ${esc(source.status)}"></span>${esc(source.name)}${
              source.custom ? ' <span class="badge">自定义</span>' : ''
            }</div>
            <div class="source-meta">
              <span>${esc(source.lang === 'zh' ? '中文' : '英文')}</span>
              <span>权重 ${esc(source.weight)}</span>
              <span>${source.itemCount ? `${esc(source.itemCount)} 条` : '未抓取'}</span>
              ${VIA_LABELS[source.via] ? `<span class="via-badge" title="${esc(source.usedUrl || '')}">${esc(VIA_LABELS[source.via])}</span>` : ''}
              ${source.lastFetchAt ? `<span>${esc(relTime(source.lastFetchAt))}</span>` : ''}
              ${source.lastError ? `<span class="err">${esc(source.lastError)}</span>` : ''}
              ${source.note ? `<span class="note">${esc(source.note)}</span>` : ''}
            </div>
          </div>
          <div class="source-actions">
            <button class="switch ${source.enabled ? 'on' : ''}" data-id="${esc(source.id)}" title="启用/停用"></button>
            ${source.custom ? `<button class="src-del" data-del="${esc(source.id)}" title="删除该自定义信源">✕</button>` : ''}
          </div>
        </div>`,
          )
          .join('');
        return `<h3 class="hint" style="margin:12px 0 6px">${esc(label)}</h3>${rows}`;
      })
      .join('');

  $$('#sourceList .switch').forEach((button) => {
    button.addEventListener('click', async () => {
      const id = button.dataset.id;
      const enabled = !button.classList.contains('on');
      try {
        await api('/api/sources', { method: 'POST', body: JSON.stringify({ id, enabled }) });
        button.classList.toggle('on', enabled);
        await loadSources();
        await loadArticles();
      } catch (error) {
        toast(`信源切换失败：${error.message}`, true);
      }
    });
  });

  $$('#sourceList .src-del').forEach((button) => {
    button.addEventListener('click', async () => {
      const id = button.dataset.del;
      if (!window.confirm('删除这个自定义信源及其已抓到的内容？')) return;
      try {
        await api(`/api/sources?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
        toast('已删除该信源');
        await loadSources();
        await loadArticles();
      } catch (error) {
        toast(`删除失败：${error.message}`, true);
      }
    });
  });
}

/** Fill the category select of the "add source" form. */
function populateSrcCategories() {
  const select = $('#srcCat');
  if (!select) return;
  const entries = Object.entries(state.categories);
  select.innerHTML = entries.map(([key, label]) => `<option value="${esc(key)}">${esc(label)}</option>`).join('');
  if (entries.some(([key]) => key === 'custom')) select.value = 'custom';
}

/** Wire the "add custom source" form. */
function wireSourceForm() {
  populateSrcCategories();
  const form = $('#srcForm');
  if (!form) return;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = $('#srcName').value.trim();
    const url = $('#srcUrl').value.trim();
    if (!name || !url) {
      toast('请填写名称和 RSS 地址', true);
      return;
    }
    const button = form.querySelector('button[type="submit"]');
    const label = button.textContent;
    button.disabled = true;
    button.textContent = '校验中…';
    try {
      const payload = await api('/api/sources', {
        method: 'POST',
        body: JSON.stringify({
          name,
          url,
          category: $('#srcCat').value,
          lang: $('#srcLang').value,
          weight: Number($('#srcWeight').value),
        }),
      });
      if (payload?.warning) {
        toast(payload.warning, true);
      } else {
        toast(`已添加「${payload?.source?.name ?? name}」，抓到 ${payload?.probe?.items ?? 0} 条`);
      }
      $('#srcName').value = '';
      $('#srcUrl').value = '';
      await loadSources();
      await loadArticles();
    } catch (error) {
      toast(`添加失败：${error.message}`, true);
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  });
}

/** Persist a settings patch and reload the list. */
async function saveSettings(patch) {
  try {
    await api('/api/settings', { method: 'PUT', body: JSON.stringify(patch) });
  } catch (error) {
    toast(`设置保存失败：${error.message}`, true);
  }
}

/* ------------------------------ wiring ------------------------------ */

/** Debounce helper. */
function debounce(fn, delay = 320) {
  let timer = null;
  return (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => fn(...args), delay);
  };
}

/** Attach every UI listener. */
function wire() {
  $$('#sortChips .chip').forEach((button) => {
    button.addEventListener('click', () => {
      state.sort = button.dataset.sort;
      state.page = 1;
      syncControls();
      saveSettings({ sort: state.sort });
      loadArticles();
    });
  });

  $$('#timeChips .chip').forEach((button) => {
    button.addEventListener('click', () => {
      state.timeRange = button.dataset.time;
      state.page = 1;
      syncControls();
      loadArticles();
    });
  });

  $('#kwForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const input = $('#kwInput');
    const word = input.value.trim();
    if (!word) return;
    if (state.keywords.some((k) => k.word.toLowerCase() === word.toLowerCase())) {
      toast('该关键词已订阅');
      return;
    }
    state.keywords.push({ word, enabled: true });
    input.value = '';
    persistKeywords();
  });

  $('#kwMode').addEventListener('change', (event) => {
    state.keywordMode = event.target.value;
    saveSettings({ keywordMode: state.keywordMode });
    loadArticles();
  });

  $('#onlyKeywords').addEventListener('change', (event) => {
    state.onlyKeywords = event.target.checked;
    state.page = 1;
    loadArticles();
  });

  $('#pageSize').addEventListener('change', (event) => {
    state.pageSize = Number(event.target.value) || 20;
    state.page = 1;
    saveSettings({ pageSize: state.pageSize });
    loadArticles();
  });

  $('#minHeat').addEventListener('input', (event) => {
    state.minHeat = Number(event.target.value);
    $('#minHeatVal').textContent = String(state.minHeat);
  });
  $('#minHeat').addEventListener('change', () => {
    state.page = 1;
    saveSettings({ minHeat: state.minHeat });
    loadArticles();
  });

  $('#language').addEventListener('change', (event) => {
    state.language = event.target.value;
    state.page = 1;
    saveSettings({ language: state.language });
    loadArticles();
  });

  $('#dedupeTitle').addEventListener('change', (event) => {
    state.dedupeTitle = event.target.checked;
    saveSettings({ dedupeTitle: state.dedupeTitle });
    loadArticles();
  });

  $('#onlyEnabled').addEventListener('change', (event) => {
    state.onlyEnabledSources = event.target.checked;
    saveSettings({ onlyEnabledSources: state.onlyEnabledSources });
    loadArticles();
  });

  const search = $('#search');
  const runSearch = debounce(() => {
    state.q = search.value.trim();
    state.page = 1;
    loadArticles();
  }, 300);
  search.addEventListener('input', runSearch);
  search.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      search.value = '';
      state.q = '';
      state.page = 1;
      loadArticles();
    }
  });
  $('#searchClear').addEventListener('click', () => {
    search.value = '';
    state.q = '';
    state.page = 1;
    loadArticles();
    search.focus();
  });

  $('#refreshBtn').addEventListener('click', doRefresh);
  $('#sourcesBtn').addEventListener('click', async () => {
    $('#drawer').hidden = false;
    await loadSources();
  });
  $('#drawerClose').addEventListener('click', () => {
    $('#drawer').hidden = true;
  });
  $('#drawer').addEventListener('click', (event) => {
    if (event.target.id === 'drawer') $('#drawer').hidden = true;
  });

  document.addEventListener('keydown', (event) => {
    const tag = document.activeElement?.tagName ?? '';
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(tag);
    if (event.key === '/' && !typing) {
      event.preventDefault();
      search.focus();
    }
    if (event.key === 'r' && !typing && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      doRefresh();
    }
    if (event.key === 'Escape' && !$('#drawer').hidden) {
      $('#drawer').hidden = true;
    }
  });
}

/** Entry point. */
async function main() {
  wire();
  await bootstrap();
  wireSourceForm();
  const health = await api('/api/health').catch(() => null);
  if (health) $('#version').textContent = `v${health.version} · Node ${health.node}`;
  // Gentle auto-reload so long-lived tabs stay fresh without hammering the API.
  setInterval(() => {
    if (document.visibilityState === 'visible' && !state.loading) loadArticles();
  }, 5 * 60 * 1000);
}

main();
