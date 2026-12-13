// 開発用の配信（担当D の入口サーバーが無い間の画面確認用）。web/ と /tiles/（_bulk/tiles）だけを配る。/api は無いので画面は見本で動く。
// 使い方: node web/tools/serve.mjs [ポート=8750]。待ち受けは 127.0.0.1 だけ。
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(here, "..");
const TILES = path.resolve(process.env.MEGURI_TILES || path.join(here, "../../../../../_bulk/tiles"));
const PORT = Number(process.argv[2] || 8750);
const HOST = process.env.MEGURI_HOST || "127.0.0.1";
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".pbf": "application/x-protobuf", ".mvt": "application/vnd.mapbox-vector-tile" };

http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  let base = WEB, rel = u.pathname === "/" ? "/index.html" : u.pathname;
  if (rel.startsWith("/tiles/")) { base = TILES; rel = rel.slice(6); }
  if (rel.startsWith("/tools/")) { res.writeHead(404); return res.end(); }
  const f = path.join(base, path.normalize(decodeURIComponent(rel)).replace(/^[/\\]+/, ""));
  if (!f.startsWith(base)) { res.writeHead(403); return res.end(); }
  fs.stat(f, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { "content-type": "application/json" }); return res.end('{"error":"not found"}'); }
    res.writeHead(200, { "content-type": TYPES[path.extname(f).toLowerCase()] || "application/octet-stream", "content-length": st.size, "cache-control": "no-cache" });
    fs.createReadStream(f).pipe(res);
  });
}).listen(PORT, HOST, () => console.log(`serve http://${HOST}:${PORT}/  tiles=${TILES}`));
