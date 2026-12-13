// 画面の自動確認（窓を出さない headless Chromium）。見本データで、地図・順路・一覧・「次へ」・記録・シートが動くかと、
// 台帳 4.F の大きさの組み合わせで (a) 重なり (b) はみ出し (c) 48px 未満の操作部品 (e) 画面の外の操作部品 を数える。
// 使い方: node check-web.mjs [URL=http://127.0.0.1:8750/?mock] [出力フォルダ]
import { chromium } from "playwright-core";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const URL0 = process.argv[2] || "http://127.0.0.1:8750/?mock";
const OUT = process.argv[3] || path.resolve("../../../../../_bulk/check");
fs.mkdirSync(OUT, { recursive: true });
const exe = path.join(os.homedir(), "AppData/Local/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-win64/chrome-headless-shell.exe");
const browser = await chromium.launch({ executablePath: fs.existsSync(exe) ? exe : undefined, headless: true, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });

const SIZES = [[360, 640], [640, 360], [600, 900], [673, 841], [840, 600], [1280, 800], [412, 915]];
const results = [];

async function open(w, h, scale = 1) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1, hasTouch: w < 600, isMobile: false });
  const page = await ctx.newPage();
  const errors = [];
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.addInitScript(() => { window.__opened = []; window.open = (u) => { window.__opened.push(u); return null; }; localStorage.clear(); });
  await page.goto(URL0, { waitUntil: "load" });
  if (scale !== 1) await page.addStyleTag({ content: `html{font-size:${scale * 100}%} body{zoom:1}` });
  await page.waitForFunction(() => document.documentElement.dataset.ready === "1", null, { timeout: 30000 });
  await page.waitForFunction(() => window.__meguri.map?.loaded() && window.__meguri.map.areTilesLoaded(), null, { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(600);
  return { ctx, page, errors };
}

// (a)〜(e) の判定（見えている要素だけ）
const layoutProbe = () => {
  const vis = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none"; };
  const W = innerWidth, H = innerHeight, out = { overlap: [], overflow: [], small: [], offscreen: [] };
  const sheet = document.querySelector("#sheet").getBoundingClientRect();
  const inView = (r) => r.bottom > 0 && r.top < H && r.right > 0 && r.left < W && !(getComputedStyle(document.querySelector("#sheet")).transform !== "none" && r.top >= H - 1);
  const ctrls = [...document.querySelectorAll("button, a[href], textarea")].filter(vis).filter((el) => {
    const r = el.getBoundingClientRect(); return inView(r) && !el.closest(".maplibregl-ctrl-attrib");
  });
  for (const el of ctrls) {
    const r = el.getBoundingClientRect();
    // 当たり判定: ::after で広げた分を足す（.ib は -4px）
    const pad = el.classList.contains("ib") ? 8 : 0;
    if (Math.min(r.width, r.height) + pad < 44) out.small.push(`${el.id || el.className || el.tagName} ${Math.round(r.width)}x${Math.round(r.height)}`);
    if (r.left < -1 || r.right > W + 1 || r.top < -1) out.offscreen.push(el.id || el.className);
  }
  // 兄弟の重なり（同じ親の中の、見えている子どうし）
  const parents = ["#app", "#ask", ".askrow", "#prog", "#next", ".rec", ".stop .body", ".meta"];
  for (const sel of parents) for (const p of document.querySelectorAll(sel)) {
    const kids = [...p.children].filter(vis).filter((k) => getComputedStyle(k).position !== "absolute" || sel === "#app");
    if (sel === "#app") continue; // 地図の上に浮かぶ部品は意図した重なり
    for (let i = 0; i < kids.length; i++) for (let j = i + 1; j < kids.length; j++) {
      const a = kids[i].getBoundingClientRect(), b = kids[j].getBoundingClientRect();
      const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left), oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (ox > 1 && oy > 1) out.overlap.push(`${sel}: ${kids[i].className || kids[i].tagName} × ${kids[j].className || kids[j].tagName}`);
    }
  }
  // 文字のはみ出し（省略記号の指定が無いのに親から出る）
  for (const el of document.querySelectorAll("#next *, .stop *, #ask *")) {
    if (!vis(el) || el.children.length) continue;
    const cs = getComputedStyle(el);
    if (el.scrollWidth > el.clientWidth + 1 && cs.textOverflow !== "ellipsis" && cs.overflow !== "hidden" && el.clientWidth > 0 && !(el instanceof SVGElement)) out.overflow.push(el.className || el.tagName);
  }
  return out;
};

