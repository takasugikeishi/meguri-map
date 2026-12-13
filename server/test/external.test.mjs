// 外部の情報源（external.mjs）の試験。ネットにはつながない: fetch を差し替え、固定の応答（fixtures/）を流す。
// hotpepper_gourmet.json・navitime_route_transit.json・yahoo_localsearch.json は 2026-11-29 の実応答。
// rakuten_simple_hotel.json は公式の項目表（simple-hotel-search、2025-05-24 の写し）から作った応答（楽天のキーがまだ無いため）。
// 実行: node --test server/test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createExternal, loadEnv, toJstLocal } from "../external.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const fx = (n) => JSON.parse(readFileSync(join(HERE, "fixtures", n), "utf8"));
const KEYS = { HOTPEPPER_KEY: "hp-secret-1", RAKUTEN_APP_ID: "rk-app-2", RAKUTEN_ACCESS_KEY: "pk_rk-secret-3", YAHOO_CLIENT_ID: "yh-secret-4", RAPIDAPI_KEY: "ra-secret-5" };
const SHAPE = ["id", "name", "lat", "lng", "address", "category", "hours", "url", "source", "extra"];

// 呼ばれた URL・ヘッダーを残し、決めた応答を返す fetch
function fakeFetch(body, status = 200) {
  const calls = [];
  const f = async (url, opt) => { calls.push({ url: String(url), headers: opt?.headers || {} }); return { status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) }; };
  f.calls = calls;
  return f;
}
const noNet = async () => { throw new Error("外へ出てはいけない"); };

test("キーが無いと全サービスが configured:false で、外へ出ない", async () => {
  const e = createExternal({ fetchImpl: noNet, env: {} });
  for (const s of ["hotpepper", "rakuten", "yahoo"]) {
    const r = await e.search(s, { q: "x", lat: 35.6, lng: 139.7 });
    assert.equal(r.configured, false, s);
    assert.deepEqual(r.results, []);
  }
  const t = await e.transit({ from: { lat: 35.6, lng: 140.1 }, to: { lat: 35.61, lng: 140.11 } });
  assert.equal(t.configured, false);
  const st = e.status();
  for (const s of ["hotpepper", "rakuten", "yahoo", "navitime", "google_embed"]) assert.equal(st[s].configured, false, s);
});

test("楽天は applicationId と accessKey の両方がそろって初めて configured", async () => {
  const e = createExternal({ fetchImpl: noNet, env: { RAKUTEN_APP_ID: "a" } });
  assert.equal(e.status().rakuten.configured, false);
  assert.equal((await e.search("rakuten", { lat: 35.6, lng: 140.1 })).configured, false);
});

test("ホットペッパー: 実応答を共通の形にそろえ、予算・営業時間・クーポンが extra に入る", async () => {
  const f = fakeFetch(fx("hotpepper_gourmet.json"));
  const e = createExternal({ fetchImpl: f, env: KEYS });
  const r = await e.search("hotpepper", { q: "ラーメン", lat: 35.6244, lng: 140.1036, radius_m: 1000 });
  assert.equal(r.configured, true);
  assert.equal(r.count, 2);
  const s = r.results[0];
  assert.deepEqual(Object.keys(s), SHAPE);
  assert.equal(s.id, "hotpepper:J000187642");
  assert.equal(s.name, "希林");
  assert.equal(s.lat, 35.6239594358); assert.equal(s.lng, 140.0992034596);
  assert.equal(s.address, "千葉県千葉市稲毛区緑町２－１４－３");
  assert.equal(s.category, "中華");
  assert.match(s.hours, /^水～日、祝日、祝前日: 11:30～14:00/);
  assert.equal(s.url, "https://www.hotpepper.jp/strJ000187642/?vos=nhppalsa000016");
  assert.equal(s.source, "hotpepper");
  assert.equal(s.extra.budget.name, "1501～2000円");
  assert.equal(s.extra.budget.average, "昼700～800円／夜700円～800円");
  assert.equal(s.extra.close, "月、火");
  assert.equal(s.extra.coupon_urls.sp, "https://www.hotpepper.jp/strJ000187642/scoupon/?vos=nhppalsa000016");
  assert.equal(r.results[1].category, "ラーメン");
  const u = new URL(f.calls[0].url);
  assert.equal(u.origin + u.pathname, "https://webservice.recruit.co.jp/hotpepper/gourmet/v1/");
  assert.equal(u.searchParams.get("range"), "3"); // 1000 m → range=3
  assert.equal(u.searchParams.get("format"), "json");
  assert.equal(u.searchParams.get("keyword"), "ラーメン");
  assert.equal(u.searchParams.get("key"), "hp-secret-1");
});

