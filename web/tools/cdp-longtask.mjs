// OPPO の実機 WebView に CDP でつなぎ、決めた操作ごとの長いタスク（50ms 以上）を数える（台帳 7 節）。
// 操作は adb の本物のタッチ（input）。JS の click は使わない（台帳 8 節）。座標は 1080x2400・シートが peek の時。
// 使い方: node cdp-longtask.mjs   出力: _bulk/check/oppo-longtask.json
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const ADB = path.join(process.env.LOCALAPPDATA, "Android/Sdk/platform-tools/adb.exe");
const dev = execFileSync(ADB, ["devices"]).toString().split("\n").find((l) => l.includes("adb-4b77182c"))?.split("\t")[0];
const adb = (...a) => execFileSync(ADB, ["-s", dev, ...a]).toString();
const PKG = "jp.megurimap.app", PORT = 9581;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

adb("shell", "am", "start", "-S", "-W", "-n", `${PKG}/.MainActivity`);
const pid = adb("shell", "pidof", PKG).trim();
adb("forward", `tcp:${PORT}`, `localabstract:webview_devtools_remote_${pid}`);
let page;
for (let i = 0; i < 20 && !page; i++) {
  try { page = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((p) => p.type === "page"); } catch {}
  if (!page) await sleep(500);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let seq = 0; const waits = new Map();
ws.addEventListener("message", (m) => { const j = JSON.parse(m.data); if (j.id && waits.has(j.id)) { waits.get(j.id)(j); waits.delete(j.id); } });
const send = (method, params = {}) => new Promise((r) => { const id = ++seq; waits.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value;

await ev(`new Promise(r=>{const t=()=>document.documentElement.dataset.ready==="1"&&window.__meguri.map?.loaded()?r():setTimeout(t,100);t()})`);
await sleep(1500);
await ev(`window.__lt=[];new PerformanceObserver(l=>l.getEntries().forEach(e=>window.__lt.push([Math.round(e.startTime),Math.round(e.duration)]))).observe({type:'longtask',buffered:true});1`);
await sleep(300);
const res = { pid, startup: await ev("window.__lt.splice(0)") };

const steps = {
  "記録（あった）をタップ": async () => { adb("shell", "input", "tap", "213", "2232"); await sleep(1200); },
  "記録をもう一度タップ（取り消し）": async () => { adb("shell", "input", "tap", "213", "2232"); await sleep(1200); },
  "地図のドラッグ ×3": async () => { for (let i = 0; i < 3; i++) { adb("shell", "input", "swipe", "540", "1100", "540", "800", "600"); await sleep(700); } },
  "地図のはじき ×3": async () => { for (let i = 0; i < 3; i++) { adb("shell", "input", "swipe", "300", "1200", "800", "700", "80"); await sleep(1500); } },
  "シートを半分へ（つまみをタップ）": async () => { adb("shell", "input", "tap", "540", "1940"); await sleep(1000); },
  "一覧の行をタップ（地図が店へ動く）": async () => { adb("shell", "input", "tap", "500", "1500"); await sleep(1200); },
  "シートを引き下げる": async () => { adb("shell", "input", "swipe", "540", "1205", "540", "2100", "300"); await sleep(1000); },
  "依頼を送る（見本の SSE）": async () => {
    adb("shell", "input", "tap", "400", "210"); await sleep(600);
    adb("shell", "input", "text", "test"); await sleep(400);
    adb("shell", "input", "keyevent", "66"); await sleep(6000);
  },
};
res.steps = {};
for (const [name, fn] of Object.entries(steps)) {
  await ev("window.__lt.length=0");
  await fn();
  const lt = await ev("window.__lt.splice(0)");
  res.steps[name] = { count: lt.length, over200: lt.filter((x) => x[1] > 200).length, max: Math.max(0, ...lt.map((x) => x[1])), sum: lt.reduce((a, x) => a + x[1], 0) };
  console.log(name, JSON.stringify(res.steps[name]));
}
res.state = await ev("({cur:window.__meguri.cur, sel:window.__meguri.sel, title:window.__meguri.plan?.title, w:innerWidth, h:innerHeight, dpr:devicePixelRatio})");
console.log("startup", JSON.stringify(res.startup), JSON.stringify(res.state));
ws.close();
adb("forward", "--remove", `tcp:${PORT}`);
const out = path.resolve(path.dirname(new URL(import.meta.url).pathname.slice(1)), "../../../../../_bulk/check/oppo-longtask.json");
fs.writeFileSync(out, JSON.stringify(res, null, 1));
