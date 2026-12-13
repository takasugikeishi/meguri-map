// プラン生成: Claude Code に候補の店と根拠を集めさせ、サーバーが「確定」の決まりで振り分け、B に順路を計算させる。
// 「確定」の判定は Claude に任せず、ここで機械的に行う（docs/CONTRACTS.md の定義）。
import { spawn } from "node:child_process";
import { readFile, writeFile, mkdir, rename, appendFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { upJSON, mockRoute, haversine } from "./upstream.mjs";
import { ext } from "./external.mjs";

export const KINDS = ["official_listing", "official_site", "sns", "open_data", "field"];
const OLD_KIND = { maker_official: "official_listing", shop_official: "official_site" }; // 旧名の読み替え
const POSITIVE = ["present", "open", "held"];
const STAY_MIN = Number(process.env.MEGURI_STAY_MIN || 15); // 1店での滞在（分）
const MAX_MS = Number(process.env.MEGURI_PLAN_TIMEOUT_MS || 20 * 60 * 1000);
const WALK_ONLY_M = Number(process.env.MEGURI_WALK_ONLY_M || 1200); // B が落ちている時、直線でこれ未満の区間は徒歩とみなし NAVITIME を呼ばない

// transit・routeB は試験で差し替える（既定: NAVITIME の呼び出しと B への中継）
export function setup(ROOT, { transit = (q) => ext.transit(q), routeB = (body) => upJSON("route", "POST", "/route", body) } = {}) {
  const PLANS = join(ROOT, "data", "plans");
  const SYSTEM = join(ROOT, "prompt", "plan-system.md");
  const SCHEMA = join(ROOT, "prompt", "plan-schema.json");
  const ID = /^p[0-9a-f]{12}$/;

  function claudeBin() {
    const exe = process.platform === "win32" ? "claude.exe" : "claude";
    const c = [process.env.MEGURI_CLAUDE, join(homedir(), ".local", "bin", exe)].filter(Boolean);
    if (process.env.APPDATA) c.push(join(process.env.APPDATA, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", exe));
    return c.find((p) => existsSync(p)) || "claude";
  }
  // wrapUp=true: 道具なしで、今までの会話の根拠だけからまとめさせる（打ち切りの後）
  function claudeArgs(sessionId, wrapUp = false) {
    const schema = JSON.stringify(JSON.parse(readFileSync(SCHEMA, "utf8")));
    const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      ...(wrapUp ? ["--tools", ""] : ["--tools", "WebSearch,Bash",
        "--allowedTools", "WebSearch", "Bash(node server/tools/meguri.mjs:*)"]),
      "--permission-mode", "dontAsk", "--system-prompt-file", SYSTEM, "--setting-sources", "", "--strict-mcp-config",
      "--json-schema", schema, "--model", wrapUp ? (process.env.MEGURI_WRAP_MODEL || "claude-sonnet-5-5") : (process.env.MEGURI_MODEL || "claude-sonnet-5-5"), "--effort", process.env.MEGURI_EFFORT || "low"];
    if (sessionId) args.push("--resume", sessionId);
    return args;
  }

  // 日本時間の「2026-11-29(日) 05:20」。2026-11-29 実機の試験: 日曜 04:45 に「今開いている」を頼むと営業時間外の 3 軒が返った（出発時刻は UTC の ISO で渡していた）
  const jstLabel = (iso) => { const d = new Date((Date.parse(iso) || Date.now()) + 9 * 3600e3); return `${d.toISOString().slice(0, 10)}(${"日月火水木金土"[d.getUTCDay()]}) ${d.toISOString().slice(11, 16)}`; };
  // 営業時間の文字列が、単純な「HH:MM～HH:MM」（複数可）だけの時に、その時刻に開いているか。曜日の書き分けなど読めない時は null
  // 営業時間の文字から、出発時刻に開いているか（true/false）。読めない形は null
  // 2026-11-29: 「11:00～23:00（不定休）」が「休」の字だけで判定されず、05:27 の依頼で時間外の店が先頭に出た → 不定休・定休日の部分を外して読む
  function openAt(hours, iso) {
    if (!hours) return null;
    const d = new Date((Date.parse(iso) || Date.now()) + 9 * 3600e3), m = d.getUTCHours() * 60 + d.getUTCMinutes();
    let h = String(hours).normalize("NFKC");
    const off = h.match(/定休日?\s*[:：]?\s*(?:毎週)?([月火水木金土日])曜?/);
    if (off && off[1] === "日月火水木金土"[d.getUTCDay()]) return false;
    h = h.replace(/[（(][^）)]*休[^）)]*[）)]/g, "").replace(/定休日?\s*[:：]?\s*(?:毎週)?[月火水木金土日](?:曜日?)?/g, "").replace(/不定休|年中無休|無休/g, "").replace(/※.*$/, "");
    if (/[月火水木金土日祝]|休/.test(h)) return null;
    const rs = [...h.matchAll(/(\d{1,2}):(\d{2})\s*[～〜~\-－–]\s*(\d{1,2}):(\d{2})/g)];
    if (!rs.length) return null;
    return rs.some(([, a, b, c, e]) => { const o = +a * 60 + +b; let cl = +c * 60 + +e; if (cl <= o) cl += 1440; return (m >= o && m < cl) || (m + 1440 >= o && m + 1440 < cl); });
  }
  const today = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); // JST の日付
  const planPath = (id) => join(PLANS, `${id}.json`);
  async function loadPlan(id) { return ID.test(id) ? JSON.parse(await readFile(planPath(id), "utf8")) : null; }
  async function savePlan(p) {
    await mkdir(PLANS, { recursive: true });
    const tmp = planPath(p.id) + ".tmp";
    if (existsSync(planPath(p.id))) { // 作り直しで前の版を失わない（data/plans/history/<id>.r<版>.json）
      const old = await readFile(planPath(p.id), "utf8");
      await mkdir(join(PLANS, "history"), { recursive: true });
      await writeFile(join(PLANS, "history", `${p.id}.r${JSON.parse(old).revision || 1}.json`), old);
    }
    await writeFile(tmp, JSON.stringify(p, null, 1));
    await rename(tmp, planPath(p.id));
  }

  // ---- 根拠の URL が実在するか（作り話の URL を落とす。404/410 と名前解決の失敗だけ落とし、拒否・時間切れは「未検査」で残す） ----
  // 引用の照合のため、本文も返す（HTML の札を外し、NFKC で全角・半角をそろえ、空白を消した形）
  const norm = (s) => String(s || "").normalize("NFKC").replace(/&nbsp;|&#160;/g, " ").replace(/&amp;/g, "&").replace(/[\s　「」『』"'“”]/g, "").toLowerCase();
  const pageCache = new Map();
  async function checkUrl(url) {
    if (pageCache.has(url)) return pageCache.get(url);
    const r0 = await checkUrlOnce(url);
    pageCache.set(url, r0);
    setTimeout(() => pageCache.delete(url), 600000).unref();
    return r0;
  }
  // 調べ役（Claude）がページを読む道具（meguri.mjs page）。WebFetch は中で別のモデルが要約し 5〜22 秒かかった（2026-11-28 実測）ので、
  // サーバーが直接取り、本文をそのまま返す。語を渡すと、その語の前後だけ返す。取ったページは根拠の照合でも使い回す
  async function readPage(url, words = []) {
    if (!/^https?:\/\//.test(url)) return { error: "http(s) の URL を渡す" };
    const r = await checkUrl(url);
    if (r.url_check !== "ok") return { url, url_check: r.url_check, http: r.http, why: r.why || null };
    const body = r.readable || "";
    let parts;
    const ws = words.map((w) => String(w).trim()).filter(Boolean);
    if (ws.length) {
      const spans = [];
      for (const w of ws) { let k = -1; while ((k = body.indexOf(w, k + 1)) >= 0 && spans.length < 40) spans.push([Math.max(0, k - 300), Math.min(body.length, k + w.length + 300)]); }
      spans.sort((a, b) => a[0] - b[0]);
      const merged = []; for (const sp of spans) { const l = merged[merged.length - 1]; if (l && sp[0] <= l[1]) l[1] = Math.max(l[1], sp[1]); else merged.push([...sp]); }
      parts = merged.map(([a, b]) => body.slice(a, b)).join("\n…\n").slice(0, 8000);
    }
    return { url, final_url: r.final_url, title: r.title, chars: body.length, text: parts || body.slice(0, 8000), truncated: !parts && body.length > 8000, matched: parts === undefined ? undefined : parts.length > 0 };
  }
  async function checkUrlOnce(url) {
    try {
      const r = await fetch(url, { method: "GET", redirect: "follow", signal: AbortSignal.timeout(15000),
        headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36", "accept-language": "ja" } });
      if (r.status === 404 || r.status === 410) { try { await r.body?.cancel(); } catch {} return { url_check: "dead", http: r.status }; }
      if (!r.ok) { try { await r.body?.cancel(); } catch {} return { url_check: "blocked", http: r.status }; }
      const html = (await r.text()).slice(0, 4e6);
      const plain = html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ");
      const text = norm(plain);
      const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "").replace(/\s+/g, " ").trim();
      const readable = plain.replace(/&nbsp;|&#160;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/[ \t\u3000]+/g, " ").replace(/\s*\n\s*/g, "\n").replace(/\n{2,}/g, "\n").trim();
      return { url_check: "ok", http: r.status, text, title, readable, final_url: r.url };
    } catch (e) {
      const code = e?.cause?.code || "";
      if (code === "ENOTFOUND") return { url_check: "dead", http: 0, why: code };
      return { url_check: "unchecked", http: 0, why: code || String(e?.name || e) };
    }
  }

  async function geocode(q) {
    if (!q) return null;
    try {
      const r = await fetch(`https://msearch.gsi.go.jp/address-search/AddressSearch?q=${encodeURIComponent(q)}`, { signal: AbortSignal.timeout(10000) });
      const j = await r.json();
      const c = j?.[0]?.geometry?.coordinates;
      return c ? { lat: c[1], lng: c[0], title: j[0].properties?.title || q } : null;
    } catch { return null; }
  }

  // ---- 候補 → 確定/未確定 ----
  async function judge(cand, fieldUrls, near = null) {
    const t = today();
    const reasons = [];
    const ev = [];
    for (const e0 of cand.evidence || []) {
      const e = { ...e0, kind: OLD_KIND[e0.kind] || e0.kind };
      const bad = [];
      if (!KINDS.includes(e.kind)) bad.push("根拠の種類が対象外");
      if (!/^https?:\/\/[^\s]+$/.test(e.url || "")) bad.push("出典 URL が無い");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(e.checked_at || "") || e.checked_at > t) bad.push("確認日が無い・未来");
      if (e.kind === "field" && !fieldUrls.has(e.url)) bad.push("現地の記録が台帳に無い");
      const { text, readable, ...chk } = bad.length ? { url_check: "skipped" } : await checkUrl(e.url);
      if (chk.url_check === "dead") bad.push(`出典が開けない（HTTP ${chk.http || chk.why}）`);
      // 引用の照合: 品物と店を結び付ける文が、その出典ページに実際にあるか（現地の記録は台帳で確かめ済み）
      let quote_check = "skipped";
      if (!bad.length && e.kind !== "field") {
        const q = norm(e.quote);
        if (q.length < 6) { quote_check = "missing"; bad.push("引用が無い・短すぎる"); }
        else if (chk.url_check !== "ok") { quote_check = "unverifiable"; bad.push(`出典をサーバーで読めず、引用を確かめられない（${chk.http || chk.why}）`); }
        else if (text.includes(q)) quote_check = "found";
        else { quote_check = "not_found"; bad.push("引用が出典ページに無い"); }
      }
      ev.push({ kind: e.kind, ...(e.condition ? { condition: e.condition } : {}), ...(e.source_id ? { source_id: e.source_id } : {}), url: e.url, checked_at: e.checked_at, result: e.result, ...(e.posted_at ? { posted_at: e.posted_at } : {}),
        ...(e.quote ? { quote: e.quote } : {}), ...(e.source_name ? { source_name: e.source_name } : {}), ...chk, quote_check, ...(bad.length ? { rejected: bad } : {}) });
    }
    const valid = ev.filter((e) => !e.rejected);
    const present = valid.filter((e) => POSITIVE.includes(e.result));
    const latest = [...valid].sort((a, b) => String(b.posted_at || b.checked_at).localeCompare(String(a.posted_at || a.checked_at)))[0];
    if (!valid.length) reasons.push(ev.length ? "有効な根拠が無い" : "根拠が無い");
    else if (!present.length) reasons.push("根拠は「無い・売り切れ」だけ");
    else if (latest && !POSITIVE.includes(latest.result)) reasons.push(`最新の根拠が「${latest.result === "soldout" ? "売り切れ" : "無い"}」`);

    // 座標は Claude の書いた値を使わない: A の台帳（place_id で引き直す）→ 出典の住所を国土地理院で引く、の順
    let lat = null, lng = null, coord_source = "none";
    if (cand.place_id) {
      const a = await upJSON("places", "GET", `/places/${encodeURIComponent(cand.place_id)}`);
      if (a.ok && Number.isFinite(a.data?.lat) && Number.isFinite(a.data?.lng)) { lat = a.data.lat; lng = a.data.lng; coord_source = "places"; }
    }
    // place_id が無い候補は、店名で台帳を引く（出発地から 20km 以内、名前が一致か一方が他方を含む）。住所の文字から引くより先に使う。
    // 2026-11-29 修正後の再試: 住所が「JR西千葉駅 ペリエ西千葉本館」の店が区の中心（2.9km 先）に置かれた（Q15）／住所の無い候補が地図に出なかった（Q9）
    if (coord_source === "none" && cand.name && near) {
      const r = await upJSON("places", "GET", `/places/search?${new URLSearchParams({ q: cand.name, lat: near.lat, lng: near.lng, radius_m: 20000, sort: "match", limit: 5 })}`).catch(() => null);
      const n = norm(cand.name);
      const hit = (r?.ok && Array.isArray(r.data) ? r.data : []).find((x) => { const m = norm(x.name); return m && (m === n || (m.length >= 4 && n.includes(m)) || (n.length >= 4 && m.includes(n))); });
      if (hit && Number.isFinite(hit.lat) && Number.isFinite(hit.lng)) { lat = hit.lat; lng = hit.lng; coord_source = "places_name"; }
    }
    // それでも無ければ、住所の中の建物の名前（「ペリエ西千葉本館」など、空白で区切った 4 文字以上の語）で台帳を引く
    if (coord_source === "none" && cand.address && near) {
      const words = String(cand.address).normalize("NFKC").split(/[\s,、]+/).filter((w) => w.length >= 4 && !/[都道府県市区町村]$|丁目|番地|^\d/.test(w)).reverse();
      for (const w of words.slice(0, 3).flatMap((x) => [...new Set([x, x.replace(/(本館|新館|別館|東館|西館|南館|北館|ビル)$/, "")])])) {
        const r = await upJSON("places", "GET", `/places/search?${new URLSearchParams({ q: w, lat: near.lat, lng: near.lng, radius_m: 20000, sort: "match", limit: 5 })}`).catch(() => null);
        const n = norm(w);
        const hit = (r?.ok && Array.isArray(r.data) ? r.data : []).find((x) => { const m = norm(x.name); return m.length >= 4 && (m === n || n.includes(m)); });
        if (hit && Number.isFinite(hit.lat) && Number.isFinite(hit.lng)) { lat = hit.lat; lng = hit.lng; coord_source = "places_building"; break; }
      }
    }
    // 台帳の位置と、出典の住所の位置が 800m 以上離れていたら、別の店を指している（未確定にする）。
    // 2026-11-29 比較 3 回目 Q10: 住所「稲毛区黒砂台」の店を、出発地から 327m の位置に置いて「歩いて約1分」と書いた
    if (coord_source === "places" && cand.address) {
      const g = await geocode(cand.address).catch(() => null);
      const d = g ? haversine({ lat, lng }, g) : 0;
      if (d >= 800) reasons.push(`台帳の位置と出典の住所が ${Math.round(d)}m 離れている（別の店の可能性）`);
    }
    if (coord_source === "none") {
      const g = await geocode(cand.address);
      if (g) { lat = g.lat; lng = g.lng; coord_source = "geocode"; }
    }
    if (!(Number.isFinite(lat) && Number.isFinite(lng))) reasons.push("座標が無い（住所が出典に無い）");
    return {
      place_id: cand.place_id || null, name: cand.name, address: cand.address || null,
      lat: Number.isFinite(lat) ? lat : null, lng: Number.isFinite(lng) ? lng : null, coord_source,
      status: reasons.length ? "unconfirmed" : "confirmed", ...(reasons.length ? { reasons } : {}),
      evidence: ev, hours: cand.hours || null, hours_url: cand.hours_url || null, note: cand.note || null, arrive: null, depart: null,
      ...(Array.isArray(cand.route_via) && cand.route_via.length ? { route_via: cand.route_via.map(String).slice(0, 8) } : {}),
    };
  }

  // 近い順につなぐ（出発地から最も近い店 → そこから最も近い店 …）
  function order(origin, stops) {
    const rest = [...stops], out = [];
    let cur = origin;
    while (rest.length) {
      let bi = 0, bd = Infinity;
      rest.forEach((s, i) => { const d = haversine(cur, s); if (d < bd) { bd = d; bi = i; } });
      cur = rest.splice(bi, 1)[0]; out.push(cur);
    }
    return out;
  }

  // NAVITIME の乗換案内のうち、説明文で勧めた経路（候補の route_via: 駅・路線名）に最も多く合う 1 本。
  // route_via が無い・どれにも合わない時は routes[0]。2026-11-29 再試 2: 説明文は Q4 で飯田橋経由（乗換 1 回）を勧めたのに、
  // 地図は 1 本目（稲毛経由・乗換 3 回）を描いた
  function pickRoute(routes, via) {
    if (!Array.isArray(routes) || !routes.length) return null;
    const words = (via || []).map((w) => nameKey(String(w)).replace(/駅$/, "")).filter((w) => w.length >= 2);
    if (!words.length) return routes[0];
    let best = routes[0], bestScore = 0;
    for (const rt of routes) {
      const names = (rt.legs || []).flatMap((l) => [l.from, l.to, l.line]).filter(Boolean).map((x) => nameKey(String(x)));
      const score = words.filter((w) => names.some((n) => n.includes(w))).length;
      if (score > bestScore) { best = rt; bestScore = score; }
    }
    return best;
  }
  // NAVITIME の乗換案内。電車を含まない・未設定・失敗の時は null（B の結果のままにする）
  async function navTransit(a, b, t, via = null) {
    let r;
    try { r = await transit({ from: { lat: a.lat, lng: a.lng }, to: { lat: b.lat, lng: b.lng }, depart_at: new Date(t).toISOString() }); } catch { return null; }
    const rt = pickRoute(r?.routes, via);
    if (!rt || !(rt.time_s > 0)) return null;
    const rides = (rt.legs || []).filter((l) => l.mode !== "walk");
    if (!rides.length) return null;
    return {
      duration_s: rt.time_s,
      transit: { source: "navitime", lines: rides.map((l) => ({ name: l.line, ride_s: l.time_s, from: l.from, to: l.to, company: l.company })),
        transit_count: rt.transit_count, fare_yen: rt.fare_yen, fare_ic_yen: rt.fare_ic_yen, time_s: rt.time_s, fetched_at: r.fetched_at || null },
      parts: rt.legs.map((l) => ({ mode: l.mode === "walk" ? "walk" : "transit", line: l.line, from: l.from, to: l.to, depart: l.from_time, arrive: l.to_time,
        duration_s: l.time_s, distance_m: l.distance_m, ...(l.mode === "walk" ? {} : { fare_yen: l.fare_yen }) })),
      shape: rt.shape || [],
    };
  }

  // 区間ごとに B へ（出発時刻を正しく渡すため）。B が無ければ見本（徒歩の概算）。
  // 電車を使う区間（B が transit を返した区間、B が落ちていて直線 WALK_ONLY_M 以上の区間）は NAVITIME の乗換案内で置き換える
  async function route(origin, stops, departAt) {
    const legs = [];
    let t = Date.parse(departAt) || Date.now(), source = "B";
    const pts = [origin, ...stops];
    for (let i = 1; i < pts.length; i++) {
      const body = { stops: [{ lat: pts[i - 1].lat, lng: pts[i - 1].lng }, { lat: pts[i].lat, lng: pts[i].lng }], depart_at: new Date(t).toISOString(), modes: ["walk", "transit"] };
      const r = await routeB(body);
      let res = r?.ok && r.data?.legs ? r.data : null, down = false;
      // B が「経路が見つからない」（所要 0 秒）を返した区間も、落ちた時と同じに扱う（NAVITIME か徒歩の概算へ）。
      // 2026-11-29 比較 3 回目 Q15: パン屋 → 稲毛海浜公園の区間が空のまま出た
      const noRoute = res && haversine(pts[i - 1], pts[i]) > 50 && res.legs.every((l) => !(l.duration_s > 0) || /見つから/.test(l.summary || ""));
      if (!res || noRoute) { res = mockRoute(body); source = "mock"; down = true; }
      // B の total_s は分の丸めで区間の和より小さく（負にも）なることがある（2026-11-29 実測: 16 秒・-59 秒）。乗り換えの待ちを含む時だけ total_s を使う
      const sum = res.legs.reduce((a, l) => a + Math.max(0, l.duration_s || 0), 0), tot = Number(res.total_s);
      let dur = Math.max(0, Number.isFinite(tot) && tot >= sum ? tot : sum);
      let mode = res.legs.some((l) => l.mode === "transit") ? "transit" : "walk";
      // 線の形: B（MOTIS）の各乗り物・徒歩の形を並べる。見本（B が落ちた時）は形なし＝画面が直線で示す
      const bShape = res.mock ? [] : res.legs.flatMap((l) => (l.steps || []).filter((st) => st.geometry?.length > 1).map((st) => ({ mode: st.mode, line: st.line || null, coords: st.geometry })));
      let leg = { parts: res.legs, shape: bShape, ...(res.mock ? { mock: true } : {}) };
      const useNT = down ? haversine(pts[i - 1], pts[i]) >= WALK_ONLY_M : mode === "transit";
      const via = pts[i].route_via || null;
      // 勧めた経路（route_via）がある区間は、B が徒歩を返しても NAVITIME で引き、その経路を線にする
      const nt = (useNT || (via && haversine(pts[i - 1], pts[i]) >= WALK_ONLY_M)) ? await navTransit(pts[i - 1], pts[i], t, via) : null;
      if (nt) { dur = nt.duration_s; mode = "transit"; leg = { parts: nt.parts, transit: nt.transit, shape: nt.shape.length ? nt.shape : bShape }; }
      const arrive = t + dur * 1000;
      legs.push({ from: i - 2, to: i - 1, mode, depart: new Date(t).toISOString(), arrive: new Date(arrive).toISOString(), duration_s: dur, ...leg });
      stops[i - 1].arrive = new Date(arrive).toISOString();
      t = arrive + STAY_MIN * 60000;
      stops[i - 1].depart = new Date(t).toISOString();
    }
    return { legs, source };
  }

  // ---- Claude を走らせる ----
  // 調べる段は打ち切らない（2026-11-29 ユーザー指示「打ち切りは今後やめてほしい。途中でやめさせたらそのレンダリング自体が未達であり、評価ができなくなる」。
  // 共有台帳の「Claude バックエンドは打ち切らない」）。MEGURI_MAX_TOOLS・MEGURI_RESEARCH_MS は試験で明示した時だけ効く。既定は上限なし。
  // 以前の既定（道具 10 回・35 秒で止め、道具なしでまとめさせる）は、候補のある答え 57 件のうち 18 件が全候補とも根拠なしになった原因。
  const MAX_TOOLS = Number(process.env.MEGURI_MAX_TOOLS || Infinity);
  const RESEARCH_MS = Number(process.env.MEGURI_RESEARCH_MS || Infinity);
  const INJECT_WAIT_MS = Number(process.env.MEGURI_INJECT_WAIT_MS ?? 0);
  const WRAP_NOW = "時間の上限です。これ以上は道具を使わず、ここまでに開いて確かめたページの根拠だけで、今すぐ指定の JSON の形で答えてください。確かめられていない場所は evidence を空にしてください。";
  const WRAP_MSG = "調べる時間が上限に達しました。前置きや説明の文章は書かず（説明は notes に短く）、すぐに指定の JSON だけを返してください。これ以上は調べず、ここまでに実際に開いて確認したページの根拠だけで、指定の JSON の形で答えてください。確認できていない場所は evidence を空にしてください。";
  // 打ち切りの後のまとめ: 前は同じ会話を --resume して道具なしでまとめさせていたが、会話の読み直しで最初の字まで 62 秒かかった
  // （2026-11-29 ラーメン1件の実測、答えまで 145 秒）。いまは先に起動して待たせたまとめ役（会話の引き継ぎなし）に、
  // 依頼の文と、調べる段で道具が返した結果だけを渡す（Explain-Desk の先起動と同じ考え方）。
  function wrapText(text, log) {
    const done = log.filter((x) => x.result != null);
    const body = done.map((x, i) => `### 道具 ${i + 1}: ${x.name} ${x.what}\n${String(x.result).slice(0, 3500)}`).join("\n\n");
    return `${text}\n\n# ここまでに調べた結果（道具が返した内容。page 命令の結果が「実際に開いたページ」）\n${body || "（結果なし）"}\n\n${WRAP_MSG}`.slice(0, 60000);
  }
  async function runClaude(sessionId, text, send) {
    const r = await runOnce(sessionId, text, send, false);
    if (!r.capped || r.structured) return r;
    send("progress", { stage: "wrapup", text: `調査の上限（${r.capped}）に達したので、ここまでの根拠でまとめています` });
    const w = await runOnce(null, wrapText(text, r.log || []), send, true);
    return { ...w, sessionId: r.sessionId || w.sessionId, capped: r.capped, turns: (r.turns || 0) + (w.turns || 0) };
  }
  function spawnClaude(sessionId, wrapUp) {
    return spawn(claudeBin(), claudeArgs(sessionId, wrapUp), { cwd: ROOT, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", MEGURI_PORT: String(process.env.MEGURI_PORT || 8740) } });
  }
  // 先に起動しておく claude（新しい依頼用）。起動の数秒を依頼の待ち時間から外す（Explain-Desk と同じ作り）。
  // 指示文・形の指定が変わったら作り直す。15 分使われなければ止めて起動し直す
  // 調べ役（道具あり）とまとめ役（道具なし・打ち切り後）を1つずつ待たせる。slot: false=調べ役、true=まとめ役
  const warms = { false: null, true: null };
  function warmUp(wrapUp = false) {
    const cur = warms[wrapUp];
    if (cur && cur.p.exitCode === null && cur.key === warmKey(wrapUp)) return;
    dropWarm(wrapUp);
    const p = spawnClaude(null, wrapUp), w = { p, key: warmKey(wrapUp) };
    p.stdin.on("error", () => {}); p.on("error", () => {});
    p.on("close", () => { if (warms[wrapUp] === w) warms[wrapUp] = null; });
    w.timer = setTimeout(() => { if (warms[wrapUp] === w) { dropWarm(wrapUp); warmUp(wrapUp); } }, 15 * 60 * 1000);
    warms[wrapUp] = w;
  }
  function dropWarm(wrapUp) {
    for (const k of wrapUp === undefined ? [false, true] : [wrapUp]) {
      const w = warms[k]; if (!w) continue;
      clearTimeout(w.timer); try { w.p.kill(); } catch {} warms[k] = null;
    }
  }
  function warmKey(wrapUp = false) { try { return readFileSync(SYSTEM, "utf8") + readFileSync(SCHEMA, "utf8") + JSON.stringify(claudeArgs(null, wrapUp)); } catch { return ""; } }
  function takeWarm(wrapUp = false) {
    const w = warms[wrapUp]; warms[wrapUp] = null;
    if (!w) return null;
    clearTimeout(w.timer);
    if (w.p.exitCode !== null || w.key !== warmKey(wrapUp)) { try { w.p.kill(); } catch {} return null; }
    return w.p;
  }
  // 画面の途中表示に出す道具の説明。内部のコマンド文字列（node server/tools/meguri.mjs …）は出さない（2026-11-29 実機の試験で指摘）
  const SVC_JA = { hotpepper: "ホットペッパー", yahoo: "Yahoo!ローカル", rakuten: "楽天トラベル", navitime: "NAVITIME" };
  function toolLabel(name, what) {
    if (name === "WebSearch") return `「${what}」をウェブで検索`;
    const m = /meguri\.mjs\s+(\S+)\s*(.*)$/.exec(what);
    if (!m) return name === "Bash" ? "手元の道具で調べています" : what;
    const args = [...m[2].matchAll(/"([^"]*)"|(\S+)/g)].map((x) => x[1] ?? x[2]);
    switch (m[1]) {
      case "places": return `台帳で「${args[0] || ""}」を探す`;
      case "place": return "台帳の詳細を見る";
      case "page": return args[0] || "ページを読む"; // URL は画面が「ホスト＋パス」のリンクにする
      case "ext": return `${SVC_JA[args[0]] || args[0]}で「${args[1] || ""}」を探す`;
      case "transit": return "NAVITIME で乗換を調べる";
      case "geocode": return `「${args.join(" ")}」の場所を調べる`;
      case "profile": return "好みの台帳を見る";
      default: return "情報源を調べる";
    }
  }
  function runOnce(sessionId, text, send, wrapUp) {
    return new Promise((resolve) => {
      let tools = 0;
      const t0 = Date.now();
      const p = (!sessionId && takeWarm(wrapUp)) || spawnClaude(sessionId, wrapUp);
      if (!sessionId) setTimeout(() => warmUp(wrapUp), 2000); // 次の依頼のために、もう1つ先に起動しておく
      const log = [], byId = new Map(); // 道具の呼び出しと結果（打ち切り後のまとめ役に渡す）
      let buf = "", err = "", out = { sessionId, text: "", structured: null, error: null, cost: null, turns: null, log };
      const timer = setTimeout(() => { out.error = "時間切れ"; try { p.kill(); } catch {} }, MAX_MS);
      p.stdout.on("data", (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          let j; try { j = JSON.parse(line); } catch { continue; }
          if (j.type === "system" && j.subtype === "init" && j.session_id) out.sessionId = j.session_id;
          if (j.type === "stream_event" && j.event?.delta?.type === "text_delta") { out.text += j.event.delta.text; send("delta", { t: j.event.delta.text }); }
          if (j.type === "assistant") for (const b of j.message?.content || []) {
            // 答えの JSON が出たら、その後の説明の文章（2026-11-29 実測で 5 秒）を待たずに終える
            if (b.type === "tool_use" && b.name === "StructuredOutput" && b.input && typeof b.input === "object") { out.structured = b.input; out.early = true; try { p.stdin.end(); p.kill(); } catch {} }
            if (b.type === "tool_use" && b.name !== "StructuredOutput") {
              tools++;
              const what = String(b.input?.query || b.input?.url || b.input?.command || "").slice(0, 300);
              const e = { name: b.name, what, result: null }; log.push(e); if (b.id) byId.set(b.id, e);
              send("tool", { name: b.name, what: toolLabel(b.name, what), n: tools });
            }
          }
          if (j.type === "user") for (const b of [].concat(j.message?.content || [])) {
            if (b?.type !== "tool_result" || !byId.has(b.tool_use_id)) continue;
            const c = b.content;
            byId.get(b.tool_use_id).result = typeof c === "string" ? c : [].concat(c || []).map((x) => x?.text || "").join("\n");
          }
          // 上限を超えたら、同じ処理に「今すぐ答えて」を送る（止めて起動し直すと 30〜60 秒かかった。2026-11-28 実測）。
          // 25 秒たっても答えが来なければ止め、続きでまとめさせる
          if (!wrapUp && !out.capped && out.sessionId && j.type === "user" && (tools >= MAX_TOOLS || Date.now() - t0 > RESEARCH_MS)) {
            out.capped = tools >= MAX_TOOLS ? `道具 ${tools} 回` : `${Math.round((Date.now() - t0) / 1000)} 秒`;
            send("progress", { stage: "wrapup", text: "ここまでの根拠でまとめています" });
            // 既定は注入せずすぐ止めてまとめ役へ（注入して 10 秒待つ間に検索をもう 1 回始め、答えなかった。2026-11-29 実測 39→49 秒）
            if (INJECT_WAIT_MS === 0) { try { p.kill(); } catch {} continue; }
            try { p.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: WRAP_NOW }] } }) + "\n"); } catch {}
            out.injected = true;
            // 待っても答えない時は先起動のまとめ役に回す（25 秒待って答えが来なかった。2026-11-29 実測）
            setTimeout(() => { if (!out.structured) try { p.kill(); } catch {} }, INJECT_WAIT_MS).unref();
          }
          if (j.type === "result") {
            if (j.session_id) out.sessionId = j.session_id;
            out.structured = j.structured_output ?? null;
            if (!out.text && typeof j.result === "string") out.text = j.result;
            if (j.is_error) out.error = String(j.result || j.subtype || "エラー");
            out.cost = (out.cost || 0) + (j.total_cost_usd ?? 0); out.turns = (out.turns || 0) + (j.num_turns ?? 0);
            out.results = (out.results || 0) + 1;
            // 送った「今すぐ答えて」がまだ処理されていない時は、次の答えを待つ
            if (out.structured || !out.injected || out.results >= 2) { try { p.stdin.end(); } catch {} }
          }
        }
      });
      p.stderr.on("data", (d) => { err += d; });
      p.stdin.on("error", () => {});
      p.on("error", (e) => { err += `\nclaude を起動できません: ${e.message || e}`; });
      p.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } }) + "\n");
      p.on("close", (code) => {
        clearTimeout(timer);
        if (!out.structured) { // 形の指定が効かなかった時は、本文の最後の JSON を拾う
          const m = out.text.match(/```json\s*([\s\S]*?)```(?![\s\S]*```json)/) || out.text.match(/(\{[\s\S]*\})\s*$/);
          if (m) { try { out.structured = JSON.parse(m[1]); } catch {} }
        }
        if (!out.structured && !out.error && !out.capped) out.error = (err.trim().split("\n").pop() || `終了コード ${code}`).slice(0, 400);
        resolve(out);
      });
    });
  }

  // 座標 → 「県市区町名」。国土地理院の逆ジオコーダー（町名）と住所検索（市区まで）を使う。取れなければ空
  const originNames = new Map();
  async function originName(o) {
    const key = `${o.lat.toFixed(4)},${o.lng.toFixed(4)}`;
    if (originNames.has(key)) return originNames.get(key);
    let name = "";
    try {
      const r = await fetch(`https://mreversegeocoder.gsi.go.jp/reverse-geocoder/LonLatToAddress?lat=${o.lat}&lon=${o.lng}`, { signal: AbortSignal.timeout(4000) });
      const town = (await r.json())?.results?.lv01Nm;
      if (town) {
        const q = await fetch(`https://msearch.gsi.go.jp/address-search/AddressSearch?q=${encodeURIComponent(town)}`, { signal: AbortSignal.timeout(4000) });
        const hits = (await q.json()) || [];
        const near = hits.map((h) => ({ t: h.properties?.title, d: Math.hypot(h.geometry.coordinates[0] - o.lng, h.geometry.coordinates[1] - o.lat) })).filter((h) => h.t?.endsWith(town)).sort((a, b) => a.d - b.d)[0];
        name = near && near.d < 0.03 ? near.t : town;
      }
    } catch {}
    if (name) originNames.set(key, name);
    return name;
  }
  // ---- 先に集める段（2026-11-29 ユーザー「データベースを豊富にした意味は、Claude Code が割り当てられた時間を推論に最大限使えるようにするため」）----
  // 実測: 速さ優先の 30 回で Claude の段 1,080 秒のうち、WebSearch 268 秒・places 140 秒・page 115 秒・ext 99 秒が候補と営業時間の収集だった。
  // 依頼の業種が読める時は、Claude を待たせる前に、台帳・ホットペッパー・Yahoo・過去に確かめた営業時間を同時に引き、依頼文に一覧で渡す。
  const GENRES = ["ラーメン", "つけ麺", "うどん", "そば", "寿司", "焼肉", "焼き鳥", "居酒屋", "イタリアン", "フレンチ", "中華", "カレー", "ハンバーガー", "ピザ", "定食", "牛丼",
    "カフェ", "喫茶", "パン屋", "ケーキ", "コンビニ", "スーパー", "ドラッグストア", "薬局", "本屋", "書店", "ATM", "銀行", "郵便局", "ホテル", "銭湯", "公園", "ジム", "美容室", "カラオケ", "ゲームセンター"];
  const NOT_FOOD = new Set(["コンビニ", "スーパー", "ドラッグストア", "薬局", "本屋", "書店", "ATM", "銀行", "郵便局", "ホテル", "銭湯", "公園", "ジム", "美容室", "カラオケ", "ゲームセンター"]);
  const HOURS = join(ROOT, "data", "hours.jsonl");
  const nameKey = (s) => String(s || "").normalize("NFKC").replace(/[\s　・･()（）「」【】]/g, "").toLowerCase();
  const near = (a, b, m) => Number.isFinite(a?.lat) && Number.isFinite(b?.lat) && haversine(a, b) <= m;
  const withIn = (p, ms) => Promise.race([Promise.resolve(p).catch(() => null), new Promise((r) => setTimeout(() => r(null), ms))]);
  function readHours() {
    try { return readFileSync(HOURS, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; }
  }
  // 確かめた営業時間を貯める（hours と出典 URL があり、確定か、その URL の根拠が検査で落ちなかった時）
  // 2026-11-29 質問1: 時間外と確かめた希林（根拠は通過、status は未確定）が貯まらなかった → 確定だけの条件を広げた
  async function saveHours(stops) {
    const okUrl = (x) => x.status === "confirmed" || (x.evidence || []).some((e) => !e.rejected && e.url === x.hours_url);
    const rows = stops.filter((x) => x.hours && /^https?:\/\//.test(x.hours_url || "") && Number.isFinite(x.lat) && okUrl(x))
      .map((x) => JSON.stringify({ name: x.name, lat: x.lat, lng: x.lng, place_id: x.place_id || null, hours: x.hours, hours_url: x.hours_url, checked_at: new Date().toISOString() }));
    if (!rows.length) return 0;
    await mkdir(join(ROOT, "data"), { recursive: true });
    await appendFile(HOURS, rows.join("\n") + "\n", "utf8");
    return rows.length;
  }
  async function prefetch(request, origin) {
    const t = String(request).normalize("NFKC");
    const genre = GENRES.find((g) => t.includes(g));
    if (!genre) return null;
    const t0 = Date.now();
    const area = (t.match(/([^\s、。,，にでをはがとへもの]{2,15}?)(?:の近く|の周辺|付近|周辺|近辺|界隈)/) || [])[1] || "";
    let center = origin, centerName = "";
    if (area) {
      const a = await withIn(upJSON("places", "GET", `/places/search?${new URLSearchParams({ q: area, lat: origin.lat, lng: origin.lng, radius_m: 80000, limit: 1, sort: "exact" })}`), 2000);
      const h = a?.ok && Array.isArray(a.data) ? a.data[0] : null;
      if (h && nameKey(area).includes(nameKey(h.name).replace(/駅$/, ""))) { center = { lat: h.lat, lng: h.lng }; centerName = h.name; }
    }
    const R_M = 1500, LIMIT = 4000;
    const q = new URLSearchParams({ q: genre, lat: center.lat, lng: center.lng, radius_m: R_M, limit: 30, expand: 1 });
    const [led, hp, yh] = await Promise.all([
      withIn(upJSON("places", "GET", `/places/search?${q}`), LIMIT),
      NOT_FOOD.has(genre) ? null : withIn(ext.search("hotpepper", { q: genre, lat: center.lat, lng: center.lng, radius_m: R_M, limit: 30 }), LIMIT),
      withIn(ext.search("yahoo", { q: genre, lat: center.lat, lng: center.lng, radius_m: R_M, limit: 30 }), LIMIT),
    ]);
    const list = [];
    const add = (x, src) => {
      if (!x?.name || !Number.isFinite(+x.lat) || x.lat === null) return;
      const p = { lat: +x.lat, lng: +x.lng };
      let c = list.find((y) => nameKey(y.name) === nameKey(x.name) && near(y, p, 300));
      if (!c) list.push(c = { name: x.name, ...p, place_id: null, hours: null, hours_url: null, url: null, src: [] });
      if (src === "台帳") c.place_id = c.place_id || x.id;
      if (!c.hours && x.hours) { c.hours = x.hours; c.hours_url = x.url || null; }
      if (!c.url && x.url) c.url = x.url;
      if (!c.src.includes(src)) c.src.push(src);
    };
    for (const x of led?.ok && Array.isArray(led.data) ? led.data : []) add(x, "台帳");
    for (const x of hp?.results || []) add(x, "ホットペッパー");
    for (const x of yh?.results || []) add(x, "Yahoo");
    const known = readHours();
    for (const c of list) {
      const k = known.filter((h) => nameKey(h.name) === nameKey(c.name) && near(h, c, 300)).pop();
      if (k) { c.hours = k.hours; c.hours_url = k.hours_url; c.hours_checked = String(k.checked_at).slice(0, 10); if (!c.src.includes("確認済み")) c.src.push("確認済み"); }
      c.d = Math.round(haversine(center, c));
    }
    list.sort((a, b) => !!b.hours - !!a.hours || a.d - b.d);
    const counts = { 台帳: led?.ok ? (led.data || []).length : "応答なし", ホットペッパー: hp ? (hp.error ? "失敗" : (hp.results || []).length) : "対象外", Yahoo: yh ? (yh.error ? "失敗" : (yh.results || []).length) : "応答なし" };
    return { genre, area, centerName, center, list: list.slice(0, 20), total: list.length, withHours: list.filter((c) => c.hours).length, counts, ms: Date.now() - t0 };
  }
  function prefetchText(pf) {
    if (!pf) return "";
    const rows = pf.list.map((c) => `- ${c.name} | ${c.d}m | 営業時間: ${c.hours || "不明"}${c.hours ? `（出典 ${c.hours_url || "なし"}${c.hours_checked ? `、${c.hours_checked} 確認` : ""}）` : ""} | ${c.src.join("・")}${c.place_id ? ` | place_id=${c.place_id}` : ""}${c.url && c.url !== c.hours_url ? ` | ${c.url}` : ""}`);
    return [
      `先に集めた候補（サーバーが依頼の前に ${pf.ms} ms で集めた。「${pf.genre}」、${pf.centerName || "出発地"}（lat=${pf.center.lat}, lng=${pf.center.lng}）から 1500 m 以内。件数: ${Object.entries(pf.counts).map(([k, v]) => `${k} ${v}`).join("・")}、重複をまとめて ${pf.total} 件、営業時間あり ${pf.withHours} 件。距離はこの中心から）:`,
      ...rows,
      "この一覧の使い方: 同じ語・同じ場所で places と ext を呼び直さない（結果は上と同じ）。営業時間の付いた候補は、その出典 URL を根拠（hours_url と evidence）に使える。時間は、一覧で営業時間が不明の有力な候補を page や WebSearch で確かめることと、条件に合うかを比べて選ぶことに使う。一覧に無い店を探すのは、一覧で条件に合う店が足りない時だけ。",
    ].join("\n");
  }

  // POST /api/plan の本体。send(event, data) で SSE に流す
  async function makePlan(input, send) {
    const prev = input.plan_id ? await loadPlan(input.plan_id).catch(() => null) : null;
    const id = prev?.id || "p" + randomUUID().replace(/-/g, "").slice(0, 12);
    const origin = input.origin && Number.isFinite(+input.origin.lat) ? { lat: +input.origin.lat, lng: +input.origin.lng } : prev?.origin || { lat: 35.6984, lng: 139.7731 };
    const depart_at = input.depart_at || prev?.depart_at || new Date().toISOString();
    const request = String(input.request || "").trim();
    const t0 = Date.now();
    send("start", { id, request, origin, depart_at, revision: (prev?.revision || 0) + 1 });

    // 好みの台帳（A）を先に読んで渡す。無ければ渡さない（mock の印つきの見本は渡さない）
    const prof = await upJSON("places", "GET", "/profile");
    const profile = prof.ok && prof.data && !prof.data.mock ? prof.data : null;

    send("progress", { stage: "research", text: "Claude が場所と根拠を調べています" });
    // 出発地の住所（町名まで）を国土地理院から先に引いて渡す（Claude が地名探しに道具を使わないように）
    // 町名と、先に集める段（台帳・ホットペッパー・Yahoo・確かめた営業時間）を同時に引く
    const [nearTxt, pf] = await Promise.all([originName(origin), prev ? null : prefetch(request, origin).catch(() => null)]);
    if (pf) send("progress", { stage: "prefetch", text: `手元の道具で候補 ${pf.total} 件（営業時間あり ${pf.withHours} 件）を ${pf.ms} ms で集めました` });
    const msg = [
      prev ? `前回の答えの続き。新しい依頼: ${request}` : `依頼: ${request}`,
      `出発地（今いる所）: lat=${origin.lat}, lng=${origin.lng}（地名を座標から推測しない。地名が要る時は店の台帳の検索 /places/search で近くの駅・施設を確かめてから書く）`,
      nearTxt ? `出発地の住所（国土地理院の逆ジオコーダーで確かめた町名）: ${nearTxt}。地名はこれを使い、geocode で今いる所を探さない` : "",
      `出発の日時（日本時間）: ${jstLabel(depart_at)}（「今」「今から」「開いている」はこの時刻で判断する。営業時間外の店は候補にしない）`,
      `今日の日付（確認日に使う）: ${today()}`,
      profile ? `好みの台帳: ${JSON.stringify(profile).slice(0, 4000)}` : "好みの台帳: まだ無い",
      prefetchText(pf),
    ].filter(Boolean).join("\n");
    const r = await runClaude(prev?.session_id || null, msg, send);
    if (r.error && !r.structured) { send("done", { id, error: `答えを作れませんでした: ${r.error}` }); return null; }
    const s = r.structured || { answer_type: "list", title: request, condition: "", candidates: [] };
    const answer_type = ["route", "list", "map"].includes(s.answer_type) ? s.answer_type : "list";
    const condition = s.condition || s.item || "";

    send("progress", { stage: "judge", text: `候補 ${s.candidates?.length || 0} か所の根拠を検査しています（出典 URL を開いて確かめる）` });
    // 現地の記録（field）は、A の台帳にあるものだけ認める
    const fieldUrls = new Set();
    for (const c of s.candidates || []) if (c.place_id && (c.evidence || []).some((e) => e.kind === "field")) {
      const a = await upJSON("places", "GET", `/places/${encodeURIComponent(c.place_id)}`);
      for (const e of a.ok ? a.data?.evidence || [] : []) if (e.kind === "field" && e.url) fieldUrls.add(e.url);
    }
    // 候補ごとの検査（出典を開く・座標を引く）は互いに依存しないので同時に行う（順番は候補の順のまま）
    const judged = await Promise.all((s.candidates || []).slice(0, 12).map((c) => judge(c, fieldUrls, origin)));
    // 「今」「開いている」の依頼は、読める営業時間で出発時刻に閉まっている候補に印を付け、後ろへ回す
    if (/今|開いて|営業中|空いて/.test(request)) {
      for (const x of judged) { const o = openAt(x.hours, depart_at); if (o === false) { x.closed_at_depart = true; x.note = [x.note, `出発時刻（${jstLabel(depart_at)}）は営業時間外（${x.hours}）`].filter(Boolean).join(" / "); } }
      judged.sort((a, b) => !!a.closed_at_depart - !!b.closed_at_depart);
    }
    const confirmed = order(origin, judged.filter((x) => x.status === "confirmed"));
    const unconfirmed = judged.filter((x) => x.status !== "confirmed");
    // 比べる観点は、出典 URL のある値だけ残す
    const byName = new Map((s.candidates || []).map((c) => [c.name, c]));
    for (const st of judged) {
      const at = (byName.get(st.name)?.attributes || []).filter((a) => a && a.name && a.value != null && /^https?:\/\/\S+$/.test(a.url || ""));
      if (at.length) st.attributes = at;
      if (byName.get(st.name)?.category) st.category = byName.get(st.name).category;
    }
    // 順路は route の答えの時だけ。list・map は出発地から近い順に並べるだけ（legs は空）
    let legs = [], source = "none";
    // 順路の答えは、座標のある候補を頼まれた順（Claude の並び）のまま順路にする。未確定は in_route（未確定のまま順路に入る）。
    // 2026-11-29 実機の試験: 寄り道を頼んでも白抜きの候補が並ぶだけで、線も電車の区間も出なかった
    // 確定 1・未確定 1（本屋→カフェ）でも本屋までしか引かなかった（同日 81.6 秒の記録）。順路の答えでは、座標のある候補を全部、頼まれた順に入れる
    let routeStops = confirmed;
    if (answer_type === "route") {
      routeStops = judged.filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lng));
      for (const x of routeStops) if (x.status !== "confirmed") x.in_route = true;
    }
    const rest = [...confirmed, ...unconfirmed].filter((x) => !routeStops.includes(x));
    if (answer_type === "route" && routeStops.length) {
      send("progress", { stage: "route", text: `確定 ${confirmed.length} か所・未確定 ${unconfirmed.length} か所。順路を計算しています` });
      ({ legs, source } = await route(origin, routeStops, depart_at));
    } else send("progress", { stage: "arrange", text: `確定 ${confirmed.length} か所・未確定 ${unconfirmed.length} か所（${answer_type === "map" ? "地図に印" : "候補の一覧"}）` });

    // 確かめた営業時間を貯め、次の先集めで返す
    await saveHours(judged).catch(() => 0);
    // 調べた根拠を A の根拠の台帳に貯める（place_id のある場所だけ）
    await Promise.all(judged.filter((st) => st.place_id).flatMap((st) => st.evidence.filter((e) => !e.rejected).map((e) =>
      upJSON("places", "POST", "/evidence", { place_id: st.place_id, condition: e.condition || condition, kind: e.kind, source_id: e.source_id || null,
        url: e.url, checked_at: e.checked_at, result: e.result, note: e.quote || "" }))));

    // 好みの台帳に、依頼と、依頼の文に書かれていた好みを足す（A に台帳がある時だけ）
    if (profile) {
      const at = new Date().toISOString();
      const hints = (s.profile_hints || []).filter((h) => typeof h === "string" && h.trim()).slice(0, 10);
      const next = { ...profile,
        history: [...(profile.history || []), { at, request, plan_id: id, title: s.title || request, answer_type }].slice(-200),
        notes: [...(profile.notes || []), ...hints.map((text) => ({ text, from: "request", plan_id: id, at }))].slice(-500) };
      const w = await upJSON("places", "PUT", "/profile", next);
      send("progress", { stage: "profile", text: w.ok ? `好みの台帳に依頼${hints.length ? `と好み ${hints.length} 件` : ""}を足しました` : "好みの台帳に書けませんでした" });
    }

    const now = new Date().toISOString();
    const plan = {
      id, answer_type, title: s.title || request, request, condition, origin, depart_at,
      stops: [...routeStops, ...rest], legs, route_source: source, stay_min: STAY_MIN,
      profile_hints: s.profile_hints || [], notes: String(s.notes || "").replace(/\\n/g, "\n"), created_at: prev?.created_at || now, updated_at: now, revision: (prev?.revision || 0) + 1,
      session_id: r.sessionId, claude: { turns: r.turns, cost_usd: r.cost, capped: r.capped || null }, elapsed_ms: Date.now() - t0,
    };
    await savePlan(plan);
    send("plan", { plan });
    send("done", { id, error: null });
    return plan;
  }

  // 経由地の編集: 利用者が決めた並びのまま順路を引き直す（近い順には並べ替えない）。
  // items: [{i: 今の stops の番号} | {add: {name, lat, lng, place_id?, address?, category?}}]。並びに無い場所は外す。
  async function editStops(id, items) {
    const prev = await loadPlan(id);
    if (!Array.isArray(items)) throw new Error("items が配列ではありません");
    const next = [];
    for (const it of items) {
      if (Number.isInteger(it?.i) && prev.stops[it.i]) next.push({ ...prev.stops[it.i], ...(it.use ? { status: "user" } : {}) }); // use = 未確定を自分の判断で順路に入れる
      else if (it?.add && it.add.name && Number.isFinite(+it.add.lat) && Number.isFinite(+it.add.lng)) {
        const a = it.add;
        next.push({ place_id: a.place_id || null, name: String(a.name).slice(0, 120), address: a.address || null, lat: +a.lat, lng: +a.lng,
          coord_source: "user", status: "user", evidence: [], hours: a.hours || null, hours_url: null, note: null, category: a.category || null, arrive: null, depart: null });
      } else throw new Error("並びの項目が読めません");
    }
    for (const s of next) { s.arrive = null; s.depart = null; }
    const routable = next.filter((s) => (s.status === "confirmed" || s.status === "user" || s.in_route) && Number.isFinite(s.lat) && Number.isFinite(s.lng));
    const rest = next.filter((s) => !routable.includes(s));
    let legs = [], source = "none";
    if (routable.length && prev.origin && Number.isFinite(prev.origin.lat)) {
      const dep = Date.parse(prev.depart_at) > Date.now() ? prev.depart_at : new Date().toISOString();
      ({ legs, source } = await route(prev.origin, routable, dep));
    }
    const plan = { ...prev, answer_type: "route", stops: [...routable, ...rest], legs, route_source: source,
      edited_by_user: true, updated_at: new Date().toISOString(), revision: (prev.revision || 0) + 1 };
    await savePlan(plan);
    return plan;
  }

  // 試験（node --test）の中では先起動しない（claude が残って試験が終わらなかった）
  const NO_WARM = process.env.MEGURI_WARM === "0" || !!process.env.NODE_TEST_CONTEXT;
  if (!NO_WARM) setTimeout(() => { warmUp(false); warmUp(true); }, 3000);
  // 端末の合図（入力欄に触れた）で、落ちていた先起動を起こし直す。生きていれば何もしない。戻り値は起動し直した数
  function warm() {
    if (process.env.MEGURI_WARM === "0" || process.env.NODE_TEST_CONTEXT) return 0;
    let n = 0;
    for (const k of [false, true]) { const w = warms[k]; if (!(w && w.p.exitCode === null && w.key === warmKey(k))) { warmUp(k); n++; } }
    return n;
  }
  return { makePlan, loadPlan, savePlan, editStops, PLANS, ID, geocode, judge, order, route, dropWarm, readPage, warm };
}
