// Meguri-Map の常駐を見る・止める・戻す。
//   node ctl.mjs status                 … 見張りの心拍と各サービスの状態
//   node ctl.mjs stop                   … 全部止める（印 STOP を置き、見張りと 8740/8741/8742 を終了。印がある間は 1 分ごとの起動も何もしない）
//   node ctl.mjs stop server|data|route … そのサービスだけ止める（印 STOP-<名前>。見張りは他を見続ける）
//   node ctl.mjs start [名前]           … 印を消して、すぐ見張りを起こす（タスク MeguriMap-Autostart を実行）
// 置き場: %LOCALAPPDATA%\Meguri-Map\autostart\ctl.mjs（install.ps1 が写す）。リポジトリの tools/autostart/ctl.mjs から実行してもよい。
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
let cfg = null;
for (const p of [join(HERE, "config.json"), join(process.env.LOCALAPPDATA || "", "Meguri-Map", "autostart", "config.json")])
  if (!cfg && existsSync(p)) cfg = JSON.parse(readFileSync(p, "utf8"));
if (!cfg) { console.error("config.json が無い（tools/autostart/install.ps1 で登録する）"); process.exit(2); }
const STATE = join(cfg.root, "_bulk", "autostart");
mkdirSync(STATE, { recursive: true });
const TASK = "MeguriMap-Autostart";
const PORTS = { server: 8740, data: 8741, route: 8742 };
const run = (exe, args) => new Promise((ok) => execFile(exe, args, { windowsHide: true, timeout: 20000 }, (e, out, err) => ok(String(out || "") + String(err || ""))));
async function pidsOnPort(port) { // 同じポートを重ねて取ったプロセス（Python の SO_REUSEADDR）も全部
  const out = await run("netstat.exe", ["-ano", "-p", "TCP"]);
  const rows = out.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).filter((c) => c[1] === `127.0.0.1:${port}` && c[3] === "LISTENING");
  return [...new Set(rows.map((c) => Number(c[4])))];
}
const status = () => { try { return JSON.parse(readFileSync(join(STATE, "status.json"), "utf8")); } catch { return null; } };
const alive = (st) => st && Date.now() - Date.parse(st.heartbeat) < 35000;

const [cmd = "status", name] = process.argv.slice(2);
if (name && !PORTS[name]) { console.error(`名前は ${Object.keys(PORTS).join(" / ")}`); process.exit(2); }

if (cmd === "status") {
  const st = status();
  const marks = ["STOP", ...Object.keys(PORTS).map((n) => `STOP-${n}`)].filter((m) => existsSync(join(STATE, m)));
  console.log(`見張り: ${alive(st) ? `動いている（pid ${st.supervisor_pid}、心拍 ${st.heartbeat}）` : `止まっている（最後の心拍 ${st?.heartbeat || "なし"}）`}`);
  console.log(`止める印: ${marks.length ? marks.join(", ") : "なし"}`);
  for (const [n, s] of Object.entries(st?.services || {})) console.log(`  ${n.padEnd(6)} :${s.port}  ${s.state}${s.pid ? `  pid ${s.pid}` : ""}${s.reason ? `  （${s.reason}）` : ""}`);
  process.exit(alive(st) ? 0 : 1);
}
if (cmd === "stop") {
  const names = name ? [name] : Object.keys(PORTS);
  writeFileSync(join(STATE, name ? `STOP-${name}` : "STOP"), `stopped by user ${new Date().toISOString()}\n`);
  if (!name) { const st = status(); if (st?.supervisor_pid) await run("taskkill.exe", ["/PID", String(st.supervisor_pid), "/F"]); }
  for (const n of names) for (const pid of await pidsOnPort(PORTS[n])) { await run("taskkill.exe", ["/PID", String(pid), "/T", "/F"]); console.log(`${n}（:${PORTS[n]}）pid ${pid} を止めた`); }
  console.log(`印 ${name ? `STOP-${name}` : "STOP"} を置いた。戻す: node ctl.mjs start${name ? ` ${name}` : ""}`);
  process.exit(0);
}
if (cmd === "start") {
  for (const m of name ? [`STOP-${name}`] : ["STOP", ...Object.keys(PORTS).map((n) => `STOP-${n}`)]) rmSync(join(STATE, m), { force: true });
  await run("schtasks.exe", ["/Run", "/TN", TASK]);
  console.log(`印を消して見張りを起こした（タスク ${TASK}）。状態: node ctl.mjs status`);
  process.exit(0);
}
console.error("使い方: node ctl.mjs status | stop [server|data|route] | start [名前]");
process.exit(2);
