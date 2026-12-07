/**
 * Static configuration: source catalog, runtime defaults, ranking weights.
 * The catalog is intentionally data-only so it can be swapped without touching logic.
 */

export const APP_NAME = 'Tiny AI RSS';
export const VERSION = '1.0.0';

/** Ranking weights. Their sum is the maximum heat score (100). */
export const HEAT_WEIGHTS = {
  recency: 55,
  authority: 20,
  keyword: 15,
  engagement: 10,
};

/** Recency decay constant in hours: one tau after publication ~37% of the recency points remain. */
export const RECENCY_TAU_HOURS = 42;

/** Shown in the source drawer when a feed keeps failing. */
export const NETWORK_HINT = '当前网络不可达（可能需要代理），可稍后重试或在信源面板关闭';

/**
 * Last-resort fetch templates. `{url}` is replaced with the percent-encoded feed URL.
 * The first returns JSON (rss2json), the second returns the raw document.
 * They are only tried after the direct URL and every mirror have failed, so healthy
 * feeds never pay for them.
 */
export const PROXY_TEMPLATES = [
  'https://api.rss2json.com/v1/api.json?rss_url={url}',
  'https://api.cors.lol/?url={url}',
];

/**
 * Source catalog.
 * id       - stable slug used by the API and the settings file
 * category - official | media | community | academic | newsletter | cn
 * weight   - 0..1 authority factor used by the heat formula
 * enabled  - whether it is collected on a fresh install
 * alternates - optional extra URLs tried in order when the primary fails
 * proxy    - allow the last-resort proxy templates for this feed
 * note     - optional human hint (shown in the source panel)
 */
