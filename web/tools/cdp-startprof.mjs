// OPPO の実機 WebView で、読み直し（起動と同じ読み込み）の間の CPU プロファイルと長いタスクを取り、時間を食った関数を出す（台帳 7 節の4）。
// 使い方: node cdp-startprof.mjs
import { execFileSync } from "node:child_process";
import path from "node:path";

const ADB = path.join(process.env.LOCALAPPDATA, "Android/Sdk/platform-tools/adb.exe");
const dev = execFileSync(ADB, ["devices"]).toString().split("\n").find((l) => l.includes("adb-4b77182c"))?.split("\t")[0];
const adb = (...a) => execFileSync(ADB, ["-s", dev, ...a]).toString();
const PKG = "jp.megurimap.app", PORT = 9582;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
adb("shell", "am", "start", "-W", "-n", `${PKG}/.MainActivity`);
const pid = adb("shell", "pidof", PKG).trim();
adb("forward", `tcp:${PORT}`, `localabstract:webview_devtools_remote_${pid}`);
let page;
for (let i = 0; i < 20 && !page; i++) { try { page = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((p) => p.type === "page"); } catch {} if (!page) await sleep(500); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let seq = 0; const waits = new Map();
ws.addEventListener("message", (m) => { const j = JSON.parse(m.data); if (j.id && waits.has(j.id)) { waits.get(j.id)(j); waits.delete(j.id); } });
const send = (method, params = {}) => new Promise((r) => { const id = ++seq; waits.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
await send("Profiler.enable");
await send("Profiler.setSamplingInterval", { interval: 500 });
await send("Page.enable");
await send("Page.addScriptToEvaluateOnNewDocument", { source: "window.__lt=[];new PerformanceObserver(l=>l.getEntries().forEach(e=>window.__lt.push([Math.round(e.startTime),Math.round(e.duration)]))).observe({type:'longtask',buffered:true});" });
await send("Profiler.start");
await send("Page.reload", { ignoreCache: false });
await sleep(6000);
const { result } = await send("Profiler.stop");
const lt = (await send("Runtime.evaluate", { expression: "window.__lt", returnByValue: true })).result?.result?.value;
const p = result.profile;
const self = new Map(); const byId = new Map(p.nodes.map((n) => [n.id, n]));
const dt = p.timeDeltas; const counts = new Map();
p.samples.forEach((id, i) => counts.set(id, (counts.get(id) || 0) + (dt[i] || 0)));
for (const [id, us] of counts) {
  const n = byId.get(id); const cf = n.callFrame;
  const k = `${cf.functionName || "(anon)"} ${cf.url.split("/").pop()}:${cf.lineNumber}`;
  self.set(k, (self.get(k) || 0) + us);
}
const byFile = new Map();
for (const [id, us] of counts) { const f = byId.get(id).callFrame.url.split("/").pop() || byId.get(id).callFrame.functionName; byFile.set(f, (byFile.get(f) || 0) + us); }
console.log("longtasks", JSON.stringify(lt));
console.log("by file (ms):", [...byFile].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, v]) => `${k}=${Math.round(v / 1000)}`).join("  "));
console.log("top self (ms):"); for (const [k, v] of [...self].sort((a, b) => b[1] - a[1]).slice(0, 15)) console.log(`  ${Math.round(v / 1000)}  ${k}`);
ws.close(); adb("forward", "--remove", `tcp:${PORT}`);
