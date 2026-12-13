// Meguri-Map の常駐の見張り（8740 入口・8741 店データ・8742 経路）。
// 起動: launcher.vbs（タスク MeguriMap-Autostart がログオン時と 1 分ごとに実行）が、窓もコンソールも無い形（DETACHED_PROCESS）で起こす。
// 10 秒ごとに各サービスの /health を見て、待ち受けが無ければすぐ起動、待ち受けているのに 3 回続けて答えなければ（固まり）止めて起動し直す。
// 止める: node ctl.mjs stop [server|data|route]（印のファイル _bulk/autostart/STOP・STOP-<名前> を置く。印がある間は起こさない）。
// 見える所: _bulk/autostart/status.json（10 秒ごとの心拍）、_bulk/logs/autostart.log（起動・終了・理由と時刻）、8740 の /api/health の autostart。
import { spawn, execFile } from "node:child_process";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync, renameSync, statSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import net from "node:net"; // 二重起動の防止（名前つきパイプ）

const HERE = dirname(fileURLToPath(import.meta.url));
export function loadCfg() {
  for (const p of [join(HERE, "config.json"), join(process.env.LOCALAPPDATA || "", "Meguri-Map", "autostart", "config.json")])
    if (existsSync(p)) return { ...JSON.parse(readFileSync(p, "utf8")), dir: dirname(p) };
  throw new Error("config.json が無い（tools/autostart/install.ps1 で登録する）");
}
const cfg = loadCfg();
const ROOT = cfg.root;
const STATE = join(ROOT, "_bulk", "autostart");
const LOGS = join(ROOT, "_bulk", "logs");
mkdirSync(STATE, { recursive: true }); mkdirSync(LOGS, { recursive: true });

const TICK_MS = 10_000, GRACE_MS = 30_000, HANG_FAILS = 3, BURST = 5, BURST_WINDOW_MS = 10 * 60_000;
const SERVICES = [
  { name: "server", port: 8740, path: "/api/health", log: "server", cmd: cfg.node, args: ["server\\server.mjs"], timeout: 8000 },
  { name: "data", port: 8741, path: "/health", log: "data-svc", cmd: cfg.python, args: ["-X", "utf8", "data-svc\\server.py"], timeout: 5000 },
  { name: "route", port: 8742, path: "/health", log: "routing", cmd: cfg.python, args: ["-X", "utf8", "routing\\server.py"], timeout: 5000 },
].map((s) => ({ ...s, pid: null, startedAt: 0, fails: 0, starts: [], state: "unknown", reason: "", lastOkAt: null }));

const now = () => new Date().toISOString();
const log = (msg) => { try { appendFileSync(join(LOGS, "autostart.log"), `${now()} [${process.pid}] ${msg}\n`); } catch {} };

function health(s) {
  return new Promise((ok) => {
    const r = http.get({ host: "127.0.0.1", port: s.port, path: s.path, timeout: s.timeout }, (res) => { res.resume(); ok(res.statusCode >= 200 && res.statusCode < 500); });
    r.on("timeout", () => { r.destroy(); ok(false); });
    r.on("error", () => ok(false));
  });
}
const run = (exe, args) => new Promise((ok) => execFile(exe, args, { windowsHide: true, timeout: 15000 }, (e, out) => ok(String(out || ""))));
// ポートで待ち受けている全 PID（Python の HTTPServer は SO_REUSEADDR で同じポートを重ねて取れるので、複数ありうる）
async function pidsOnPort(port) {
  const out = await run("netstat.exe", ["-ano", "-p", "TCP"]);
  const rows = out.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).filter((c) => c[1] === `127.0.0.1:${port}` && c[3] === "LISTENING");
  return [...new Set(rows.map((c) => Number(c[4])))];
}