export const SOURCES = [
  // ---------- Official first-party blogs (release notes, pricing, benchmarks) ----------
  { id: 'openai', name: 'OpenAI News', url: 'https://openai.com/news/rss.xml', home: 'https://openai.com/news/', category: 'official', lang: 'en', weight: 1.0, enabled: true },
  { id: 'google-ai', name: 'Google AI Blog', url: 'https://blog.google/technology/ai/rss/', home: 'https://blog.google/technology/ai/', category: 'official', lang: 'en', weight: 0.95, enabled: true },
  { id: 'deepmind', name: 'Google DeepMind', url: 'https://deepmind.google/blog/rss.xml', home: 'https://deepmind.google/discover/blog/', category: 'official', lang: 'en', weight: 0.95, enabled: true },
  { id: 'huggingface', name: 'Hugging Face Blog', url: 'https://hf-mirror.com/blog/feed.xml', alternates: ['https://huggingface.co/blog/feed.xml'], home: 'https://huggingface.co/blog', category: 'official', lang: 'en', weight: 0.9, enabled: true, note: '官方域名在本网络被墙，默认走 hf-mirror 镜像（内容一致）' },
  { id: 'meta-ai', name: 'Meta AI Engineering', url: 'https://engineering.fb.com/feed/', alternates: ['https://about.fb.com/news/feed/'], home: 'https://engineering.fb.com/', category: 'official', lang: 'en', weight: 0.85, enabled: true, note: 'ai.meta.com 的 RSS 已不可达，改用 Meta 官方 Engineering + Newsroom' },
  { id: 'azure-blog', name: 'Microsoft Azure Blog', url: 'https://azure.microsoft.com/en-us/blog/feed/', home: 'https://azure.microsoft.com/en-us/blog/', category: 'official', lang: 'en', weight: 0.75, enabled: true },
  { id: 'nvidia-blog', name: 'NVIDIA Developer Blog', url: 'https://developer.nvidia.com/blog/feed/', home: 'https://developer.nvidia.com/blog/', category: 'official', lang: 'en', weight: 0.75, enabled: true },
  { id: 'mistral', name: 'Mistral AI', url: 'https://mistral.ai/news/feed.xml', home: 'https://mistral.ai/news', category: 'official', lang: 'en', weight: 0.8, enabled: true, proxy: true, note: '官方站点本网络不可达，经代理间歇可取（失败自动跳过）' },
  { id: 'anthropic', name: 'Anthropic News', url: 'https://rsshub.ktachibana.party/anthropic/news', alternates: ['https://rsshub.liumingye.cn/anthropic/news', 'https://rsshub.bestblogs.dev/anthropic/news'], home: 'https://www.anthropic.com/news', category: 'official', lang: 'en', weight: 1.0, enabled: true, note: '官方无 RSS，经 RSSHub 公共实例（三实例自动回退）' },

  // ---------- Global tech media ----------
  { id: 'the-verge-ai', name: 'The Verge · AI', url: 'https://www.theverge.com/rss/ai-artificial-intelligence/index.xml', home: 'https://www.theverge.com/ai-artificial-intelligence', category: 'media', lang: 'en', weight: 0.8, enabled: true },
  { id: 'mit-tr-ai', name: 'MIT Tech Review · AI', url: 'https://www.technologyreview.com/topic/artificial-intelligence/feed', home: 'https://www.technologyreview.com/topic/artificial-intelligence/', category: 'media', lang: 'en', weight: 0.85, enabled: true },
  { id: 'venturebeat-ai', name: 'VentureBeat · AI', url: 'https://venturebeat.com/category/ai/feed/', alternates: ['https://rsshub.ktachibana.party/venturebeat/category/ai'], home: 'https://venturebeat.com/category/ai/', category: 'media', lang: 'en', weight: 0.75, enabled: true, proxy: true, note: '官方 429 限流，备用 RSSHub 与代理兜底' },
  { id: 'techcrunch-ai', name: 'TechCrunch · AI', url: 'https://techcrunch.com/category/artificial-intelligence/feed/', home: 'https://techcrunch.com/category/artificial-intelligence/', category: 'media', lang: 'en', weight: 0.75, enabled: true },
  { id: 'ars-technica', name: 'Ars Technica', url: 'https://feeds.arstechnica.com/arstechnica/technology-lab', home: 'https://arstechnica.com/', category: 'media', lang: 'en', weight: 0.7, enabled: true },
  { id: 'wired-ai', name: 'WIRED · AI', url: 'https://www.wired.com/feed/tag/ai/latest/rss', home: 'https://www.wired.com/tag/artificial-intelligence/', category: 'media', lang: 'en', weight: 0.75, enabled: true },
  { id: 'the-decoder', name: 'The Decoder', url: 'https://the-decoder.com/feed/', home: 'https://the-decoder.com/', category: 'media', lang: 'en', weight: 0.7, enabled: true },
  { id: 'mit-news-ai', name: 'MIT News · AI', url: 'https://news.mit.edu/rss/topic/artificial-intelligence2', home: 'https://news.mit.edu/topic/artificial-intelligence2', category: 'media', lang: 'en', weight: 0.7, enabled: true },
  { id: 'synced', name: 'Synced Review', url: 'https://syncedreview.com/feed/', home: 'https://syncedreview.com/', category: 'media', lang: 'en', weight: 0.65, enabled: true },

  // ---------- Community / code ----------
  { id: 'hn-ai', name: 'Hacker News · AI', url: 'https://hnrss.org/newest?q=AI&points=40', home: 'https://news.ycombinator.com/', category: 'community', lang: 'en', weight: 0.8, enabled: true },
  { id: 'hn-llm', name: 'Hacker News · LLM', url: 'https://hnrss.org/newest?q=LLM&points=30', home: 'https://news.ycombinator.com/', category: 'community', lang: 'en', weight: 0.75, enabled: true },
  { id: 'hn-agent', name: 'Hacker News · Agent', url: 'https://hnrss.org/newest?q=agent&points=20', home: 'https://news.ycombinator.com/', category: 'community', lang: 'en', weight: 0.7, enabled: true },
  { id: 'hn-mcp', name: 'Hacker News · MCP', url: 'https://hnrss.org/newest?q=MCP', home: 'https://news.ycombinator.com/', category: 'community', lang: 'en', weight: 0.65, enabled: true },
  { id: 'reddit-ml', name: 'Reddit · r/MachineLearning', url: 'https://www.reddit.com/r/MachineLearning/.rss', home: 'https://www.reddit.com/r/MachineLearning/', category: 'community', lang: 'en', weight: 0.75, enabled: true, proxy: true, note: '直连被限，经 rss2json 代理取回' },
  { id: 'reddit-localllama', name: 'Reddit · r/LocalLLaMA', url: 'https://www.reddit.com/r/LocalLLaMA/.rss', home: 'https://www.reddit.com/r/LocalLLaMA/', category: 'community', lang: 'en', weight: 0.75, enabled: true, proxy: true, note: '直连被限，经 rss2json 代理取回' },
  { id: 'reddit-artificial', name: 'Reddit · r/artificial', url: 'https://www.reddit.com/r/artificial/.rss', home: 'https://www.reddit.com/r/artificial/', category: 'community', lang: 'en', weight: 0.6, enabled: true, proxy: true, note: '直连被限，经 rss2json 代理取回' },
  { id: 'gh-trending', name: 'GitHub Trending · All', url: 'https://mshibanami.github.io/GitHubTrendingRSS/daily/all.xml', home: 'https://github.com/trending', category: 'community', lang: 'en', weight: 0.7, enabled: true },
  { id: 'gh-trending-python', name: 'GitHub Trending · Python', url: 'https://mshibanami.github.io/GitHubTrendingRSS/daily/python.xml', home: 'https://github.com/trending/python', category: 'community', lang: 'en', weight: 0.6, enabled: true },
  { id: 'github-blog-ai', name: 'GitHub Blog · AI', url: 'https://github.blog/tag/ai/feed/', home: 'https://github.blog/tag/ai/', category: 'community', lang: 'en', weight: 0.65, enabled: true },
  { id: 'simon-willison', name: "Simon Willison's Weblog", url: 'https://simonwillison.net/atom/everything/', home: 'https://simonwillison.net/', category: 'community', lang: 'en', weight: 0.8, enabled: true },

  // ---------- Academic ----------
  { id: 'arxiv-ai', name: 'arXiv · cs.AI', url: 'https://export.arxiv.org/rss/cs.AI', home: 'https://arxiv.org/list/cs.AI/recent', category: 'academic', lang: 'en', weight: 0.7, enabled: true },
  { id: 'arxiv-cl', name: 'arXiv · cs.CL', url: 'https://export.arxiv.org/rss/cs.CL', home: 'https://arxiv.org/list/cs.CL/recent', category: 'academic', lang: 'en', weight: 0.7, enabled: true },
  { id: 'arxiv-lg', name: 'arXiv · cs.LG', url: 'https://export.arxiv.org/rss/cs.LG', home: 'https://arxiv.org/list/cs.LG/recent', category: 'academic', lang: 'en', weight: 0.7, enabled: true },
  { id: 'bair', name: 'Berkeley BAIR Blog', url: 'https://bair.berkeley.edu/blog/feed.xml', home: 'https://bair.berkeley.edu/blog/', category: 'academic', lang: 'en', weight: 0.75, enabled: true },

  // ---------- Newsletters ----------
  { id: 'import-ai', name: 'Import AI · Jack Clark', url: 'https://importai.substack.com/feed', home: 'https://importai.substack.com/', category: 'newsletter', lang: 'en', weight: 0.8, enabled: true, proxy: true, note: '经 rss2json 代理取回' },
  { id: 'tldr-ai', name: 'TLDR AI', url: 'https://tldr.tech/api/rss/ai', home: 'https://tldr.tech/ai', category: 'newsletter', lang: 'en', weight: 0.7, enabled: true },
  { id: 'latent-space', name: 'Latent Space', url: 'https://www.latent.space/feed', home: 'https://www.latent.space/', category: 'newsletter', lang: 'en', weight: 0.8, enabled: true, proxy: true, note: '直连不稳，失败时经代理兜底' },
  { id: 'one-useful-thing', name: 'One Useful Thing · Ethan Mollick', url: 'https://www.oneusefulthing.org/feed', home: 'https://www.oneusefulthing.org/', category: 'newsletter', lang: 'en', weight: 0.75, enabled: true },
  { id: 'interconnects', name: 'Interconnects · Nathan Lambert', url: 'https://www.interconnects.ai/feed', home: 'https://www.interconnects.ai/', category: 'newsletter', lang: 'en', weight: 0.75, enabled: true },
  { id: 'ahead-of-ai', name: 'Ahead of AI · S. Raschka', url: 'https://magazine.sebastianraschka.com/feed', home: 'https://magazine.sebastianraschka.com/', category: 'newsletter', lang: 'en', weight: 0.7, enabled: true },
  { id: 'the-batch', name: 'The Batch · Andrew Ng', url: 'https://www.deeplearning.ai/the-batch/feed/', alternates: ['https://rsshub.bestblogs.dev/deeplearning/the-batch'], home: 'https://www.deeplearning.ai/the-batch/', category: 'newsletter', lang: 'en', weight: 0.85, enabled: true, note: '官方 RSS 已 404，改走 RSSHub 桥接' },
  { id: 'bens-bites', name: "Ben's Bites", url: 'https://bensbites.beehiiv.com/feed', home: 'https://www.bensbites.co/', category: 'newsletter', lang: 'en', weight: 0.7, enabled: true, proxy: true, note: 'beehiiv 直连 403，经代理间歇可取' },

  // ---------- Chinese vertical media ----------
  { id: 'qbitai', name: '量子位', url: 'https://www.qbitai.com/feed', home: 'https://www.qbitai.com/', category: 'cn', lang: 'zh', weight: 0.8, enabled: true },
  { id: '36kr', name: '36氪', url: 'https://www.36kr.com/feed', home: 'https://36kr.com/', category: 'cn', lang: 'zh', weight: 0.6, enabled: true },
  { id: 'infoq-cn', name: 'InfoQ 中国', url: 'https://www.infoq.cn/feed', home: 'https://www.infoq.cn/', category: 'cn', lang: 'zh', weight: 0.6, enabled: true },
  { id: 'tmtpost', name: '钛媒体', url: 'https://www.tmtpost.com/rss', home: 'https://www.tmtpost.com/', category: 'cn', lang: 'zh', weight: 0.55, enabled: true },
  { id: 'ifanr', name: '爱范儿', url: 'https://www.ifanr.com/feed', home: 'https://www.ifanr.com/', category: 'cn', lang: 'zh', weight: 0.55, enabled: true },
  { id: 'jiqizhixin', name: '机器之心', url: 'https://www.jiqizhixin.com/rss', alternates: ['https://rsshub.ktachibana.party/jiqizhixin/daily'], home: 'https://www.jiqizhixin.com/', category: 'cn', lang: 'zh', weight: 0.8, enabled: true, note: '官网 RSS 返回 HTML，改走 RSSHub 桥接' },
];

