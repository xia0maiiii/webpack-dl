// Node-side downloader: fetches JS URLs (not subject to browser CORS), carrying
// the browser session (cookies/UA/Referer), and writes them under <out>/<host>/.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hostDirName, urlToRelPath, pool } from "./util.js";

let proxyAgent = null;
/** Lazily build an undici ProxyAgent when a proxy is configured. */
async function getDispatcher(proxy) {
  if (!proxy) return undefined;
  if (proxyAgent) return proxyAgent;
  try {
    const { ProxyAgent } = await import("undici");
    proxyAgent = new ProxyAgent(proxy);
    return proxyAgent;
  } catch {
    return undefined; // undici not available; fall back to direct
  }
}

function buildHeaders({ cookies, userAgent, referer }) {
  const headers = { "User-Agent": userAgent || "Mozilla/5.0" };
  if (cookies) headers["Cookie"] = cookies;
  if (referer) headers["Referer"] = referer;
  return headers;
}

/** Single GET returning a Buffer. Never throws; returns {ok,status,buf,error}. */
async function httpGet(url, { headers, dispatcher, timeout }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const resp = await fetch(url, {
      headers,
      redirect: "follow",
      signal: ctrl.signal,
      ...(dispatcher ? { dispatcher } : {}),
    });
    const contentType = resp.headers.get("content-type") || "";
    const buf = Buffer.from(await resp.arrayBuffer());
    return { ok: resp.ok, status: resp.status, buf, contentType };
  } catch (e) {
    return { ok: false, status: 0, error: e.message || String(e) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch many URLs into memory (for static parsing of runtime/main bundles).
 * @returns {Promise<Map<string,{ok:boolean,status:number,buf?:Buffer,error?:string}>>}
 */
export async function fetchBuffers(urls, opts = {}) {
  const { concurrency = 8, timeout = 30000, ignoreHttpsErrors = true } = opts;
  if (ignoreHttpsErrors) process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  const dispatcher = await getDispatcher(opts.proxy);
  const headers = buildHeaders(opts);
  const out = new Map();
  const uniq = [...new Set(urls)];
  await pool(uniq, concurrency, async (url) => {
    out.set(url, await httpGet(url, { headers, dispatcher, timeout }));
  });
  return out;
}

/**
 * Download all URLs into <outDir>/<hostDir>/. Reuses `bodies` cache when present.
 * @param {string[]} urls
 * @param {object} opts
 * @param {Map<string,{ok,status,buf}>} [opts.bodies] pre-fetched bodies to avoid re-GET
 */
export async function downloadAll(urls, opts = {}) {
  const {
    targetUrl,
    outDir = "downloads",
    concurrency = 8,
    proxy,
    ignoreHttpsErrors = true,
    timeout = 30000,
    bodies,
    log = () => {},
  } = opts;

  const hostDir = hostDirName(targetUrl);
  const baseDir = join(outDir, hostDir);
  await mkdir(baseDir, { recursive: true });

  if (ignoreHttpsErrors) process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  const dispatcher = await getDispatcher(proxy);
  const headers = buildHeaders(opts);

  const uniq = [...new Set(urls)];
  let saved = 0,
    failed = 0,
    bytes = 0;
  const items = [];

  await pool(uniq, concurrency, async (url) => {
    const rec = { url, ok: false };
    try {
      let got = bodies && bodies.get(url);
      if (!got || !got.ok || !got.buf) got = await httpGet(url, { headers, dispatcher, timeout });
      rec.status = got.status;
      if (!got.ok || !got.buf) {
        failed++;
        rec.error = got.error || `HTTP ${got.status}`;
        items.push(rec);
        log(`  FAIL ${url}: ${rec.error}`);
        return;
      }
      // Guard: a .js URL that returns HTML is a login/error/redirect page, not the
      // asset — reject so we never save an HTML page as JavaScript.
      if (/\.(m|c)?js$/i.test(new URL(url).pathname) && /^\s*text\/html/i.test(got.contentType || "")) {
        failed++;
        rec.error = `HTML content-type (${got.status}) — not JS`;
        items.push(rec);
        log(`  SKIP ${url}: HTML masquerade`);
        return;
      }
      const rel = urlToRelPath(url);
      const dest = join(baseDir, rel);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, got.buf);
      saved++;
      bytes += got.buf.length;
      rec.ok = true;
      rec.path = dest;
      rec.size = got.buf.length;
      log(`  saved ${rel} (${got.buf.length}B)`);
    } catch (e) {
      failed++;
      rec.error = e.message || String(e);
      log(`  FAIL ${url}: ${rec.error}`);
    }
    items.push(rec);
  });

  const manifest = {
    target: targetUrl,
    host: hostDir,
    generatedAt: new Date().toISOString(),
    total: uniq.length,
    saved,
    failed,
    bytes,
    files: items.filter((i) => i.ok).map((i) => ({ url: i.url, path: i.path, size: i.size })),
    errors: items.filter((i) => !i.ok).map((i) => ({ url: i.url, error: i.error, status: i.status })),
  };
  await writeFile(join(baseDir, "_manifest.json"), JSON.stringify(manifest, null, 2));

  return { saved, failed, bytes, items, dir: baseDir, manifest };
}
