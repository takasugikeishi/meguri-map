// 外部の情報源（ホットペッパー・楽天トラベル・Yahoo!ローカルサーチ・NAVITIME）を呼ぶ部品。依存なし（Node 標準の fetch）。
// キーはリポジトリ直下の .env（loadEnv）か環境変数から読む。キーが無いサービスは外へ出ずに {configured:false} を返す。
// 店・宿の結果は共通の形 {id, name, lat, lng, address, category, hours, url, source, extra:{…}} に揃える。
// 各呼び出しは 8 秒で打ち切り、成功した応答は 5 分メモリに残す（同じ問い合わせを繰り返さない）。
// 仕様の出典（2026-11-29 に確認）:
//   ホットペッパー: https://webservice.recruit.co.jp/doc/hotpepper/reference.html（キー無しの実応答 {"results":{"error":[…]}} も確認）
//   楽天トラベル:   https://webservice.rakuten.co.jp/documentation/simple-hotel-search（2025-05-24 の写し。公式は 503）
//                  接続先 openapi.rakuten.co.jp/engine/api/… と applicationId＋accessKey は実応答で確認、Referer 必須は記事のみで確認
//   Yahoo!:        https://developer.yahoo.co.jp/webapi/map/openlocalplatform/v1/localsearch.html（JSON の形は実応答で確認）
//   NAVITIME:      https://api-sdk.navitime.co.jp/api/specs/api_guide/route_transit.html（RapidAPI のホストは実応答 403 で確認）
import { readFileSync, existsSync } from "node:fs";

// ---- .env（KEY=VALUE、# のコメント、空行）。既にある環境変数は上書きしない ----
export function loadEnv(file, env = process.env) {
  if (!existsSync(file)) return [];
  const set = [];
  for (const raw of readFileSync(file, "utf8").replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "");
    if (env[m[1]] === undefined || env[m[1]] === "") { env[m[1]] = v; set.push(m[1]); }
  }
  return set;
}

export const SERVICES = ["hotpepper", "rakuten", "yahoo", "navitime"];
export const SEARCH_SERVICES = ["hotpepper", "rakuten", "yahoo"];
export const ENDPOINTS = {
  hotpepper: "https://webservice.recruit.co.jp/hotpepper/gourmet/v1/",
  rakuten: "https://openapi.rakuten.co.jp/engine/api/Travel/SimpleHotelSearch/20170426",
  yahoo: "https://map.yahooapis.jp/search/local/V1/localSearch",
  navitime: "https://navitime-route-totalnavi.p.rapidapi.com/route_transit",
};
const NAVITIME_HOST = "navitime-route-totalnavi.p.rapidapi.com";
export const TRANSIT_ORDERS = ["time", "fare", "transit", "total_distance", "walk_distance", "commuter_pass_price"];
const TIMEOUT_MS = 8000;
const CACHE_MS = 5 * 60 * 1000;
const HEDGE = ["hotpepper", "yahoo", "rakuten"]; // 遅い時に2本目を出す検索
const HEDGE_MS = 600;

const num = (x) => { const n = Number(x); return x === "" || x === null || x === undefined || !Number.isFinite(n) ? null : n; };
const str = (x) => (x === undefined || x === null || x === "" ? null : String(x));

// ---- 応答 → 共通の形（試験から直接呼べるように外へ出す） ----
export function normHotpepper(j) {
  const r = j?.results;
  if (r?.error) { const e = [].concat(r.error)[0] || {}; throw new Error(`hotpepper ${e.code ?? ""} ${e.message ?? ""}`.trim()); }
  return [].concat(r?.shop || []).map((s) => ({
    id: `hotpepper:${s.id}`, name: s.name, lat: num(s.lat), lng: num(s.lng), address: str(s.address),
    category: str(s.genre?.name), hours: str(s.open), url: str(s.urls?.pc), source: "hotpepper",
    extra: {
      budget: s.budget ? { name: str(s.budget.name), average: str(s.budget.average) } : null,
      open: str(s.open), close: str(s.close),
      coupon_urls: s.coupon_urls ? { pc: str(s.coupon_urls.pc), sp: str(s.coupon_urls.sp) } : null,
      access: str(s.access || s.mobile_access), catch: str(s.catch), station: str(s.station_name),
      card: str(s.card), non_smoking: str(s.non_smoking), lunch: str(s.lunch), capacity: num(s.capacity), ktai_coupon: s.ktai_coupon ?? null,
    },
  }));
}

