# webpack-dl

One-shot **webpack chunk-map extractor + downloader** (CLI).

Give it a target URL or host. It loads the page in a headless browser, reads the
webpack runtime's chunk map ("映射"), enumerates **every** JS chunk — including
lazy chunks that were never requested during normal browsing — and downloads them
all into a folder named after the target host/IP. Built to feed batch JS
sensitive-info recon.

This is a CLI re-implementation of the "提取映射 + 一键下载" feature of the
`Webpack_extract` browser extension, hardened for automation: real webpack
runtime access **plus** a static-text fallback, session cookies carried into the
download, proxy support, and a machine-readable manifest per target.

## How it works

For each target:

1. **Load** the page in headless Chrome (`puppeteer-core`), capturing every JS
   response (initial + dynamically loaded chunks).
2. **Enumerate** chunks from the live webpack runtime via the JSONP *push-trick*:
   push `[[probeId],{},runtime]` onto `webpackChunk*` so webpack hands us
   `__webpack_require__`, then call `require.u(id)` for every id baked into the
   chunk map — resolving exact filenames with webpack's own logic + `require.p`
   (publicPath). This surfaces lazy chunks a crawler never touches.
3. **Static parse** (primary for webpack 4, backstop for webpack 5): scan the
   bundle text for the chunkId→hash map. Strategy 1 (*map-anchored*) finds flat
   objects whose values are content hashes (≥6 hex chars, so moment's
   `require.context` module-id maps like `{"./af":"5c69"}` are excluded), takes
   the enclosing builder function, evals it in an empty sandbox, and calls it per
   key — handling webpack-4 named builders (`function r(e){return c.p+...}`) and
   webpack-5 alike. Strategy 2 anchors on `.u=`/`jsonpScriptSrc=`. Strategy 3 is
   a hash-required literal scan. This runs even when step 2 succeeds (additive).
4. **Referenced-URL scan** (HaE-style): regex the bundle text for absolute
   `*.js`/`*.json` URLs referenced as string literals — cross-origin and
   async-injected scripts (APM loaders, third-party SDK plugins) that timing-based
   capture misses. Source-view noise (github/gitlab `blob`/`tree` links) filtered.
5. **Download** the union (Node-side `fetch`, not CORS-bound) carrying the
   browser's cookies + UA + Referer, into `<out>/<host-or-ip>/`, mirroring URL
   paths, with a `_manifest.json`. A `.js` URL that returns `text/html` (login/
   error/redirect page) is rejected, never saved as JavaScript.

## Requirements

- Node >= 18 (uses global `fetch`, `node:util` `parseArgs`)
- Google Chrome / Chromium (auto-detected: system installs, `~/.cache/puppeteer`,
  `CHROME_PATH`/`PUPPETEER_EXECUTABLE_PATH` env, or `--chrome <path>`)

```bash
npm install    # installs puppeteer-core (skips its Chrome download)
```

## Build a standalone binary

Compile to a single self-contained executable (bundles the JS + Bun runtime; no
`node_modules` needed at runtime — only a system Chrome). Requires [Bun](https://bun.sh).

```bash
bun install
bun run build            # -> dist/webpack-dl for the current platform
bun run build:all        # -> dist/webpack-dl-{linux-x64,linux-arm64,darwin-arm64,darwin-x64,win-x64.exe}
```

Per-platform targets are also individual scripts (`build:linux-x64`, etc.). The
binary is ~60–95 MB (embedded runtime) and needs Chrome/Chromium present on the
host it runs on. Deploy example:

```bash
scp dist/webpack-dl-linux-x64 jumphost:/usr/local/bin/webpack-dl
ssh jumphost 'webpack-dl https://app.internal.example.com -o loot'
```

## Usage

```bash
webpack-dl [options] <target> [target...]
webpack-dl -l targets.txt [options]
```

Targets may be full URLs or bare hosts/IPs (bare → `https://`).

### Options

| Flag | Description | Default |
|---|---|---|
| `-l, --list <file>` | targets file, one per line (`#` comments ok) | |
| `-o, --out <dir>` | output directory | `./downloads` |
| `-c, --concurrency <n>` | parallel downloads per target | `8` |
| `--chrome <path>` | Chrome/Chromium executable | auto-detect |
| `--headful` | visible browser window | headless |
| `--timeout <ms>` | navigation timeout | `45000` |
| `--wait <ms>` | extra settle wait after load | `1500` |
| `--proxy <url>` | proxy, e.g. `http://127.0.0.1:8080`, `socks5://…` | |
| `--ua <string>` | override User-Agent | |
| `--header <k:v>` | extra request header (repeatable) | |
| `--cookie <string>` | Cookie header for authenticated targets | |
| `--insecure` / `--secure` | ignore / enforce TLS verification | insecure |
| `--no-static` | disable static-text fallback | off |
| `-q, --quiet` | only print the final per-target summary | |
| `-h, --help` | help | |

### Examples

```bash
# Single target
webpack-dl https://app.example.com

# Custom out dir + concurrency, mixed URL and host:port
webpack-dl -o loot -c 16 app.example.com 10.0.0.5:8443

# Batch from scope file, through Burp, with a session cookie
webpack-dl -l scope.txt --proxy http://127.0.0.1:8080 --cookie "sid=abc123"
```

## Output layout

```
downloads/
└── app.example.com/                 # one dir per target host (host_port when non-default)
    ├── _manifest.json               # target, counts, per-file url/path/size, errors
    └── static/js/
        ├── main.9c1f2e3a.js
        ├── 0.1493a0c8.chunk.js
        ├── 1.f63e6eba.chunk.js      # lazy chunk — never loaded by the page
        └── 2.4e7d497d.chunk.js
```

`_manifest.json` is the handoff for a downstream sensitive-info scanner: it lists
every saved file (with source URL and size) and every failed URL with its error.

## Testing

A self-contained webpack-5 fixture (page loads `main.js` + dynamically loads
chunk 0; chunks 1 & 2 are lazy and never loaded) verifies enumeration + download.

**Automated** (asserts the full pipeline, incl. that the hidden lazy chunks land
on disk with real bytes; requires Chrome — auto-skips if none is found):

```bash
npm test          # node --test test/*.test.mjs  ->  5/5, ~3s
```

**Manual** (eyeball the CLI against the fixture):

```bash
PORT=8791 node test/fixture-server.mjs &          # prints FIXTURE_URL=...
node src/cli.js http://127.0.0.1:8791/ -o /tmp/wpdl-test
# expect: runtime enumerate chunks=3, 4/4 saved, hidden chunks 1 & 2 present
```

## Notes / limits

- Both webpack 4 (`webpackJsonp`, named-function builder) and webpack 5
  (`webpackChunk*`, `.u`/`.p`) are handled: the live push-trick covers webpack 5,
  and the map-anchored static parse covers webpack 4 and acts as a backstop.
  Heavily custom loaders may need the `--no-static` toggle or manual review.
- JavaScript (`.js/.mjs/.cjs`) and config/data `.json` the page loads are saved
  (config JSON often holds endpoints/keys — useful recon). Extensionless XHR/API
  endpoints without a JS content-type are excluded. Cross-origin referenced assets
  are saved by URL path under the target-host dir; the true URL is in the manifest.
- `--insecure` (default) sets `NODE_TLS_REJECT_UNAUTHORIZED=0` for the download
  path so self-signed intranet targets work; pass `--secure` to enforce TLS.
- Authorized/defensive use only — deploy against systems you own or are permitted
  to test.
