/**
 * Minimal HTTP layer used by the collector: timeout, conditional GET, retry.
 * Uses the global fetch available since Node 18, so there is nothing to install.
 */

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/126.0.0.0 Safari/537.36 TinyAIRSS/1.0 (+rss reader)';

/**
 * Sleep helper.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Fetch one feed document with timeout and conditional headers.
 * Never throws; failures are reported in the result object.
 * @param {string} url
 * @param {{timeoutMs?:number, etag?:string, lastModified?:string, userAgent?:string, accept?:string}} options
 * @returns {Promise<{ok:boolean, status:number, notModified:boolean, text:string, etag:string, lastModified:string, error:string, ms:number}>}
 */
export async function fetchText(url, options = {}) {
  const timeoutMs = options.timeoutMs ?? 12000;
  const headers = {
    'user-agent': options.userAgent ?? DEFAULT_UA,
    accept:
      options.accept ??
      'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.5',
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'cache-control': 'no-cache',
  };
  if (options.etag) headers['if-none-match'] = options.etag;
  if (options.lastModified) headers['if-modified-since'] = options.lastModified;

  const started = Date.now();
  try {
    const response = await fetch(url, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ms = Date.now() - started;
    if (response.status === 304) {
      return {
        ok: true,
        status: 304,
        notModified: true,
        text: '',
        etag: options.etag ?? '',
        lastModified: options.lastModified ?? '',
        error: '',
        ms,
      };
    }
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        notModified: false,
        text: '',
        etag: '',
        lastModified: '',
        error: `HTTP ${response.status}`,
        ms,
      };
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    const text = decodeBody(buffer, response.headers.get('content-type') ?? '');
    return {
      ok: true,
      status: response.status,
      notModified: false,
      text,
      etag: response.headers.get('etag') ?? '',
      lastModified: response.headers.get('last-modified') ?? '',
      error: '',
      ms,
    };
  } catch (error) {
    const ms = Date.now() - started;
    const name = error?.name ?? 'Error';
    const message = error?.message ?? String(error);
    const friendly = name === 'TimeoutError' ? `timeout after ${timeoutMs}ms` : message;
    return {
      ok: false,
      status: 0,
      notModified: false,
      text: '',
      etag: '',
      lastModified: '',
      error: friendly,
      ms,
    };
  }
}

/**
 * Fetch with one retry (feeds occasionally fail transiently).
 * @param {string} url
 * @param {Parameters<typeof fetchText>[1] & {retryDelayMs?:number}} options
 * @returns {ReturnType<typeof fetchText>}
 */
export async function fetchTextWithRetry(url, options = {}) {
  const first = await fetchText(url, options);
  if (first.ok || first.status === 304) return first;
  const retryable = first.status === 0 || first.status === 429 || first.status >= 500;
  if (!retryable) return first;
  await sleep(options.retryDelayMs ?? 600);
  return fetchText(url, options);
}

/**
 * Decode a response body using the declared charset (feeds are often GBK).
 * @param {Buffer} buffer
 * @param {string} contentType
 * @returns {string}
 */
export function decodeBody(buffer, contentType) {
  const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1]?.toLowerCase() ?? '';
  const utf8 = buffer.toString('utf8');
  const looksUtf8 = !utf8.includes('\uFFFD');
  if (looksUtf8 && (!charset || charset === 'utf-8' || charset === 'utf8')) return utf8;
  const isGb = ['gbk', 'gb2312', 'gb18030'].includes(charset);
  const isLatin = ['iso-8859-1', 'latin1', 'windows-1252'].includes(charset);
  try {
    if (isGb) return new TextDecoder('gb18030').decode(buffer);
    if (isLatin) return buffer.toString('latin1');
    return new TextDecoder(charset || 'utf-8').decode(buffer);
  } catch {
    return utf8;
  }
}

/**
 * Run tasks with a bounded concurrency pool.
 * @template T
 * @param {Array<() => Promise<T>>} tasks
 * @param {number} limit
 * @returns {Promise<T[]>}
 */
export async function pool(tasks, limit = 8) {
  const results = new Array(tasks.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, tasks.length)) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= tasks.length) return;
      results[index] = await tasks[index]();
    }
  });
  await Promise.all(workers);
  return results;
}