export function normRakuten(j) {
  if (j?.errors) throw new Error(`rakuten ${j.errors.errorCode ?? ""} ${j.errors.errorMessage ?? ""}`.trim());
  if (j?.error) { if (j.error === "not_found") return []; throw new Error(`rakuten ${j.error} ${j.error_description ?? ""}`.trim()); }
  return [].concat(j?.hotels || []).map((h) => {
    // formatVersion=1: hotels[].hotel[] の中に {hotelBasicInfo} がある。formatVersion=2: hotels[][] の配列
    const parts = Array.isArray(h) ? h : [].concat(h?.hotel || []);
    const b = parts.find((x) => x?.hotelBasicInfo)?.hotelBasicInfo || h?.hotelBasicInfo || {};
    return {
      id: `rakuten:${b.hotelNo}`, name: b.hotelName, lat: num(b.latitude), lng: num(b.longitude),
      address: [b.address1, b.address2].filter(Boolean).join("") || null,
      category: "宿", hours: null, url: str(b.hotelInformationUrl), source: "rakuten",
      extra: {
        hotelMinCharge: num(b.hotelMinCharge), reviewAverage: num(b.reviewAverage), reviewCount: num(b.reviewCount),
        telephoneNo: str(b.telephoneNo), access: str(b.access), nearestStation: str(b.nearestStation),
        planListUrl: str(b.planListUrl), reviewUrl: str(b.reviewUrl),
      },
    };
  }).filter((x) => x.name);
}

export function normYahoo(j) {
  if (j?.Error) throw new Error(`yahoo ${j.Error.Message ?? ""}`.trim());
  return [].concat(j?.Feature || []).map((f) => {
    const p = f.Property || {}, d = p.Detail || {};
    const [lng, lat] = String(f.Geometry?.Coordinates || "").split(",").map(num);
    const genres = [].concat(p.Genre || []).map((g) => g?.Name).filter(Boolean);
    return {
      id: `yahoo:${f.Gid || f.Id}`, name: f.Name, lat: lat ?? null, lng: lng ?? null, address: str(p.Address),
      category: genres[0] || [].concat(f.Category || [])[0] || null,
      hours: str(d.BusinessHour) || str(p.OpenForBusiness), url: str(d.PcUrl1) || str(d.YUrl), source: "yahoo",
      extra: {
        tel: str(p.Tel1), business_hour: str(d.BusinessHour) || str(p.OpenForBusiness),
        review_count: num(p.ReviewCount ?? d.ReviewCount), genres,
        stations: [].concat(p.Station || []).map((s) => ({ name: s.Name, railway: s.Railway, exit: s.Exit, distance_m: num(s.Distance), walk_min: num(s.Time) })),
        coupon: p.SmartPhoneCouponFlag === "true" || p.CouponFlag === "true", access: str(p.Access1), entrances: [].concat(d.GuideInformation || []).filter((g) => g && typeof g === "object").map((g) => { const [glng, glat] = String(g.Coordinates || "").split(",").map(num); return { name: str(g.GuidePointName), lat: glat ?? null, lng: glng ?? null, distance_m: num(g.GuidePointDistance) }; }),
        info_owner: str(d.CassetteOwner),
      },
    };
  }).filter((x) => x.name);
}

