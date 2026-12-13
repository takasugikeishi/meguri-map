// 見本のプラン（docs/CONTRACTS.md の plan の形）を作り、web/mock/plan.json に書く。
// 店名・出典は架空（example.com）。座標は秋葉原駅の周り。経路は徒歩の概算（直線 × 1.3 を時速 4.5km）。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const origin = { lat: 35.6984, lng: 139.7731 };
const depart_at = "2026-11-29T13:00:00+09:00";
const ev = (kind, days, result = "present") => {
  const d = new Date(Date.parse("2026-11-28T00:00:00+09:00") - days * 864e5);
  return { kind, url: `https://example.com/${kind}/${Math.abs(Math.round(d / 1e5))}`, checked_at: d.toISOString().slice(0, 10), result, source_name: "見本" };
};
const confirmed = [
  { place_id: "mock:a1", name: "見本ガチャ館 中央通り店", lat: 35.70035, lng: 139.77155, evidence: [ev("maker_official", 1)] },
  { place_id: "mock:a2", name: "見本ホビー 3F", lat: 35.70214, lng: 139.77089, evidence: [ev("shop_official", 4), ev("sns", 2)] },
  { place_id: "mock:a3", name: "見本カプセルステーション", lat: 35.70312, lng: 139.77311, evidence: [ev("sns", 9)] },
  { place_id: "mock:a4", name: "見本ゲームセンター 末広町", lat: 35.70283, lng: 139.77177, evidence: [ev("field", 0)] },
  { place_id: "mock:a5", name: "見本トイズ 外神田", lat: 35.69931, lng: 139.77026, evidence: [ev("maker_official", 15), ev("field", 40, "soldout")] },
  { place_id: "mock:a6", name: "見本ガチャ 万世橋", lat: 35.69745, lng: 139.77002, evidence: [ev("maker_official", 33)] },
].map((s) => ({ ...s, status: "confirmed", address: "東京都千代田区外神田（見本）" }));
const unconfirmed = [
  { place_id: "mock:u1", name: "見本ショップ 昌平橋", lat: 35.69820, lng: 139.76820, evidence: [], reasons: ["根拠が無い"] },
  { place_id: "mock:u2", name: "見本ストア 練塀町", lat: 35.69810, lng: 139.77620, evidence: [ev("sns", 70, "absent")], reasons: ["根拠は「無い・売り切れ」だけ"] },
  { place_id: "mock:u3", name: "見本センター 岩本町", lat: 35.69580, lng: 139.77510, evidence: [], reasons: ["根拠が無い"] },
].map((s) => ({ ...s, status: "unconfirmed", address: "東京都千代田区（見本）" }));

const R = 6371000, rad = (d) => (d * Math.PI) / 180;
const hav = (a, b) => {
  const dl = rad(b.lat - a.lat), dg = rad(b.lng - a.lng);
  const h = Math.sin(dl / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dg / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const STAY = 10;
let t = Date.parse(depart_at);
const legs = [];
let prev = origin;
confirmed.forEach((s, i) => {
  const d = hav(prev, s) * 1.3, sec = Math.round(d / 1.25);
  legs.push({ from: i, to: i + 1, mode: i === 4 ? "transit" : "walk", depart: new Date(t).toISOString(), arrive: new Date(t + sec * 1000).toISOString(),
    duration_s: sec, distance_m: Math.round(d), summary: `徒歩 約${Math.max(1, Math.round(sec / 60))}分` });
  t += sec * 1000;
  s.arrive = new Date(t).toISOString();
  t += STAY * 60000;
  s.depart = new Date(t).toISOString();
  prev = s;
});
const plan = {
  id: "pmock00000001", title: "見本: 秋葉原でカプセルトイを回る", request: "見本の依頼", item: "見本のカプセルトイ",
  origin, depart_at, stops: [...confirmed, ...unconfirmed], legs, route_source: "mock", stay_min: STAY,
  created_at: "2026-11-28T09:00:00+09:00", updated_at: "2026-11-28T09:00:00+09:00", revision: 1, mock: true,
};
fs.writeFileSync(path.join(here, "plan.json"), JSON.stringify(plan, null, 1));
console.log("stops", plan.stops.length, "legs", legs.length);
