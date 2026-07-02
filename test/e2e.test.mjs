// Black-box e2e smoke test for the `webpack-dl` CLI.
//
// Headline contract under test: the tool downloads EVERY webpack JS chunk,
// including the LAZY chunks (1 & 2) that the fixture page never requests during
// normal browsing. A naive crawler would only capture main + chunk 0; webpack-dl
// must enumerate the runtime chunk map and fetch the hidden chunks too.
//
// This exercises the real pipeline end to end (headless Chrome load -> runtime
// chunk enumeration -> static chunk-map parse -> Node-side download -> manifest),
// replacing manual eyeballing of CLI output. Chrome is required; if the project's
// own resolver can't find it, the whole suite is SKIPPED (never failed).
import { describe, before, after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync, readFileSync, statSync } from "node:fs";

import { startFixture } from "./fixture-server.mjs";
import { findChrome } from "../src/chrome.js";

// Resolve paths relative to THIS file (project root = one dir up from test/),
// never process.cwd() — the runner may be invoked from anywhere.
const testDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(testDir, "..");
const cliPath = path.join(projectRoot, "src", "cli.js");

// Chrome-skip guard: resolve via the project's own resolver; if it throws,
// mark the suite skipped (with a reason) rather than failing on Chrome-less hosts.
let skipReason = false;
try {
  findChrome();
} catch (e) {
  skipReason = `Chrome/Chromium not found (findChrome threw: ${e.message}) — skipping e2e`;
}

// Fixed webpack build hashes baked into the fixture. main + chunk 0 are loaded at
// runtime; chunks 1 & 2 are lazy and never requested by the page.
const EXPECTED = [
  "static/js/main.9c1f2e3a.js",
  "static/js/0.1493a0c8.chunk.js",
  "static/js/1.f63e6eba.chunk.js", // LAZY — critical
  "static/js/2.4e7d497d.chunk.js", // LAZY — critical
];
const LAZY = ["static/js/1.f63e6eba.chunk.js", "static/js/2.4e7d497d.chunk.js"];

// Spawn the CLI as a real child process from project-root cwd, letting it
// auto-detect Chrome. Combine stdout+stderr so a non-zero exit is diagnosable.
function runCli(url, outDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, url, "-o", outDir], {
      cwd: projectRoot,
    });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
}

describe(
  "webpack-dl e2e: downloads lazy webpack chunks the page never requests",
  { skip: skipReason, timeout: 60000 },
  () => {
    let fixture;
    let tmpDir;
    let baseDir; // <tmpDir>/127.0.0.1_<ephemeral-port>
    let cli; // { code, output } from the single shared CLI run

    // Run the expensive Chrome launch + download exactly ONCE for all assertions.
    before(
      async () => {
        tmpDir = await mkdtemp(path.join(os.tmpdir(), "wpdl-"));
        fixture = await startFixture();
        // Port is ephemeral — derive the host dir, never hardcode it.
        baseDir = path.join(tmpDir, `127.0.0.1_${fixture.port}`);
        cli = await runCli(fixture.url, tmpDir);
      },
      { timeout: 60000 }
    );

    // Always tear down, even if setup or an assertion threw.
    after(async () => {
      if (fixture) await fixture.close().catch(() => {});
      if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    });

    test("CLI exits 0", () => {
      assert.equal(cli.code, 0, `CLI exited with ${cli.code}. Combined output:\n${cli.output}`);
    });

    test("all 4 expected chunk files exist on disk and are non-empty", () => {
      for (const rel of EXPECTED) {
        const file = path.join(baseDir, rel);
        assert.ok(existsSync(file), `expected file missing: ${rel}\nCombined output:\n${cli.output}`);
        assert.ok(statSync(file).size > 0, `expected file is empty: ${rel}`);
      }
    });

    test("HEADLINE: both LAZY chunks (1 & 2), never requested by the page, are downloaded", () => {
      for (const rel of LAZY) {
        const file = path.join(baseDir, rel);
        assert.ok(
          existsSync(file),
          `lazy chunk was NOT downloaded (the whole point of the tool): ${rel}\nCombined output:\n${cli.output}`
        );
        assert.ok(statSync(file).size > 0, `lazy chunk downloaded but empty: ${rel}`);
      }
    });

    test("_manifest.json: saved=4, failed=0, no errors, basenames match", () => {
      const mfPath = path.join(baseDir, "_manifest.json");
      assert.ok(existsSync(mfPath), `_manifest.json missing\nCombined output:\n${cli.output}`);
      const manifest = JSON.parse(readFileSync(mfPath, "utf8"));

      assert.equal(manifest.saved, 4, "manifest.saved");
      assert.equal(manifest.failed, 0, "manifest.failed");
      assert.deepEqual(manifest.errors, [], "manifest.errors should be empty");
      assert.equal(manifest.files.length, 4, "manifest.files.length");
      for (const entry of manifest.files) {
        assert.ok(entry.size > 0, `manifest file entry has non-positive size: ${entry.url}`);
      }

      const savedNames = new Set(manifest.files.map((f) => path.basename(f.path)));
      const expectedNames = new Set(EXPECTED.map((rel) => path.basename(rel)));
      assert.deepEqual(savedNames, expectedNames, "set of saved basenames must equal the 4 expected names");
    });

    test("lazy chunk content sanity: planted markers prove real bytes were fetched", () => {
      const c1 = readFileSync(path.join(baseDir, "static/js/1.f63e6eba.chunk.js"), "utf8");
      const c2 = readFileSync(path.join(baseDir, "static/js/2.4e7d497d.chunk.js"), "utf8");
      assert.ok(c1.includes("hidden-chunk-1-secret"), "chunk 1 marker 'hidden-chunk-1-secret' missing");
      assert.ok(c2.includes("sup3rs3cr3t-in-chunk-2"), "chunk 2 marker 'sup3rs3cr3t-in-chunk-2' missing");
    });
  }
);
