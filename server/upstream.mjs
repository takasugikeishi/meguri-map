// A（店データ 8741）と B（経路 8742）への中継。相手が起動していない間は、見本の応答を返す。
// 切り替え: MEGURI_MOCK=auto（既定。つながらない時だけ見本）/ on（常に見本）/ off（見本を出さず 502）
import http from "node:http";

export const UP = {
  places: { host: "127.0.0.1", port: Number(process.env.MEGURI_PLACES_PORT || 8741), name: "A 店データ" },
  route: { host: "127.0.0.1", port: Number(process.env.MEGURI_ROUTE_PORT || 8742), name: "B 経路" },
};
export const MOCK = (process.env.MEGURI_MOCK || "auto").toLowerCase();

// 上流へ1回送る。つながらない時は null（中身の誤りは、そのまま返す）
export function upstream(svc, method, path, bodyBuf, headers = {}, timeoutMs = 15000) {
  const u = UP[svc];
  return new Promise((resolve) => {
    if (MOCK === "on") return resolve(null);
    const req = http.request({ host: u.host, port: u.port, method, path, headers: { ...headers, host: `${u.host}:${u.port}` }, timeout: timeoutMs }, (r) => {
      const chunks = [];
      r.on("data", (c) => chunks.push(c));
      r.on("end", () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks) }));
      r.on("error", () => resolve(null));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => resolve(null));
    if (bodyBuf?.length) req.write(bodyBuf);
    req.end();
  });
}

export async function upJSON(svc, method, path, obj) {
  const buf = obj === undefined ? null : Buffer.from(JSON.stringify(obj));
  const r = await upstream(svc, method, path, buf, buf ? { "content-type": "application/json", "content-length": buf.length } : {});
  if (!r) return { ok: false, down: true };
  let data = null; try { data = JSON.parse(r.body.toString("utf8")); } catch {}
  return { ok: r.status < 400, status: r.status, data };
}

// ---- 見本の応答（画面づくり・試験のため。見本であることを必ず印で示す） ----
const R = 6371000, rad = (d) => (d * Math.PI) / 180;
export function haversine(a, b) {
  const dl = rad(b.lat - a.lat), dg = rad(b.lng - a.lng);
  const h = Math.sin(dl / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dg / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function mockPlaces(q, lat, lng) {
  const c = { lat: Number(lat) || 35.6984, lng: Number(lng) || 139.7731 }; // 既定は秋葉原駅
  return [0, 1, 2].map((i) => ({
    id: `mock:${i + 1}`, name: `見本の店${i + 1}${q ? `（${q}）` : ""}`,
    lat: +(c.lat + 0.002 * (i - 1)).toFixed(6), lng: +(c.lng + 0.0025 * ((i % 2) * 2 - 1)).toFixed(6),
    category: "mock", source: "mock",
  }));
}

// 徒歩だけの見本の経路: 直線距離 × 1.3 を 時速 4.5km で歩く
export function mockRoute({ stops = [], depart_at } = {}) {
  let t = depart_at ? Date.parse(depart_at) : Date.now();
  if (!Number.isFinite(t)) t = Date.now();
  const legs = [];
  for (let i = 1; i < stops.length; i++) {
    const d = haversine(stops[i - 1], stops[i]) * 1.3;
    const s = Math.round(d / 1.25);
    legs.push({ from: i - 1, to: i, mode: "walk", depart: new Date(t).toISOString(), arrive: new Date(t + s * 1000).toISOString(),
      duration_s: s, summary: `徒歩 約${Math.max(1, Math.round(s / 60))}分（見本: 直線距離からの概算）`, distance_m: Math.round(d), mock: true });
    t += s * 1000;
  }
  return { legs, total_s: legs.reduce((a, l) => a + l.duration_s, 0), mock: true };
}

export function mockFor(svc, method, path, bodyBuf) {
  const u = new URL(path, "http://x");
  if (svc === "places") {
    if (method === "GET" && u.pathname === "/places/search") return mockPlaces(u.searchParams.get("q"), u.searchParams.get("lat"), u.searchParams.get("lng"));
    if (method === "GET" && u.pathname.startsWith("/places/")) {
      const id = decodeURIComponent(u.pathname.slice(8));
      const p = mockPlaces("", null, null).find((x) => x.id === id);
      return p ? { ...p, evidence: [] } : null;
    }
    if (method === "POST" && u.pathname === "/evidence") return { saved: false, mock: true };
    if (method === "GET" && u.pathname === "/maker/shops") return [];
    if (u.pathname === "/profile") return method === "GET" ? { mock: true, interests: [], notes: [], history: [] } : { saved: false, mock: true };
    if (method === "GET" && u.pathname === "/sources") return [];
    if (method === "GET" && /^\/sources\/[^/]+\/search$/.test(u.pathname)) return [];
  }
  if (svc === "route" && method === "POST" && u.pathname === "/route") {
    let b = {}; try { b = JSON.parse(bodyBuf?.toString("utf8") || "{}"); } catch {}
    return mockRoute(b);
  }
  return null;
}
