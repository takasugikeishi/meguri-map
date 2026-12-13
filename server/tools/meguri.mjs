#!/usr/bin/env node
// プラン生成中の Claude が使う道具。入口サーバー（8740）経由で A（場所の台帳・取り込み口・好みの台帳）と住所の座標を引く。
// 使い方（Claude に許可しているのは `node server/tools/meguri.mjs` で始まる命令だけ）:
//   node server/tools/meguri.mjs places "検索語" <lat> <lng> [radius_m] [limit]
//   node server/tools/meguri.mjs place <place_id>
//   node server/tools/meguri.mjs profile                                  好みの台帳
//   node server/tools/meguri.mjs sources                                  取り込み口（題材ごとの情報源の部品）の一覧
//   node server/tools/meguri.mjs source <source_id> "検索語" <lat> <lng>  その情報源で検索
//   node server/tools/meguri.mjs geocode "住所"                          国土地理院の住所検索で座標を出す
//   node server/tools/meguri.mjs page <URL> [語 ...]                    ページの本文（語を渡すとその前後だけ）。WebFetch の代わり
//   node server/tools/meguri.mjs ext <hotpepper|rakuten|yahoo> "語" <lat> <lng> [radius_m]
//        外部の情報源。hotpepper=飲食店の予算・クーポン、rakuten=宿の最安料金・評価、yahoo=電話・営業時間の補完。結果は source と url つき
//   node server/tools/meguri.mjs transit <lat1> <lng1> <lat2> <lng2> [depart_at] [time|fare|transit]
//        電車を含む経路（NAVITIME）。路線名・乗換・運賃・所要秒。order: time=時間優先, fare=運賃優先, transit=乗換少なめ
//   外部のキーが未設定のサービスは {configured:false} を返す（その時は使わない）
import http from "node:http";

const PORT = Number(process.env.MEGURI_PORT || 8740);
const get = (path) => new Promise((resolve) => {
  const req = http.get({ host: "127.0.0.1", port: PORT, path, timeout: 30000 }, (r) => {
    const c = []; r.on("data", (x) => c.push(x));
    r.on("end", () => { let d = null; try { d = JSON.parse(Buffer.concat(c).toString("utf8")); } catch {} resolve({ status: r.statusCode, mock: r.headers["x-meguri-mock"] === "1", data: d }); });
  });
  req.on("timeout", () => req.destroy(new Error("timeout")));
  req.on("error", (e) => resolve({ status: 0, error: String(e.message || e) }));
});
const post = (path, obj) => new Promise((resolve) => {
  const b = Buffer.from(JSON.stringify(obj));
  const req = http.request({ host: "127.0.0.1", port: PORT, path, method: "POST", timeout: 30000, headers: { "content-type": "application/json", "content-length": b.length } }, (r) => {
    const c = []; r.on("data", (x) => c.push(x));
    r.on("end", () => { let d = null; try { d = JSON.parse(Buffer.concat(c).toString("utf8")); } catch {} resolve({ status: r.statusCode, data: d }); });
  });
  req.on("timeout", () => req.destroy(new Error("timeout")));
  req.on("error", (e) => resolve({ status: 0, error: String(e.message || e) }));
  req.end(b);
});
const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== "")).toString();
const out = (o) => { process.stdout.write(JSON.stringify(o, null, 1) + "\n"); };

const [cmd, ...a] = process.argv.slice(2);
let r;
if (cmd === "places") r = await get(`/api/places/search?${qs({ q: a[0], lat: a[1], lng: a[2], radius_m: a[3] || 1500, limit: a[4] || 30, expand: 1 })}`); // expand=1: 種類の言葉（家電量販店・居酒屋など）を店名の系列と種類の札に広げる（2026-11-29 Q9）
else if (cmd === "place") r = await get(`/api/places/${encodeURIComponent(a[0] || "")}`);
else if (cmd === "profile") r = await get("/api/profile");
else if (cmd === "sources") r = await get("/api/sources");
else if (cmd === "source") r = await get(`/api/sources/${encodeURIComponent(a[0] || "")}/search?${qs({ q: a[1], lat: a[2], lng: a[3] })}`);
else if (cmd === "page") r = await get(`/api/page?${new URLSearchParams([["url", a[0] || ""], ...a.slice(1).map((w) => ["w", w])]).toString()}`);
else if (cmd === "ext") r = await get(`/api/ext/${encodeURIComponent(a[0] || "")}/search?${qs({ q: a[1], lat: a[2], lng: a[3], radius_m: a[4] || 1000 })}`);
else if (cmd === "transit") {
  r = await post("/api/ext/navitime/route", { from: { lat: Number(a[0]), lng: Number(a[1]) }, to: { lat: Number(a[2]), lng: Number(a[3]) }, depart_at: a[4] || undefined, order: a[5] || undefined });
  // 線の形（shape）と区間ごとの細目を外し、経路の要点だけを渡す。2026-11-29 修正後の再試 Q4: 出力が 100KB になり、
  // Claude には先頭 2KB（1 本目）しか見えず、NAVITIME の 3 本のうち 1 本しか答えなかった
  if (r.data && Array.isArray(r.data.routes)) {
    const hm = (t) => String(t || "").slice(11, 16);
    r.data = { source: r.data.source, fetched_at: r.data.fetched_at, count: r.data.routes.length,
      routes: r.data.routes.map((x) => ({ depart: hm(x.from_time), arrive: hm(x.to_time), time_min: Math.round((x.time_s || 0) / 60), fare_yen: x.fare_yen, fare_ic_yen: x.fare_ic_yen,
        transfers: x.transit_count, walk_m: x.walk_distance_m,
        legs: (x.legs || []).map((l) => `${hm(l.from_time)} ${l.from}→${l.to} ${l.line}${l.time_s ? `（${Math.round(l.time_s / 60)}分）` : ""}`) })) };
  }
}
else if (cmd === "geocode") r = await get(`/api/geocode?${qs({ q: a.join(" ") })}`);
else { out({ error: "使い方: profile|places|place|sources|source|geocode|page|ext|transit（このファイルの先頭を参照）" }); process.exit(2); }

if (r.mock) out({ mock: true, note: "この台帳はまだ無い（見本しか無い）。見本は使わず、Web（公式の一覧・公式サイト・公式 SNS・公開データ）で探すこと。", results: [] });
else if (r.data && r.data.configured === false) out({ configured: false, note: "このサービスのキーが未設定。使わずに他の道具で調べること。", results: [] });
else if (r.status === 0 || r.status >= 400) out({ error: r.error || `HTTP ${r.status}`, data: r.data });
else out(r.data);
