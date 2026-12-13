// OPPO の実画面で、地図の基本操作を測る（Google マップと同じことが、その場でできるか）。
// 使い方: node tools/e2e/map_basics.mjs <adbのシリアル> <出力.json>
// 前提: アプリの WebView の CDP を tcp:9361 へ forward 済み（tools/e2e の他の試験と同じ）。タップは adb input tap、読み取りは CDP。
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
const [serial, outPath] = process.argv.slice(2);
const ADB = `${process.env.LOCALAPPDATA}\\Android\\Sdk\\platform-tools\\adb.exe`;
const adb = (...a) => execFileSync(ADB, ["-s", serial, ...a], { encoding: "utf8", timeout: 30000 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const res = {};

async function connect() {
  const pid = adb("shell", "pidof", "jp.megurimap.app").trim();
  execFileSync(ADB, ["-s", serial, "forward", "tcp:9361", `localabstract:webview_devtools_remote_${pid}`]);
  const list = await (await fetch("http://127.0.0.1:9361/json")).json();
  const ws = new WebSocket(list[0].webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); pend.get(m.id)?.(m.result); pend.delete(m.id); };
  await new Promise((r) => (ws.onopen = r));
  const call = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expression) => (await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }))?.result?.value;
  return { ws, call, ev };
}
// CSS の座標 → 端末の画面の座標（倍率 0.8 と上の帯 117px。OPPO で実測した値）
const toScreen = async (ev, x, y) => { const k = await ev("devicePixelRatio*visualViewport.scale"); return [Math.round(x * k), Math.round(y * k) + 117]; };
const waitFor = async (ev, expr, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(expr)) return Date.now() - t0; await sleep(50); } return null; };

// 1. 起動して地図が出るまで
adb("shell", "am", "force-stop", "jp.megurimap.app");
const t0 = Date.now();
const startOut = adb("shell", "am", "start", "-W", "-n", "jp.megurimap.app/.MainActivity", "--es", "origin", "http://127.0.0.1:8740");
res.launch_total_ms = Number(/TotalTime: (\d+)/.exec(startOut)?.[1]);
await sleep(800);
let c = await connect();
const readyAt = await waitFor(c.ev, `document.documentElement.dataset.ready==="1" && !!window.__meguriMap && window.__meguriMap.loaded()`, 15000);
res.map_ready_ms = readyAt === null ? null : Date.now() - t0;

// 2. 地図の上の店（pois）を押す → 欄が出るまで
await c.ev(`window.__meguriMap.jumpTo({center:[140.1036,35.6233],zoom:17,bearing:0})`);
await sleep(2500);
const poi = await c.ev(`(()=>{const m=window.__meguriMap;const fs=m.getLayer("pois")?m.queryRenderedFeatures({layers:["pois"]}):[];const W=innerWidth,H=innerHeight;for(const f of fs){const p=m.project(f.geometry.coordinates);if(p.x>60&&p.x<W-60&&p.y>140&&p.y<H*0.55)return {x:p.x,y:p.y,name:f.properties.name||f.properties.n||""};}return {count:fs.length};})()`);
res.poi_candidate = poi;
if (poi?.x) {
  const [sx, sy] = await toScreen(c.ev, poi.x, poi.y);
  await c.ev(`document.getElementById("place").hidden=true`);
  const ts = Date.now(); adb("shell", "input", "tap", String(sx), String(sy));
  const shown = await waitFor(c.ev, `!document.getElementById("place").hidden && document.getElementById("place").innerText.length>5`, 5000);
  res.poi_tap_to_panel_ms = shown === null ? null : Date.now() - ts;
  res.poi_panel_text = await c.ev(`document.getElementById("place").innerText.split("\\n").filter(Boolean).slice(0,8).join(" / ")`);
  res.poi_panel_fields = await c.ev(`(()=>{const t=document.getElementById("place").innerText;return {address:/[都道府県]|[市区町村]/.test(t),hours:/\\d{1,2}[:：]\\d{2}/.test(t),phone:/\\d{2,4}-?\\d{2,4}-?\\d{3,4}/.test(t),web:/\\.(jp|com|net|org)/.test(t)}})()`);
}

// 3. 回した後に北のボタンで戻す
await c.ev(`window.__meguriMap.jumpTo({bearing:40})`); await sleep(500);
const north = await c.ev(`(()=>{const b=document.getElementById("north");if(b.hidden)return null;const r=b.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
if (north) { const [sx, sy] = await toScreen(c.ev, north.x, north.y); adb("shell", "input", "tap", String(sx), String(sy)); await sleep(900); res.bearing_after_north = await c.ev(`Math.round(window.__meguriMap.getBearing())`); }
else res.bearing_after_north = "北のボタンが出ない";

// 4. 現在地のボタン
res.locate_button = await c.ev(`!!document.querySelector('[aria-label*="現在地"]')`);

// 5. 1本指で動かす時のコマの間隔（requestAnimationFrame の間隔を記録しながら adb の swipe）
await c.ev(`window.__fr=[];(function f(t){window.__fr.push(t);if(window.__fr.length<400)requestAnimationFrame(f)})(performance.now());1`);
adb("shell", "input", "swipe", "540", "1200", "540", "700", "600");
await sleep(400);
res.pan_frames = await c.ev(`(()=>{const a=window.__fr,d=[];for(let i=1;i<a.length;i++)d.push(a[i]-a[i-1]);d.sort((x,y)=>x-y);return {n:d.length,p50:Math.round(d[Math.floor(d.length*.5)]),p95:Math.round(d[Math.floor(d.length*.95)]),max:Math.round(d[d.length-1]),over50:d.filter(x=>x>50).length}})()`);

c.ws.close();
writeFileSync(outPath, JSON.stringify(res, null, 1));
console.log(JSON.stringify(res, null, 1));
process.exit(0);