test("ホットペッパー: 半径を range（300/500/1000/2000/3000 m）へ切り上げる", async () => {
  for (const [m, want] of [[200, "1"], [500, "2"], [800, "3"], [2000, "4"], [5000, "5"]]) {
    const f = fakeFetch(fx("hotpepper_gourmet.json"));
    await createExternal({ fetchImpl: f, env: KEYS }).search("hotpepper", { lat: 35.6, lng: 140.1, radius_m: m });
    assert.equal(new URL(f.calls[0].url).searchParams.get("range"), want, String(m));
  }
});

test("ホットペッパー: キー無しの実応答の形（HTTP 200 で error）を error にする", async () => {
  const e = createExternal({ fetchImpl: fakeFetch({ results: { api_version: "1.30", error: [{ code: 3000, message: "keyは必須パラメーターです" }] } }), env: KEYS });
  const r = await e.search("hotpepper", { lat: 35.6, lng: 139.7 });
  assert.match(r.error, /3000/);
  assert.deepEqual(r.results, []);
});

test("楽天トラベル: 共通の形にそろい、最安料金・評価が extra に入る。Referer と両方のキーを送る", async () => {
  const f = fakeFetch(fx("rakuten_simple_hotel.json"));
  const e = createExternal({ fetchImpl: f, env: { ...KEYS, RAKUTEN_REFERER: "https://example.test/" } });
  const r = await e.search("rakuten", { lat: 35.613, lng: 140.113, radius_m: 1500 });
  assert.equal(r.count, 2);
  const h = r.results[0];
  assert.deepEqual(Object.keys(h), SHAPE);
  assert.equal(h.id, "rakuten:1001");
  assert.equal(h.address, "千葉県千葉市中央区新千葉1-1-1");
  assert.equal(h.url, "https://travel.rakuten.co.jp/HOTEL/1001/1001.html");
  assert.equal(h.extra.hotelMinCharge, 6800);
  assert.equal(h.extra.reviewAverage, 4.21);
  assert.equal(h.extra.reviewCount, 1234);
  const u = new URL(f.calls[0].url);
  assert.equal(u.origin + u.pathname, "https://openapi.rakuten.co.jp/engine/api/Travel/SimpleHotelSearch/20170426");
  assert.equal(u.searchParams.get("applicationId"), "rk-app-2");
  assert.equal(u.searchParams.get("accessKey"), "pk_rk-secret-3");
  assert.equal(u.searchParams.get("datumType"), "1");
  assert.equal(u.searchParams.get("searchRadius"), "1.5"); // 1500 m → 1.5 km
  assert.equal(f.calls[0].headers.referer, "https://example.test/");
});

test("楽天トラベル: Referer の既定は http://127.0.0.1:8740/、半径は 3.0 km まで、新しい形のエラー応答を error にする", async () => {
  const f = fakeFetch({ errors: { errorCode: 403, errorMessage: "Invalid Access Key" } }, 403);
  const e = createExternal({ fetchImpl: f, env: KEYS });
  const r = await e.search("rakuten", { lat: 35.6, lng: 140.1, radius_m: 9000 });
  assert.match(r.error, /Invalid Access Key/);
  assert.equal(new URL(f.calls[0].url).searchParams.get("searchRadius"), "3");
  assert.equal(f.calls[0].headers.referer, "http://127.0.0.1:8740/");
});

test("Yahoo!ローカルサーチ: 実応答を共通の形にそろえ、座標の順（経度,緯度）を正しく読む", async () => {
  const f = fakeFetch(fx("yahoo_localsearch.json"));
  const e = createExternal({ fetchImpl: f, env: KEYS });
  const r = await e.search("yahoo", { q: "カフェ", lat: 35.6716, lng: 139.7609, radius_m: 500 });
  assert.equal(r.count, 2);
  const y = r.results[0];
  assert.deepEqual(Object.keys(y), SHAPE);
  assert.ok(y.lat > 35 && y.lat < 36, `lat=${y.lat}`);
  assert.ok(y.lng > 139 && y.lng < 140, `lng=${y.lng}`);
  assert.equal(y.source, "yahoo");
  assert.match(y.extra.tel, /^0\d/);
  assert.ok(y.url?.startsWith("http"));
  assert.ok(y.extra.stations.length > 0);
  const u = new URL(f.calls[0].url);
  assert.equal(u.origin + u.pathname, "https://map.yahooapis.jp/search/local/V1/localSearch");
  assert.equal(u.searchParams.get("lon"), "139.7609");
  assert.equal(u.searchParams.get("dist"), "0.5");
  assert.equal(u.searchParams.get("output"), "json");
  assert.equal(u.searchParams.get("appid"), "yh-secret-4");
});