const fareOf = (f) => {
  if (f === null || f === undefined) return null;
  if (typeof f === "number") return f;
  if (typeof f === "object") return num(f.unit_0 ?? Object.values(f)[0]);
  return num(f);
};
export function normNavitime(j) {
  if (j?.message && !j.items) throw new Error(`navitime ${j.message}`);
  return [].concat(j?.items || []).map((it) => {
    const mv = it.summary?.move || {};
    const secs = [].concat(it.sections || []);
    const legs = [];
    secs.forEach((s, i) => {
      if (s?.type !== "move") return;
      const prev = secs[i - 1], next = secs[i + 1];
      const line = str(s.transport?.name) || str(s.line_name);
      legs.push({
        mode: s.move, line, from: str(prev?.name), to: str(next?.name),
        from_time: str(s.from_time), to_time: str(s.to_time),
        time_s: num(s.time) === null ? null : num(s.time) * 60, distance_m: num(s.distance),
        fare_yen: fareOf(s.transport?.fare), fare_ic_yen: num(s.transport?.fare?.unit_48), company: str(s.transport?.company?.name),
      });
    });
    // 運賃: unit_0 = 普通運賃（切符）、unit_48 = IC カード運賃（仕様 route_transit.html と 2026-11-29 の実応答）
    return {
      from_time: str(mv.from_time), to_time: str(mv.to_time),
      time_s: num(mv.time) === null ? null : num(mv.time) * 60, distance_m: num(mv.distance), walk_distance_m: num(mv.walk_distance),
      fare_yen: fareOf(mv.fare), fare_ic_yen: num(mv.fare?.unit_48), transit_count: num(mv.transit_count),
      lines: legs.filter((l) => l.mode !== "walk").map((l) => l.line).filter(Boolean),
      legs,
      // 線の形: transport_type のある線が乗車、無い線が徒歩、line_style=auxiliary は乗り場までのつなぎ（実応答で確認）
      shape: [].concat(it.shapes?.features || []).filter((f) => f?.geometry?.type === "LineString" && f.geometry.coordinates?.length > 1).map((f) => ({
        mode: f.properties?.transport_type ? "transit" : "walk", color: str(f.properties?.inline?.color), aux: f.properties?.inline?.line_style === "auxiliary",
        coords: f.geometry.coordinates.map(([x, y]) => [num(x), num(y)]) })),
    };
  });
}

