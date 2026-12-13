// Meguri-Map の画面（PC とスマホで同じ）。地図は MapLibre GL JS（BSD-3）、背景は自前配信の OSM 由来タイル（/tiles/）。
// データの形は docs/CONTRACTS.md。担当D（/api/*）が無い時、または ?mock の時は web/mock/ の見本で動く。
import * as maplibregl from "./vendor/maplibre/maplibre-gl.mjs";
import { icon } from "./icons.js";

const $ = (s) => document.querySelector(s);
const params = new URLSearchParams(location.search);
const native = window.MeguriNative || null; // Android の殻が渡す橋（触覚・外部アプリを開く）
const EVIDENCE_API = "/api/evidence"; // D が A の POST /evidence へ中継する（CONTRACTS。D の経路は管理役に確認中）
const PROFILE_API = "/api/profile"; // D が A の GET/PUT /profile へ中継する（同上）
// 根拠の種類（題材を問わない。CONTRACTS）。旧名は読み込み時に新名へ写す
const KIND_LABEL = { official_listing: "公式の一覧・検索", official_site: "公式サイト", sns: "公式SNS", open_data: "公開データ", field: "現地の記録" };
const KIND_OLD = { maker_official: "official_listing", shop_official: "official_site" };
// 根拠の結果: 条件を満たす（present/open/held）・満たさない（absent/soldout/closed）・その他
const RESULT_LABEL = { present: "条件を満たしていた", absent: "条件を満たしていなかった", other: "その他", soldout: "満たしていない（売り切れ）", open: "満たしていた（営業）", closed: "満たしていない（休み）", held: "満たしていた（開催）" };
const OK_RESULTS = new Set(["present", "open", "held"]), NG_RESULTS = new Set(["absent", "soldout", "closed"]);
const resClass = (r) => (OK_RESULTS.has(r) ? "ok" : NG_RESULTS.has(r) ? "ng" : "na");
function normalizePlan(p) {
  for (const s of p.stops || []) for (const e of s.evidence || []) if (KIND_OLD[e.kind]) e.kind = KIND_OLD[e.kind];
  return p;
}
const fmtT = new Intl.DateTimeFormat("ja-JP", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Tokyo" });
const fmtD = new Intl.DateTimeFormat("ja-JP", { month: "numeric", day: "numeric", timeZone: "Asia/Tokyo" });
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const compactQ = matchMedia("(max-width: 599.98px)");

const state = { mock: params.has("mock"), plan: null, sel: null, rec: {}, cur: 0, running: null };
window.__meguri = state; // 計測・試験用（画面の操作には使わない）

// ---------- 地図 ----------
const AKIBA = [139.7731, 35.6984];
let map, mapReady;
async function initMap() {
  const style = await (await fetch("map/style.json")).json();
  const abs = (u) => new URL(u, location.href).href.replace(/%7B/g, "{").replace(/%7D/g, "}");
  style.glyphs = abs(style.glyphs);
  style.sprite = abs(style.sprite);
  for (const s of Object.values(style.sources)) if (s.tiles) s.tiles = s.tiles.map(abs);
  // 前回見ていた所から描き始める（秋葉原を描いてから順路へ飛ぶと、地図のデータを二重に読み、一度描いた絵が消えて見えた）
  let view = null;
  try { view = JSON.parse(localStorage.getItem("meguri:view") || "null"); } catch {}
  if (!(view && Number.isFinite(view.lng) && Number.isFinite(view.lat))) {
    try { const o = JSON.parse(localStorage.getItem("meguri:lastplan") || "null")?.origin; if (o && Number.isFinite(o.lng)) view = { lng: o.lng, lat: o.lat, zoom: 14.5 }; } catch {}
  }
  map = new maplibregl.Map({
    container: "map", style, center: view ? [view.lng, view.lat] : AKIBA, zoom: Number.isFinite(view?.zoom) ? view.zoom : 14.5, minZoom: 5, maxZoom: 19,
    maxBounds: [[137.9, 34.4], [141.4, 37.6]], attributionControl: { compact: true },
    localIdeographFontFamily: "'Noto Sans JP', 'Hiragino Sans', 'Yu Gothic UI', 'Meiryo', sans-serif",
    // 回転は2本指のひねり・右ドラッグ・Ctrl+ドラッグで。傾け（3D）は使わない
    dragRotate: true, pitchWithRotate: false, touchPitch: false, maxPitch: 0, fadeDuration: 150,
  });
  window.__meguriMap = map; // 計測・試験用（画面の操作には使わない）
  state.map = map;
  map.on("rotate", syncNorth);
  map.on("moveend", () => { try { const c = map.getCenter(); localStorage.setItem("meguri:view", JSON.stringify({ lng: +c.lng.toFixed(6), lat: +c.lat.toFixed(6), zoom: +map.getZoom().toFixed(2) })); } catch {} });
  mapReady = new Promise((res) => map.once("load", res));
  await mapReady;
  map.addSource("plan", { type: "geojson", data: emptyFC() });
  const C = "#0f5c57";
  // 区間の線: 乗車＝路線の色（無ければ濃い緑）の実線に白い縁、徒歩＝点線、直線（道の形が無い区間）＝灰色の破線
  const W = ["interpolate", ["linear"], ["zoom"], 12, 3, 17, 6];
  map.addLayer({ id: "leg-case", type: "line", source: "plan", filter: ["all", ["==", ["get", "k"], "leg"], ["==", ["get", "mode"], "transit"]],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#fff", "line-width": ["interpolate", ["linear"], ["zoom"], 12, 6, 17, 10], "line-opacity": ["case", ["get", "past"], 0.3, 0.95] } });
  map.addLayer({ id: "leg", type: "line", source: "plan", filter: ["all", ["==", ["get", "k"], "leg"], ["==", ["get", "mode"], "transit"]],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": ["case", ["!=", ["get", "color"], ""], ["get", "color"], C], "line-width": W, "line-opacity": ["case", ["get", "past"], 0.3, 0.95] } });
  map.addLayer({ id: "leg-walk", type: "line", source: "plan", filter: ["all", ["==", ["get", "k"], "leg"], ["==", ["get", "mode"], "walk"]],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": C, "line-width": W, "line-opacity": ["case", ["get", "past"], 0.3, 0.9], "line-dasharray": ["literal", [0, 1.8]] } });
  map.addLayer({ id: "leg-straight", type: "line", source: "plan", filter: ["all", ["==", ["get", "k"], "leg"], ["==", ["get", "mode"], "straight"]],
    paint: { "line-color": "#8a8f8c", "line-width": 2, "line-opacity": ["case", ["get", "past"], 0.3, 0.8], "line-dasharray": ["literal", [3, 3]] } });
  map.addLayer({ id: "origin", type: "circle", source: "plan", filter: ["==", ["get", "k"], "origin"],
    paint: { "circle-radius": 6, "circle-color": "#fff", "circle-stroke-color": "#1d2321", "circle-stroke-width": 3 } });
  map.addLayer({ id: "unconf", type: "circle", source: "plan", filter: ["==", ["get", "k"], "u"],
    paint: { "circle-radius": ["case", ["get", "sel"], 10, 7], "circle-color": "#fff", "circle-opacity": 0.85,
      "circle-stroke-color": "#9db3b0", "circle-stroke-width": ["case", ["get", "sel"], 3.5, 2.5] } });
  map.addLayer({ id: "cur", type: "circle", source: "plan", filter: ["all", ["==", ["get", "k"], "c"], ["get", "cur"]],
    paint: { "circle-radius": 19, "circle-color": "rgba(0,0,0,0)", "circle-stroke-color": "#d9692a", "circle-stroke-width": 3 } });
  map.addLayer({ id: "conf", type: "circle", source: "plan", filter: ["==", ["get", "k"], "c"],
    paint: { "circle-radius": ["case", ["get", "sel"], 16, 13],
      "circle-color": ["match", ["get", "r"], "present", "#2e7d4f", "absent", "#b3402e", "other", "#66706d", C],
      "circle-stroke-color": "#fff", "circle-stroke-width": ["case", ["get", "sel"], 3, 2] } });
  map.addLayer({ id: "num", type: "symbol", source: "plan", filter: ["==", ["get", "k"], "c"],
    layout: { "text-field": ["to-string", ["get", "n"]], "text-font": ["Noto Sans Medium"], "text-size": 13, "text-allow-overlap": true, "text-ignore-placement": true },
    paint: { "text-color": "#fff" } });
  // 押した地図上の店・施設の印（詳細欄を開いている間）
  map.addSource("pick", { type: "geojson", data: emptyFC() });
  // 現在地の青い点（精度の輪＋点）。getHere() で位置が取れるたびに動く
  map.addSource("here", { type: "geojson", data: emptyFC() });
  map.addLayer({ id: "here-acc", type: "circle", source: "here",
    paint: { "circle-radius": ["interpolate", ["exponential", 2], ["zoom"], 10, ["/", ["get", "acc"], 152], 20, ["/", ["get", "acc"], 0.149]],
      "circle-color": "#1a73e8", "circle-opacity": 0.12, "circle-pitch-alignment": "map" } });
  map.addLayer({ id: "here", type: "circle", source: "here",
    paint: { "circle-radius": 7, "circle-color": "#1a73e8", "circle-stroke-color": "#fff", "circle-stroke-width": 2.5 } });
  if (state.here) drawHere();
  map.addLayer({ id: "pick", type: "circle", source: "pick",
    paint: { "circle-radius": 9, "circle-color": C, "circle-stroke-color": "#fff", "circle-stroke-width": 3 } });
  // 押せる店・施設の名前は、地図の色（濃い緑）で書く（押せない地名・道路名は灰色のまま）
  if (map.getLayer("pois")) {
    map.setPaintProperty("pois", "text-color", C);
    map.setPaintProperty("pois", "text-halo-color", "#ffffff");
    map.setPaintProperty("pois", "text-halo-width", 1.5);
  }
  // 単語の即時検索の結果（番号なしの印と名前）。Claude で確かめた結果は色が変わる（ok=緑、ng=赤）
  map.addSource("res", { type: "geojson", data: emptyFC() });
  map.addLayer({ id: "res", type: "circle", source: "res",
    paint: { "circle-radius": ["case", ["get", "sel"], 10, 7.5],
      "circle-color": ["match", ["get", "ev"], "ok", "#2e7d4f", "ng", "#b3402e", "na", "#66706d", "#d9692a"],
      "circle-stroke-color": "#fff", "circle-stroke-width": ["case", ["get", "sel"], 3, 2] } }, "unconf");
  map.addLayer({ id: "res-label", type: "symbol", source: "res", minzoom: 14.5,
    layout: { "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"], "text-size": 11, "text-offset": [0, 1.1], "text-anchor": "top",
      "text-max-width": 8, "text-optional": true },
    paint: { "text-color": "#8a3d12", "text-halo-color": "#fff", "text-halo-width": 1.5 } }, "unconf");
  map.on("moveend", onMoveEndSearch);
  const hitLayers = () => ["conf", "unconf", "res", "pois"].filter((id) => map.getLayer(id));
  map.on("click", (e) => {
    const r = compactQ.matches ? 14 : 6; // 指は太いので、スマホは当たりを広く取る
    const fs = map.queryRenderedFeatures([[e.point.x - r, e.point.y - r], [e.point.x + r, e.point.y + r]], { layers: hitLayers() });
    const stop = fs.find((f) => f.layer.id === "conf" || f.layer.id === "unconf");
    if (stop) return select(stop.properties.pid, { from: "map" });
    const res = fs.find((f) => f.layer.id === "res");
    if (res) return openResult(res.properties.i, { from: "map" });
    const poi = fs.find((f) => f.layer.id === "pois");
    if (poi) return openPoi(poi);
    if (place) closePlace();
  });
  for (const id of hitLayers()) {
    map.on("mouseenter", id, () => (map.getCanvas().style.cursor = "pointer"));
    map.on("mouseleave", id, () => (map.getCanvas().style.cursor = ""));
  }
}
// 方位の部品: 回っている間だけ出す。針は地図の北を指す
function syncNorth() {
  const b = map.getBearing(), el = $("#north");
  const show = Math.abs(b) > 0.5;
  if (el.hidden === show) el.hidden = !show;
  if (show) el.firstElementChild.style.transform = `rotate(${-b}deg)`;
}
function layoutNorth() {
  $("#app").style.setProperty("--north-top", `${Math.round($("#ask").getBoundingClientRect().bottom + 8)}px`);
}
const emptyFC = () => ({ type: "FeatureCollection", features: [] });
const inRoute = (s) => (s.status === "confirmed" || s.status === "user" || s.in_route) && Number.isFinite(s.lat); // user = 利用者が自分で足した経由地、in_route = 確定が無い時の仮の順路（未確定のまま）
const confirmedStops = () => (state.plan?.stops || []).filter(inRoute);
const unconfirmedStops = () => (state.plan?.stops || []).filter((s) => !inRoute(s));
const pid = (s) => s.place_id || s.name;

function planFC() {
  const p = state.plan;
  if (!p) return emptyFC();
  const cs = confirmedStops();
  const f = [];
  const pt = (lng, lat, props) => ({ type: "Feature", geometry: { type: "Point", coordinates: [lng, lat] }, properties: props });
  let prev = p.origin && Number.isFinite(p.origin.lat) ? [p.origin.lng, p.origin.lat] : null;
  if (prev) f.push(pt(prev[0], prev[1], { k: "origin" }));
  cs.forEach((s, i) => {
    const leg = p.legs?.[i];
    const past = i < state.cur, shape = (leg?.shape || []).filter((x) => x.coords?.length > 1);
    // 道・線路に沿った形（B=MOTIS か NAVITIME）。形が無い区間（経路が取れなかった・見本）だけ、灰色の破線の直線で示す
    if (shape.length) for (const x of shape) f.push({ type: "Feature", geometry: { type: "LineString", coordinates: x.coords }, properties: { k: "leg", mode: x.mode === "transit" ? "transit" : "walk", color: x.mode === "transit" && /^#[0-9a-f]{6}$/i.test(x.color || "") ? x.color : "", past } });
    else if (prev) f.push({ type: "Feature", geometry: { type: "LineString", coordinates: [prev, [s.lng, s.lat]] }, properties: { k: "leg", mode: "straight", color: "", past } });
    prev = [s.lng, s.lat];
  });
  for (const s of unconfirmedStops()) if (Number.isFinite(s.lat)) f.push(pt(s.lng, s.lat, { k: "u", pid: pid(s), sel: state.sel === pid(s) }));
  cs.forEach((s, i) => f.push(pt(s.lng, s.lat, { k: "c", n: i + 1, pid: pid(s), sel: state.sel === pid(s), cur: i === state.cur, r: state.rec[pid(s)] || "" })));
  return { type: "FeatureCollection", features: f };
}
function drawMap() { if (map?.getSource("plan")) map.getSource("plan").setData(planFC()); }

function mapPadding() {
  if (compactQ.matches) {
    const top = $("#ask").getBoundingClientRect().bottom + 16;
    return { top, left: 40, right: 40, bottom: sheetVisible() + 24 };
  }
  return { top: 56, left: 56, right: 56, bottom: 56 };
}
function fitPlan(animate = true) {
  const pts = [...confirmedStops(), ...unconfirmedStops().filter((s) => Number.isFinite(s.lat))];
  if (state.plan?.origin) pts.push(state.plan.origin);
  if (!map || !pts.length) return;
  const b = new maplibregl.LngLatBounds();
  for (const s of pts) b.extend([s.lng, s.lat]);
  map.fitBounds(b, { padding: mapPadding(), maxZoom: 17, bearing: map.getBearing(), duration: animate && !reduceMotion ? 450 : 0 });
}

// ---------- 一覧と「次へ」 ----------
function bestEvidence(s) {
  const v = (s.evidence || []).filter((e) => !e.rejected);
  return v.sort((a, b) => String(b.posted_at || b.checked_at).localeCompare(String(a.posted_at || a.checked_at)));
}
function ageClass(d) {
  const days = (Date.now() - Date.parse(d + "T00:00:00+09:00")) / 864e5;
  return days > 30 ? "old" : days > 7 ? "aged" : "";
}
function evChip(e) {
  const days = Math.max(0, Math.floor((Date.now() - Date.parse(e.checked_at + "T00:00:00+09:00")) / 864e5));
  const lab = `${KIND_LABEL[e.kind] || e.kind}・${RESULT_LABEL[e.result] || ""}・確認 ${days}日前`;
  return `<span class="ev ${ageClass(e.checked_at)} r-${resClass(e.result)}" role="img" aria-label="${esc(lab)}">${icon(e.kind, "ic s")}${esc(fmtD.format(new Date(e.checked_at + "T12:00:00+09:00")))}</span>`;
}
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return u; } };
const tOf = (iso) => (iso ? fmtT.format(new Date(iso)) : "");
const recButtons = (s) => `<div class="rec" role="group" aria-label="記録">${["present", "absent", "other"].map((r) =>
  `<button type="button" data-r="${r}" data-pid="${esc(pid(s))}" aria-label="${RESULT_LABEL[r]}" aria-pressed="${state.rec[pid(s)] === r}">${icon(r)}</button>`).join("")}</div>`;

function stopRow(s, i, conf) {
  const ev = bestEvidence(s);
  const p = pid(s), r = state.rec[p];
  const num = conf
    ? `<span class="num ${i === state.cur ? "cur" : ""} ${r ? "r-" + r : ""}" aria-label="${i + 1}番目${r ? "・" + RESULT_LABEL[r] : ""}">${i + 1}</span>`
    : `<span class="num u" aria-label="未確定"></span>`;
  const nav = Number.isFinite(s.lat) ? `<button type="button" class="ib navone" data-pid="${esc(p)}" aria-label="ここへの道案内">${icon("next")}</button>` : "";
  return `<li class="stop ${conf ? "" : "u"} ${state.sel === p ? "sel" : ""}" data-pid="${esc(p)}" style="--i:${i}" aria-current="${i === state.cur && conf ? "step" : "false"}" aria-label="${esc(s.name)} の情報を開く">
    ${num}
    <div class="body"><span class="name">${esc(s.name)}${icon("chevron", "ic more")}</span>
      <span class="meta">${conf && s.arrive ? `<span class="t" aria-label="到着の目安">${tOf(s.arrive)}</span>` : ""}${s.hours ? `<span class="hrs">${icon("hours", "ic s")}${esc(s.hours)}</span>` : ""}${ev.slice(0, 2).map(evChip).join("")}</span></div>
    ${nav}
  </li>`;
}
function legRow(leg) {
  if (!leg) return "";
  const m = Math.max(1, Math.round((leg.duration_s || 0) / 60));
  const tx = transitText(leg.transit);
  return `<li class="leg ${leg.mode === "transit" ? "transit" : ""}" aria-label="${leg.mode === "transit" ? "電車" : "徒歩"} ${m}分${tx ? ` ${esc(tx)}` : ""}">${icon(leg.mode === "transit" ? "transit" : "walk")}<span>${m}</span>${tx ? `<span class="ln">${esc(tx)}</span>` : ""}</li>`;
}
// NAVITIME の乗換案内を「総武線各停 2分・160円」の形に（乗換があれば路線を → でつなぐ）
const LINE_ALIAS = [[/^JR/, ""], [/^中央総武線/, "総武線"]];
function transitText(t) {
  if (!t?.lines?.length) return "";
  // 乗る駅と乗り換えの駅も出す（2026-11-29 比較の質問4: 乗り換え駅が画面に無かった）。例「西千葉 総武線各停 40分 → 飯田橋 有楽町線 12分 → 東池袋」
  const st = (x) => String(x || "").normalize("NFKC").replace(/駅$/, "");
  const parts = t.lines.map((l) => {
    const n = LINE_ALIAS.reduce((s, [re, to]) => s.replace(re, to), String(l.name || "").normalize("NFKC"));
    return `${st(l.from) ? st(l.from) + " " : ""}${n} ${Math.max(1, Math.round((l.ride_s || 0) / 60))}分`;
  });
  const last = st(t.lines.at(-1)?.to);
  const lines = parts.join(" → ") + (last ? ` → ${last}` : "");
  const fare = Number.isFinite(t.fare_yen) ? `${t.fare_yen}円${Number.isFinite(t.fare_ic_yen) && t.fare_ic_yen !== t.fare_yen ? `（IC ${t.fare_ic_yen}円）` : ""}` : "";
  const tc = Number.isFinite(t.transit_count) ? `乗換${t.transit_count}回` : "";
  return [lines, fare, tc].filter(Boolean).join("・");
}
// 説明文の Markdown の表（| a | b |）だけを表にし、ほかは文字のまま出す（2026-11-29 質問4: 運賃の比較の表が記号のまま出た）
function notesHtml(t) {
  const out = []; let tb = null;
  const flush = () => { if (tb) { out.push(`<table class="ntab">${tb.map((r, i) => `<tr>${r.map((c) => i === 0 ? `<th>${esc(c)}</th>` : `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</table>`); tb = null; } };
  for (const line of t.split("\n")) {
    const m = line.trim();
    if (/^\|.*\|$/.test(m)) {
      if (/^\|[\s:|-]+\|$/.test(m)) continue; // 区切りの行
      (tb ||= []).push(m.slice(1, -1).split("|").map((c) => c.trim()));
    } else { flush(); out.push(esc(line) + "\n"); }
  }
  flush();
  return out.join("").replace(/\n+$/, "");
}
function renderList() {
  const cs = confirmedStops(), us = unconfirmedStops();
  // Claude の説明文の答え（notes）を先頭に出す。2026-11-29 Gemini との比較: 運賃の比較の表や「今開いている店は無い」がこの欄にしか無く、画面に出ていなかった
  const notes = String(state.plan.notes || "").replace(/\*\*/g, "").trim();
  const none = !notes && !cs.length && !us.length;
  let h = notes ? `<li class="pnotes">${notesHtml(notes)}</li>` : none ? `<li class="pnotes">見つかりませんでした</li>` : "";
  cs.forEach((s, i) => { h += legRow(state.plan.legs?.[i]) + stopRow(s, i, true); });
  if (us.length) h += `<li class="divider" role="separator"></li>` + us.map((s, i) => stopRow(s, cs.length + i, false)).join("");
  $("#list").innerHTML = h;
}
function renderNext() {
  const el = $("#next"), cs = confirmedStops();
  if (!cs.length) { el.hidden = true; return; }
  el.hidden = false;
  const fin = state.cur >= cs.length;
  const s = cs[Math.min(state.cur, cs.length - 1)];
  const ev = bestEvidence(s);
  el.classList.toggle("fin", fin);
  el.innerHTML = fin
    ? `<span class="num r-present" aria-label="全部回った">${icon("present", "ic s")}</span><span class="name">${esc(state.plan.title || "")}</span><span class="meta"><span class="t">${cs.length}</span></span>
       <button type="button" class="go" data-act="fit" aria-label="順路の全体を表示">${icon("fit")}</button>`
    : `<span class="num cur" aria-label="次は${state.cur + 1}番目">${state.cur + 1}</span>
       <button type="button" class="name open" data-pid="${esc(pid(s))}" aria-label="${esc(s.name)} の情報を開く">${esc(s.name)}${icon("chevron", "ic more")}</button>
       <span class="meta"><span class="t" aria-label="到着の目安">${tOf(s.arrive)}</span>${ev.slice(0, 2).map(evChip).join("")}</span>
       <button type="button" class="go" data-act="go" aria-label="次の行き先への道案内を開く">${icon("next")}</button>
       ${recButtons(s)}`;
}
function renderAll() { renderNext(); renderList(); drawMap(); layoutSheet(); }

function select(p, { from } = {}) {
  state.sel = p;
  for (const li of document.querySelectorAll(".stop")) li.classList.toggle("sel", li.dataset.pid === state.sel);
  drawMap();
  const s = state.plan?.stops.find((x) => pid(x) === p);
  if (!s) return;
  haptic("tick");
  openStop(s);
  if (Number.isFinite(s.lat)) keepVisible(s.lng, s.lat, from !== "map");
}
// 押した場所が欄や依頼の欄に隠れる時（または一覧から選んだ時）だけ、見える所の中央へ寄せる
function keepVisible(lng, lat, always) {
  if (!map) return;
  const pad = mapPadding(), p = map.project([lng, lat]), c = map.getCanvas().getBoundingClientRect();
  const hidden = p.y < pad.top || p.y > c.height - pad.bottom || p.x < 16 || p.x > c.width - 16;
  if (always || hidden) map.easeTo({ center: [lng, lat], padding: pad, duration: reduceMotion ? 0 : 300 });
}

// ---------- 場所の詳細欄（プランの行き先・地図上の店や施設） ----------
// 出す値は、プランの JSON と店の台帳（/api/places → A の 8741）にある物だけ。無い値の行は出さない
let place = null, placeTok = 0, placePrevSnap = null;
const norm = (s) => String(s || "").normalize("NFKC").toLowerCase().replace(/[\s・･\-‐ー－()（）「」『』]/g, "");
const sameName = (a, b) => { a = norm(a); b = norm(b); return !!a && !!b && (a.includes(b) || b.includes(a)); };
const getJSON = (url) => fetch(url, { signal: AbortSignal.timeout(6000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
const ledgerOk = (id) => id && !String(id).startsWith("mock:") && !state.mock && !state.offline;
function distM(a, b) {
  const R = 6371000, rad = Math.PI / 180, dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const fmtDist = (m) => (m < 1000 ? `${Math.max(10, Math.round(m / 10) * 10)} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`);
const telOf = (p) => String(p).replace(/^\+81[\s-]?/, "0").replace(/[^\d+]/g, "");

function setPick(ll) {
  const src = map?.getSource("pick");
  if (src) src.setData(ll ? { type: "FeatureCollection", features: [{ type: "Feature", geometry: { type: "Point", coordinates: ll }, properties: {} }] } : emptyFC());
}
async function openStop(s) {
  const tok = ++placeTok;
  setPick(null);
  place = { s, ledger: null };
  showPlace();
  let L = null;
  if (ledgerOk(s.place_id)) L = await getJSON(`/api/places/${encodeURIComponent(s.place_id)}`);
  else if (!s.place_id && !state.mock && !state.offline && Number.isFinite(s.lat)) L = await findLedger(s.name, s.lat, s.lng, true); // 住所から座標を引いた行き先（place_id が無い）
  if (tok === placeTok && L) { place.ledger = L; renderPlace(); }
}
// 名前と位置で台帳を引く。名前が合う近くの記録（同じ場所の Overture と OSM）を最大3件まとめ、値は近い記録から順に埋める
// 半径: 地図の店は 80m（地図の点と台帳の点の差）、住所から座標を引いた行き先は 300m
async function findLedger(name, lat, lng, wide = false) {
  const r = wide ? 300 : 80;
  const q = (o) => getJSON(`/api/places/search?${new URLSearchParams(o)}`).then((x) => (Array.isArray(x) ? x : []));
  let rows = (await q({ q: name, lat, lng, radius_m: r, limit: 8 })).filter((x) => sameName(x.name, name));
  if (!rows.length) rows = (await q({ lat, lng, radius_m: 40, limit: 30 })).filter((x) => sameName(x.name, name));
  if (!rows.length) return null;
  const full = await Promise.all(rows.slice(0, 3).map((x) => (ledgerOk(x.id) ? getJSON(`/api/places/${encodeURIComponent(x.id)}`).then((d) => d || x) : x)));
  const L = { ...full[0], evidence: [] };
  for (const d of full) {
    for (const k of ["address", "phone", "website"]) if (!L[k] && d[k]) L[k] = d[k];
    L.evidence.push(...(d.evidence || []));
  }
  return L;
}
// 地図の店・施設: 名前と位置で台帳を引き、該当があれば同じ欄を出す
async function openPoi(f) {
  const pr = f.properties || {};
  const name = pr["name:ja"] || pr.name || pr["pgf:name"];
  const [lng, lat] = f.geometry.coordinates;
  if (!name || state.offline) return;
  const tok = ++placeTok;
  setPick([lng, lat]); // 押した所にすぐ印を出す（台帳を引く間も、押せたことが分かる）
  haptic("tick");
  const L = await findLedger(name, lat, lng);
  if (tok !== placeTok) return;
  if (!L) { if (place) closePlace(); else setPick(null); return; } // 台帳に無い: 前の欄を残さない
  state.sel = null;
  for (const li of document.querySelectorAll(".stop.sel")) li.classList.remove("sel");
  drawMap();
  setPick([L.lng ?? lng, L.lat ?? lat]);
  place = { s: null, ledger: L };
  showPlace();
  keepVisible(L.lng ?? lng, L.lat ?? lat, false);
}
function placeInfo() {
  const s = place.s || {}, L = place.ledger || {};
  // プランの行き先と台帳の名前が食い違う時（近くの別の店の記録）は、台帳の住所・電話・サイトを使わない
  const useL = !place.s || sameName(L.name, s.name);
  const cs = confirmedStops(), n = place.s ? cs.indexOf(place.s) : -1;
  return {
    name: s.name || L.name, category: s.category || "", n, unconf: !!place.s && !inRoute(s),
    lat: Number.isFinite(s.lat) ? s.lat : L.lat, lng: Number.isFinite(s.lng) ? s.lng : L.lng,
    address: s.address || (useL ? L.address : null),
    hours: s.hours || null, hoursUrl: s.hours_url || null,
    phone: useL ? L.phone : null, website: useL ? L.website : null,
    attrs: (s.attributes || []).filter((a) => a && a.value && !(s.hours && a.name === "営業時間")),
    ev: place.s ? bestEvidence(s) : (L.evidence || []).map((e) => ({ ...e, kind: KIND_OLD[e.kind] || e.kind })),
  };
}
// Google マップの埋め込み（Maps Embed API。キーは PC の .env、GET /api/config が返す。無ければ欄ごと出さない）
// 仕様: https://developers.google.com/maps/documentation/embed/embedding-map
const GEMBED = "https://www.google.com/maps/embed/v1/";
const isGooglePid = (id) => /^(?:google:)?ChIJ[\w-]{10,}$/.test(String(id || ""));
const llOf = (o) => `${o.lat},${o.lng}`;
// 経路の出発: 順路の中なら一つ前の経由地（最初の経由地はプランの出発地）、それ以外は現在地
function gOrigin(I) {
  // 行き先と50m以内の出発は使わない（2026-11-29 実測: 同じ建物の経由地どうしだと、Google は世界地図だけを出した）
  const ok = (p) => (p && Number.isFinite(p.lat) && distM(p, I) > 50 ? p : null);
  if (I.n > 0) { const p = ok(confirmedStops()[I.n - 1]); if (p) return p; }
  if (I.n === 0) { const p = ok(state.plan?.origin); if (p) return p; }
  return ok(state.here) || ok(state.plan?.origin);
}
function gSrc(tab, I) {
  if (!state.gkey || !Number.isFinite(I.lat)) return null;
  const u = new URL(GEMBED + (tab === "place" ? "place" : tab === "street" ? "streetview" : "directions"));
  u.searchParams.set("key", state.gkey);
  const pidG = place.s?.place_id || place.ledger?.place_id || place.ledger?.id;
  // Google の店番号が無い店は座標で渡す（店名＋住所で探させると、同じ住所の別の店・同名の遠い店が出た。2026-11-29 撮影で確認）
  if (tab === "place") u.searchParams.set("q", isGooglePid(pidG) ? "place_id:" + String(pidG).replace(/^google:/, "") : llOf(I));
  else if (tab === "street") u.searchParams.set("location", llOf(I));
  else {
    const o = gOrigin(I); if (!o) return null;
    u.searchParams.set("origin", llOf(o));
    u.searchParams.set("destination", llOf(I));
    u.searchParams.set("mode", place.gmode || "transit");
  }
  u.searchParams.set("language", "ja"); u.searchParams.set("region", "JP");
  return u.href;
}
function gmapsBlock(I) {
  if (!state.gkey || !Number.isFinite(I.lat)) return "";
  const t = place.gtab, b = (tab, ic, label) => `<button type="button" class="gt${t === tab ? " on" : ""}" data-gtab="${tab}" aria-pressed="${t === tab}">${icon(ic, "ic s")}<span>${label}</span></button>`;
  const m = (mode, ic, label) => `<button type="button" class="gm${(place.gmode || "transit") === mode ? " on" : ""}" data-gmode="${mode}" aria-label="${label}" aria-pressed="${(place.gmode || "transit") === mode}">${icon(ic, "ic s")}</button>`;
  return `<div class="gmaps"><div class="gtabs" role="group" aria-label="Google マップ">${b("place", "store", "店の情報")}${b("street", "streetview", "ストリートビュー")}${b("dir", "route", "経路")}</div>
    ${t === "dir" ? `<div class="gmodes" role="group" aria-label="移動の手段">${m("transit", "transit", "電車")}${m("walking", "walk", "徒歩")}</div>` : ""}<div class="gframe"></div></div>`;
}
// iframe は押した時に初めて作る。描き直しで同じ src なら作り直さない（読み込み直しを避ける）
function mountGframe(I) {
  const box = $("#place .gframe"); if (!box || !place.gtab) return;
  const src = gSrc(place.gtab, I);
  if (!src) return;
  let f = place.gframe;
  if (!f || f.dataset.src !== src) {
    // 押した時に作るので遅延読み込みは付けない（2026-11-29 実測: lazy だと最初のタブが欄の動き中に作られ、通信が1件も出ず空のままだった）
    f = document.createElement("iframe");
    f.referrerPolicy = "no-referrer-when-downgrade"; f.allowFullscreen = true;
    f.title = "Google マップ";
    f.dataset.src = src; f.src = src;
    place.gframe = f; state.gframeAt = performance.now();
  }
  box.appendChild(f);
}
async function pickGtab(tab) {
  if (!place) return;
  haptic("tick");
  state.gtabT0 = performance.now();
  place.gtab = place.gtab === tab ? null : tab;
  if (place.gtab === "dir" && !gOrigin(placeInfo())) { renderPlace(); await getHere(6000); if (!place) return; }
  renderPlace();
}
function renderPlace() {
  if (!place) return;
  const I = placeInfo(), el = $("#place");
  const srcLink = (u) => (u ? `<a class="ps" href="${esc(u)}" target="_blank" rel="noopener" aria-label="出典 ${esc(host(u))}">${icon("link", "ic s")}<span>${esc(host(u))}</span></a>` : "");
  const row = (ic, label, body, src = "") => `<li class="pr" aria-label="${label}">${icon(ic)}<div class="pv">${body}${srcLink(src)}</div></li>`;
  const here = state.here && Number.isFinite(I.lat) ? distM(state.here, { lat: I.lat, lng: I.lng }) : null;
  let rows = "";
  if (I.address) rows += row("address", "住所", `<span>${esc(I.address)}</span>`);
  if (I.hours) rows += row("hours", "営業時間", `<span>${esc(I.hours)}</span>`, I.hoursUrl);
  // 依頼の条件（例: ATM）をこの店で確かめられたか。根拠が無い時も「確かめられず」と出す（2026-11-29 比較の質問6: 条件の行が無く、根拠が空なのが画面で分からなかった）
  const cond = place.s && state.plan?.condition && state.plan.answer_type !== "route" ? String(state.plan.condition) : ""; // 行き方の答えは条件の行を出さない（条件の欄に依頼の文が入る）
  if (cond) {
    const good = (I.ev || []).find((e) => ["present", "open", "held"].includes(e.result));
    const bad = (I.ev || []).find((e) => ["absent", "soldout", "closed"].includes(e.result));
    const e = good || bad;
    const txt = good ? "出典で確かめた" : bad ? "満たさない（出典あり）" : "出典で確かめられず";
    rows += row("judge", "依頼の条件", `<span><b>${esc(cond)}</b>${txt}</span>`, e?.url || "");
  }
  const ovt = `<span class="ps" aria-label="出典 Overture の店の台帳">${icon("open_data", "ic s")}<span>Overture</span></span>`; // 電話・サイトは台帳（Overture）の値
  if (I.phone) rows += row("phone", "電話", `<button type="button" class="pl-tel" data-tel="${esc(telOf(I.phone))}">${esc(telOf(I.phone))}</button>${ovt}`);
  if (I.website) rows += row("website", "公式サイト", `<a class="pl-web" href="${esc(I.website)}" target="_blank" rel="noopener">${esc(host(I.website))}</a>${ovt}`);
  if (here != null) rows += row("distance", "現在地からの距離", `<span>${fmtDist(here)}<small>直線</small></span>`);
  for (const a of I.attrs) {
    if (here != null && /^距離/.test(a.name)) continue;
    rows += row("info", esc(a.name), `<span><b>${esc(a.name)}</b>${esc(a.value)}</span>`, a.url);
  }
  const srcs = I.ev.filter((e) => e.url && /^https?:/.test(e.url)).map((e) => `<a class="src" href="${esc(e.url)}" target="_blank" rel="noopener" aria-label="出典 ${esc(KIND_LABEL[e.kind] || "")}">${icon(e.kind, "ic s")}<span>${esc(host(e.url))}</span>${icon("link", "ic s")}</a>`).join("");
  const tag = I.n >= 0 ? `<span class="num ${I.n === state.cur ? "cur" : ""} ${state.rec[pid(place.s)] ? "r-" + state.rec[pid(place.s)] : ""}">${I.n + 1}</span>` : I.unconf ? `<span class="num u"></span>` : "";
  const nav = Number.isFinite(I.lat) ? `<button type="button" class="pgo" data-act="nav" aria-label="ここへの道案内">${icon("next")}</button>` : "";
  el.innerHTML = `<div class="phead">${tag}<div class="ptitle">${I.category ? `<span class="pcat">${esc(I.category)}</span>` : ""}<h2>${esc(I.name)}</h2></div>
      <button type="button" class="ib" data-act="close" aria-label="閉じる">${icon("close")}</button></div>
    <div class="pact">${nav}${I.n >= 0 ? recButtons(place.s) : ""}</div>
    ${editButtons(I)}
    ${gmapsBlock(I)}
    ${rows ? `<ul class="prows">${rows}</ul>` : ""}
    ${srcs ? `<div class="psrc">${srcs}</div>` : ""}`;
  mountGframe(I);
  if (compactQ.matches) layoutSheet();
}
// 経由地の編集（詳細欄の下の段）: 順路の中なら 前へ・後ろへ・外す、未確定なら 順路に入れる・外す、地図の店なら 経由地に追加
function editButtons(I) {
  if (!state.plan || state.running) return "";
  const b = (act, ic, label, dis) => `<button type="button" class="pe" data-act="${act}" aria-label="${label}"${dis ? " disabled" : ""}>${icon(ic)}<span>${label}</span></button>`;
  const n = confirmedStops().length;
  if (I.n >= 0) return `<div class="pedit" role="group" aria-label="経由地の編集">${b("up", "up", "前へ", I.n === 0)}${b("down", "down", "後ろへ", I.n >= n - 1)}${b("drop", "trash", "外す")}</div>`;
  if (place.s) return `<div class="pedit" role="group" aria-label="経由地の編集">${Number.isFinite(I.lat) ? b("use", "add", "順路に入れる") : ""}${b("drop", "trash", "外す")}</div>`;
  return Number.isFinite(I.lat) && I.name ? `<div class="pedit" role="group" aria-label="経由地の編集">${b("addstop", "add", "経由地に追加")}</div>` : "";
}
// 押したらその場で一覧を並べ替え（反応は即時）、順路の時間は PC が引き直して届いた時に差し替える
let editSeq = 0;
async function editRoute(act) {
  const plan = state.plan; if (!plan || !place) return;
  const all = plan.stops, cs = confirmedStops(), rest = all.filter((x) => !inRoute(x));
  let route = cs.map((x) => ({ i: all.indexOf(x) })), other = rest.map((x) => ({ i: all.indexOf(x) }));
  let keep = place.s ? pid(place.s) : null, local = null;
  const k = place.s ? all.indexOf(place.s) : -1;
  if (act === "up" || act === "down") {
    const j = route.findIndex((r) => r.i === k), t = act === "up" ? j - 1 : j + 1;
    if (j < 0 || t < 0 || t >= route.length) return;
    [route[j], route[t]] = [route[t], route[j]];
  } else if (act === "drop") { route = route.filter((r) => r.i !== k); other = other.filter((r) => r.i !== k); keep = null; }
  else if (act === "use") { other = other.filter((r) => r.i !== k); route.push({ i: k, use: true }); }
  else if (act === "addstop") {
    const I = placeInfo(), L = place.ledger || {};
    local = { place_id: L.place_id || L.id || null, name: I.name, address: I.address || null, lat: I.lat, lng: I.lng, category: I.category || null };
    route.push({ add: local }); keep = local.place_id || local.name;
  } else return;
  const items = [...route, ...other];
  haptic("tick");
  // 先に手元で並べ替えて見せる（到着の時刻は消し、届くまで一覧を薄くする）
  const draft = { ...plan, answer_type: "route", stops: items.map((it) => (it.add ? { ...it.add, status: "user", evidence: [] } : { ...all[it.i], ...(it.use ? { status: "user" } : {}) })).map((x) => ({ ...x, arrive: null, depart: null })) };
  const seq = ++editSeq;
  showEdited(draft, keep, true);
  $("#ticker").textContent = act === "drop" ? "経由地を外しました。順路を計算し直しています" : "順路を計算し直しています"; $("#ticker").removeAttribute("href");
  try {
    const r = await fetch(`/api/plans/${encodeURIComponent(plan.id)}/stops`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ items }), signal: AbortSignal.timeout(45000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    if (seq !== editSeq) return; // 続けて押した時は最後の結果だけ使う
    showEdited(j, keep, false);
    $("#ticker").textContent = j.legs?.length ? `順路を引き直しました（${confirmedStops().length} か所）` : "経由地を更新しました";
    try { localStorage.setItem("meguri:lastplan", JSON.stringify(j)); } catch {}
  } catch (e) {
    if (seq !== editSeq) return;
    showEdited(plan, keep, false);
    showError(e.name === "TimeoutError" ? NO_SERVER : "経由地を変えられませんでした: " + e.message);
  }
}
function showEdited(plan, keep, pending) {
  state.plan = normalizePlan(plan);
  const n = confirmedStops().length; if (state.cur > n) state.cur = n;
  $("#list").classList.toggle("recalc", pending);
  renderNext(); renderList(); drawMap();
  if (place) {
    const s = keep ? state.plan.stops.find((x) => pid(x) === keep) : null;
    if (s) { place.s = s; state.sel = keep; renderPlace(); } else closePlace();
  }
  layoutSheet();
}

function showPlace() {
  const wasOpen = sheet.classList.contains("placing");
  sheet.classList.add("placing");
  $("#place").hidden = false;
  if (!wasOpen) placePrevSnap = sheetSnap;
  renderPlace();
  $("#place").scrollTop = 0;
  if (compactQ.matches) snapTo("half");
  if (!state.here && !state.mock) getHere(8000).then((h) => { if (h && place) renderPlace(); }); // 距離のために位置を取る
}
function closePlace() {
  place = null; placeTok++;
  setPick(null);
  sheet.classList.remove("placing");
  $("#place").hidden = true;
  if (state.sel) { state.sel = null; for (const li of document.querySelectorAll(".stop.sel")) li.classList.remove("sel"); drawMap(); }
  if (compactQ.matches) snapTo(placePrevSnap || "peek");
}
function placeNav() {
  if (!place) return;
  if (place.s) return navTo(pid(place.s));
  const I = placeInfo();
  haptic("tick");
  openExternal(gmapsUrl({ lat: I.lat, lng: I.lng }, "walk"));
}

// 当日の道案内: Google Maps URLs（API キー不要）。出発地は省き、スマホの現在地から案内させる
function gmapsUrl(s, mode) {
  const u = new URL("https://www.google.com/maps/dir/");
  u.searchParams.set("api", "1");
  u.searchParams.set("destination", `${s.lat},${s.lng}`);
  u.searchParams.set("travelmode", mode === "transit" ? "transit" : "walking");
  return u.href;
}
function openExternal(url) {
  if (native?.openExternal) native.openExternal(url);
  else window.open(url, "_blank", "noopener");
}
function haptic(kind) { try { native?.haptic?.(kind); } catch {} }

function navTo(p) {
  const cs = confirmedStops();
  const i = cs.findIndex((s) => pid(s) === p);
  const s = i >= 0 ? cs[i] : state.plan.stops.find((x) => pid(x) === p);
  if (!s || !Number.isFinite(s.lat)) return;
  haptic("tick");
  openExternal(gmapsUrl(s, i >= 0 ? state.plan.legs?.[i]?.mode : "walk"));
}

// ---------- 記録（あった／無かった／売り切れ） ----------
const recKey = () => `meguri:rec:${state.plan?.id}`;
function loadRec() {
  try { const o = JSON.parse(localStorage.getItem(recKey()) || "{}"); state.rec = o.rec || {}; state.cur = o.cur ?? 0; }
  catch { state.rec = {}; state.cur = 0; }
}
function saveRec() { try { localStorage.setItem(recKey(), JSON.stringify({ rec: state.rec, cur: state.cur })); } catch {} }
async function record(p, r) {
  const same = state.rec[p] === r;
  if (same) delete state.rec[p]; else state.rec[p] = r;
  const cs = confirmedStops();
  const i = cs.findIndex((s) => pid(s) === p);
  if (!same && i === state.cur) { // 今の行き先を記録したら、次の未記録の行き先へ進む
    let n = i + 1;
    while (n < cs.length && state.rec[pid(cs[n])]) n++;
    state.cur = n;
  }
  saveRec();
  haptic(same ? "tick" : r === "present" ? "confirm" : "reject");
  renderNext(); renderList(); drawMap(); renderPlace(); layoutSheet();
  if (same || state.mock || !p || p.startsWith("mock:")) return;
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
  try {
    await fetch(EVIDENCE_API, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ place_id: p, condition: state.plan.condition || state.plan.request || state.plan.title || "", kind: "field", url: `meguri:field/${state.plan.id}/${encodeURIComponent(p)}/${today}`, checked_at: today, result: r }) });
  } catch {}
}

// ---------- 依頼（SSE の逐次表示・つなぎ直し・時間切れ） ----------
// サーバー（server.mjs）は作成中 15 秒ごとに ": ping" を送る。3 回分（45 秒）何も届かなければ切れたとみなす
const STALL_MS = 45000;
const LIVE_KEY = "meguri:live"; // 作成中のプランの id。背景から戻った時・読み直した後に /api/plans/:id/live へつなぎ直す
const NO_SERVER = "PC のサーバーにつながりません";
// 段の並び: サーバーの progress.stage（plan.mjs）→ 画面の3つの段のどれか。知らない段は今の表示のまま（消さない）
const STAGE_SLOT = { research: 0, wrapup: 0, judge: 1, route: 2, arrange: 2, profile: 3 };
const STAGE_LABEL = { research: "場所と根拠を調べる", wrapup: "ここまでの根拠でまとめる", judge: "根拠を検査する", route: "順路を計算する", arrange: "候補を並べる" };
let stageNow = -1;
function setStage(stage) {
  if (stage === null) { // 次の作成のために、替えたアイコンと読み上げ名を戻す
    stageNow = -1;
    document.querySelectorAll("#prog li").forEach((li) => { if (li.dataset.ic && li.dataset.ic !== li.dataset.stage) { li.innerHTML = icon(li.dataset.stage); li.dataset.ic = li.dataset.stage; } if (li.dataset.lab) li.setAttribute("aria-label", li.dataset.lab); });
  } else if (stage in STAGE_SLOT) stageNow = STAGE_SLOT[stage];
  else return; // 未知の段: 表示を変えない
  const lis = document.querySelectorAll("#prog li");
  lis.forEach((li, i) => { li.classList.toggle("done", i < stageNow); li.classList.toggle("on", i === stageNow); });
  if (stage && STAGE_LABEL[stage]) { // 同じ枠の別の段（wrapup・arrange）は、アイコンと読み上げ名だけ替える
    const li = lis[STAGE_SLOT[stage]], ic = stage === "arrange" ? "arrange" : li.dataset.stage;
    if (li.dataset.ic !== ic) { li.innerHTML = icon(ic); li.dataset.ic = ic; }
    li.setAttribute("aria-label", STAGE_LABEL[stage]);
  }
}
function setRunning(on) {
  const b = $("#send");
  b.classList.toggle("run", on);
  b.innerHTML = icon(on ? "stop" : "send");
  b.setAttribute("aria-label", on ? "止める" : state.revise ? "表示中のプランを作り直す" : "新しいプランを作る");
  $("#prog").hidden = !on;
  $("#prog").classList.remove("wait");
  // 経過秒と、調べた件数を毎秒出す（押した直後から動いて見える）
  clearInterval(state.clockT);
  if (on) {
    const t0 = Date.now(); state.tools = 0;
    const tick = () => { $("#clock").textContent = `${Math.round((Date.now() - t0) / 1000)}秒${state.tools ? ` · ${state.tools}件目` : ""}`; };
    tick(); state.clockT = setInterval(tick, 1000);
  } else $("#clock").textContent = "";
  syncRevise();
}
const liveSet = (id) => { try { id ? localStorage.setItem(LIVE_KEY, id) : localStorage.removeItem(LIVE_KEY); } catch {} };
const liveGet = () => { try { return localStorage.getItem(LIVE_KEY); } catch { return null; } };
const whenVisible = () => (document.hidden ? new Promise((res) => document.addEventListener("visibilitychange", function f() { if (!document.hidden) { document.removeEventListener("visibilitychange", f); res(); } })) : Promise.resolve());
const sleep = (ms, signal) => new Promise((res, rej) => { const t = setTimeout(res, ms); signal?.addEventListener("abort", () => { clearTimeout(t); rej(new DOMException("aborted", "AbortError")); }, { once: true }); });

// SSE を読む。STALL_MS の間に1バイトも届かなければ StallError（心拍の ": ping" も数える）
async function* sseStream(url, init, signal) {
  const inner = new AbortController();
  const onAbort = () => inner.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  let stalled = false, timer;
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => { stalled = true; inner.abort(); }, STALL_MS); };
  const fail = (e) => { if (stalled && !signal.aborted) { const x = new Error(NO_SERVER); x.name = "StallError"; return x; } return e; };
  arm();
  try {
    let r;
    try { r = await fetch(url, { ...init, signal: inner.signal }); } catch (e) { throw fail(e); }
    if (!r.ok || !r.body) { let j = {}; try { j = await r.json(); } catch {} const x = new Error(j.error || `HTTP ${r.status}`); x.status = r.status; throw x; }
    const rd = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    for (;;) {
      let v;
      try { v = await rd.read(); } catch (e) { throw fail(e); }
      if (v.done) break;
      arm();
      buf += v.value;
      let k;
      while ((k = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, k); buf = buf.slice(k + 2);
        let ev = "message", data = "";
        for (const line of chunk.split("\n")) {
          if (line.startsWith("event:")) ev = line.slice(6).trim();
          else if (line.startsWith("data:")) data += line.slice(5).trim();
        }
        if (data) { try { yield [ev, JSON.parse(data)]; } catch {} }
      }
    }
  } finally { clearTimeout(timer); signal.removeEventListener("abort", onAbort); }
}

// 出来事を画面に反映する。done まで届いたら true
async function consume(stream) {
  for await (const [ev, d] of stream) {
    state.lastEv = Date.now();
    $("#prog").classList.remove("wait");
    if (ev === "start" && d.id) { state.liveId = d.id; if (!state.mock) liveSet(d.id); }
    else if (ev === "progress" && d.stage) { setStage(d.stage); if (d.text) { $("#ticker").textContent = d.text; $("#ticker").removeAttribute("href"); } }
    else if (ev === "tool") {
      if (d.n) state.tools = d.n;
      const t = $("#ticker"), w = String(d.what || "");
      t.textContent = /^https?:/.test(w) ? host(w) + new URL(w).pathname : w;
      if (/^https?:/.test(w)) t.href = w; else t.removeAttribute("href");
    } else if (ev === "plan" && d.plan) {
      const S = state.search;
      if (S?.asked && !S.askedPlanId) S.askedPlanId = d.plan.id;
      setPlan(d.plan, { fit: !(S?.asked) }); // 確かめた結果は、地図を動かさずに検索の結果へ重ねる
      if (S?.asked) { attachPlanToSearch(); renderResults(); drawResults(); }
      haptic("confirm");
    } else if (ev === "done") {
      liveSet(null);
      if (d.error) showError(d.error);
      return true;
    }
  }
  return false;
}

// 1回の作成を最後まで追う。切れたら（通信の失敗・時間切れ・途中で閉じた）/live へつなぎ直す
async function drive(open) {
  const ctl = new AbortController();
  state.running = ctl;
  $("#err").hidden = true;
  $("#ticker").textContent = "依頼を PC に送りました"; $("#ticker").removeAttribute("href");
  setRunning(true); setStage("research");
  let tries = 0;
  try {
    for (;;) {
      let err = null;
      try { if (await consume(open(ctl.signal))) return; }
      catch (e) { err = e; }
      if (ctl.signal.aborted) return; // 利用者が止めた
      if (err?.status === 404 && state.liveId) { // /live が無い: 作成が終わって時間が経った・サーバーが再起動した
        liveSet(null);
        const p = await fetch(`/api/plans/${state.liveId}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
        if (p) setPlan(p, { fit: true }); else showError("作成中のプランが PC に残っていません");
        return;
      }
      if (err && err.status) throw err; // サーバーが断った（400・429 など）
      if (!state.liveId || state.mock) throw err || new Error(NO_SERVER);
      if (++tries > 3) throw err || new Error(NO_SERVER);
      $("#prog").classList.add("wait");
      await whenVisible(); // 背景にいる間は待つ（戻ったらすぐつなぎ直す）
      if (tries > 1) await sleep(2000 * (tries - 1), ctl.signal);
      const id = state.liveId;
      open = (signal) => sseStream(`/api/plans/${encodeURIComponent(id)}/live`, {}, signal);
    }
  } catch (e) {
    if (e.name !== "AbortError") showError(e.message || String(e));
  } finally {
    if (state.running === ctl) { state.running = null; setRunning(false); setStage(null); if (state.search) renderResults(); }
  }
}

async function runPlan(request) {
  if (state.running) { stopRun(); return; }
  const revise = state.revise && canRevise();
  const planId = revise ? state.plan.id : null, prevOrigin = state.plan?.origin;
  state.liveId = null;
  setRevise(false); // 作り直しは1回ごとに選ぶ（既定は新しいプラン）
  await drive(state.mock
    ? async function* (signal) { yield* (await import("./mock/mock-api.js")).mockPlanStream(request, signal); }
    : async function* (signal) {
      // 新しい依頼の出発地は端末の今の位置。取れない時は今の値（表示中のプランの出発地。無ければサーバーの既定）
      // 作り直しは、そのプランの出発地のまま（サーバーが前の版の値を使う）
      let origin = planId ? undefined : prevOrigin;
      if (!planId) { const here = await getHere(6000); if (here) origin = { lat: here.lat, lng: here.lng }; }
      if (signal.aborted) return;
      const body = { request, ...(origin ? { origin } : {}), depart_at: new Date().toISOString(), ...(planId ? { plan_id: planId } : {}) };
      yield* sseStream("/api/plan", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, signal);
    });
}
function resumeLive(id) {
  if (state.running || state.mock || !id) return;
  state.liveId = id;
  drive((signal) => sseStream(`/api/plans/${encodeURIComponent(id)}/live`, {}, signal));
}
// 外のアプリ（Pocket-Agent の長押しシート）から渡されたプランを開く: ?plan=<id>（起動時）か __meguriOpen(id)（開いている時）。
// 作成中ならつなぎ直して続きを受け取り（/live が 200）、作成済みなら開く（/live は 404）
async function openFromOutside(id) {
  if (!id || state.mock || state.offline) return;
  const r = await fetch(`/api/plans/${encodeURIComponent(id)}/live`, { signal: AbortSignal.timeout(6000) }).catch(() => null);
  if (r?.status === 200) {
    try { r.body?.cancel(); } catch {}
    state.running?.abort(); state.running = null;
    liveSet(id); resumeLive(id);
  } else openPlan(id);
}
window.__meguriOpen = (id) => { openFromOutside(String(id)); return "ok"; };
function stopRun() { // 画面の側だけ止める（サーバーは作り終えて保存する）。つなぎ直しもしない
  liveSet(null);
  state.running?.abort();
}
function showError(msg) {
  if (/Failed to fetch|NetworkError|Load failed|ERR_|network/i.test(String(msg))) msg = NO_SERVER;
  const el = $("#err");
  el.innerHTML = `${icon("error", "ic s")}<span>${esc(msg)}</span>`;
  el.hidden = false;
  haptic("reject");
}

// ---------- 出発地（端末の今の位置） ----------
// Android の殻: MeguriNative.requestLocation() → window.__meguriLoc({lat,lng,acc}|null)（http の配信元では navigator.geolocation が使えないため）
// ブラウザ: navigator.geolocation。2 分以内に取った位置は使い回す
let herePending = null;
function getHere(timeout = 6000, maxAge = 120000) {
  if (state.here && Date.now() - state.here.at < maxAge) return Promise.resolve(state.here);
  if (!herePending) {
    herePending = new Promise((res) => {
      const done = (v) => { herePending = null; if (v && Number.isFinite(+v.lat) && Number.isFinite(+v.lng)) { state.here = { lat: +v.lat, lng: +v.lng, acc: v.acc, at: Date.now() }; drawHere(); res(state.here); } else res(null); };
      if (native?.requestLocation) { window.__meguriLoc = (v) => { window.__meguriLoc = null; done(v); }; try { native.requestLocation(); } catch { done(null); } }
      else if (navigator.geolocation) navigator.geolocation.getCurrentPosition((p) => done({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy }), () => done(null), { enableHighAccuracy: true, maximumAge: 120000, timeout: 20000 });
      else done(null);
    });
  }
  return Promise.race([herePending, new Promise((res) => setTimeout(() => res(null), timeout))]);
}

function drawHere() {
  const h = state.here, src = map?.getSource("here");
  if (!src || !h) return;
  src.setData({ type: "FeatureCollection", features: [{ type: "Feature", geometry: { type: "Point", coordinates: [h.lng, h.lat] }, properties: { acc: Math.max(5, Math.min(+h.acc || 0, 2000)) } }] });
}
// 現在地のボタン: 15 秒より古い位置は取り直し、地図をそこへ動かす
async function goHere() {
  const b = $("#locate");
  if (b.classList.contains("busy")) return;
  haptic("tick");
  b.classList.add("busy");
  const h = await getHere(10000, 15000);
  b.classList.remove("busy");
  if (!h) return showError("現在地を取れません");
  $("#err").hidden = true;
  map?.easeTo({ center: [h.lng, h.lat], zoom: Math.max(map.getZoom(), 16), padding: mapPadding(), duration: reduceMotion ? 0 : 450 });
}

// ---------- 入力中の候補（店名・駅名。台帳の検索 /api/places/search） ----------
// 打つのが止まって 250ms で、表示中の地図の中心から近い順に 8 件。何も打っていない時は出さない
let suggTimer = 0, suggCtl = null, suggRows = [];
const SUGG_MS = 250;
function hideSugg() { clearTimeout(suggTimer); suggCtl?.abort(); suggRows = []; const el = $("#sugg"); if (!el.hidden) { el.hidden = true; el.innerHTML = ""; } $("#q").setAttribute("aria-expanded", "false"); }
function querySugg() {
  clearTimeout(suggTimer);
  const text = $("#q").value.trim();
  if (!text || state.offline || state.running) return hideSugg();
  state.suggT0 = performance.now();
  suggTimer = setTimeout(async () => {
    suggCtl?.abort();
    const ctl = (suggCtl = new AbortController());
    const c = map ? map.getCenter() : { lat: AKIBA[1], lng: AKIBA[0] };
    let rows = [];
    try {
      const r = await fetch(`/api/places/search?${new URLSearchParams({ q: text, lat: c.lat.toFixed(6), lng: c.lng.toFixed(6), radius_m: 30000, limit: 24, sort: "match" })}`, { signal: AbortSignal.any([ctl.signal, AbortSignal.timeout(5000)]) });
      rows = r.ok ? await r.json() : [];
    } catch { if (ctl.signal.aborted) return; }
    if (ctl !== suggCtl || $("#q").value.trim() !== text) return; // 打ち直された: 古い結果は出さない
    // 同じ場所の重複（Overture と OSM、同じ名前で 150m 以内）は1つにまとめて 8 件
    const uniq = [];
    for (const r of Array.isArray(rows) ? rows : []) {
      if (!uniq.some((u) => norm(u.name) === norm(r.name) && distM(u, r) < 150)) uniq.push(r);
      if (uniq.length === 8) break;
    }
    renderSugg(uniq, c);
  }, SUGG_MS);
}
function renderSugg(rows, c) {
  suggRows = rows;
  const el = $("#sugg");
  if (!rows.length) { el.hidden = true; el.innerHTML = ""; $("#q").setAttribute("aria-expanded", "false"); return; }
  el.innerHTML = rows.map((r, i) => `<li role="option"><button type="button" class="sg" data-i="${i}">${icon("address", "ic s")}<span class="name">${esc(r.name)}</span><span class="t">${Number.isFinite(r.distance_m) ? fmtDist(r.distance_m) : ""}</span></button></li>`).join("");
  el.hidden = false;
  $("#q").setAttribute("aria-expanded", "true");
  state.suggShownMs = Math.round(performance.now() - state.suggT0); // 打ち終わり → 候補が出るまで（計測用）
}
async function pickSugg(i) {
  const r = suggRows[i];
  if (!r) return;
  hideSugg();
  $("#q").blur();
  haptic("tick");
  state.pickT0 = performance.now();
  const tok = ++placeTok;
  state.sel = null;
  for (const li of document.querySelectorAll(".stop.sel")) li.classList.remove("sel");
  drawMap();
  setPick([r.lng, r.lat]);
  place = { s: null, ledger: r }; // 検索の結果で先に欄を出し、詳しい値が届いたら描き直す
  showPlace();
  map?.easeTo({ center: [r.lng, r.lat], zoom: Math.max(map.getZoom(), 17), padding: mapPadding(), duration: reduceMotion ? 0 : 450 });
  state.pickShownMs = Math.round(performance.now() - state.pickT0);
  if (ledgerOk(r.id)) {
    const L = await getJSON(`/api/places/${encodeURIComponent(r.id)}`);
    if (tok === placeTok && L && place) { place.ledger = L; renderPlace(); state.pickFullMs = Math.round(performance.now() - state.pickT0); }
  }
}

// ---------- 送信の振り分けと、単語の即時検索（Claude を呼ばない。店の台帳 /api/places/search） ----------
// 規則（docs/DESIGN.md「送信の振り分け」）:
//   plan  = 文の依頼（数・意図・動詞・句読点を含む、または 21 文字以上、語が 3 つ以上）→ Claude のプラン作成
//   quick = 短い単語（店名・種類・駅名）→ 即時検索
//   ambig = 「AのB」「A近くのB」「A B」の形 → B を A の近くで即時検索（A が台帳で見つからなければ表示中の範囲）。確かめるボタンを目立たせる
const PLAN_RE = /を|たい|ください|下さい|教えて|探し|さがし|調べ|回り|回る|巡り|巡る|めぐ|今から|いまから|入れる|入れ|開いて|空いて|営業|行き|行け|行こ|おすすめ|オススメ|ほしい|欲しい|できる|がある|のある|はある|ている|てる|ていない|てない|ような|みたい|向け|以内|までに|[?？。!！、]|\d+\s*(つ|個|軒|か所|ヶ所|カ所|箇所|件|店|人|分|時)|[一二三四五六七八九十]+\s*(つ|軒|か所|ヶ所|カ所|箇所|件)/;
// 条件（値段・味・混み具合・時間帯・人数など）と、「〜える店」「〜れる場所」の形
const COND_RE = /安い|安く|高級|美味|おいしい|うまい|静か|空いて|混んで|人気|評判|子連れ|一人|ひとり|おしゃれ|深夜|早朝|朝食|雨|屋根|無料|温か|暖か|涼し|広い|近い|(える|れる|てる|める|べる|げる|ける|せる|ねる)(店|場所|所|とこ|ところ)?$/;
function classify(text) {
  const t = text.normalize("NFKC").trim();
  if (!t || t.length > 20 || PLAN_RE.test(t) || COND_RE.test(t)) return { kind: "plan" };
  const words = t.split(/\s+/);
  if (words.length >= 3) return { kind: "plan" };
  if (words.length === 2) return { kind: "ambig", area: words[0], word: words[1] };
  const m = t.match(/^(.+?)(?:の近く|近く|周辺|付近|駅前)?の(.+)$/);
  if (m && m[1] && m[2]) return { kind: "ambig", area: m[1], word: m[2] };
  return { kind: "quick", word: t };
}
window.__meguriClassify = classify; // 試験用
// 依頼の文の中の業種の語（台帳を先に引く語）。2026-11-29 Gemini との比較: Gemini 7〜13 秒に対し、AI に回す依頼は最初の候補まで 60 秒前後かかった
const GENRES = ["ラーメン", "つけ麺", "うどん", "そば", "寿司", "焼肉", "焼き鳥", "居酒屋", "イタリアン", "フレンチ", "中華", "カレー", "ハンバーガー", "ピザ", "定食", "牛丼",
  "カフェ", "喫茶", "パン屋", "ケーキ", "コンビニ", "スーパー", "ドラッグストア", "薬局", "本屋", "書店", "ATM", "銀行", "郵便局", "ホテル", "銭湯", "公園", "ジム", "美容室", "カラオケ", "ゲームセンター"];
const areaOf = (t) => (String(t).normalize("NFKC").match(/([^\s、。,，にでをはがとへもの]{2,15}?)(?:の近く|の周辺|付近|周辺|近辺|界隈)/) || [])[1] || "";
const genreOf = (t) => GENRES.find((g) => String(t).normalize("NFKC").includes(g)) || "";
const CAT_JA = [[/convenience/, "コンビニ"], [/cafe|coffee/, "カフェ"], [/fast_food/, "ファストフード"], [/restaurant/, "飲食店"], [/train_station|subway_station/, "駅"],
  [/bicycle_parking/, "駐輪場"], [/parking/, "駐車場"], [/park$|=park/, "公園"], [/pharmacy|drug/, "薬局"], [/=pub/, "居酒屋"], [/bar$/, "バー"], [/hotel/, "ホテル"],
  [/atm/, "ATM"], [/bank/, "銀行"], [/hospital/, "病院"], [/dent/, "歯科"], [/hairdresser/, "美容室"], [/gym|fitness/, "ジム"], [/supermarket|grocery/, "スーパー"],
  [/book/, "書店"], [/arcade/, "ゲームセンター"], [/karaoke/, "カラオケ"], [/post_office/, "郵便局"], [/laundry/, "クリーニング"], [/gas_station|fuel/, "ガソリンスタンド"],
  [/movie|cinema/, "映画館"], [/bakery/, "パン屋"], [/electronics/, "家電"], [/toilets/, "トイレ"], [/clinic/, "診療所"]];
const catJa = (c) => (CAT_JA.find(([re]) => re.test(String(c || ""))) || [])[1] || "";
function viewRadius() { // 表示中の範囲（中心から角までの距離。300m〜8km）
  if (!map) return 1500;
  const c = map.getCenter(), b = map.getBounds(), ne = b.getNorthEast();
  return Math.round(Math.min(8000, Math.max(300, distM({ lat: c.lat, lng: c.lng }, { lat: ne.lat, lng: ne.lng }))));
}
async function placesSearch(o) {
  const r = await fetch(`/api/places/search?${new URLSearchParams({ expand: 1, sort: "exact", limit: 40, ...o })}`, { signal: AbortSignal.timeout(6000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const rows = await r.json();
  const uniq = [];
  for (const x of Array.isArray(rows) ? rows : []) if (!uniq.some((u) => norm(u.name) === norm(x.name) && distM(u, x) < 150)) uniq.push(x);
  return uniq.slice(0, 20);
}
let searchTok = 0;
async function quickSearch(cls, { redo = false } = {}) {
  const tok = ++searchTok, t0 = performance.now();
  if (place) closePlace();
  let c = map.getCenter(), radius = viewRadius(), moved = false;
  // 依頼の文から出した一覧（fromPlan）は、地図の表示範囲ではなく、依頼の場所（無ければ今いる所）の近くで探す。
  // 2026-11-29 比較 3 回目: 4 問目で地図が池袋へ動いた後、「西千葉駅の近くで ATM のあるコンビニ」の一覧が池袋の 20 件になった
  if (cls.fromPlan && !redo) {
    // 位置の取り直しを待たない: 前に取れた位置（古くてもよい）→ 前の答えの出発地 → 取得（3 秒まで）の順。
    // 2026-11-29 修正後の再試 Q5: 取得を 1.5 秒で諦め、地図の中心（池袋）で探した
    const h = state.here || (Number.isFinite(state.plan?.origin?.lat) ? state.plan.origin : null) || (!state.mock ? await getHere(3000, Infinity) : null);
    if (h) { c = { lat: h.lat, lng: h.lng }; radius = 1500; moved = true; }
  }
  if (cls.kind === "ambig" && !redo) { // 「AのB」: A を台帳で探し（2文字以上）、見つかれば A の近くで B を探す。全体を店名としても同時に引く
    const [areaRows, whole] = await Promise.all([
      cls.area.length >= 2 ? placesSearch({ q: cls.area, lat: c.lat, lng: c.lng, radius_m: 15000, sort: "match", expand: 0 }).catch(() => []) : [],
      cls.fromPlan ? [] : placesSearch({ q: cls.text, lat: c.lat, lng: c.lng, radius_m: radius }).catch(() => []), // 依頼の文の場所＋業種は店名として引かない
    ]);
    // 名前の合う行を選ぶ（近い順の先頭とは限らない）。2026-11-29 修正後の再試 Q11: 「千葉駅の近く」で先頭が西千葉駅になり、西千葉で探した
    // 台帳に「千葉駅」そのものが無く「千葉駅北口広場」「千葉駅 西口」がある時は、名前が場所の語で始まる行を使う
    const starts = (r) => norm(r.name).startsWith(norm(cls.area));
    const a = areaRows.find((r) => sameName(r.name, cls.area)) || areaRows.find(starts) || areaRows[0];
    if (whole.length) cls = { ...cls, kind: "quick", word: cls.text }; // 「森の珈琲」のような店名
    else if (a && (sameName(a.name, cls.area) || starts(a))) { c = { lat: a.lat, lng: a.lng }; radius = 1000; moved = true; }
  }
  let rows;
  try {
    rows = await placesSearch({ q: cls.word, lat: c.lat, lng: c.lng, radius_m: radius });
    if (!rows.length && !redo) { radius = Math.min(radius * 3, 15000); rows = await placesSearch({ q: cls.word, lat: c.lat, lng: c.lng, radius_m: radius }); moved = moved || rows.length > 0; }
  } catch (e) { if (tok === searchTok) showError(e.name === "TimeoutError" ? NO_SERVER : e.message); return; }
  if (tok !== searchTok) return;
  const prevEv = state.search?.word === cls.word ? state.search.byKey : {};
  state.search = { ...cls, text: cls.text || cls.word, center: { lat: c.lat, lng: c.lng }, radius, rows, sel: null, byKey: prevEv, zoom: map.getZoom() };
  attachPlanToSearch();
  $("#redo").hidden = true;
  sheet.classList.add("searching");
  $("#results").hidden = false;
  renderResults();
  drawResults();
  if (compactQ.matches) snapTo("half");
  $("#results").scrollTop = 0;
  if (rows.length && (moved || rows.slice(0, 8).some((x) => !map.getBounds().contains([x.lng, x.lat])))) {
    const b = new maplibregl.LngLatBounds();
    for (const x of rows.slice(0, 10)) b.extend([x.lng, x.lat]);
    state.search.fitting = true;
    map.fitBounds(b, { padding: mapPadding(), maxZoom: 16.5, bearing: map.getBearing(), duration: reduceMotion ? 0 : 400 });
  }
  requestAnimationFrame(() => { state.quickMs = Math.round(performance.now() - t0); }); // 送信 → 印と一覧が出るまで（計測用）
  haptic("tick");
}
const resKey = (x) => x.id || `${norm(x.name)}@${x.lat.toFixed(4)},${x.lng.toFixed(4)}`;
// Claude のプランの行き先を、結果の行に重ねる（place_id か、名前が合って 150m 以内）
function attachPlanToSearch() {
  const S = state.search;
  if (!S || !S.asked || !state.plan || state.plan.id !== S.askedPlanId) return;
  for (const s of state.plan.stops || []) {
    if (!Number.isFinite(s.lat)) continue;
    let x = S.rows.find((r) => (s.place_id && r.id === s.place_id) || (sameName(r.name, s.name) && distM(r, s) < 150));
    if (!x) { x = { id: s.place_id || null, name: s.name, lat: s.lat, lng: s.lng, category: "", fromPlan: true }; S.rows.push(x); } // 台帳の結果に無い行き先も足す
    S.byKey[resKey(x)] = pid(s);
  }
  // Claude が確かめた行き先を一覧の先頭へ（2026-11-29 計測: 答えの店が 21 件目に付いていた）
  const hit = S.rows.filter((r) => S.byKey[resKey(r)]);
  if (hit.length) S.rows = [...hit, ...S.rows.filter((r) => !S.byKey[resKey(r)])];
}
const stopOfRow = (x) => { const k = state.search?.byKey[resKey(x)]; return k ? state.plan?.stops.find((s) => pid(s) === k) : null; };
function rowEv(x) {
  const s = stopOfRow(x);
  if (!s) return "";
  const e = bestEvidence(s)[0], r = state.rec[pid(s)];
  return r ? resClass(r) : s.status === "confirmed" ? (e ? resClass(e.result) : "ok") : "na";
}
// 一覧と印の並び: 表示している距離（現在地があれば現在地から、無ければ検索した中心から）の近い順。選んでいる行は保つ
function sortRows() {
  const S = state.search;
  if (!S) return;
  const from = state.here || S.center, cur = S.sel != null ? S.rows[S.sel] : null;
  // Claude が確かめた行き先は先頭（その中で確定→未確定、近い順）。2026-11-29 比較 3 回目: 距離の順に並べ直して 7・20 番目に落ちていた
  const rank = (x) => { const s = stopOfRow(x); return !s ? 2 : s.status === "confirmed" ? 0 : 1; };
  S.rows.sort((a, b) => rank(a) - rank(b) || distM(from, a) - distM(from, b));
  if (cur) S.sel = S.rows.indexOf(cur);
}
function drawResults() {
  const S = state.search, src = map?.getSource("res");
  if (!src) return;
  sortRows();
  src.setData(S ? { type: "FeatureCollection", features: S.rows.map((x, i) => ({ type: "Feature", geometry: { type: "Point", coordinates: [x.lng, x.lat] },
    properties: { i, name: x.name, ev: rowEv(x), sel: S.sel === i } })) } : emptyFC());
}
// 一覧の画面でも Claude の説明文の答えを先頭に出す。2026-11-29 比較 3 回目: 「今開いている店は無い、日高屋は 10:30 開店」が画面に出なかった（7 問）
function planNotesForSearch() {
  const S = state.search;
  if (!S || !S.asked || !state.plan || state.plan.id !== S.askedPlanId) return "";
  const notes = String(state.plan.notes || "").replace(/\*\*/g, "").trim();
  return notes ? `<div class="pnotes rnotes">${notesHtml(notes)}</div>` : "";
}
function renderResults() {
  const S = state.search, el = $("#results");
  if (!S) return;
  sortRows();
  const from = state.here || S.center;
  const asking = !!(state.running && S.asked);
  el.innerHTML = `<div class="rhead">
      <div class="rtitle"><span class="rq">${esc(S.word)}</span><span class="rn" aria-label="${S.rows.length} 件">${S.rows.length}</span></div>
      <button type="button" class="rask ${S.kind === "ambig" ? "strong" : ""} ${asking ? "busy" : ""}" data-act="ask" aria-label="Claude で確かめる"${asking ? " disabled" : ""}>${icon("judge", "ic s")}<span>確かめる</span></button>
      <button type="button" class="ib" data-act="rclose" aria-label="検索の結果を閉じる">${icon("close")}</button></div>
    ${planNotesForSearch()}
    ${S.rows.length ? "" : `<div class="rempty"><span>見つかりません</span><button type="button" class="rask strong" data-act="ask"${asking ? " disabled" : ""}>${icon("judge", "ic s")}<span>Claude で探す</span></button></div>`}
    <ol class="rlist">${S.rows.map((x, i) => {
      const s = stopOfRow(x), ev = s ? bestEvidence(s).slice(0, 1).map(evChip).join("") : "", cls = rowEv(x);
      return `<li><button type="button" class="rr ${S.sel === i ? "sel" : ""}" data-i="${i}" aria-label="${esc(x.name)} の情報を開く">
        <span class="rdot ${cls ? "e-" + cls : ""}"></span>
        <span class="body"><span class="name">${esc(x.name)}${icon("chevron", "ic more")}</span>
        <span class="meta">${catJa(x.category) ? `<span>${esc(catJa(x.category))}</span>` : ""}<span class="t">${fmtDist(distM(from, x))}</span>${s?.hours ? `<span class="hrs">${icon("hours", "ic s")}${esc(s.hours)}</span>` : ""}${ev}</span></span>
      </button></li>`; }).join("")}</ol>`;
}
function openResult(i, { from } = {}) {
  const S = state.search, x = S?.rows[i];
  if (!x) return;
  S.sel = i;
  drawResults();
  haptic("tick");
  const s = stopOfRow(x);
  if (s) { state.sel = pid(s); drawMap(); openStop(s); }
  else {
    const tok = ++placeTok;
    setPick(null);
    place = { s: null, ledger: x };
    showPlace();
    if (ledgerOk(x.id)) getJSON(`/api/places/${encodeURIComponent(x.id)}`).then((L) => { if (tok === placeTok && L && place) { place.ledger = L; renderPlace(); } });
  }
  keepVisible(x.lng, x.lat, from !== "map");
}
function closeSearch() {
  searchTok++;
  state.search = null;
  if (place) closePlace();
  sheet.classList.remove("searching");
  $("#results").hidden = true; $("#results").innerHTML = "";
  $("#redo").hidden = true;
  drawResults();
  if (compactQ.matches) snapTo("peek");
}
// 地図を動かした後: 結果を出した範囲から十分に離れたら「このエリアで再検索」を出す
function onMoveEndSearch() {
  const S = state.search;
  if (!S) return;
  if (S.fitting) { S.fitting = false; S.center = map.getCenter(); S.zoom = map.getZoom(); return; }
  const c = map.getCenter(), far = distM(S.center, { lat: c.lat, lng: c.lng }) > Math.max(200, viewRadius() * 0.35), zoomed = Math.abs(map.getZoom() - S.zoom) > 0.8;
  if (far || zoomed) $("#redo").hidden = false;
}
// 「確かめる」: その単語と表示中の範囲で、Claude のプラン作成を走らせる。即時の結果は消さない
function askClaude() {
  const S = state.search;
  if (!S || state.running || state.offline) return;
  const c = map.getCenter(), r = viewRadius();
  S.asked = true; S.askedAt = Date.now(); S.askedPlanId = null;
  haptic("tick");
  const area = S.kind === "ambig" ? `${S.area}の近く` : `地図の表示範囲（中心 ${c.lat.toFixed(5)},${c.lng.toFixed(5)}、半径 約${r}m）`;
  runPlan(`${area}で「${S.word}」に当たる場所。今の営業と、条件に合うかを出典で確かめる`);
  renderResults(); // runPlan が state.running を立てた後に描く（調べ中の表示）
}

// ---------- 新規と作り直しの切り替え ----------
const canRevise = () => !!(state.plan && !state.plan.mock && !state.mock && !state.offline && !state.running);
function setRevise(on) { state.revise = !!on; syncRevise(); }
function syncRevise() {
  const b = $("#revise");
  if (!b) return;
  const ok = canRevise();
  if (!ok && !state.running) state.revise = false;
  b.disabled = !ok;
  b.setAttribute("aria-pressed", String(!!state.revise));
  if (!state.running) $("#send").setAttribute("aria-label", state.revise ? "表示中のプランを作り直す" : "新しいプランを作る");
}

// ---------- 過去のプランの一覧（GET /api/plans） ----------
const fmtDT = new Intl.DateTimeFormat("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Tokyo" });
async function togglePlans(open = $("#plans").hidden) {
  const box = $("#plans"), b = $("#hist");
  if (!open) { box.hidden = true; b.setAttribute("aria-expanded", "false"); return; }
  let list;
  try {
    const r = await fetch("/api/plans", { signal: AbortSignal.timeout(6000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    list = await r.json();
  } catch (e) { showError(e.name === "TimeoutError" ? NO_SERVER : e.message); return; }
  renderPlans(list);
  box.hidden = false; b.setAttribute("aria-expanded", "true");
  box.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
}
// 一覧を描く。undo があれば先頭に「消しました・戻す」の行を出す
function renderPlans(list, undo) {
  const head = undo ? `<li class="undo"><span>「${esc(undo.name)}」を消しました</span><button type="button" class="restore" data-id="${esc(undo.id)}">戻す</button></li>` : "";
  $("#planlist").innerHTML = head + list.map((p) => {
    const cur = p.id === state.plan?.id;
    return `<li class="row"><button type="button" class="pl" data-id="${esc(p.id)}" aria-current="${cur}">
      <span class="name">${esc(p.title || p.request || p.id)}</span>
      <span class="meta"><span class="t">${p.updated_at ? esc(fmtDT.format(new Date(p.updated_at))) : ""}</span>
        <span class="cnt c" role="img" aria-label="確定 ${p.confirmed || 0} か所">${icon("present", "ic s")}${p.confirmed || 0}</span>
        <span class="cnt" role="img" aria-label="未確定 ${p.unconfirmed || 0} か所">${icon("other", "ic s")}${p.unconfirmed || 0}</span></span>
    </button><button type="button" class="del" data-id="${esc(p.id)}" aria-label="この依頼を一覧から消す">${icon("trash", "ic s")}</button></li>`;
  }).join("");
}
// 一覧から消す（サーバーは data/plans/trash へ移すだけ。「戻す」で元に戻る）
async function deletePlan(id) {
  const name = $(`#planlist .pl[data-id="${CSS.escape(id)}"] .name`)?.textContent || "依頼";
  try {
    const r = await fetch(`/api/plans/${encodeURIComponent(id)}`, { method: "DELETE", signal: AbortSignal.timeout(6000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    renderPlans(j, { id, name });
    haptic("tick");
  } catch (e) { showError(e.name === "TimeoutError" ? NO_SERVER : e.message); }
}
async function restorePlan(id) {
  try {
    const r = await fetch(`/api/plans/${encodeURIComponent(id)}/restore`, { method: "POST", signal: AbortSignal.timeout(6000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    renderPlans(j);
  } catch (e) { showError(e.name === "TimeoutError" ? NO_SERVER : e.message); }
}
async function openPlan(id) {
  togglePlans(false);
  if (id === state.plan?.id) return fitPlan(true);
  try {
    const r = await fetch(`/api/plans/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) { let j = {}; try { j = await r.json(); } catch {} throw new Error(j.error || `HTTP ${r.status}`); }
    setPlan(await r.json(), { fit: true });
    haptic("tick");
  } catch (e) { showError(e.name === "TimeoutError" ? NO_SERVER : e.message); }
}

function setPlan(plan, { fit } = {}) {
  if (place) closePlace();
  state.plan = normalizePlan(plan);
  state.sel = null;
  loadRec();
  try { localStorage.setItem("meguri:last", plan.id); if (!plan.mock) localStorage.setItem("meguri:lastplan", JSON.stringify(plan)); } catch {}
  renderAll(); syncRevise();
  if (fit) requestAnimationFrame(() => fitPlan(!!state.planShown));
  state.planShown = true;
}

// ---------- シート（Compact のときだけ。下から引き出す） ----------
let sheetSnap = "peek";
const sheet = $("#sheet");
function snaps() {
  const H = sheet.offsetHeight, appH = $("#app").offsetHeight;
  if (sheet.classList.contains("placing")) { // 詳細欄: 半分は中身の高さまで、畳むと名前と道案内だけ
    const pl = $("#place"), headH = (pl.querySelector(".phead")?.offsetHeight || 56) + (pl.querySelector(".pact")?.offsetHeight || 0);
    const halfVis = Math.min(Math.round(appH * 0.55), 24 + pl.scrollHeight + 8);
    return { full: 0, half: Math.max(0, H - halfVis), peek: Math.max(0, H - Math.min(H, 24 + headH + 12)) };
  }
  if (sheet.classList.contains("searching")) { // 検索の結果: 半分、畳むと見出しだけ
    const hh = $("#results .rhead")?.offsetHeight || 56;
    return { full: 0, half: Math.max(0, H - Math.round(appH * 0.5)), peek: Math.max(0, H - Math.min(H, 24 + hh + 8)) };
  }
  const nextH = $("#next").hidden ? 72 : $("#next").offsetHeight + 12;
  const peekVis = Math.min(H, 24 + nextH + 4);
  return { full: 0, half: Math.max(0, H - Math.round(appH * 0.5)), peek: Math.max(0, H - peekVis) };
}
function sheetVisible() { return compactQ.matches ? sheet.offsetHeight - currentY : 0; }
let currentY = 0;
function applyY(y, anim) {
  currentY = y;
  sheet.classList.toggle("anim", !!anim && !reduceMotion);
  sheet.style.setProperty("--sy", `${y}px`); // 指を動かしている間は transform だけ（配置の計算を起こさない）
  if (anim !== null) settleY(y);
}
// 止まった時だけ: 一覧の下の余白（隠れている分）と、丸ボタンの位置
function settleY(y) {
  sheet.style.setProperty("--hidden", `${Math.max(0, y)}px`);
  $("#fit").style.bottom = compactQ.matches ? `${sheet.offsetHeight - y + 12}px` : "";
  $("#locate").style.bottom = compactQ.matches ? `${sheet.offsetHeight - y + 12 + 56}px` : "";
}
function snapTo(name, anim = true) {
  if (!compactQ.matches) return;
  sheetSnap = name;
  applyY(snaps()[name], anim);
}
function layoutSheet() {
  layoutNorth();
  if (!compactQ.matches) { sheet.style.removeProperty("--sy"); sheet.style.removeProperty("--hidden"); $("#fit").style.bottom = ""; $("#locate").style.bottom = ""; return; }
  snapTo(sheetSnap, false);
}
let dragEndAt = -1e9;
function initSheet() {
  let drag = null;
  const startOn = (el) => el.addEventListener("pointerdown", (e) => {
    if (!compactQ.matches || e.button !== 0 || e.target.closest("button:not(.open), a")) return;
    if (el.id === "place" && !e.target.closest(".phead, .pact")) return;
    if (el.id === "results" && !e.target.closest(".rhead")) return; // 結果は見出しで引く（行の上の指は一覧を動かす） // 詳細欄は見出しで引く（行の上の指は中身を動かす）
    drag = { id: e.pointerId, y0: e.clientY, s0: currentY, pts: [[e.clientY, e.timeStamp]], moved: false, el, sn: snaps() };
  });
  startOn($("#grip")); startOn($("#next")); startOn($("#place")); startOn($("#results"));
  window.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dy = e.clientY - drag.y0;
    if (!drag.moved) { if (Math.abs(dy) < 6) return; drag.moved = true; try { drag.el.setPointerCapture(drag.id); } catch {} }
    const sn = drag.sn;
    let y = drag.s0 + dy;
    if (y < 0) y = -Math.pow(-y, 0.7); // 端では指の量より小さく伸びる（台帳 2.6.B）
    if (y > sn.peek) y = sn.peek + Math.pow(y - sn.peek, 0.7);
    applyY(y, null);
    drag.pts.push([e.clientY, e.timeStamp]);
    if (drag.pts.length > 6) drag.pts.shift();
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag; drag = null;
    if (!d.moved) { if (d.el.id === "grip") snapTo(sheetSnap === "peek" ? "half" : "peek"); return; }
    dragEndAt = e.timeStamp; // 引いた指を離した時の click を、押した操作として扱わない
    const [a, b] = [d.pts[0], d.pts[d.pts.length - 1]];
    const v = (b[0] - a[0]) / Math.max(1, b[1] - a[1]); // px/ms（下が正）
    const sn = snaps(), order = ["full", "half", "peek"];
    let name;
    if (Math.abs(v) > 0.4) { // はじいた向きにある、いちばん近い止まり位置へ
      const ahead = order.filter((k) => (v > 0 ? sn[k] > currentY + 1 : sn[k] < currentY - 1));
      name = ahead.length ? ahead.reduce((best, k) => (Math.abs(sn[k] - currentY) < Math.abs(sn[best] - currentY) ? k : best)) : v > 0 ? "peek" : "full";
    } else name = order.reduce((best, k) => (Math.abs(sn[k] - currentY) < Math.abs(sn[best] - currentY) ? k : best), "half");
    snapTo(name, true);
  };
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
  compactQ.addEventListener("change", () => { layoutSheet(); map?.resize(); });
  new ResizeObserver(() => { layoutSheet(); }).observe($("#app"));
  new ResizeObserver(() => layoutNorth()).observe($("#ask"));
}

// ---------- 操作のつなぎ ----------
function initUI() {
  $("#send").innerHTML = icon("send");
  $("#fit").innerHTML = icon("fit");
  $("#north").innerHTML = icon("north");
  $("#locate").innerHTML = icon("locate");
  $("#locate").addEventListener("click", goHere);
  $("#sugg").addEventListener("pointerdown", (e) => e.preventDefault()); // 押しても入力欄の焦点を外さない（押す前に候補が消えない）
  $("#sugg").addEventListener("click", (e) => { const b = e.target.closest(".sg"); if (b) pickSugg(+b.dataset.i); });
  $("#north").addEventListener("click", () => { haptic("tick"); map?.easeTo({ bearing: 0, duration: reduceMotion ? 0 : 300 }); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && place && $("#plans").hidden) closePlace(); });
  $("#hist").innerHTML = icon("history");
  $("#revise").innerHTML = icon("revise");
  $("#revise").addEventListener("click", () => { if (canRevise()) { setRevise(!state.revise); haptic("tick"); } });
  $("#hist").addEventListener("click", () => togglePlans());
  $("#planlist").addEventListener("click", (e) => {
    const d = e.target.closest(".del"); if (d) return deletePlan(d.dataset.id);
    const u = e.target.closest(".restore"); if (u) return restorePlan(u.dataset.id);
    const b = e.target.closest(".pl"); if (b) openPlan(b.dataset.id);
  });
  document.addEventListener("pointerdown", (e) => { if (!$("#plans").hidden && !e.target.closest("#plans, #hist")) togglePlans(false); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#plans").hidden) togglePlans(false); });
  // 背景から戻った時: 作成中のプランがあれば続きを受け取る（読み直し・閉じた後も localStorage の id から）
  document.addEventListener("visibilitychange", () => { if (!document.hidden && !state.running && !state.offline) resumeLive(liveGet()); });
  document.querySelectorAll("#prog li").forEach((li) => { li.innerHTML = icon(li.dataset.stage); li.dataset.ic = li.dataset.stage; li.dataset.lab = li.getAttribute("aria-label"); });
  const q = $("#q");
  const grow = () => { q.style.height = "auto"; q.style.height = Math.min(q.scrollHeight, 120) + "px"; };
  q.addEventListener("input", () => { grow(); querySugg(); });
  q.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== q) hideSugg(); }, 150));
  q.addEventListener("keydown", (e) => { if (e.key === "Escape") hideSugg(); });
  q.addEventListener("focus", () => { if (!state.mock) { getHere(0); fetch("/api/warm", { method: "POST" }).catch(() => {}); } if (q.value.trim()) querySugg(); }); // 位置を先に取り始める（送る時に待たない）。打ってある文字があれば候補を出し直す
  q.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("#ask").requestSubmit(); }
  });
  $("#ask").addEventListener("submit", (e) => {
    e.preventDefault();
    hideSugg();
    if (state.running) { stopRun(); return; }
    const text = q.value.trim();
    if (!text) { q.focus(); return; }
    q.blur();
    const cls = state.mock || state.offline || state.revise ? { kind: "plan" } : classify(text);
    state.lastRoute = cls.kind;
    const g = cls.kind === "plan" && !state.revise && !state.mock && !state.offline ? genreOf(text) : "";
    if (g) { // 依頼の文に業種の語があれば、台帳の一覧を先に出し（1〜2 秒）、続けて依頼の文のまま Claude に確かめさせる
      if (state.search) closeSearch();
      state.quickT0 = performance.now();
      const area = areaOf(text); // 「西千葉駅の近くで…」の場所の語。あれば台帳でその場所を引き、近くを探す
      Promise.resolve(quickSearch(area ? { kind: "ambig", area, word: g, text: `${area}の${g}`, fromPlan: true } : { kind: "quick", word: g, text: g, fromPlan: true })).then(() => {
        const S = state.search; if (!S || state.running) return;
        S.asked = true; S.askedAt = Date.now(); S.askedPlanId = null;
        runPlan(text); renderResults();
      });
    } else if (cls.kind === "plan") { if (state.search) closeSearch(); runPlan(text); }
    else { state.quickT0 = performance.now(); quickSearch({ ...cls, text }); }
  });
  $("#fit").addEventListener("click", () => fitPlan(true));
  $("#redo").innerHTML = `${icon("research", "ic s")}<span>このエリアで再検索</span>`;
  $("#redo").addEventListener("click", () => { const S = state.search; if (S) { state.quickT0 = performance.now(); quickSearch({ kind: S.kind, word: S.word, area: S.area, text: S.text }, { redo: true }); } });
  $("#results").addEventListener("click", (e) => {
    const a = e.target.closest("[data-act]");
    if (a) return a.dataset.act === "rclose" ? closeSearch() : askClaude();
    const b = e.target.closest(".rr");
    if (b) openResult(+b.dataset.i, { from: "list" });
  });
  document.addEventListener("click", (e) => {
    if (e.timeStamp - dragEndAt < 350 && e.target.closest("#sheet")) return;
    const gt = e.target.closest("#place [data-gtab]");
    if (gt) return pickGtab(gt.dataset.gtab);
    const gm = e.target.closest("#place [data-gmode]");
    if (gm) { if (place) { haptic("tick"); state.gtabT0 = performance.now(); place.gmode = gm.dataset.gmode; renderPlace(); } return; }
    const pa = e.target.closest("#place [data-act]");
    if (pa) return pa.dataset.act === "close" ? closePlace() : pa.dataset.act === "nav" ? placeNav() : editRoute(pa.dataset.act);
    const tel = e.target.closest(".pl-tel");
    if (tel) { haptic("tick"); return openExternal("tel:" + tel.dataset.tel); }
    const op = e.target.closest("#next .open");
    if (op) return select(op.dataset.pid, { from: "list" });
    const rb = e.target.closest(".rec button");
    if (rb) return record(rb.dataset.pid, rb.dataset.r);
    const nb = e.target.closest(".navone");
    if (nb) return navTo(nb.dataset.pid);
    const go = e.target.closest("#next .go");
    if (go) {
      if (go.dataset.act === "fit") return fitPlan(true);
      const s = confirmedStops()[state.cur];
      if (s) navTo(pid(s));
      return;
    }
    if (e.target.closest("a")) return;
    const li = e.target.closest(".stop");
    if (li) select(li.dataset.pid, { from: "list" });
  });
}

async function boot() {
  initUI();
  initSheet();
  const mapP = initMap().catch((e) => showError("地図: " + e.message));
  // 見本に切り替えるのは ?mock か、配信元に /api が無い時（担当D の無い開発用の配信）だけ。
  // PC に届かない時は見本にせず、最後に開いたプランの写しを出す（当日、電波が弱い所でも順路と「次へ」は使える）
  let offline = false;
  // 起動時の問い合わせ（つながるか・プランの一覧・設定）は互いに待たずに同時に出す（PC までの往復を1回分にする）
  const listP = state.mock ? null : fetch("/api/plans", { signal: AbortSignal.timeout(6000) }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status)))).catch((e) => ({ __err: e }));
  const configP = state.mock ? null : getJSON("/api/config");
  if (!state.mock) {
    try {
      const r = await fetch("/api/health", { signal: AbortSignal.timeout(4000) });
      if (r.status === 404) state.mock = true; else if (!r.ok) offline = true;
    } catch { offline = true; }
  }
  let plan = null;
  if (state.mock) plan = await (await import("./mock/mock-api.js")).loadMockPlan();
  else if (!offline) {
    try {
      const list = await listP; if (list?.__err) throw list.__err;
      const last = localStorage.getItem("meguri:last");
      const id = (list.find((p) => p.id === last) || list[0])?.id;
      if (id) plan = await (await fetch(`/api/plans/${id}`)).json();
    } catch { offline = true; }
  }
  if (!plan && offline) { try { plan = JSON.parse(localStorage.getItem("meguri:lastplan") || "null"); } catch {} }
  state.offline = offline;
  document.documentElement.classList.toggle("offline", offline);
  if (!offline && !state.mock) { const c = await configP; state.gkey = (c && typeof c.google_embed_key === "string" && c.google_embed_key) || null; }
  await mapP;
  if (plan) setPlan(plan, { fit: true }); else layoutSheet();
  if (offline) { $("#send").disabled = true; $("#send").setAttribute("aria-label", "PC につながっていない"); }
  $("#hist").disabled = offline || state.mock;
  syncRevise();
  if (!offline && !state.mock) {
    if (params.get("plan")) openFromOutside(params.get("plan")); // 外のアプリから渡されたプラン
    else resumeLive(liveGet()); // 作成中に閉じた・読み直した: 続きを受け取る
    if (native?.requestLocation) getHere(0); // 殻では起動時に位置を取り始める（初回だけ権限の確認が出る）
  }
  document.documentElement.dataset.ready = "1";
}
boot();
