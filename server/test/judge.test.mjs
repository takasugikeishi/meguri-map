// 「確定」の判定の試験（ネットにつなぐ: 出典 URL の実在と、国土地理院の住所検索を実際に使う）
// 実行: node --test server/test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { setup } from "../plan.mjs";

const { judge, order } = setup(resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."));
const ADDR = "東京都千代田区外神田1-15-16";
const OK_URL = "https://www.gashapon.jp/shop/gplus.php"; // 実在するページ
const ev = (o) => ({ kind: "official_listing", condition: "条件", url: OK_URL, checked_at: "2026-11-01", result: "present", quote: "欲しい商品が売っているお店", ...o });

test("出典・確認日・住所がそろえば確定、座標は国土地理院の値", async () => {
  const s = await judge({ name: "店", address: ADDR, lat: 1, lng: 1, coord_source: "places", evidence: [ev()] }, new Set());
  assert.equal(s.status, "confirmed");
  assert.equal(s.coord_source, "geocode");
  assert.ok(Math.abs(s.lat - 35.6977) < 0.01);
  assert.equal(s.evidence[0].url_check, "ok");
  assert.equal(s.evidence[0].quote_check, "found");
});

test("根拠が無い店は未確定", async () => {
  const s = await judge({ name: "店", address: ADDR, evidence: [] }, new Set());
  assert.equal(s.status, "unconfirmed");
});

test("出典 URL が無い・確認日が無い・未来の日付・対象外の種類は落とす", async () => {
  for (const bad of [{ url: "" }, { checked_at: "" }, { checked_at: "2999-01-01" }, { kind: "blog" }]) {
    const s = await judge({ name: "店", address: ADDR, evidence: [ev(bad)] }, new Set());
    assert.equal(s.status, "unconfirmed", JSON.stringify(bad));
    assert.ok(s.evidence[0].rejected);
  }
});

test("開けない出典（404）は落とす", async () => {
  const s = await judge({ name: "店", address: ADDR, evidence: [ev({ url: "https://www.gashapon.jp/no-such-page-meguri-test-404.html" })] }, new Set());
  assert.equal(s.status, "unconfirmed");
  assert.equal(s.evidence[0].url_check, "dead");
});

test("現地の記録は台帳にある時だけ認める", async () => {
  const c = { name: "店", address: ADDR, evidence: [ev({ kind: "field", url: OK_URL })] };
  assert.equal((await judge(c, new Set())).status, "unconfirmed");
  assert.equal((await judge(c, new Set([OK_URL]))).status, "confirmed");
});

test("最新の根拠が売り切れなら未確定", async () => {
  const s = await judge({ name: "店", address: ADDR, evidence: [ev({ checked_at: "2026-10-01" }), ev({ checked_at: "2026-11-01", result: "soldout" })] }, new Set());
  assert.equal(s.status, "unconfirmed");
});

test("住所も座標も無い店は未確定", async () => {
  const s = await judge({ name: "店", evidence: [ev()] }, new Set());
  assert.equal(s.status, "unconfirmed");
});

test("近い順に並べる", () => {
  const o = { lat: 35.698, lng: 139.773 };
  const r = order(o, [{ name: "遠", lat: 35.71, lng: 139.773 }, { name: "近", lat: 35.699, lng: 139.773 }]);
  assert.deepEqual(r.map((x) => x.name), ["近", "遠"]);
});

test("引用が出典ページに無い（言い換え）・引用が無い時は落とす", async () => {
  for (const q of ["ちいかわが人気キーワードとして登録されている公式ショップページ", ""]) {
    const s = await judge({ name: "店", address: ADDR, evidence: [ev({ quote: q })] }, new Set());
    assert.equal(s.status, "unconfirmed", q);
  }
});

test("サーバーで読めない出典（拒否）は、引用を確かめられないので落とす", async () => {
  const s = await judge({ name: "店", address: ADDR, evidence: [ev({ url: "https://httpbin.org/status/403" })] }, new Set());
  assert.equal(s.status, "unconfirmed");
  assert.equal(s.evidence[0].quote_check, "unverifiable");
});

test("旧名（maker_official）は新名に読み替えて判定する", async () => {
  const s = await judge({ name: "店", address: ADDR, evidence: [ev({ kind: "maker_official" })] }, new Set());
  assert.equal(s.status, "confirmed");
  assert.equal(s.evidence[0].kind, "official_listing");
});

test("開催中（held）・開いている（open）は条件を満たす、閉まっている（closed）・その他（other）は満たさない", async () => {
  for (const [result, want] of [["held", "confirmed"], ["open", "confirmed"], ["closed", "unconfirmed"], ["other", "unconfirmed"]]) {
    const s = await judge({ name: "所", address: ADDR, evidence: [ev({ kind: "open_data", result })] }, new Set());
    assert.equal(s.status, want, result);
  }
});
