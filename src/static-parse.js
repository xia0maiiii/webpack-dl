// Static fallback: recover webpack chunk URLs by parsing bundle *text*, for when
// the live-runtime push-trick fails (webpack 4, non-global runtime, SSR shells).
// Mirrors what the original extension does (regex over JS source).
import vm from "node:vm";
import { URL } from "node:url";

/** Match a bracket pair; `openIdx` points at the opener, returns index of its close (or -1). */
function matchPair(src, openIdx) {
  const open = src[openIdx];
  let depth = 0;
  let inStr = null;
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      if (c === "\\") { i++; continue; }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { inStr = c; continue; }
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") { depth--; if (depth === 0) return i; }
  }
  return -1;
}

/** Extract a balanced function expression (function-kw or arrow) starting at/after `at`. */
function extractFnExpr(src, at) {
  let i = at;
  while (i < src.length && /\s/.test(src[i])) i++;
  const start = i;

  // function [name](params){ body }
  if (src.startsWith("function", i)) {
    const paren = src.indexOf("(", i);
    if (paren < 0) return null;
    const parenEnd = matchPair(src, paren);
    if (parenEnd < 0) return null;
    let j = parenEnd + 1;
    while (j < src.length && /\s/.test(src[j])) j++;
    if (src[j] !== "{") return null;
    const braceEnd = matchPair(src, j);
    return braceEnd < 0 ? null : src.slice(start, braceEnd + 1);
  }

  // arrow: params (IDENT | (…)) => body
  let j = i;
  if (src[j] === "(") {
    const pe = matchPair(src, j);
    if (pe < 0) return null;
    j = pe + 1;
  } else {
    while (j < src.length && /[\w$]/.test(src[j])) j++;
  }
  while (j < src.length && /\s/.test(src[j])) j++;
  if (src[j] !== "=" || src[j + 1] !== ">") return null; // not an arrow
  j += 2;
  while (j < src.length && /\s/.test(src[j])) j++;

  if (src[j] === "{") {
    const be = matchPair(src, j); // block body
    return be < 0 ? null : src.slice(start, be + 1);
  }

  // concise body: consume until a top-level , ; or a closing bracket that belongs to the outer context
  let depth = 0;
  let inStr = null;
  for (let k = j; k < src.length; k++) {
    const c = src[k];
    if (inStr) {
      if (c === "\\") { k++; continue; }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { inStr = c; continue; }
    if (c === "(" || c === "{" || c === "[") { depth++; continue; }
    if (c === ")" || c === "}" || c === "]") {
      if (depth === 0) return src.slice(start, k);
      depth--;
      continue;
    }
    if (depth === 0 && (c === "," || c === ";")) return src.slice(start, k);
  }
  return src.slice(start, src.length);
}

/** Safely evaluate a pure filename-builder function in an empty sandbox. */
function safeEvalFn(fnSrc) {
  try {
    const fn = vm.runInNewContext("(" + fnSrc + ")", Object.create(null), { timeout: 1000 });
    return typeof fn === "function" ? fn : null;
  } catch {
    return null;
  }
}

/** Collect object-literal keys (chunk ids/names) from a map body. */
function keysFromMapBody(body) {
  const keys = [];
  const keyRe = /(?:[{,]\s*)("[^"]*"|'[^']*'|[A-Za-z_$][\w$]*|\d+)\s*:/g;
  let km;
  while ((km = keyRe.exec(body))) {
    let k = km[1];
    if ((k[0] === '"' && k.endsWith('"')) || (k[0] === "'" && k.endsWith("'"))) k = k.slice(1, -1);
    keys.push(k);
  }
  return keys;
}

/** Collect chunk ids from id->hash object maps embedded in a function source. */
function idsFromFnSource(fnSrc) {
  const ids = new Set();
  const objRe = /\{[^{}]*\}/g;
  let om;
  while ((om = objRe.exec(fnSrc))) {
    const body = om[0];
    if (!/:\s*["'][0-9a-zA-Z_]+["']/.test(body)) continue; // values look like hashes
    for (const k of keysFromMapBody(body)) ids.add(k);
  }
  return [...ids];
}

/** Find the innermost `function(...){...}` whose body contains `innerIdx`. */
function enclosingFunction(text, innerIdx) {
  let idx = innerIdx;
  while ((idx = text.lastIndexOf("function", idx - 1)) >= 0) {
    const paren = text.indexOf("(", idx);
    if (paren < 0 || paren - idx > 20) continue; // "function NAME(" header only
    const pend = matchPair(text, paren);
    if (pend < 0) continue;
    const br = text.indexOf("{", pend);
    if (br < 0) continue;
    const bend = matchPair(text, br);
    if (bend < 0) continue;
    if (br <= innerIdx && innerIdx <= bend) return text.slice(idx, bend + 1);
    if (bend < innerIdx) return null; // nearest function closes before target
  }
  return null;
}

/** Replace webpack publicPath refs (`X.p`) with "" so a builder evals standalone. */
function neutralizePublicPath(src) {
  return src.replace(/\b[A-Za-z_$][\w$]*\.p\b/g, '""');
}

/** Find publicPath from a `.p="..."` assignment. */
export function parsePublicPath(text) {
  const m =
    text.match(/__webpack_require__\.p\s*=\s*(["'])((?:\\.|(?!\1).)*)\1/) ||
    text.match(/\.p\s*=\s*(["'])((?:\\.|(?!\1).)*)\1/);
  return m ? m[2] : "";
}

/** Run a builder fn over map keys, adding resolved JS URLs to `found`. */
function harvest(fn, keys, publicPath, baseUrl, found) {
  let added = 0;
  for (const id of keys) {
    let file;
    try {
      const asNum = Number(id);
      file = fn(Number.isInteger(asNum) && String(asNum) === id ? asNum : id);
    } catch { continue; }
    if (typeof file !== "string" || !file || file.includes("undefined")) continue;
    if (!/\.(m|c)?js(\?|$)/i.test(file)) continue; // keep JS only
    try {
      found.add(new URL(publicPath + file, baseUrl).href);
      added++;
    } catch { /* ignore */ }
  }
  return added;
}

/**
 * Recover absolute chunk URLs from one bundle's text.
 * @param {string} text bundle source
 * @param {string} baseUrl base URL for resolution (prefer the PAGE url, not the
 *   bundle url, since publicPath is document-relative)
 * @param {string} [publicPathHint]
 * @returns {{urls:string[], publicPath:string, method:string}}
 */
export function chunkUrlsFromText(text, baseUrl, publicPathHint = "") {
  const publicPath = publicPathHint || parsePublicPath(text);
  const found = new Set();
  let method = "none";

  // Strategy 1 (primary): map-anchored. Find flat objects whose values are
  // content hashes (>=6 hex chars — excludes moment's require.context module-id
  // maps like {"./af":"5c69"}), take the enclosing builder function, eval it,
  // and call it with the map's keys. Handles webpack4 named builders + webpack5.
  const objRe = /\{[^{}]*\}/g;
  let om;
  const seenFns = new Set();
  while ((om = objRe.exec(text))) {
    const body = om[0];
    const hexVals = (body.match(/:\s*["'][0-9a-f]{6,}["']/g) || []).length;
    if (hexVals < 2) continue; // needs to look like a real chunk-hash map
    const fnSrc = enclosingFunction(text, om.index);
    if (!fnSrc || seenFns.has(fnSrc)) continue;
    seenFns.add(fnSrc);
    const fn = safeEvalFn(neutralizePublicPath(fnSrc));
    if (!fn) continue;
    if (harvest(fn, keysFromMapBody(body), publicPath, baseUrl, found)) method = "map";
  }

  // Strategy 2: assignment-anchored builders — webpack5 `.u=`, webpack4 `jsonpScriptSrc=`.
  if (!found.size) {
    const anchors = [];
    let m;
    const uRe = /\.u\s*=\s*/g;
    while ((m = uRe.exec(text))) anchors.push({ at: m.index + m[0].length, kind: "u" });
    const jRe = /jsonpScriptSrc\s*=\s*/g;
    while ((m = jRe.exec(text))) anchors.push({ at: m.index + m[0].length, kind: "jsonp" });
    for (const a of anchors) {
      const fnSrc = extractFnExpr(text, a.at);
      if (!fnSrc || fnSrc.length < 8) continue;
      const fn = safeEvalFn(neutralizePublicPath(fnSrc));
      if (!fn) continue;
      const ids = idsFromFnSource(fnSrc);
      if (!ids.length) continue;
      if (harvest(fn, ids, publicPath, baseUrl, found)) method = a.kind;
    }
  }

  // Strategy 3 (last resort): literal hashed chunk paths sitting in the text.
  // Requires a content-hash segment and rejects relative require.context keys
  // (./x, ../x) so moment locale names never produce phantom URLs.
  if (!found.size) {
    const litRe = /["'`]((?:[\w./-]*\/)?[A-Za-z0-9][\w-]*\.[0-9a-f]{6,}\.(?:chunk\.)?js)["'`]/g;
    let lm;
    while ((lm = litRe.exec(text))) {
      const rel = lm[1];
      if (rel.startsWith("http") || rel.startsWith("./") || rel.startsWith("../")) continue;
      try {
        found.add(new URL(publicPath + rel, baseUrl).href);
      } catch { /* ignore */ }
    }
    if (found.size) method = "literal";
  }

  return { urls: [...found], publicPath, method };
}

/**
 * Extract absolute JS/JSON asset URLs referenced as string literals in bundle
 * text (HaE-style). Catches cross-origin + async-injected scripts (e.g. APM
 * loaders) that timing-based capture misses, and third-party SDK plugin URLs.
 * Filters source-view noise (github/gitlab/bitbucket blob|tree links).
 * @param {string} text
 * @param {string} baseUrl page URL, to resolve root-absolute paths
 * @returns {string[]}
 */
export function refsFromText(text, baseUrl) {
  const out = new Set();
  const NOISE_HOST =
    /(^|\.)(github\.com|gitlab\.com|bitbucket\.org|googletagmanager\.com|google-analytics\.com|w3\.org|schema\.org)$/i;
  const add = (raw) => {
    let u;
    try {
      u = new URL(raw, baseUrl);
    } catch {
      return;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return;
    if (NOISE_HOST.test(u.hostname)) return;
    if (/\/(blob|tree)\//.test(u.pathname)) return; // source-view links
    if (!/\.(m|c)?js(on)?$/i.test(u.pathname)) return;
    out.add(u.href.split("#")[0]);
  };
  // full + protocol-relative URLs
  const reUrl = /(?:https?:)?\/\/[A-Za-z0-9._:@-]+(?:\/[A-Za-z0-9._~-]+)+\.(?:m|c)?js(?:on)?\b/g;
  let m;
  while ((m = reUrl.exec(text))) {
    let s = m[0];
    if (s.startsWith("//")) s = "https:" + s;
    add(s);
  }
  // quoted root-absolute paths
  const reAbs = /["'`](\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\.(?:m|c)?js(?:on)?)\b/g;
  while ((m = reAbs.exec(text))) add(m[1]);
  return [...out];
}
