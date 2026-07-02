// Locate a usable Chrome/Chromium executable without requiring a puppeteer download.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const CANDIDATES = [
  // macOS system installs
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  // Linux
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/microsoft-edge",
  // Windows
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
];

// Scan the puppeteer download cache (~/.cache/puppeteer/chrome/<build>/...) for Chrome-for-Testing.
function scanPuppeteerCache() {
  const found = [];
  const base = join(homedir(), ".cache", "puppeteer", "chrome");
  if (!existsSync(base)) return found;
  let builds;
  try {
    builds = readdirSync(base);
  } catch {
    return found;
  }
  // Newest build first (roughly, by version string sort descending).
  builds.sort().reverse();
  for (const b of builds) {
    const macArm = join(base, b, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing");
    const macX64 = join(base, b, "chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing");
    const linux = join(base, b, "chrome-linux64", "chrome");
    const win = join(base, b, "chrome-win64", "chrome.exe");
    for (const p of [macArm, macX64, linux, win]) {
      if (existsSync(p)) found.push(p);
    }
  }
  return found;
}

/**
 * Resolve a Chrome executable path.
 * Priority: explicit override -> PUPPETEER_EXECUTABLE_PATH / CHROME_PATH env
 *           -> known system installs -> puppeteer cache.
 * @param {string} [override]
 * @returns {string}
 */
export function findChrome(override) {
  const tries = [];
  if (override) tries.push(override);
  if (process.env.PUPPETEER_EXECUTABLE_PATH) tries.push(process.env.PUPPETEER_EXECUTABLE_PATH);
  if (process.env.CHROME_PATH) tries.push(process.env.CHROME_PATH);
  tries.push(...CANDIDATES);
  for (const p of tries) {
    if (p && existsSync(p)) return p;
  }
  const cached = scanPuppeteerCache();
  if (cached.length) return cached[0];
  throw new Error(
    "No Chrome/Chromium executable found. Set --chrome <path> or CHROME_PATH env, " +
      "or install Google Chrome."
  );
}
