// Shared helpers: host-dir naming, path-safe mapping, concurrency pool.
import { URL } from "node:url";

/**
 * Directory name for a target = hostname, plus _port when non-default.
 * IPv6 brackets and colons are sanitized to be filesystem-safe.
 * @param {string} targetUrl
 * @returns {string}
 */
export function hostDirName(targetUrl) {
  const u = new URL(targetUrl);
  let host = u.hostname; // already without brackets for IPv6
  // sanitize characters illegal on common filesystems
  host = host.replace(/[^A-Za-z0-9._\-]/g, "_");
  const port = u.port;
  const isDefault =
    !port ||
    (u.protocol === "http:" && port === "80") ||
    (u.protocol === "https:" && port === "443");
  return isDefault ? host : `${host}_${port}`;
}

/**
 * Map a resource URL to a relative on-disk path (pathname minus leading slash,
 * query dropped). Guards against path traversal and empty names.
 * @param {string} resourceUrl
 * @returns {string}
 */
export function urlToRelPath(resourceUrl) {
  const u = new URL(resourceUrl);
  let p = decodeURIComponent(u.pathname);
  p = p.replace(/^\/+/, "");
  if (p === "" || p.endsWith("/")) p += "index.js";
  // split, drop traversal + empty + drive-letter segments, sanitize each
  const parts = p
    .split("/")
    .filter((s) => s && s !== "." && s !== "..")
    .map((s) => s.replace(/[<>:"\\|?*\x00-\x1f]/g, "_"));
  if (parts.length === 0) return "index.js";
  return parts.join("/");
}

/**
 * Run async tasks with bounded concurrency, preserving input order in results.
 * @template T,R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item:T, index:number)=>Promise<R>} worker
 * @returns {Promise<R[]>}
 */
export async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * Normalize a user-supplied target into an absolute URL string.
 * Bare hosts/IPs default to https://.
 * @param {string} target
 * @returns {string}
 */
export function normalizeTarget(target) {
  const t = target.trim();
  if (!t) throw new Error("empty target");
  if (/^https?:\/\//i.test(t)) return t;
  return "https://" + t;
}

/**
 * Should a page-loaded resource be collected? Keeps JavaScript (.js/.mjs/.cjs)
 * and config/data files (.json) that the page actually loads — config JSON often
 * holds endpoints/keys and is worth recon. Extensionless URLs are kept ONLY with
 * a JS content-type, so JSON XHR/API endpoints (no extension) are excluded.
 */
export function isCollectibleAsset(url, contentType) {
  let pathname;
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    return false;
  }
  if (/\.(m|c)?js$/.test(pathname)) return true;
  if (pathname.endsWith(".json")) return true; // config/data file (real, loaded)
  const hasExt = /\.[a-z0-9]{1,6}$/.test(pathname);
  // Extensionless + JS content-type ⇒ keep (bundlers sometimes serve raw paths).
  if (!hasExt && contentType && /(java|ecma)script/i.test(contentType)) return true;
  return false;
}