export const CATEGORY_LABELS = {
  official: '官方一手',
  media: '海外媒体',
  community: '社区/代码',
  academic: '学术论文',
  newsletter: 'Newsletter',
  cn: '中文媒体',
  custom: '我添加的信源',
};

/** Settings persisted server side; the browser may override them locally. */
export const DEFAULT_SETTINGS = {
  sort: 'hybrid',            // hybrid | time | heat
  pageSize: 20,              // 10 | 20 | 30 | 50
  category: 'all',           // all | one category key
  keywordMode: 'highlight',  // off | highlight | filter
  minHeat: 0,                // 0..100
  onlyEnabledSources: true,
  refreshMinutes: 30,        // background auto refresh interval
  language: 'all',           // all | zh | en
  dedupeTitle: true,
};

/** Built-in keyword presets used to seed a fresh install. */
export const DEFAULT_KEYWORDS = [
  { word: 'MCP', enabled: true },
  { word: 'AI Agent', enabled: true },
  { word: 'GPT', enabled: true },
  { word: 'Claude', enabled: true },
  { word: 'Gemini', enabled: true },
  { word: 'DeepSeek', enabled: true },
  { word: '开源模型', enabled: true },
];

export const LIMITS = {
  timeoutMs: 12000,
  concurrency: 8,
  maxItemsPerFeed: 60,
  maxArticles: 4000,
  cacheTtlMs: 30 * 60 * 1000,
  /** Proxy-served feeds cost a scarce public quota, so they refresh far less often. */
  proxyCacheTtlMs: 2 * 60 * 60 * 1000,
  maxSummaryChars: 600,
  maxCustomSources: 40,
};
