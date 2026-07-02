#!/usr/bin/env node
// webpack-dl — one-shot webpack chunk-map extractor + downloader.
// Given a target URL/host, load it headless, enumerate every webpack JS chunk
// (including lazy chunks never requested), then download them all into
// <out>/<host-or-ip>/. Built for batch JS sensitive-info recon.
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { extractTarget } from "./extractor.js";
import { chunkUrlsFromText, refsFromText } from "./static-parse.js";
import { fetchBuffers, downloadAll } from "./download.js";
import { normalizeTarget, hostDirName } from "./util.js";

const HELP = `webpack-dl — extract & download all webpack JS chunks for a target

USAGE:
  webpack-dl [options] <target> [target...]
  webpack-dl -l targets.txt [options]

Each target may be a URL or a bare host/IP (defaults to https://).
Downloaded JS is saved under <out>/<host-or-ip>/, mirroring URL paths, with a
_manifest.json listing every file and error.

OPTIONS:
  -l, --list <file>       read targets from a file (one per line; # comments ok)
  -o, --out <dir>         output directory (default: ./downloads)
  -c, --concurrency <n>   parallel downloads per target (default: 8)
      --chrome <path>     Chrome/Chromium executable path
      --headful           run with a visible browser window (default: headless)
      --timeout <ms>      navigation timeout (default: 45000)
      --wait <ms>         extra settle wait after load (default: 1500)
      --proxy <url>       proxy, e.g. http://127.0.0.1:8080 or socks5://...
      --ua <string>       override User-Agent
      --header <k:v>      extra request header (repeatable)
      --cookie <string>   Cookie header for authenticated targets
      --insecure          ignore TLS errors (default: on)
      --secure            enforce TLS verification
      --no-static         disable static-text chunk-map fallback
  -q, --quiet             only print the final per-target summary
  -h, --help              show this help

EXAMPLES:
  webpack-dl https://app.example.com
  webpack-dl -o loot -c 16 app.example.com 10.0.0.5:8443
  webpack-dl -l scope.txt --proxy http://127.0.0.1:8080 --cookie "sid=abc"
`;

function parse() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      list: { type: "string", short: "l" },
      out: { type: "string", short: "o", default: "downloads" },
      concurrency: { type: "string", short: "c", default: "8" },
      chrome: { type: "string" },
      headful: { type: "boolean", default: false },
      timeout: { type: "string", default: "45000" },
      wait: { type: "string", default: "1500" },
      proxy: { type: "string" },
      ua: { type: "string" },
      header: { type: "string", multiple: true, default: [] },
      cookie: { type: "string" },
      insecure: { type: "boolean", default: true },
      secure: { type: "boolean", default: false },
      "no-static": { type: "boolean", default: false },
      quiet: { type: "boolean", short: "q", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  return { values, positionals };
}

async function loadTargets(values, positionals) {
  const targets = [...positionals];
  if (values.list) {
    const raw = await readFile(values.list, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (t && !t.startsWith("#")) targets.push(t);
    }
  }
  // de-dup preserving order
  return [...new Set(targets)];
}

function parseHeaders(list) {
  const headers = {};
  for (const h of list) {
    const idx = h.indexOf(":");
    if (idx < 0) continue;
    headers[h.slice(0, idx).trim()] = h.slice(idx + 1).trim();
  }
  return headers;
}