for (const [w, h] of SIZES) for (const scale of [1, 2]) {
  const { ctx, page, errors } = await open(w, h, scale);
  const r = { size: `${w}x${h}`, text: scale };
  r.stops = await page.locator(".stop:not(.u)").count();
  r.unconf = await page.locator(".stop.u").count();
  r.nextShown = await page.locator("#next:not([hidden])").count();
  if (w < 600) { // Compact: シートを半分まで引き出してから判定
    await page.evaluate(() => { const g = document.querySelector("#grip"); g.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, button: 0, clientY: 100, bubbles: true })); window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientY: 100 })); });
    await page.waitForTimeout(400);
  }
  Object.assign(r, await page.evaluate(layoutProbe));
  for (const k of ["overlap", "overflow", "small", "offscreen"]) r[k] = [...new Set(r[k])];
  r.errors = errors.filter((e) => !/favicon/.test(e));
  await page.screenshot({ path: path.join(OUT, `web-${w}x${h}-t${scale}.png`) });
  results.push(r);
  await ctx.close();
}

// 操作: 次へ・記録・地図の選択・シート（スマホ幅）と PC
const flows = {};
for (const [w, h] of [[412, 915], [1280, 800]]) {
  const { ctx, page, errors } = await open(w, h);
  const f = {};
  await page.locator("#next .go").click();
  f.openedUrl = (await page.evaluate(() => window.__opened))[0] || null;
  const cur0 = await page.evaluate(() => window.__meguri.cur);
  await page.locator('#next .rec button[data-r="present"]').click();
  f.curAfterRecord = [cur0, await page.evaluate(() => window.__meguri.cur)];
  f.mapRecColor = await page.evaluate(() => window.__meguri.map.getSource("plan").serialize().data.features.find((x) => x.properties.k === "c" && x.properties.n === 1)?.properties.r);
  // 一覧の行を押すと選択（地図の印が大きくなる）
  if (w < 600) { await page.locator("#grip").click(); await page.waitForTimeout(400); }
  await page.locator(".stop").nth(2).click();
  f.selected = await page.evaluate(() => window.__meguri.sel);
  // 地図の店の印を押す（4番目）
  const pt = await page.evaluate(() => { const m = window.__meguri.map; const s = window.__meguri.plan.stops[3]; const p = m.project([s.lng, s.lat]); const r = m.getCanvas().getBoundingClientRect(); return { x: r.left + p.x, y: r.top + p.y, pid: s.place_id }; });
  if (w < 600) { await page.evaluate(() => { const g = document.querySelector("#grip"); g.click(); }); await page.waitForTimeout(400); }
  const pt2 = await page.evaluate(() => { const m = window.__meguri.map; const s = window.__meguri.plan.stops[3]; const p = m.project([s.lng, s.lat]); const r = m.getCanvas().getBoundingClientRect(); return { x: r.left + p.x, y: r.top + p.y, pid: s.place_id }; });
  await page.mouse.click(pt2.x, pt2.y);
  await page.waitForTimeout(300);
  f.mapClickSelected = (await page.evaluate(() => window.__meguri.sel)) === pt2.pid;
  // 依頼の逐次表示（見本の SSE）
  await page.locator("#q").fill("見本の依頼: 秋葉原でカプセルトイ");
  await page.locator("#send").click();
  await page.waitForTimeout(800);
  f.progressShown = await page.locator("#prog:not([hidden]) li.on").count();
  f.ticker = await page.locator("#ticker").textContent();
  await page.waitForFunction(() => !window.__meguri.running, null, { timeout: 15000 });
  f.titleAfter = await page.evaluate(() => window.__meguri.plan.title);
  f.errors = errors;
  await page.screenshot({ path: path.join(OUT, `flow-${w}x${h}.png`) });
  flows[`${w}x${h}`] = f;
  await ctx.close();
}
await browser.close();
const summary = { url: URL0, at: new Date().toISOString(), results, flows };
fs.writeFileSync(path.join(OUT, "check-web.json"), JSON.stringify(summary, null, 1));
for (const r of results) console.log(`${r.size} 文字x${r.text}: 店${r.stops}+${r.unconf} 次${r.nextShown} 重なり${r.overlap.length} はみ出し${r.overflow.length} 小${r.small.length} 外${r.offscreen.length} 誤り${r.errors.length}`, [...r.overlap, ...r.overflow, ...r.small, ...r.offscreen, ...r.errors].slice(0, 6).join(" | "));
console.log(JSON.stringify(flows, null, 1));