test("NAVITIME: 実応答を経路にそろえる（路線名・乗換・運賃・所要秒）", async () => {
  const f = fakeFetch(fx("navitime_route_transit.json"));
  const e = createExternal({ fetchImpl: f, env: KEYS });
  const r = await e.transit({ from: { lat: 35.6244, lng: 140.1036 }, to: { lat: 35.6131, lng: 140.1134 }, depart_at: "2026-11-29T15:00:00", order: "fare" });
  assert.equal(r.configured, true);
  assert.equal(r.count, 1);
  const rt = r.routes[0];
  assert.equal(rt.time_s, 14 * 60);
  assert.equal(rt.fare_yen, 160);
  assert.equal(rt.fare_ic_yen, 155);
  assert.equal(rt.transit_count, 0);
  assert.equal(rt.distance_m, 1950);
  assert.deepEqual(rt.lines, ["ＪＲ中央総武線各停"]);
  const train = rt.legs.find((l) => l.mode !== "walk");
  assert.equal(train.from, "西千葉");
  assert.equal(train.to, "千葉");
  assert.equal(train.fare_yen, 160);
  assert.equal(train.company, "ＪＲ東日本");
  assert.equal(rt.legs[0].mode, "walk");
  assert.equal(rt.legs[0].time_s, 4 * 60);
  const u = new URL(f.calls[0].url);
  assert.equal(u.origin + u.pathname, "https://navitime-route-totalnavi.p.rapidapi.com/route_transit");
  assert.equal(u.searchParams.get("start"), "35.6244,140.1036");
  assert.equal(u.searchParams.get("goal"), "35.6131,140.1134");
  assert.equal(u.searchParams.get("start_time"), "2026-11-29T15:00:00");
  assert.equal(u.searchParams.get("order"), "fare");
  assert.equal(f.calls[0].headers["X-RapidAPI-Host"], "navitime-route-totalnavi.p.rapidapi.com");
  assert.equal(f.calls[0].headers["X-RapidAPI-Key"], "ra-secret-5");
});

test("NAVITIME: order は決まった値だけ受け、RapidAPI の未契約応答は error にする", async () => {
  const e1 = createExternal({ fetchImpl: noNet, env: KEYS });
  assert.match((await e1.transit({ from: { lat: 1, lng: 2 }, to: { lat: 3, lng: 4 }, order: "fastest" })).error, /order/);
  const e2 = createExternal({ fetchImpl: fakeFetch({ message: "You are not subscribed to this API." }, 403), env: KEYS });
  assert.match((await e2.transit({ from: { lat: 1, lng: 2 }, to: { lat: 3, lng: 4 } })).error, /not subscribed/);
});

test("出発時刻は日本時間の YYYY-MM-DDThh:mm:ss にする", () => {
  assert.equal(toJstLocal("2026-11-29T06:00:00Z"), "2026-11-29T15:00:00");
  assert.equal(toJstLocal("2026-11-29T15:00"), "2026-11-29T15:00:00");
  assert.equal(toJstLocal(undefined, Date.parse("2026-11-29T00:00:00Z")), "2026-11-29T09:00:00");
});

test("5 分のキャッシュ: 同じ問い合わせは 1 回しか外へ出ず、5 分を過ぎたら取り直す", async () => {
  let t = 1e12;
  const f = fakeFetch(fx("hotpepper_gourmet.json"));
  const e = createExternal({ fetchImpl: f, env: KEYS, now: () => t });
  await e.search("hotpepper", { lat: 35.6, lng: 139.7 });
  const r2 = await e.search("hotpepper", { lat: 35.6, lng: 139.7 });
  assert.equal(f.calls.length, 1);
  assert.equal(r2.cached, true);
  t += 5 * 60 * 1000 + 1;
  await e.search("hotpepper", { lat: 35.6, lng: 139.7 });
  assert.equal(f.calls.length, 2);
});