async function processTarget(rawTarget, cfg) {
  const targetUrl = normalizeTarget(rawTarget);
  const host = hostDirName(targetUrl);
  const log = cfg.quiet ? () => {} : (m) => console.log(m);
  console.log(`\n=== ${targetUrl}  ->  ${cfg.out}/${host}/ ===`);

  // 1) Browser load + runtime chunk enumeration.
  const ext = await extractTarget(targetUrl, {
    chrome: cfg.chrome,
    headless: !cfg.headful,
    timeout: cfg.timeout,
    waitMs: cfg.wait,
    proxy: cfg.proxy,
    userAgent: cfg.ua,
    ignoreHttpsErrors: cfg.insecure,
    extraHeaders: cfg.extraHeaders,
    cookieHeader: cfg.cookie,
    log,
  });

  const all = new Set([...ext.loadedJs, ...ext.chunkUrls]);
  log(`loaded JS: ${ext.loadedJs.length}, runtime chunks: ${ext.chunkUrls.length}`);

  const dlOpts = {
    targetUrl,
    outDir: cfg.out,
    concurrency: cfg.concurrency,
    cookies: ext.cookies,
    userAgent: ext.userAgent,
    referer: ext.finalUrl,
    proxy: cfg.proxy,
    ignoreHttpsErrors: cfg.insecure,
    log,
  };

  // 2) Static parse of loaded bundles: webpack chunk maps + referenced JS/JSON URLs.
  let bodies = new Map();
  if (!cfg.noStatic && ext.loadedJs.length) {
    bodies = await fetchBuffers(ext.loadedJs, dlOpts);
    let chunkFound = 0;
    let refFound = 0;
    for (const [, r] of bodies) {
      if (!r.ok || !r.buf) continue;
      const text = r.buf.toString("utf8");
      // Resolve against the PAGE url (publicPath is document-relative), not the bundle url.
      const { urls } = chunkUrlsFromText(text, ext.finalUrl, ext.meta.publicPath || "");
      for (const u of urls) if (!all.has(u)) { all.add(u); chunkFound++; }
      // HaE-style: absolute JS/JSON URLs referenced in code (cross-origin, async-injected).
      for (const u of refsFromText(text, ext.finalUrl)) if (!all.has(u)) { all.add(u); refFound++; }
    }
    log(`static parse: +${chunkFound} chunk URLs, +${refFound} referenced URLs`);
  }

  // 3) Download everything (reusing cached bodies for already-fetched bundles).
  const urls = [...all];
  const res = await downloadAll(urls, { ...dlOpts, bodies });
  console.log(
    `--- ${host}: ${res.saved}/${urls.length} saved, ${res.failed} failed, ` +
      `${(res.bytes / 1024).toFixed(1)} KiB -> ${res.dir}`
  );
  return { targetUrl, host, ...res, discovered: urls.length };
}

async function main() {
  const { values, positionals } = parse();
  if (values.help) {
    console.log(HELP);
    return;
  }
  const targets = await loadTargets(values, positionals);
  if (!targets.length) {
    console.error("error: no targets given.\n");
    console.log(HELP);
    process.exitCode = 1;
    return;
  }

  const cfg = {
    out: values.out,
    concurrency: Math.max(1, parseInt(values.concurrency, 10) || 8),
    chrome: values.chrome,
    headful: values.headful,
    timeout: Math.max(1000, parseInt(values.timeout, 10) || 45000),
    wait: Math.max(0, parseInt(values.wait, 10) || 0),
    proxy: values.proxy,
    ua: values.ua,
    extraHeaders: parseHeaders(values.header),
    cookie: values.cookie,
    insecure: values.secure ? false : values.insecure,
    noStatic: values["no-static"],
    quiet: values.quiet,
  };

  const summary = [];
  for (const t of targets) {
    try {
      summary.push(await processTarget(t, cfg));
    } catch (e) {
      console.error(`!!! ${t}: ${e.message}`);
      summary.push({ targetUrl: t, error: e.message });
    }
  }

  if (targets.length > 1) {
    console.log(`\n===== SUMMARY (${targets.length} targets) =====`);
    for (const s of summary) {
      if (s.error) console.log(`  ${s.targetUrl}: ERROR ${s.error}`);
      else console.log(`  ${s.host}: ${s.saved}/${s.discovered} saved -> ${s.dir}`);
    }
  }
}

main().catch((e) => {
  console.error("fatal:", e.stack || e.message);
  process.exitCode = 1;
});
