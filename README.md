# Tiny AI RSS

## Name:Shaw

## Email: 2536990321@qq.com

A zero-dependency, single-process AI news reader. It subscribes to the complete set of sources in the
brief (official labs, global tech media, Hacker News / Reddit / GitHub Trending, arXiv, newsletters and
Chinese vertical media), merges them into one feed with cross-source de-duplication, scores every story
with a time + heat model, and serves a paginated reading UI with customizable keyword subscriptions.

Nothing is installed, nothing is sent to a third party, and the whole state lives in one local JSON file.

---

## 1. Why this is the "lightest possible" RSS stack

| Concern | Decision | Why it matters |
| --- | --- | --- |
| Dependencies | **0 runtime npm packages** | `npm install` is not needed; only Node 18.17+ (global `fetch`). |
| Build step | none | The browser loads ES modules directly from `/public`. |
| Storage | one JSON file (`data/state.json`) | Portable, greppable, easy to back up; no database process. |
| Network cost | conditional GET (`If-None-Match` / `If-Modified-Since`) + 30 min TTL | Repeat refreshes cost one 304 per feed instead of a full download. |
| Startup | warm cache on boot, background crawl | The first page paints instantly, even cold. |
| Footprint | ~1 process, ~30 MB RSS | Runs happily on a NAS, a Raspberry Pi or a laptop. |

## 2. Quick start

```bash
node server.js            # -> http://127.0.0.1:4599
```

### Fixed-port launch from PowerShell (recommended on Windows)

`start.ps1` pins the port, refuses the reserved 3080/7863, checks whether the port is already taken and
prints the log path. The file is stored as UTF-8 **with BOM** on purpose: Windows PowerShell 5.1 would
otherwise mis-parse the Chinese console text.

```powershell
# foreground (Ctrl+C stops it), fixed port 4599
powershell -ExecutionPolicy Bypass -File .\start.ps1 -Port 4599

# background / detached, writes .run\server.pid + logs\server-*.log
powershell -ExecutionPolicy Bypass -File .\start.ps1 -Port 4599 -Background

# stop the background instance
powershell -ExecutionPolicy Bypass -File .\start.ps1 -Stop

# other options
.\start.ps1 -Port 4700 -BindAddress 0.0.0.0     # LAN reachable, custom fixed port
.\start.ps1 -Port 8080                          # 3080 / 7863 are rejected by design
```

One-liner without the script (same fixed port, any shell, run from the project root):

```powershell
$env:PORT=4599; $env:HOST=127.0.0.1; node server.js
```

Optional environment variables:

```bash
PORT=4599 HOST=127.0.0.1 DEBUG_HTTP=1 node server.js
```

Helper scripts:

```bash
node tools/lint.mjs             # static checks (structure / syntax / hygiene / contracts / safety)
node tools/probe-sources.mjs    # live health probe of every configured feed
node tools/selftest.mjs         # functional self-test (parser, ranking, store, API, live HTTP)
node tools/e2e.mjs              # end-to-end test against a running server
```

Verification status of this revision:

| Harness | Result |
| --- | --- |
| `tools/lint.mjs` | 133/133 checks passed |
| `tools/selftest.mjs` | 177/177 assertions passed |
| `tools/e2e.mjs` | 48/48 assertions passed (881 articles, 41/47 sources reachable from this host) |

Feed URLs rot, so `tools/probe-sources.mjs` is the first thing to run when a source goes quiet: the
in-app source drawer shows the last error per feed and whether it came in over a mirror or a proxy, and
the `note` field in `config.js` explains the sources that need a bridge on this network.

### Feed fallback chain

Every source is tried through a short ladder instead of a single URL. The first rung that returns a
parsable feed wins, and the winning rung is recorded as `via` (`direct` / `mirror` / `proxy`) and shown
as a badge in the source drawer:

1. **direct** - the source's own `url`, with conditional `ETag` / `If-Modified-Since` requests.
2. **mirror** - each entry of `alternates: []` in `config.js`: regional or reverse-proxy copies of the
   feed (e.g. `hf-mirror.com` for Hugging Face) and public RSSHub instances for sites that ship no feed
   at all (Anthropic, The Batch, 机器之心, VentureBeat).
3. **proxy** - optional, only for sources flagged `proxy: true`: the URL is handed to a public fetch
   bridge (`PROXY_TEMPLATES` in `config.js`, currently rss2json and cors.lol) that returns JSON Feed,
   which the zero-dependency parser understands natively.

Guard rails keep the free tiers usable: proxy calls are serialized with a 900 ms gap, a `429` puts that
proxy host on a 20-minute cooldown (other hosts stay usable), proxy-backed feeds get a 2-hour TTL, and a
failing source walks a retry ladder of 5 min → 15 min → 45 min → 2 h → 4 h before it is tried again. Set
`RSS2JSON_KEY` in the environment to attach your own free API key and raise the upstream quota:

```powershell
$env:RSS2JSON_KEY = "your-key"; powershell -ExecutionPolicy Bypass -File .\start.ps1 -Port 4599
```

## 3. Architecture

```
get_news/
├── server.js                 HTTP server: static files, /api dispatch, background auto refresh
├── src/
│   ├── config.js             Source catalogue (40+ feeds), defaults, heat weights, limits
│   ├── net.js                fetch wrapper: timeout, conditional GET, GBK decode, concurrency pool
│   ├── rss.js                Dependency-free RSS 2.0 / Atom 1.0 / RDF parser + entity decoder
│   ├── rank.js               Heat scoring, keyword matching, cross-source grouping, filter/sort/page
│   ├── store.js              In-memory index + atomic debounced JSON persistence
│   ├── collector.js          Concurrent fan-out, per-source telemetry, single in-flight refresh
│   └── api.js                JSON API routes (articles, keywords, settings, sources, refresh, OPML)
├── public/
│   ├── index.html            Single page shell (sidebar controls + list + pager + source drawer)
│   ├── style.css             Dark reading theme, responsive down to 900px
│   └── app.js                Vanilla ES module client: state, API calls, rendering, keyword UI
├── tools/                    lint / probe / selftest / e2e harnesses
└── data/state.json           Created at runtime (articles, settings, keywords, per-feed telemetry)
```

Data flow:

```
config.js (source list)
      │
      ▼
collector.refresh()  ── net.fetchTextWithRetry (ETag / 304 / timeout / GBK)
      │
      ▼
rss.parseFeed()  ── items {title, link, summary, publishedAt, author, tags, points, comments}
      │
      ▼
store.ingest()  ── URL normalisation, sha1 id, dedupe, 45-day prune, 4000-article cap
      │
      ▼
rank.buildFeed()  ── heat score → cross-source grouping → filter → sort → page slice
      │
      ▼
GET /api/articles?page=&pageSize=&sort=  ──  public/app.js renders cards + pager
```

## 4. Heat model

Every article receives an additive 0-100 score. The keyword component only exists once keywords are
subscribed, so subscribing to a keyword can raise a score but never lower it (without keywords the best
possible score is 85).

| Component | Weight | Formula |
| --- | --- | --- |
| Recency | 55 | `55 × exp(−ageHours / 42)` (exponential decay, ~42 h half-life) |
| Source authority | 20 | `20 × sourceWeight` (official labs 0.95-1.0, media 0.65-0.85, community 0.6-0.8) |
| Keyword hit | 15 | `15 × min(1, hits / 2)`, title hits count double, summary hits count half |
| Engagement | 10 | `10 × min(1, log10(1 + points + 2×comments) / 2)` (available on hnRSS and similar) |

Sort modes: `hybrid` (heat, tie-break by time), `time` (pure recency), `heat` (pure score).

## 5. Page features

