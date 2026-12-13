// プランの区間（plan.mjs の route()）に NAVITIME の乗換案内を入れる試験。ネットにも B（8742）にもつながない:
// B は routeB を差し替え、NAVITIME は fetch を差し替えて固定の応答（fixtures/navitime_route_transit.json、2026-11-29 の実応答）を流す。
// 実行: MEGURI_WARM=0 node --test "server/test/*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setup } from "../plan.mjs";
import { createExternal } from "../external.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const FX = JSON.parse(readFileSync(join(HERE, "fixtures", "navitime_route_transit.json"), "utf8"));
const NISHI = { lat: 35.6244, lng: 140.1036 }, CHIBA = { lat: 35.6131, lng: 140.1134 }; // 西千葉駅 → 千葉駅（直線 約 1.5 km）
const NEAR = { lat: 35.6250, lng: 140.1040 }; // 西千葉駅から約 80 m
const DEP = "2026-11-29T06:00:00.000Z"; // 15:00 JST

function fakeFetch(body, status = 200) {
  const calls = [];
  const f = async (url) => { calls.push(String(url)); return { status, text: async () => JSON.stringify(body) }; };
  f.calls = calls;
  return f;
}
// B の応答（電車を含む区間・徒歩だけの区間）。形は docs/CONTRACTS.md の B /route
const bTransit = async (body) => ({ ok: true, data: { legs: [
  { from: 0, to: 1, mode: "walk", duration_s: 300, summary: "徒歩 5分" },
  { from: 0, to: 1, mode: "transit", duration_s: 180, summary: "電車 3分" },
  { from: 0, to: 1, mode: "walk", duration_s: 360, summary: "徒歩 6分" }], total_s: 900 } });
const bWalk = async () => ({ ok: true, data: { legs: [{ from: 0, to: 1, mode: "walk", duration_s: 70, summary: "徒歩 1分" }], total_s: 60 } });
const bDown = async () => ({ ok: false, down: true });
const stop = (p) => ({ name: "店", ...p });

test("B が電車を含む区間は NAVITIME の路線名・乗換・運賃・所要で置き換える", async () => {
  const f = fakeFetch(FX);
  const { route } = setup(ROOT, { routeB: bTransit, transit: createExternal({ fetchImpl: f, env: { RAPIDAPI_KEY: "k" } }).transit });
  const { legs } = await route(NISHI, [stop(CHIBA)], DEP);
  assert.equal(f.calls.length, 1);
  const l = legs[0];
  assert.equal(l.mode, "transit");
  assert.equal(l.duration_s, 14 * 60);
  assert.equal(l.transit.source, "navitime");
  assert.deepEqual(l.transit.lines.map((x) => x.name), ["ＪＲ中央総武線各停"]);
  assert.equal(l.transit.lines[0].ride_s, 120);
  assert.equal(l.transit.lines[0].from, "西千葉");
  assert.equal(l.transit.fare_yen, 160);
  assert.equal(l.transit.fare_ic_yen, 155);
  assert.equal(l.transit.transit_count, 0);
  assert.equal(l.arrive, "2026-11-29T06:14:00.000Z");
  assert.equal(l.mock, undefined);
});

test("NAVITIME が未設定なら外へ出ず、B の結果のまま（total_s の補正つき）", async () => {
  const noNet = async () => { throw new Error("外へ出てはいけない"); };
  const { route } = setup(ROOT, { routeB: bTransit, transit: createExternal({ fetchImpl: noNet, env: {} }).transit });
  const { legs, source } = await route(NISHI, [stop(CHIBA)], DEP);
  assert.equal(source, "B");
  assert.equal(legs[0].mode, "transit");
  assert.equal(legs[0].transit, undefined);
  assert.equal(legs[0].duration_s, 900);
  assert.equal(legs[0].parts.length, 3);
});