function rotate(f) { try { if (statSync(f).size > 20e6) renameSync(f, f + ".1"); } catch {} }
function start(s, reason) {
  const t = Date.now();
  s.starts = s.starts.filter((x) => t - x < BURST_WINDOW_MS);
  if (s.starts.length >= BURST) { if (s.state !== "backoff") log(`${s.name}: 10 分に ${BURST} 回起動して落ちたので、しばらく起こさない（最後の理由: ${reason}）`); s.state = "backoff"; s.reason = reason; return; }
  s.starts.push(t);
  const out = join(LOGS, `${s.log}.out.log`), err = join(LOGS, `${s.log}.err.log`);
  rotate(out); rotate(err);
  const o = openSync(out, "a"), e = openSync(err, "a");
  try {
    const env = { ...process.env, ...(cfg.env || {}), PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" };
    // detached = DETACHED_PROCESS（コンソールを作らない = conhost も窓も出ない）。見張りが落ちても子は残る
    const c = spawn(s.cmd, s.args, { cwd: ROOT, env, detached: true, windowsHide: true, stdio: ["ignore", o, e] });
    c.on("error", (x) => log(`${s.name}: 起動できない ${x.message}`));
    c.on("exit", (code, sig) => { log(`${s.name}: 終了 pid=${c.pid} code=${code} signal=${sig || ""}`); if (s.pid === c.pid) s.pid = null; });
    c.unref();
    s.pid = c.pid; s.startedAt = t; s.fails = 0; s.state = "starting"; s.reason = reason;
    log(`${s.name}: 起動 pid=${c.pid}（理由: ${reason}）`);
  } finally { closeSync(o); closeSync(e); }
}
async function kill(pid, why) {
  if (!pid) return;
  await run("taskkill.exe", ["/PID", String(pid), "/T", "/F"]);
  log(`止めた pid=${pid}（${why}）`);
}

async function check(s) {
  if (existsSync(join(STATE, `STOP-${s.name}`))) { s.state = "stopped-by-user"; s.reason = `印 STOP-${s.name}`; s.fails = 0; return; }
  if (await health(s)) {
    if (s.state !== "up") log(`${s.name}: 応答あり（:${s.port}）`);
    s.state = "up"; s.fails = 0; s.startedAt = 0; s.lastOkAt = now(); return;
  }
  if (s.startedAt && s.pid && Date.now() - s.startedAt < GRACE_MS) { s.state = "starting"; return; }
  // 起動の猶予は、起こしたプロセスがまだ生きている間だけ（すぐ落ちたら猶予を待たずに起こし直す）
  s.fails++;
  // 接続できるかでは決めない: 固まったプロセスは受け付けの列が埋まると接続も失敗する。ポートの持ち主の有無で、落ちたか固まったかを分ける
  const owners = await pidsOnPort(s.port);
  if (!owners.length) return start(s, s.lastOkAt ? "落ちた（待ち受けなし）" : "起動していない");
  s.state = "not-responding";
  if (s.fails >= HANG_FAILS) {
    for (const pid of owners) await kill(pid, `${s.name} が ${s.fails} 回続けて答えない（固まり）`);
    start(s, "固まり");
  }
}

function writeStatus() {
  const st = { supervisor_pid: process.pid, heartbeat: now(), tick_s: TICK_MS / 1000, root: ROOT,
    services: Object.fromEntries(SERVICES.map((s) => [s.name, { port: s.port, state: s.state, pid: s.pid, last_ok: s.lastOkAt, reason: s.reason, starts_10min: s.starts.length }])) };
  try { writeFileSync(join(STATE, "status.json.tmp"), JSON.stringify(st, null, 1)); renameSync(join(STATE, "status.json.tmp"), join(STATE, "status.json")); } catch {}
}

async function tick() {
  if (existsSync(join(STATE, "STOP"))) { log("STOP の印があるので見張りを終える"); writeStatus(); process.exit(0); }
  for (const s of SERVICES) { try { await check(s); } catch (e) { log(`${s.name}: 見張りの失敗 ${e?.stack || e}`); } }
  writeStatus();
}

// 二重起動の防止: 名前つきパイプを取れなければ、もう動いている
const lock = net.createServer();
lock.on("error", () => process.exit(0));
lock.listen("\\\\.\\pipe\\meguri-map-autostart", async () => {
  process.on("uncaughtException", (e) => { log(`見張りの例外で終了 ${e?.stack || e}`); process.exit(1); });
  log(`見張り開始（root=${ROOT}）`);
  await tick();
  let busy = false; // 前の見回りが長引いた時に重ねない（二重起動の防止）
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await tick(); } catch (e) { log(`tick 失敗 ${e?.stack || e}`); } finally { busy = false; }
  }, TICK_MS);
});
