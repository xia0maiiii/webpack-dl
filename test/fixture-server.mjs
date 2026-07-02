// Minimal but authentic webpack-5 fixture for smoke-testing webpack-dl.
// Page loads main.js which dynamically loads chunk 0; chunks 1 & 2 are lazy and
// NEVER requested during normal browsing — the extractor must still find them.
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

const HASHES = { 0: "1493a0c8", 1: "f63e6eba", 2: "4e7d497d" };

const INDEX = `<!doctype html><html><head><meta charset="utf-8"><title>fixture</title></head>
<body><div id="root">后台管理系统</div>
<script src="/static/js/main.9c1f2e3a.js"></script>
</body></html>`;

// Authentic-shape webpack 5 runtime: JSONP global, chunk map in u(), publicPath in p(),
// real script-loading via require.e so chunk 0 loads dynamically at runtime.
const MAIN = `(() => {
  "use strict";
  var __webpack_modules__ = {};
  var __webpack_require__ = (id) => {
    var m = __webpack_modules__[id];
    if (m) { var e = {}; m(e, {}, __webpack_require__); return e; }
    return {};
  };
  __webpack_require__.m = __webpack_modules__;
  __webpack_require__.o = (obj, prop) => Object.prototype.hasOwnProperty.call(obj, prop);
  __webpack_require__.p = "/";
  __webpack_require__.u = (chunkId) =>
    "static/js/" + chunkId + "." + ({ 0: "1493a0c8", 1: "f63e6eba", 2: "4e7d497d" }[chunkId]) + ".chunk.js";
  var installedChunks = { main: 0 };
  __webpack_require__.f = {};
  __webpack_require__.e = (chunkId) =>
    Promise.all(Object.keys(__webpack_require__.f).reduce((promises, key) => {
      __webpack_require__.f[key](chunkId, promises);
      return promises;
    }, []));
  __webpack_require__.l = (url, done) => {
    var script = document.createElement("script");
    script.src = url;
    script.onload = () => done({ type: "load" });
    script.onerror = () => done({ type: "error" });
    document.head.appendChild(script);
  };
  __webpack_require__.f.j = (chunkId, promises) => {
    var installed = __webpack_require__.o(installedChunks, chunkId) ? installedChunks[chunkId] : undefined;
    if (installed === 0) return;
    var promise = new Promise((resolve, reject) => {
      installed = installedChunks[chunkId] = [resolve, reject];
    });
    promises.push((installed[2] = promise));
    var url = __webpack_require__.p + __webpack_require__.u(chunkId);
    __webpack_require__.l(url, () => {}, "chunk-" + chunkId, chunkId);
  };
  var webpackJsonpCallback = (parentChunkLoadingFunction, data) => {
    var [chunkIds, moreModules, runtime] = data;
    var chunkId, i = 0;
    if (chunkIds.some((id) => installedChunks[id] !== 0)) {
      for (var moduleId in moreModules) {
        if (__webpack_require__.o(moreModules, moduleId)) {
          __webpack_require__.m[moduleId] = moreModules[moduleId];
        }
      }
      if (runtime) runtime(__webpack_require__);
    }
    if (parentChunkLoadingFunction) parentChunkLoadingFunction(data);
    for (; i < chunkIds.length; i++) {
      chunkId = chunkIds[i];
      if (__webpack_require__.o(installedChunks, chunkId) && installedChunks[chunkId]) {
        installedChunks[chunkId][0]();
      }
      installedChunks[chunkId] = 0;
    }
  };
  var chunkLoadingGlobal = (self.webpackChunkfixture = self.webpackChunkfixture || []);
  chunkLoadingGlobal.forEach(webpackJsonpCallback.bind(null, 0));
  chunkLoadingGlobal.push = webpackJsonpCallback.bind(null, chunkLoadingGlobal.push.bind(chunkLoadingGlobal));
  // Entry: dynamically load ONLY chunk 0. Chunks 1 & 2 stay hidden.
  __webpack_require__.e(0).then(() => { window.__loaded0 = true; });
})();`;

function chunkBody(id) {
  const secret =
    id === 0
      ? 'const API_KEY = "AKIAIOSFODNN7EXAMPLE0";'
      : id === 1
      ? 'const ADMIN_ENDPOINT = "/api/v1/internal/admin"; const token = "hidden-chunk-1-secret";'
      : 'const DB_PASSWORD = "sup3rs3cr3t-in-chunk-2";';
  return `(self.webpackChunkfixture = self.webpackChunkfixture || []).push([[${id}], {
  "chunk-${id}": (exports) => { ${secret} exports.default = ${id}; }
}]);`;
}

function handler(req, res) {
  const url = req.url.split("?")[0];
  if (url === "/" || url === "/index.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(INDEX);
  }
  if (url === "/static/js/main.9c1f2e3a.js") {
    res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
    return res.end(MAIN);
  }
  const cm = url.match(/^\/static\/js\/(\d+)\.[0-9a-f]+\.chunk\.js$/);
  if (cm) {
    const id = Number(cm[1]);
    if (HASHES[id] !== undefined) {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      return res.end(chunkBody(id));
    }
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
}

/**
 * Start the fixture on an ephemeral (or given) port.
 * @param {{port?:number}} [opts]
 * @returns {Promise<{url:string, port:number, close:()=>Promise<void>}>}
 */
export function startFixture({ port = 0 } = {}) {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(port, "127.0.0.1", () => {
      const { port: boundPort } = server.address();
      resolve({
        url: `http://127.0.0.1:${boundPort}/`,
        port: boundPort,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

// Standalone: `node test/fixture-server.mjs` prints FIXTURE_URL and stays up.
// Guard against the node test runner, which (a) sets NODE_TEST_CONTEXT and (b)
// would otherwise discover this file under test/ and hang on the long-lived server.
if (
  !process.env.NODE_TEST_CONTEXT &&
  process.argv[1] &&
  fileURLToPath(import.meta.url) === process.argv[1]
) {
  const { url } = await startFixture({ port: Number(process.env.PORT || 0) });
  console.log(`FIXTURE_URL=${url}`);
}
