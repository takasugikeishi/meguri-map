// ランチャーのアイコン（192px の PNG）を、SVG から headless Chromium で描いて res/mipmap-xxxhdpi/ic_launcher.png に書く。
// 図: 青緑の角丸の四角に、白い線で「順路（点をつなぐ線）と行き先の印」。
import { chromium } from "../web/tools/node_modules/playwright-core/index.mjs";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192" width="192" height="192">
<rect width="192" height="192" rx="44" fill="#0f5c57"/>
<g fill="none" stroke="#fff" stroke-width="10" stroke-linecap="round" stroke-linejoin="round">
<path d="M48 142 C 62 112, 92 124, 100 100 S 128 72, 140 60"/>
<circle cx="48" cy="142" r="12" fill="#0f5c57"/>
<path d="M140 92s-22-19-22-37a22 22 0 0 1 44 0c0 18-22 37-22 37z" fill="#0f5c57"/>
<circle cx="140" cy="55" r="7" fill="#fff" stroke="none"/>
</g></svg>`;
const exe = path.join(os.homedir(), "AppData/Local/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-win64/chrome-headless-shell.exe");
const b = await chromium.launch({ executablePath: exe });
const p = await b.newPage({ viewport: { width: 192, height: 192 } });
await p.setContent(`<html><body style="margin:0;background:transparent">${svg}</body></html>`);
const out = path.join(here, "res/mipmap-xxxhdpi/ic_launcher.png");
fs.mkdirSync(path.dirname(out), { recursive: true });
await p.locator("svg").screenshot({ path: out, omitBackground: true });
await b.close();
console.log(out, fs.statSync(out).size);