test("NAVITIME が失敗（HTTP 403）しても B の結果のまま", async () => {
  const f = fakeFetch({ message: "You are not subscribed to this API." }, 403);
  const { route } = setup(ROOT, { routeB: bTransit, transit: createExternal({ fetchImpl: f, env: { RAPIDAPI_KEY: "k" } }).transit });
  const { legs } = await route(NISHI, [stop(CHIBA)], DEP);
  assert.equal(f.calls.length, 1);
  assert.equal(legs[0].transit, undefined);
  assert.equal(legs[0].duration_s, 900);
});

test("B が徒歩だけの区間には NAVITIME を呼ばない（total_s が和より小さい時は和を使う）", async () => {
  const f = fakeFetch(FX);
  const { route } = setup(ROOT, { routeB: bWalk, transit: createExternal({ fetchImpl: f, env: { RAPIDAPI_KEY: "k" } }).transit });
  const { legs } = await route(NISHI, [stop(CHIBA)], DEP);
  assert.equal(f.calls.length, 0);
  assert.equal(legs[0].mode, "walk");
  assert.equal(legs[0].duration_s, 70);
});

test("B が落ちている時: 直線 1.2 km 以上は NAVITIME、未満は呼ばず見本の徒歩", async () => {
  const f = fakeFetch(FX);
  const { route } = setup(ROOT, { routeB: bDown, transit: createExternal({ fetchImpl: f, env: { RAPIDAPI_KEY: "k" } }).transit });
  const far = await route(NISHI, [stop(CHIBA)], DEP);
  assert.equal(f.calls.length, 1);
  assert.equal(far.legs[0].mode, "transit");
  assert.equal(far.legs[0].transit.fare_yen, 160);
  assert.equal(far.legs[0].mock, undefined);
  const near = await route(NISHI, [stop(NEAR)], DEP);
  assert.equal(f.calls.length, 1);
  assert.equal(near.legs[0].mode, "walk");
  assert.equal(near.legs[0].mock, true);
  assert.equal(near.legs[0].transit, undefined);
});

// 2026-11-29 再試 2: 説明文で勧めた経路（route_via）と違う 1 本目を地図に描いた。勧めた経路に合う 1 本を選ぶ
const twoRoutes = {
  routes: [
    { time_s: 87 * 60, transit_count: 3, fare_yen: 1010, legs: [
      { mode: "transit", line: "JR総武線各停", from: "西千葉", to: "稲毛", time_s: 300 },
      { mode: "transit", line: "JR総武線快速", from: "稲毛", to: "錦糸町", time_s: 1800 }] },
    { time_s: 90 * 60, transit_count: 1, fare_yen: 900, legs: [
      { mode: "transit", line: "JR中央総武線各停", from: "西千葉", to: "飯田橋", time_s: 3600 },
      { mode: "walk", from: "飯田橋", to: "飯田橋", time_s: 120 },
      { mode: "transit", line: "東京メトロ有楽町線", from: "飯田橋", to: "池袋", time_s: 900 }] },
  ],
  fetched_at: "2026-11-29T02:00:00.000Z",
};
test("候補の route_via（勧めた経路の駅・路線）に合う経路を線にし、無ければ 1 本目", async () => {
  const transit = async () => twoRoutes;
  const { route } = setup(ROOT, { routeB: bTransit, transit });
  const a = await route(NISHI, [stop({ ...CHIBA, route_via: ["飯田橋駅", "有楽町線"] })], DEP);
  assert.equal(a.legs[0].transit.fare_yen, 900);
  assert.deepEqual(a.legs[0].transit.lines.map((x) => x.name), ["JR中央総武線各停", "東京メトロ有楽町線"]);
  const b = await route(NISHI, [stop(CHIBA)], DEP);
  assert.equal(b.legs[0].transit.fare_yen, 1010);
  const c = await route(NISHI, [stop({ ...CHIBA, route_via: ["存在しない駅"] })], DEP);
  assert.equal(c.legs[0].transit.fare_yen, 1010);
});
