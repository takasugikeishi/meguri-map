#!/usr/bin/env node
// 外部キーの実地検査。.env にキーを貼ってサーバーを再起動した後に1回走らせ、各サービスが実際に結果を返すかを見る。
// 使い方: node tools/check_keys.mjs [origin]   （既定 http://127.0.0.1:8740）
// 見るもの: /api/ext/status（設定済みか）、各検索の件数と所要秒、NAVITIME の区間数、/api/config の Google キーの有無と Embed の応答。
// 地点は西千葉駅（35.6244, 140.1036）→ 千葉駅（35.6131, 140.1134）。
const O = process.argv[2] || "http://127.0.0.1:8740";
const P = { lat: 35.6244, lng: 140.1036 }, Q = { lat: 35.6131, lng: 140.1134 };
const t0 = () => performance.now();
async function j(path, init) {
  const s = t0();
  try {
    const r = await fetch(O + path, { ...init, signal: AbortSignal.timeout(15000) });
    const d = await r.json().catch(() => null);
    return { status: r.status, data: d, sec: ((t0() - s) / 1000).toFixed(2) };
  } catch (e) { return { status: 0, error: String(e.message || e), sec: ((t0() - s) / 1000).toFixed(2) }; }
}
const rows = [];
const st = await j("/api/ext/status");
rows.push(["status", st.status, JSON.stringify(st.data)]);
for (const [svc, q] of [["hotpepper", "ラーメン"], ["rakuten", ""], ["yahoo", "カフェ"]]) {
  const r = await j(`/api/ext/${svc}/search?${new URLSearchParams({ q, lat: P.lat, lng: P.lng, radius_m: 1000 })}`);
  const list = Array.isArray(r.data) ? r.data : r.data?.results;
  const n = Array.isArray(list) ? list.length : null;
  rows.push([svc, r.status, r.data?.configured === false ? "未設定" : n != null ? `${n}件 ${r.sec}秒 例:${list[0]?.name ?? "-"}` : JSON.stringify(r.data ?? r.error).slice(0, 160)]);
}
const nv = await j("/api/ext/navitime/route", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from: P, to: Q }) });
const rt = nv.data?.routes?.[0];
rows.push(["navitime", nv.status, nv.data?.configured === false ? "未設定" : rt ? `${nv.data.routes.length}経路 ${nv.sec}秒 例:${Math.round(rt.time_s / 60)}分 ${rt.fare_yen}円 ${rt.legs.map((l) => l.line || l.mode).join("→")}` : JSON.stringify(nv.data ?? nv.error).slice(0, 160)]);
const cf = await j("/api/config");
const key = cf.data?.google_embed_key;
let emb = "未設定";
if (key) {
  const r = await fetch(`https://www.google.com/maps/embed/v1/place?key=${encodeURIComponent(key)}&q=${P.lat},${P.lng}`, { headers: { referer: O + "/" }, signal: AbortSignal.timeout(15000) }).catch((e) => ({ status: 0, text: async () => String(e) }));
  const body = await r.text();
  emb = `HTTP ${r.status}${/error|not authorized|API project/i.test(body) && r.status !== 200 ? " 誤り" : ""}`;
}
rows.push(["google_embed", cf.status, emb]);
for (const [a, b, c] of rows) console.log(`${a.padEnd(13)} ${String(b).padEnd(4)} ${c}`);
