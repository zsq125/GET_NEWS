#!/usr/bin/env node
/**
 * Tiny AI RSS - zero-dependency server.
 * Serves the static UI from /public and the JSON API from /src/api.js.
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { APP_NAME, VERSION } from './src/config.js';
import { handleApi } from './src/api.js';
import { isRefreshing, refresh } from './src/collector.js';
import { Store } from './src/store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number.parseInt(process.env.PORT ?? '4599', 10);
const HOST = process.env.HOST ?? '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

const store = new Store().load();

/**
 * Resolve a URL path to a file inside PUBLIC_DIR, or null when unsafe/missing.
 * @param {string} pathname
 * @returns {string|null}
 */
function resolveStatic(pathname) {
  const clean = decodeURIComponent(pathname.split('?')[0]);
  const relative = clean === '/' ? 'index.html' : clean.replace(/^\/+/, '');
  const target = path.resolve(PUBLIC_DIR, relative);
  if (!target.startsWith(PUBLIC_DIR)) return null;
  if (fs.existsSync(target) && fs.statSync(target).isFile()) return target;
  return null;
}

/**
 * Send a JSON response.
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `${HOST}:${PORT}`}`);

  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');

  try {
    if (url.pathname.startsWith('/api/')) {
      const result = await handleApi(store, req.method ?? 'GET', url, req);
      const type = result.type ?? 'application/json; charset=utf-8';
      if (typeof result.body === 'string') {
        res.writeHead(result.status, { 'content-type': type, 'cache-control': 'no-store' });
        res.end(result.body);
      } else {
        sendJson(res, result.status, result.body);
      }
      return;
    }

    const file = resolveStatic(url.pathname);
    if (!file) {
      // Single-page fallback for app routes only: a missing asset must stay a
      // 404, otherwise a broken script arrives as HTML with a 200.
      const looksLikeAsset = /\.[a-z0-9]{1,8}$/i.test(url.pathname);
      const fallback = path.join(PUBLIC_DIR, 'index.html');
      if (!looksLikeAsset && fs.existsSync(fallback)) {
        const html = fs.readFileSync(fallback);
        res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-cache' });
        res.end(html);
        return;
      }
      sendJson(res, 404, { error: 'not found' });
      return;
    }

    const ext = path.extname(file).toLowerCase();
    const body = fs.readFileSync(file);
    // No build step means no content hashes: revalidate JS/CSS/HTML every load
    // so an edit is visible on refresh, while still caching binary assets.
    const revalidate = ['.html', '.js', '.css', '.json'].includes(ext);
    res.writeHead(200, {
      'content-type': MIME[ext] ?? 'application/octet-stream',
      'content-length': body.length,
      'cache-control': revalidate ? 'no-cache' : 'public, max-age=86400',
    });
    res.end(body);
  } catch (error) {
    const status = Number(error?.status) || 500;
    if (res.headersSent) {
      res.end();
    } else {
      // A rejected upload is still streaming in: tell the client to hang up.
      if (status === 413) res.setHeader('connection', 'close');
      sendJson(res, status, { error: error instanceof Error ? error.message : String(error) });
    }
  } finally {
    if (process.env.DEBUG_HTTP === '1') {
      console.log(`[http] ${req.method} ${url.pathname} ${Date.now() - started}ms`);
    }
  }
});

/** Schedule the background refresh loop honouring settings.refreshMinutes. */
function scheduleRefresh() {
  const minutes = Math.max(5, Number(store.state.settings.refreshMinutes) || 30);
  const timer = setTimeout(async () => {
    if (!isRefreshing()) {
      try {
        const summary = await refresh(store, { force: false });
        console.log(`[refresh] +${summary.added} new, ${summary.failed} failed, ${summary.durationMs}ms`);
      } catch (error) {
        console.log(`[refresh] error: ${error.message}`);
      }
    }
    scheduleRefresh();
  }, minutes * 60 * 1000);
  if (typeof timer.unref === 'function') timer.unref();
}

server.listen(PORT, HOST, () => {
  const base = `http://${HOST}:${PORT}`;
  console.log('');
  console.log(`  ${APP_NAME} v${VERSION} — zero dependency AI news reader`);
  console.log(`  UI      : ${base}`);
  console.log(`  API     : ${base}/api/articles?page=1&pageSize=20`);
  console.log(`  Sources : ${store.sources().filter((s) => s.enabled).length} enabled / ${store.sources().length} total`);
  console.log(`  Cache   : ${store.state.articles.length} articles in memory`);
  console.log('');

  // Warm the cache in the background so the first paint stays instant.
  const lastRefreshMs = Date.parse(store.state.lastRefreshAt || '');
  const stale = !Number.isFinite(lastRefreshMs) || Date.now() - lastRefreshMs > 10 * 60 * 1000;
  if (stale && !isRefreshing()) {
    refresh(store, { force: false })
      .then((summary) => console.log(`[warmup] +${summary.added} new, ${summary.failed} failed, ${summary.durationMs}ms`))
      .catch((error) => console.log(`[warmup] error: ${error.message}`));
  }
  scheduleRefresh();
});

/** Flush state and exit cleanly. */
function shutdown(signal) {
  console.log(`\n[exit] ${signal}: flushing state...`);
  try {
    store.saveNow();
  } catch {
    /* ignore */
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => {
  console.log(`[warn] unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
});