// ---- 呼び出し ----
// 入口のサーバーは createExternal() の既定（process.env と本物の fetch）を使う。試験は fetchImpl と env を差し替える。
export function createExternal({ fetchImpl = (...a) => globalThis.fetch(...a), env = process.env, now = () => Date.now() } = {}) {
  const cache = new Map();
  const has = (k) => !!String(env[k] || "").trim();
  const configured = {
    hotpepper: () => has("HOTPEPPER_KEY"),
    rakuten: () => has("RAKUTEN_APP_ID") && has("RAKUTEN_ACCESS_KEY"),
    yahoo: () => has("YAHOO_CLIENT_ID"),
    navitime: () => has("RAPIDAPI_KEY"),
  };
  // キーの値は返さない。真偽だけ
  const status = () => ({ ...Object.fromEntries(SERVICES.map((s) => [s, { configured: configured[s]() }])), google_embed: { configured: has("GOOGLE_MAPS_EMBED_KEY") } });

  async function getJSON(svc, url, headers, cacheKey) {
    const hit = cache.get(cacheKey);
    if (hit && now() - hit.t < CACHE_MS) return { ...hit.v, cached: true };
    const t0 = now();
    const once = async () => { const r = await fetchImpl(url, { headers: { accept: "application/json", ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) }); return { r, text: await r.text().catch(() => "") }; };
    // 無料の検索（ホットペッパー・Yahoo・楽天）は、HEDGE_MS 待っても返らなければ同じ要求をもう1本出し、先に返った方を使う。
    // ホットペッパーは 15 回中 14 回が 0.03〜0.20 秒、1 回だけ 1.19 秒だった（2026-11-29）。従量課金の NAVITIME には出さない
    let settled = false, timer = null;
    const first = once().finally(() => { settled = true; clearTimeout(timer); });
    const hedge = HEDGE.includes(svc) ? new Promise((res, rej) => { timer = setTimeout(() => settled ? rej(new Error("不要")) : res(), HEDGE_MS); }).then(once) : null;
    if (hedge) hedge.catch(() => {});
    let r, text;
    try { ({ r, text } = await (hedge ? Promise.any([first, hedge]) : first)); }
    catch (e0) { const e = e0?.errors?.[0] || e0; return { error: e?.name === "TimeoutError" ? `${svc}: ${TIMEOUT_MS / 1000} 秒で応答なし` : `${svc}: ${e?.message || e}` }; }
    let body = null;
    try { body = JSON.parse(text); } catch { return { error: `${svc}: HTTP ${r.status} JSON でない応答`, status: r.status }; }
    return { body, status: r.status, ms: now() - t0, put: (v) => cache.set(cacheKey, { t: now(), v }) };
  }

  // 店・宿の検索。svc = hotpepper | rakuten | yahoo
  async function search(svc, { q = "", lat, lng, radius_m = 1000, limit = 30 } = {}) {
    if (!SEARCH_SERVICES.includes(svc)) return { error: `未対応のサービス: ${svc}` };
    if (!configured[svc]()) return { configured: false, source: svc, results: [] };
    lat = num(lat); lng = num(lng); radius_m = num(radius_m) ?? 1000; limit = Math.max(1, Math.min(100, num(limit) ?? 30));
    if (lat === null || lng === null) return { configured: true, source: svc, error: "lat と lng が要る", results: [] };
    let url, headers = {}, norm;
    if (svc === "hotpepper") {
      const range = radius_m <= 300 ? 1 : radius_m <= 500 ? 2 : radius_m <= 1000 ? 3 : radius_m <= 2000 ? 4 : 5;
      url = `${ENDPOINTS.hotpepper}?${new URLSearchParams({ key: env.HOTPEPPER_KEY, lat, lng, range, ...(q ? { keyword: q } : {}), count: limit, format: "json" })}`;
      norm = normHotpepper;
    } else if (svc === "rakuten") {
      const km = Math.min(3, Math.max(0.1, Math.round(radius_m / 100) / 10)); // 仕様: 0.1〜3.0 km、小数 1 桁
      url = `${ENDPOINTS.rakuten}?${new URLSearchParams({ applicationId: env.RAKUTEN_APP_ID, accessKey: env.RAKUTEN_ACCESS_KEY, format: "json", latitude: lat, longitude: lng, datumType: 1, searchRadius: km })}`;
      headers = { referer: env.RAKUTEN_REFERER || "http://127.0.0.1:8740/" };
      norm = normRakuten;
    } else {
      const km = Math.min(20, Math.max(0.01, radius_m / 1000)); // 仕様: 最大 20 km
      url = `${ENDPOINTS.yahoo}?${new URLSearchParams({ appid: env.YAHOO_CLIENT_ID, lat, lon: lng, dist: km, ...(q ? { query: q } : {}), output: "json", results: limit, detail: "full", sort: "dist" })}`;
      norm = normYahoo;
    }
    const key = `${svc}|${q}|${lat}|${lng}|${radius_m}|${limit}`;
    const g = await getJSON(svc, url, headers, key);
    if (g.cached) return g;
    if (g.error) return { configured: true, source: svc, error: g.error, results: [] };
    let results;
    try { results = norm(g.body); } catch (e) { return { configured: true, source: svc, error: String(e.message || e), http_status: g.status, results: [] }; }
    if (g.status >= 400 && !results.length && !(svc === "rakuten" && g.status === 404)) return { configured: true, source: svc, error: `${svc}: HTTP ${g.status}`, results: [] };
    if (svc === "rakuten" && q) results = results.filter((x) => String(x.name).includes(q)).concat(results.filter((x) => !String(x.name).includes(q))); // 宿の検索は語を取らないので、名前に語を含む宿を先に並べる
    results = results.slice(0, limit);
    const v = { configured: true, source: svc, endpoint: ENDPOINTS[svc], fetched_at: new Date(now()).toISOString(), count: results.length, results };
    g.put(v);
    return v;
  }

  // 電車を含む経路（NAVITIME route_transit）。order = time | fare | transit（乗換少なめ）| total_distance | walk_distance | commuter_pass_price
  async function transit({ from, to, depart_at, order } = {}) {
    if (!configured.navitime()) return { configured: false, source: "navitime", routes: [] };
    const fl = [num(from?.lat), num(from?.lng)], tl = [num(to?.lat), num(to?.lng)];
    if (fl.includes(null) || tl.includes(null)) return { configured: true, source: "navitime", error: "from と to の lat・lng が要る", routes: [] };
    if (order && !TRANSIT_ORDERS.includes(order)) return { configured: true, source: "navitime", error: `order は ${TRANSIT_ORDERS.join("|")} のどれか`, routes: [] };
    const start_time = toJstLocal(depart_at, now());
    const qs = new URLSearchParams({ start: fl.join(","), goal: tl.join(","), start_time, limit: 3, shape: "true", ...(order ? { order } : {}) }); // shape: 区間ごとの線の形（GeoJSON・路線の色つき。2026-11-29 実応答で確認） // limit: 返す経路の数（実応答で通ることを確認）
    const url = `${ENDPOINTS.navitime}?${qs}`;
    const g = await getJSON("navitime", url, { "X-RapidAPI-Key": env.RAPIDAPI_KEY, "X-RapidAPI-Host": NAVITIME_HOST }, `navitime|${qs}`);
    if (g.cached) return g;
    if (g.error) return { configured: true, source: "navitime", error: g.error, routes: [] };
    let routes;
    try { routes = normNavitime(g.body); } catch (e) { return { configured: true, source: "navitime", error: String(e.message || e), http_status: g.status, routes: [] }; }
    if (g.status >= 400) return { configured: true, source: "navitime", error: `navitime: HTTP ${g.status}`, routes: [] };
    const v = { configured: true, source: "navitime", endpoint: ENDPOINTS.navitime, start_time, order: order || null, fetched_at: new Date(now()).toISOString(), count: routes.length, routes };
    g.put(v);
    return v;
  }

  return { status, search, transit, configured: (s) => !!configured[s]?.(), _cache: cache };
}

// 出発時刻を NAVITIME の形（日本時間の YYYY-MM-DDThh:mm:ss）にする。時差の無い形はそのまま日本時間として扱う
export function toJstLocal(x, nowMs = Date.now()) {
  if (typeof x === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(x)) return x.length === 16 ? `${x}:00` : x;
  const t = x ? Date.parse(x) : NaN;
  const ms = Number.isNaN(t) ? nowMs : t;
  return new Date(ms + 9 * 3600e3).toISOString().slice(0, 19);
}

export const ext = createExternal();

// 名前解決を背景で引き直し続ける。Windows はしばらく前の結果を覚えておらず、間が空いた後の最初の呼び出しで
// 名前解決だけに 1.1 秒かかっていた（2026-11-29 実測: 1 回目 1075ms・直後 2ms・20 秒空けた後の取得 1170ms）。
import { lookup } from "node:dns/promises";
export function keepDnsWarm(hosts = Object.values(ENDPOINTS).map((u) => new URL(u).hostname), everyMs = 5000) {
  const tick = () => { for (const h of hosts) lookup(h).catch(() => {}); };
  tick();
  return setInterval(tick, everyMs).unref();
}
