// 経由地の編集を、実画面のタップで測る（行の詳細欄の 後ろへ・外す、地図の店の 経由地に追加）。
// 使い方: node tools/e2e/route_edit.mjs <adbのシリアル|headless> <試験用プランid> <出力.json>
// headless: 端末が使えない時、PC の画面の無い Chromium（窓・音を出さない、412x860 のスマホ相当）でマウスの押下を送る。
// 前提: 8740 が動き、試験用プラン（data/plans/<id>.json、順路に入る場所が3つ以上）がある。adb reverse tcp:8740 済み。
// 測るもの: 押してから一覧の並びが変わるまで（手元で即時）と、PC が順路を引き直して時刻が戻るまで。
import { execFileSync, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const [serial, planId, outPath] = process.argv.slice(2);
const ADB = `${process.env.LOCALAPPDATA}\\Android\\Sdk\\platform-tools\\adb.exe`;
const adb = (...a) => execFileSync(ADB, ["-s", serial, ...a], { encoding: "utf8", timeout: 30000 });
const HEADLESS = serial === "headless";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const res = { plan: planId };

let shell = null;
async function connect() {
  if (HEADLESS) {
    if (!shell) {
      const exe = `${process.env.LOCALAPPDATA}\\ms-playwright\\chromium_headless_shell-1223\\chrome-headless-shell-win64\\chrome-headless-shell.exe`;
      shell = spawn(exe, ["--remote-debugging-port=9412", "--mute-audio", "--window-size=412,860", `--user-data-dir=${process.env.TEMP}\\mm-headless`, "about:blank"], { stdio: "ignore", windowsHide: true });
      for (let i = 0; i < 50; i++) { try { await fetch("http://127.0.0.1:9412/json/version"); break; } catch { await sleep(200); } }
    }
    const list = (await (await fetch("http://127.0.0.1:9412/json")).json()).filter((x) => x.type === "page");
    return open(list[0].webSocketDebuggerUrl);
  }
  const pid = adb("shell", "pidof", "jp.megurimap.app").trim();
  execFileSync(ADB, ["-s", serial, "forward", "tcp:9361", `localabstract:webview_devtools_remote_${pid}`]);
  const list = await (await fetch("http://127.0.0.1:9361/json")).json();
  return open(list[0].webSocketDebuggerUrl);
}
async function open(url) {
  const ws = new WebSocket(url);
  let id = 0; const pend = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); pend.get(m.id)?.(m.result); pend.delete(m.id); };
  await new Promise((r) => (ws.onopen = r));
  const call = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expression) => (await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }))?.result?.value;
  return { ws, ev, call };
}
const waitFor = async (ev, expr, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(expr)) return Date.now() - t0; await sleep(30); } return null; };
const since = (t, v) => (v === null ? null : Date.now() - t);
let OFF = 117; // 画面の座標 = CSS の座標 × 倍率 + 上のずれ。ずれは端末ごとに calibrate() で実測する（OPPO は 117）
async function calibrate(ev) {
  if (HEADLESS) return 0; // 地図の上の何も無い所を1回タップし、ページが受けた座標から上のずれを求める
  await ev(`window.__cal=null;addEventListener("pointerdown",e=>{window.__cal=e.clientY},{once:true,capture:true});1`);
  const k = await ev(`devicePixelRatio*visualViewport.scale`), y = await ev(`Math.round(innerHeight*0.12)`);
  adb("shell", "input", "tap", String(Math.round(10 * k)), String(Math.round(y * k) + 117));
  await sleep(500);
  const got = await ev(`window.__cal`);
  if (Number.isFinite(got)) OFF = Math.round(y * k + 117 - got * k);
  return OFF;
}
async function tapEl(ev, sel) { // 要素の中心を adb でタップ
  const r = await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;e.scrollIntoView({block:"nearest"});const b=e.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2,k:devicePixelRatio*visualViewport.scale}})()`);
  if (!r) return false;
  await tapCss(r.x, r.y, r.k);
  return true;
}
async function tapCss(x, y, k) {
  if (HEADLESS) { // マウスの押下と離し（pointer・click の経路は端末のタップと同じ）
    for (const type of ["mousePressed", "mouseReleased"]) await c.call("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    return;
  }
  adb("shell", "input", "tap", String(Math.round(x * k)), String(Math.round(y * k) + OFF));
}
const order = `[...document.querySelectorAll("#list .stop:not(.u) .name")].map(e=>e.textContent.trim()).join(" / ")`;
const nStops = `document.querySelectorAll("#list .stop:not(.u)").length`;
const settled = `!document.getElementById("list").classList.contains("recalc")`;

let c;
if (HEADLESS) {
  c = await connect();
  await c.call("Emulation.setDeviceMetricsOverride", { width: 412, height: 860, deviceScaleFactor: 2.625, mobile: true });
  await c.call("Page.navigate", { url: "http://127.0.0.1:8740/" }); await sleep(1500);
} else {
  adb("shell", "am", "force-stop", "jp.megurimap.app");
  adb("shell", "am", "start", "-n", "jp.megurimap.app/.MainActivity", "--es", "origin", "http://127.0.0.1:8740");
  await sleep(1500);
  c = await connect();
}
await c.ev(`localStorage.setItem("meguri:last", ${JSON.stringify(planId)}); location.reload(); 1`);
await sleep(1500); c.ws.close(); c = await connect();
await waitFor(c.ev, `!!window.__meguri?.plan && window.__meguri.plan.id===${JSON.stringify(planId)} && document.querySelectorAll("#list .stop").length>0`, 10000);
res.ready = await c.ev(`document.documentElement.dataset.ready==="1"`);
res.offset_y = await calibrate(c.ev);
res.before = await c.ev(order);

// 1. 「次の行き先」（引き出しを畳んだ時も見える1番目）の名前を押す → 詳細欄の「後ろへ」
await tapEl(c.ev, "#next .open");
res.panel_ms = await waitFor(c.ev, `!document.getElementById("place").hidden && !!document.querySelector('#place [data-act="down"]')`, 4000);
await sleep(500); // 欄が開く時の引き出しの動きが止まってから押す（使う人も止まってから押す）
res.panel_buttons = await c.ev(`[...document.querySelectorAll("#place .pe")].map(b=>b.textContent.trim()+(b.disabled?"(押せない)":"")).join(",")`);
let t = Date.now(); await tapEl(c.ev, '#place [data-act="down"]');
res.down_reorder_ms = since(t, await waitFor(c.ev, `${order}!==${JSON.stringify(res.before)}`, 4000));
res.down_route_ms = since(t, await waitFor(c.ev, `${settled} && /引き直し|更新/.test(document.getElementById("ticker").textContent)`, 45000));
res.after_down = await c.ev(order);
res.times_after_down = await c.ev(`[...document.querySelectorAll("#list .stop:not(.u) .t")].map(e=>e.textContent).join(" ")`);
res.legs_after_down = await c.ev(`[...document.querySelectorAll("#list .leg")].map(e=>e.getAttribute("aria-label")).join(" / ")`);

// 2. 同じ欄で「外す」
const n0 = await c.ev(nStops);
t = Date.now(); await tapEl(c.ev, '#place [data-act="drop"]');
res.drop_ms = since(t, await waitFor(c.ev, `${nStops}===${n0 - 1}`, 4000));
res.drop_route_ms = since(t, await waitFor(c.ev, settled, 45000));
res.after_drop = await c.ev(order);

// 3. 地図の店を押して「経由地に追加」
const st = await c.ev(`(()=>{const s=window.__meguri.plan.stops.find(x=>Number.isFinite(x.lat));return s&&[s.lng,s.lat]})()`);
await c.ev(`window.__meguriMap.jumpTo({center:${JSON.stringify(st)},zoom:17,bearing:0})`); await sleep(2500);
const poi = await c.ev(`(()=>{const m=window.__meguriMap;const fs=m.getLayer("pois")?m.queryRenderedFeatures({layers:["pois"]}):[];const W=innerWidth,H=innerHeight;const names=new Set(window.__meguri.plan.stops.map(s=>s.name));for(const f of fs){const p=m.project(f.geometry.coordinates);const nm=f.properties.name||"";if(nm&&!names.has(nm)&&p.x>60&&p.x<W-60&&p.y>140&&p.y<H*0.5)return {x:p.x,y:p.y,name:nm};}return null})()`);
res.poi = poi;
if (poi) {
  const k = await c.ev(`devicePixelRatio*visualViewport.scale`);
  await tapCss(poi.x, poi.y, k);
  res.poi_panel_ms = await waitFor(c.ev, `!!document.querySelector('#place [data-act="addstop"]')`, 5000);
  res.poi_panel_name = await c.ev(`document.querySelector("#place h2")?.textContent||""`);
  await sleep(500);
  const n1 = await c.ev(nStops);
  t = Date.now(); await tapEl(c.ev, '#place [data-act="addstop"]');
  res.add_ms = since(t, await waitFor(c.ev, `${nStops}===${n1 + 1}`, 4000));
  res.add_route_ms = since(t, await waitFor(c.ev, settled, 45000));
  res.after_add = await c.ev(order);
  res.add_panel_buttons = await c.ev(`[...document.querySelectorAll("#place .pe")].map(b=>b.textContent.trim()).join(",")`);
}
// 4. サーバーに保存された版（開き直した時に出る並び）
const saved = await (await fetch(`http://127.0.0.1:8740/api/plans/${planId}`)).json();
res.saved_order = saved.stops.filter((s) => s.status === "confirmed" || s.status === "user").map((s) => s.name).join(" / ");
res.saved_revision = saved.revision;
res.saved_legs = saved.legs.map((l) => Math.round(l.duration_s / 60) + "分").join(" ");
res.ticker = await c.ev(`document.getElementById("ticker").textContent`);
res.loaded_plan = await c.ev(`window.__meguri.plan.id`);
await fetch(`http://127.0.0.1:8740/api/plans/${planId}`, { method: "DELETE" }); // 試験用プランは一覧から外す（data/plans/trash へ移るだけ）
c.ws.close();
if (shell) shell.kill();
writeFileSync(outPath, JSON.stringify(res, null, 1));
console.log(JSON.stringify(res, null, 1));
process.exit(0);