test("応答が 8 秒を超えたら打ち切って error を返す", async () => {
  const slow = (url, opt) => new Promise((_, rej) => opt.signal.addEventListener("abort", () => rej(opt.signal.reason)));
  const e = createExternal({ fetchImpl: slow, env: KEYS });
  const t0 = Date.now();
  const r = await e.search("yahoo", { lat: 35.6, lng: 139.7 });
  const ms = Date.now() - t0;
  assert.match(r.error, /8 秒/);
  assert.ok(ms >= 7900 && ms < 9500, `${ms} ms`);
});

test(".env: KEY=VALUE・コメント・空行・引用符を読み、既にある環境変数は上書きしない", () => {
  const dir = mkdtempSync(join(tmpdir(), "meguri-env-"));
  const f = join(dir, ".env");
  writeFileSync(f, "﻿# コメント\r\n\r\nHOTPEPPER_KEY=abc\r\nYAHOO_CLIENT_ID = \"q v\"\r\nRAPIDAPI_KEY=keep\r\nBAD LINE\r\nGOOGLE_MAPS_EMBED_KEY=g1 # 後ろのコメント\r\nRAKUTEN_APP_ID=\r\n");
  const env = { RAPIDAPI_KEY: "already" };
  loadEnv(f, env);
  assert.equal(env.HOTPEPPER_KEY, "abc");
  assert.equal(env.YAHOO_CLIENT_ID, "q v");
  assert.equal(env.RAPIDAPI_KEY, "already");
  assert.equal(env.GOOGLE_MAPS_EMBED_KEY, "g1");
  assert.equal(env.RAKUTEN_APP_ID, "");
  assert.deepEqual(loadEnv(join(dir, "none.env"), env), []);
});

test("/api/ext/status はキーの値を含まず、/api/config は Embed のキーだけ返す（実サーバー）", async () => {
  const port = 8761;
  const root = resolve(HERE, "..", "..");
  const child = spawn(process.execPath, [join(root, "server", "server.mjs")], {
    env: { ...process.env, ...KEYS, GOOGLE_MAPS_EMBED_KEY: "embed-key-6", MEGURI_PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    let st;
    for (let i = 0; i < 50 && !st; i++) { try { st = await (await fetch(`${base}/api/ext/status`)).text(); } catch { await new Promise((r) => setTimeout(r, 200)); } }
    assert.ok(st, "サーバーが起動しない");
    for (const v of [...Object.values(KEYS), "embed-key-6"]) assert.ok(!st.includes(v), `status にキーの値 ${v}`);
    const j = JSON.parse(st);
    for (const s of ["hotpepper", "rakuten", "yahoo", "navitime", "google_embed"]) assert.equal(j[s].configured, true, s);
    const cfg = await (await fetch(`${base}/api/config`)).json();
    assert.deepEqual(cfg, { google_embed_key: "embed-key-6" });
    const bad = await fetch(`${base}/api/ext/nosuch/search?lat=1&lng=2`);
    assert.equal(bad.status, 404);
  } finally { child.kill(); }
});

// 1本目だけ遅い fetch（呼ばれた順に遅れを決める）
function slowFirst(body, delays) {
  let n = 0;
  const f = async () => { const d = delays[n++] ?? 0; f.calls = n; await new Promise((r) => setTimeout(r, d)); return { status: 200, text: async () => JSON.stringify(body) }; };
  f.calls = 0;
  return f;
}

test("無料の検索は、1本目が遅いと 0.6 秒で2本目を出して先に返った方を使う", async () => {
  const f = slowFirst(fx("hotpepper_gourmet.json"), [3000, 50]);
  const t0 = Date.now();
  const r = await createExternal({ fetchImpl: f, env: KEYS }).search("hotpepper", { q: "ラーメン", lat: 35.6244, lng: 140.1036 });
  const ms = Date.now() - t0;
  assert.equal(r.count, 2);
  assert.equal(f.calls, 2);
  assert.ok(ms < 1500, `${ms}ms`);
});

test("1本目が速ければ2本目は出さない", async () => {
  const f = slowFirst(fx("hotpepper_gourmet.json"), [20]);
  await createExternal({ fetchImpl: f, env: KEYS }).search("hotpepper", { q: "ラーメン", lat: 35.6244, lng: 140.1036 });
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(f.calls, 1);
});
