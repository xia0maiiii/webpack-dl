// Headless-browser extraction: load target, capture all loaded JS, and enumerate
// every webpack chunk (including lazy chunks never requested) via the runtime.
import puppeteer from "puppeteer-core";
import { findChrome } from "./chrome.js";
import { isCollectibleAsset } from "./util.js";

/**
 * In-page webpack chunk enumeration ("提取映射").
 *
 * Webpack 5 JSONP: the global `webpackChunk<name>` array's `.push` is replaced by
 * the runtime. Pushing `[[probeId],{},runtime]` makes webpack invoke
 * `runtime(__webpack_require__)`, handing us the real require object whose closure
 * holds `u` (chunk-filename builder) and `p` (publicPath). We parse the id->hash
 * map baked into `u.toString()`, then call `u(id)` for each id to get exact
 * filenames — webpack's own logic, so every naming variant is handled.
 *
 * Returns absolute chunk URLs. Runs entirely in the page; no eval of site code.
 */
function inPageEnumerate() {
  const out = { ok: false, globals: [], publicPath: null, chunkUrls: [], errors: [] };
  const globalNames = Object.keys(window).filter(
    (k) => /^webpackChunk/.test(k) || k === "webpackJsonp" || /^webpackJsonp/.test(k)
  );
  out.globals = globalNames;

  const collect = new Set();

  for (const name of globalNames) {
    const arr = window[name];
    if (!arr || typeof arr.push !== "function") continue;
    // webpack 5 JSONP capture
    let req = null;
    const probeId = "__wpdl_probe_" + Math.random().toString(36).slice(2);
    try {
      arr.push([[probeId], {}, (r) => { req = r; }]);
    } catch (e) {
      out.errors.push(name + ": push failed: " + (e && e.message));
    }
    if (!req || typeof req.u !== "function") continue;

    let publicPath = "";
    try {
      publicPath = typeof req.p === "string" ? req.p : "";
    } catch { /* ignore */ }
    if (publicPath) out.publicPath = publicPath;

    // Parse candidate chunk ids from the id->hash maps embedded in u().
    const src = req.u.toString();
    const ids = new Set();
    // innermost object literals, e.g. {1:"f63e6eba",2:"4e7d497d",...}
    const objRe = /\{[^{}]*\}/g;
    let om;
    while ((om = objRe.exec(src))) {
      const body = om[0];
      const keyRe = /(?:[{,]\s*)(\d+|"[^"]*"|'[^']*'|[A-Za-z_$][\w$]*)\s*:/g;
      let km;
      while ((km = keyRe.exec(body))) {
        let k = km[1];
        if ((k[0] === '"' && k.endsWith('"')) || (k[0] === "'" && k.endsWith("'"))) {
          k = k.slice(1, -1);
        }
        ids.add(k);
      }
    }

    for (const id of ids) {
      let file;
      try {
        // numeric ids: pass as number when it round-trips, else raw string
        const asNum = Number(id);
        file = req.u(Number.isInteger(asNum) && String(asNum) === id ? asNum : id);
      } catch { continue; }
      if (typeof file !== "string" || !file || file.includes("undefined")) continue;
      let abs;
      try {
        abs = new URL(publicPath + file, location.href).href;
      } catch { continue; }
      collect.add(abs);
    }
    out.ok = true;
  }

  out.chunkUrls = [...collect];
  return out;
}

/**
 * Load a target and return captured + enumerated JS.
 * @param {string} targetUrl
 * @param {object} opts
 * @returns {Promise<{loadedJs:string[], chunkUrls:string[], cookies:string, userAgent:string, finalUrl:string, meta:object}>}
 */
export async function extractTarget(targetUrl, opts = {}) {
  const {
    chrome,
    headless = true,
    timeout = 45000,
    waitMs = 1500,
    proxy,
    userAgent,
    ignoreHttpsErrors = true,
    extraHeaders,
    cookieHeader,
    log = () => {},
  } = opts;

  const executablePath = findChrome(chrome);
  const args = ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"];
  if (proxy) args.push(`--proxy-server=${proxy}`);
  if (ignoreHttpsErrors) args.push("--ignore-certificate-errors");

  log(`launch chrome: ${executablePath}${proxy ? " via " + proxy : ""}`);
  const browser = await puppeteer.launch({
    executablePath,
    headless,
    args,
    acceptInsecureCerts: ignoreHttpsErrors,
  });

  const loadedJs = new Set();
  try {
    const page = await browser.newPage();
    if (userAgent) await page.setUserAgent(userAgent);
    if (extraHeaders && Object.keys(extraHeaders).length) await page.setExtraHTTPHeaders(extraHeaders);
    if (cookieHeader) await page.setExtraHTTPHeaders({ Cookie: cookieHeader });

    // Capture every JS/JSON asset the page actually loads (incl. dynamic chunks & JSONP).
    page.on("response", (resp) => {
      try {
        const url = resp.url();
        const ct = resp.headers()["content-type"] || "";
        if (isCollectibleAsset(url, ct) && /^https?:/i.test(url)) loadedJs.add(url.split("#")[0]);
      } catch { /* ignore */ }
    });

    log(`navigate: ${targetUrl}`);
    let finalUrl = targetUrl;
    try {
      const resp = await page.goto(targetUrl, { waitUntil: "networkidle2", timeout });
      if (resp) finalUrl = resp.url();
    } catch (e) {
      // networkidle2 may time out on chatty pages; keep whatever loaded.
      log(`navigation warning: ${e.message}`);
    }
    finalUrl = page.url() || finalUrl;

    if (waitMs) await new Promise((r) => setTimeout(r, waitMs));

    // Also pull asset URLs from performance entries + DOM (in case a response event was missed).
    try {
      const domAndPerf = await page.evaluate(() => {
        const urls = new Set();
        // Keep JS + .json (config/JSONP the page loads); reject other data/media.
        const KEEP_EXT = /\.((m|c)?js|json)(\?|$)/i;
        const OTHER_DATA = /\.(txt|xml|html?|css|map|wasm|png|jpe?g|gif|svg|webp|woff2?|ttf|ico|mp4|webm)(\?|$)/i;
        for (const e of performance.getEntriesByType("resource")) {
          // perf entries expose no content-type; match by kept extensions only.
          if (KEEP_EXT.test(e.name)) urls.add(e.name.split("#")[0]);
        }
        // <script src> may be JSONP (.json) or extensionless JS; keep unless clearly other-data.
        for (const s of document.scripts) {
          if (s.src && (KEEP_EXT.test(s.src) || !OTHER_DATA.test(s.src))) urls.add(s.src.split("#")[0]);
        }
        return [...urls];
      });
      for (const u of domAndPerf) if (/^https?:/i.test(u)) loadedJs.add(u);
    } catch (e) {
      log(`perf/dom scan warning: ${e.message}`);
    }

    // Enumerate webpack chunks from the live runtime.
    let enumResult = { ok: false, chunkUrls: [], globals: [], publicPath: null, errors: [] };
    try {
      enumResult = await page.evaluate(inPageEnumerate);
    } catch (e) {
      log(`enumerate warning: ${e.message}`);
    }
    log(
      `runtime enumerate: ok=${enumResult.ok} globals=[${enumResult.globals.join(",")}] ` +
        `publicPath=${enumResult.publicPath} chunks=${enumResult.chunkUrls.length}`
    );

    // Export cookies + UA so Node-side download carries the session.
    let cookies = cookieHeader || "";
    try {
      const cs = await page.cookies();
      const jar = cs.map((c) => `${c.name}=${c.value}`).join("; ");
      cookies = [cookieHeader, jar].filter(Boolean).join("; ");
    } catch { /* ignore */ }
    const ua = userAgent || (await page.evaluate(() => navigator.userAgent).catch(() => ""));

    return {
      loadedJs: [...loadedJs],
      chunkUrls: enumResult.chunkUrls,
      cookies,
      userAgent: ua,
      finalUrl,
      meta: {
        globals: enumResult.globals,
        publicPath: enumResult.publicPath,
        runtimeOk: enumResult.ok,
        errors: enumResult.errors,
      },
    };
  } finally {
    await browser.close().catch(() => {});
  }
}