- **Multi-source aggregation** - 40+ built-in feeds grouped as official / media / community / academic / newsletter / Chinese media, each switchable from the "信源" drawer, which also shows per-feed health (last success, item count, error).
- **Add your own feeds** - the same drawer has an "＋ 添加自定义信源" form: name + RSS/Atom URL + category + language + weight. Adding performs one immediate fetch as a validation step and reports how many items were parsed (or why it failed), then stores the feed in `data/state.json` so it survives restarts. Custom feeds are listed under "我添加的信源", can be enabled/paused like any other source, and can be deleted (their cached articles go with them). The full catalogue is still capped at 4000 articles, and built-in feeds can only be paused, never deleted.
- **Pagination** - server-side paging with page-size selector (10/20/30/50), numbered window with ellipses, previous/next and a jump box; header shows `from-to of total` and `page/total pages`.
- **Time + heat ranking** - the default hybrid score above; switch to pure time or pure heat with one click.
- **Keyword subscription** - add/remove keywords, toggle each one on or off, choose mode `off / highlight / filter`; hits are highlighted in titles and summaries, counted per keyword, feed into the heat score, and "only keyword hits" is a one-click filter.
- **Search & filters** - free-text search over title/summary/source/tags, time window (24h/3d/7d/30d), category, language, heat threshold, "enabled sources only".
- **De-duplication** - identical headlines from different outlets collapse into one card with an "同题另见" list of the other sources.
- **Refresh & telemetry** - manual crawl button with a per-run summary, plus a background loop (`refreshMinutes`, default 30) and source error reporting.
- **Portability** - export the enabled sources as OPML (Feedly / Inoreader / FreshRSS) or the full config as JSON.
- **Keyboard** - `/` focuses search, `r` refreshes, `Esc` closes the drawer or clears search.

## 6. API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Version, uptime, article count, refresh state |
| GET | `/api/stats` | Totals, per-category counts, source health, last refresh summary |
| GET | `/api/articles` | Paged feed: `page`, `pageSize`, `sort`, `category`, `language`, `timeRange`, `minHeat`, `onlyKeywords`, `q` |
| GET / POST | `/api/sources` | List sources / toggle `{id, enabled}` / add `{name, url, category, lang, weight}` (adds and validates with one immediate fetch) |
| DELETE | `/api/sources?id=` | Remove a custom source (built-in sources return 400) |
| POST | `/api/refresh` | Trigger a crawl (`{force:true}` bypasses the TTL, `{sources:["id",…]}` retries just those feeds) |
| GET / PUT / POST / DELETE | `/api/keywords` | Read, replace, add or delete keyword subscriptions |
| GET / PUT | `/api/settings` | Read or patch persisted UI settings |
| GET | `/api/opml` | OPML export of the enabled sources |
| GET | `/api/export` | JSON export of the configuration |

## 7. Notes and limits

- Anthropic publishes no official RSS; its entry points at public RSSHub mirrors of the newsroom feed.
  Replace it with any feed URL you trust.
- A handful of sources can only be reached through a fetch bridge on networks that block them (Reddit,
  Import AI, Mistral, Ben's Bites). They are marked `proxy: true`; expect them to arrive intermittently,
  because the anonymous bridges are rate-limited per IP. The last error in the source drawer says whether
  the ladder ran out of routes or ran into a quota.
- Some feeds (Reddit, arXiv, GitHub Trending) rate-limit aggressive polling. The default TTL of 30 minutes,
  the single in-flight refresh guard and the retry ladder keep the footprint polite.
- Feeds that stamp items in the future (a wrong timezone in their template, or pre-scheduled posts) are
  clamped to "now" on ingest — otherwise they would sit above genuinely fresh news forever.
- Paywalled outlets (The Information) and sites without RSS (Papers with Code) are covered by the original
  sites; the aggregator's job is to tell you *that* something happened, not to replace the source.
- The server binds to `127.0.0.1` by default. Change `HOST=0.0.0.0` only on a trusted network, since there
  is no authentication layer.

## 8. License

MIT — see [LICENSE](LICENSE).
