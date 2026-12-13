// Meguri-Map の入口サーバー（ポート 8740）。Node 標準モジュールだけで動く（npm の依存なし）。
// 待ち受けは 127.0.0.1 と Tailscale のアドレス（100.64.0.0/10）だけ（Explain-Desk と同じ）。
// 中継: /api/places/*・/api/evidence・/api/profile・/api/sources* → 127.0.0.1:8741（A）、/api/route/* → 127.0.0.1:8742（B）。相手が無い間は見本を返す（upstream.mjs）。
// 配信: / → web/（C）、/tiles/ → 地図タイル（C。Range 対応なので .pmtiles も配れる）。
// 外部: GET /api/ext/status、GET /api/ext/:svc/search（hotpepper|rakuten|yahoo）、POST /api/ext/navitime/route、GET /api/config（external.mjs）。
// プラン: POST /api/plan（SSE）、GET /api/plans、GET /api/plans/:id、GET /api/plans/:id/live（つなぎ直し）。
import http from "node:http";
import { readFile, readdir, stat, mkdir, rename } from "node:fs/promises";
import { createReadStream, existsSync } from "node:fs";
import { join, dirname, extname, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { networkInterfaces } from "node:os";
import { upstream, mockFor, UP, MOCK } from "./upstream.mjs";
import { setup } from "./plan.mjs";
import { loadEnv, ext, SEARCH_SERVICES, keepDnsWarm } from "./external.mjs";
keepDnsWarm(); // 外部サービスの名前解決を覚えておく（間が空いた後の 1.1 秒を消す）

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
loadEnv(join(ROOT, ".env")); // 外部のキー（.env は git に入らない）。既にある環境変数が優先
const PORT = Number(process.env.MEGURI_PORT || 8740);
const WEB = resolve(process.env.MEGURI_WEB || join(ROOT, "web"));
const TILES = resolve(process.env.MEGURI_TILES || join(ROOT, "_bulk", "tiles"));
const { makePlan, loadPlan, editStops, PLANS, ID, geocode, readPage, warm } = setup(ROOT);

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json; charset=utf-8", ".webmanifest": "application/manifest+json",
  ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon", ".woff2": "font/woff2",
  ".pbf": "application/x-protobuf", ".mvt": "application/vnd.mapbox-vector-tile", ".pmtiles": "application/octet-stream" };

const json = (res, code, obj, extra = {}) => { res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra }); res.end(JSON.stringify(obj)); };
async function rawBody(req, limit = 2e6) {
  const c = []; let n = 0;
  for await (const x of req) { n += x.length; if (n > limit) throw new Error("too large"); c.push(x); }
  return Buffer.concat(c);
}

// ---- 静的ファイル（web/ と tiles/）。Range は .pmtiles のため ----
// キャッシュ: ETag（大きさ＋最終更新時刻）と Last-Modified を付け、If-None-Match / If-Modified-Since が合えば 304（本文なし）。
// 期限は cacheFor で決める: タイル・字形・絵は長め、変わりうる物（画面・style.json・*.json）は毎回確かめる（304 なら本文は来ない）。
const TILE_MAX_AGE = Number(process.env.MEGURI_TILE_MAX_AGE || 7 * 86400);
function cacheFor(base, f) {
  if (base === TILES && !/\.json$/i.test(f)) return `public, max-age=${TILE_MAX_AGE}`;
  if (base === TILES) return "public, max-age=3600"; // 絵の目録（sprites/*.json）など
  return "no-cache"; // web/（index.html・app.js・map/style.json）
}
function notModified(req, etag, mtimeMs) {
  const inm = req.headers["if-none-match"];
  if (inm) return inm.split(",").some((t) => { t = t.trim(); return t === "*" || t.replace(/^W\//, "") === etag.replace(/^W\//, ""); });
  const ims = Date.parse(req.headers["if-modified-since"] || "");
  return !Number.isNaN(ims) && Math.floor(mtimeMs / 1000) * 1000 <= ims;
}
async function serveFile(base, rel, req, res) {
  const f = join(base, normalize(decodeURIComponent(rel)).replace(/^([/\\])+/, ""));
  if (!f.startsWith(base)) return json(res, 403, { error: "forbidden" });
  const st = await stat(f).catch(() => null);
  if (!st || !st.isFile()) return false;
  const type = TYPES[extname(f).toLowerCase()] || "application/octet-stream";
  const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const cache = { etag, "last-modified": st.mtime.toUTCString(), "cache-control": cacheFor(base, f) };
  if (["GET", "HEAD"].includes(req.method) && notModified(req, etag, st.mtimeMs)) { res.writeHead(304, cache); return res.end(), true; }
  const ifRange = req.headers["if-range"];
  const range = (!ifRange || ifRange === etag || ifRange === cache["last-modified"]) && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
  if (range) {
    let s = range[1] === "" ? st.size - Number(range[2]) : Number(range[1]);
    let e = range[1] === "" || range[2] === "" ? st.size - 1 : Math.min(Number(range[2]), st.size - 1);
    if (!(s >= 0 && s <= e)) { res.writeHead(416, { "content-range": `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { "content-type": type, "content-length": e - s + 1, "content-range": `bytes ${s}-${e}/${st.size}`, "accept-ranges": "bytes", ...cache });
    createReadStream(f, { start: s, end: e }).pipe(res);
    return true;
  }
  res.writeHead(200, { "content-type": type, "content-length": st.size, "accept-ranges": "bytes", ...cache });
  if (req.method === "HEAD") return res.end(), true;
  createReadStream(f).pipe(res);
  return true;
}

// ---- 中継（A・B）。つながらない時は見本（印: x-meguri-mock: 1） ----
async function proxy(svc, path, req, res) {
  const body = ["GET", "HEAD"].includes(req.method) ? null : await rawBody(req);
  const h = {}; for (const k of ["content-type", "accept"]) if (req.headers[k]) h[k] = req.headers[k];
  if (body) h["content-length"] = body.length;
  const r = await upstream(svc, req.method, path, body, h);
  // A は起動していても、取り決めに足された道（好みの台帳・取り込み口）がまだ無い（404）ことがある。その間も見本で止めない
  const newPath = /^\/(profile|sources)(\/|\?|$)/.test(path);
  if (r && !(newPath && r.status === 404 && MOCK !== "off")) {
    res.writeHead(r.status, { "content-type": r.headers["content-type"] || "application/json; charset=utf-8", "cache-control": "no-store" });
    return res.end(r.body);
  }
  if (MOCK === "off") return json(res, 502, { error: `${UP[svc].name}（127.0.0.1:${UP[svc].port}）が起動していません` });
  const m = mockFor(svc, req.method, path, body);
  if (m === null) return json(res, 404, { error: "見本の応答がありません", mock: true }, { "x-meguri-mock": "1" });
  return json(res, 200, m, { "x-meguri-mock": "1" });
}

// ---- プランの逐次転送。つなぎ直し用に出来事を残す（終わって 10 分は残す） ----
const lives = new Map();
const writable = (s) => s && !s.destroyed && !s.writableEnded;
const sseHead = { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" };
let running = 0;
const MAX_RUNNING = Number(process.env.MEGURI_MAX_PLANS || 2);

async function startPlan(input, res) {
  if (!String(input.request || "").trim()) return json(res, 400, { error: "request（依頼文）が空です" });
  if (input.plan_id && !ID.test(input.plan_id)) return json(res, 400, { error: "plan_id の形が違います" });
  if (running >= MAX_RUNNING) return json(res, 429, { error: `同時に作れるプランは ${MAX_RUNNING} 件までです` });
  running++;
  res.writeHead(200, sseHead);
  const live = { events: [], subs: new Set([res]), done: false, id: null };
  const ping = setInterval(() => { for (const s of live.subs) if (writable(s)) s.write(": ping\n\n"); }, 15000);
  const send = (ev, data) => {
    if (ev === "start") { live.id = data.id; lives.set(data.id, live); }
    const m = `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`;
    live.events.push(m);
    for (const s of live.subs) if (writable(s)) { try { s.write(m); } catch {} }
    if (ev === "done") {
      live.done = true; clearInterval(ping);
      for (const s of live.subs) if (writable(s)) { try { s.end(); } catch {} }
      setTimeout(() => { if (lives.get(live.id) === live) lives.delete(live.id); }, 600000);
    }
  };
  res.on("close", () => live.subs.delete(res)); // 画面が閉じても、作業は最後まで続けて保存する
  try { await makePlan(input, send); }
  catch (e) { if (!live.done) send("done", { id: live.id, error: String(e.message || e) }); console.error(new Date().toISOString(), "プランの失敗", e?.stack || e); }
  finally { running--; clearInterval(ping); }
}

function followLive(id, res) {
  const live = lives.get(id);
  if (!live) return false;
  res.writeHead(200, sseHead);
  for (const m of live.events) res.write(m);
  if (live.done) { res.end(); return true; }
  live.subs.add(res);
  res.on("close", () => live.subs.delete(res));
  return true;
}

async function listPlans() {
  const names = (await readdir(PLANS).catch(() => [])).filter((n) => /^p[0-9a-f]{12}\.json$/.test(n));
  const out = [];
  for (const n of names) {
    try {
      const p = JSON.parse(await readFile(join(PLANS, n), "utf8"));
      out.push({ id: p.id, title: p.title, request: p.request, updated_at: p.updated_at, confirmed: p.stops.filter((s) => s.status === "confirmed").length, unconfirmed: p.stops.filter((s) => s.status !== "confirmed").length });
    } catch {}
  }
  return out.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
}

async function health() {
  const probe = async (svc) => ({ name: UP[svc].name, port: UP[svc].port, up: !!(await upstream(svc, "GET", "/", null, {}, 1500)) });
  return { ok: true, port: PORT, mock: MOCK, places: await probe("places"), route: await probe("route"), web: existsSync(join(WEB, "index.html")), tiles: existsSync(TILES), running, autostart: await autostartStatus() };
}
// 常駐の見張り（tools/autostart/supervisor.mjs）の心拍。35 秒以内に書かれていれば動いている
async function autostartStatus() {
  try {
    const st = JSON.parse(await readFile(join(ROOT, "_bulk", "autostart", "status.json"), "utf8"));
    const stopped = existsSync(join(ROOT, "_bulk", "autostart", "STOP"));
    return { alive: Date.now() - Date.parse(st.heartbeat) < 35000, heartbeat: st.heartbeat, stopped_by_user: stopped,
      services: Object.fromEntries(Object.entries(st.services || {}).map(([k, v]) => [k, v.state])) };
  } catch { return { alive: false, installed: false }; }
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://x");
    const p = u.pathname;
    let m;
    if (p === "/api/health") return json(res, 200, await health());
    if (p.startsWith("/api/places/")) return await proxy("places", p.slice(4) + u.search, req, res);
    if (p === "/api/evidence" || p === "/api/profile" || p === "/api/sources" || p.startsWith("/api/sources/")) return await proxy("places", p.slice(4) + u.search, req, res); // 好みの台帳・取り込み口（A）
    if (p.startsWith("/api/route/") || p === "/api/route") return await proxy("route", (p.slice(10) || "/route") + u.search, req, res);
    if (p === "/api/page" && req.method === "GET") { // 調べ役がページを読む（meguri.mjs page）。PC の中からだけ受ける
      if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)) return json(res, 403, { error: "PC の中からだけ使える" });
      return json(res, 200, await readPage(u.searchParams.get("url") || "", u.searchParams.getAll("w")));
    }
    if (p === "/api/geocode" && req.method === "GET") {
      const g = await geocode(u.searchParams.get("q") || "");
      return g ? json(res, 200, { ...g, source: "https://msearch.gsi.go.jp/address-search/AddressSearch" }) : json(res, 404, { error: "住所が見つかりません" });
    }
    // ---- 外部の情報源（キーが無いサービスは configured:false。キーの値は返さない） ----
    if (p === "/api/ext/status" && req.method === "GET") return json(res, 200, ext.status());
    if (p === "/api/config" && req.method === "GET") { // Maps Embed のキーはブラウザに出る種類（HTTP リファラー制限で守る）なので、これだけ返す
      return json(res, 200, { google_embed_key: String(process.env.GOOGLE_MAPS_EMBED_KEY || "").trim() || null });
    }
    if ((m = /^\/api\/ext\/([a-z]+)\/search$/.exec(p)) && req.method === "GET") {
      if (!SEARCH_SERVICES.includes(m[1])) return json(res, 404, { error: `未対応のサービス: ${m[1]}（${SEARCH_SERVICES.join("|")}）` });
      const sp = u.searchParams;
      return json(res, 200, await ext.search(m[1], { q: sp.get("q") || "", lat: sp.get("lat"), lng: sp.get("lng"), radius_m: sp.get("radius_m") || 1000, limit: sp.get("limit") || 30 }));
    }
    if (p === "/api/ext/navitime/route" && req.method === "POST") {
      let input; try { input = JSON.parse((await rawBody(req)).toString("utf8") || "{}"); } catch { return json(res, 400, { error: "JSON が読めません" }); }
      return json(res, 200, await ext.transit({ from: input.from, to: input.to, depart_at: input.depart_at, order: input.order }));
    }
    if (p === "/api/warm" && req.method === "POST") return json(res, 200, { ok: true, restarted: warm() }); // 端末が入力を始めた合図
    if (p === "/api/plan" && req.method === "POST") {
      let input; try { input = JSON.parse((await rawBody(req)).toString("utf8") || "{}"); } catch { return json(res, 400, { error: "JSON が読めません" }); }
      return await startPlan(input, res);
    }
    if (p === "/api/plans" && req.method === "GET") return json(res, 200, await listPlans());
    if ((m = /^\/api\/plans\/([^/]+)\/live$/.exec(p))) {
      if (followLive(m[1], res)) return;
      return json(res, 404, { error: "作成中のプランではありません" });
    }
    if ((m = /^\/api\/plans\/([^/]+)$/.exec(p)) && req.method === "DELETE") { // 一覧から外す: 消さずに data/plans/trash へ移す（戻せる）
      if (!ID.test(m[1]) || !existsSync(join(PLANS, `${m[1]}.json`))) return json(res, 404, { error: "プランがありません" });
      const lv = lives.get(m[1]); if (lv && !lv.done) return json(res, 409, { error: "作成中のプランは消せません" });
      await mkdir(join(PLANS, "trash"), { recursive: true });
      await rename(join(PLANS, `${m[1]}.json`), join(PLANS, "trash", `${m[1]}.json`));
      return json(res, 200, await listPlans());
    }
    if ((m = /^\/api\/plans\/([^/]+)\/stops$/.exec(p)) && req.method === "PUT") { // 経由地の並べ替え・外す・足す
      if (!ID.test(m[1]) || !existsSync(join(PLANS, `${m[1]}.json`))) return json(res, 404, { error: "プランがありません" });
      const lv = lives.get(m[1]); if (lv && !lv.done) return json(res, 409, { error: "作成中のプランは編集できません" });
      let input; try { input = JSON.parse((await rawBody(req)).toString("utf8") || "{}"); } catch { return json(res, 400, { error: "JSON が読めません" }); }
      try { return json(res, 200, await editStops(m[1], input.items)); } catch (e) { return json(res, 400, { error: String(e.message || e) }); }
    }
    if ((m = /^\/api\/plans\/([^/]+)\/restore$/.exec(p)) && req.method === "POST") { // 消したプランを戻す
      if (!ID.test(m[1]) || !existsSync(join(PLANS, "trash", `${m[1]}.json`))) return json(res, 404, { error: "戻せるプランがありません" });
      await rename(join(PLANS, "trash", `${m[1]}.json`), join(PLANS, `${m[1]}.json`));
      return json(res, 200, await listPlans());
    }
    if ((m = /^\/api\/plans\/([^/]+)$/.exec(p)) && req.method === "GET") {
      const plan = await loadPlan(m[1]).catch(() => null);
      return plan ? json(res, 200, plan) : json(res, 404, { error: "プランがありません" });
    }
    if (p.startsWith("/api/")) return json(res, 404, { error: "not found" });
    if (p.startsWith("/tiles/")) {
      if (await serveFile(TILES, p.slice(7), req, res)) return;
      return json(res, 404, { error: "タイルがありません", dir: TILES });
    }
    if (["GET", "HEAD"].includes(req.method)) {
      if (await serveFile(WEB, p === "/" ? "index.html" : p, req, res)) return;
      if (p === "/") { // 画面（C）がまだ無い間
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(`<!doctype html><meta charset="utf-8"><title>Meguri-Map</title><p>画面（web/）はまだ置かれていません。<a href="/api/health">/api/health</a> ・ <a href="/api/plans">/api/plans</a>`);
      }
    }
    return json(res, 404, { error: "not found" });
  } catch (e) { if (!res.headersSent) json(res, 500, { error: String(e.message || e) }); else try { res.end(); } catch {} }
});

// 127.0.0.1 と Tailscale（100.64.0.0/10）のアドレスだけで待ち受ける。Tailscale は後から付くことがあるので 10 秒ごとに見直す
const tsHosts = () => {
  const out = [];
  for (const list of Object.values(networkInterfaces())) for (const a of list || []) {
    if (a.family !== "IPv4") continue;
    const [x, y] = a.address.split(".").map(Number);
    if (x === 100 && y >= 64 && y <= 127) out.push(a.address);
  }
  return out;
};
const bound = new Map();
function bindAll() {
  for (const h of ["127.0.0.1", ...tsHosts()]) {
    if (bound.has(h)) continue;
    const s = h === "127.0.0.1" ? server : http.createServer(server.listeners("request")[0]);
    bound.set(h, s);
    s.on("error", (e) => {
      console.error(`待ち受けに失敗 ${h}:${PORT} ${e.code || e.message}`);
      if (h === "127.0.0.1" && e.code === "EADDRINUSE") process.exit(1);
      bound.delete(h);
    });
    s.listen(PORT, h, () => console.log(`Meguri-Map: http://${h}:${PORT}/`));
  }
}
process.on("uncaughtException", (e) => console.error(new Date().toISOString(), "例外", e?.stack || e));
process.on("unhandledRejection", (e) => console.error(new Date().toISOString(), "例外（Promise）", e?.stack || e));
bindAll();
setInterval(bindAll, 10000);
