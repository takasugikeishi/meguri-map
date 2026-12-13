// 地図の文字（グリフ、SIL OFL）とアイコン画像（MIT の tangrams/icons 由来）を protomaps/basemaps-assets から取り、
// _bulk/tiles/fonts と _bulk/tiles/sprites に置く。漢字・かなは MapLibre の localIdeographFontFamily で端末の字体を使うので、
// ここで取るのはラテン文字などの範囲だけで足りる（無い範囲は 404 で、書かない）。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../../../../_bulk/tiles");
const base = "https://protomaps.github.io/basemaps-assets";

async function get(url, file) {
  if (fs.existsSync(file)) return "skip";
  const r = await fetch(url);
  if (!r.ok) return r.status;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  return 200;
}

for (const f of ["light.json", "light.png", "light@2x.json", "light@2x.png"])
  console.log(f, await get(`${base}/sprites/v4/${f}`, path.join(root, "sprites/v4", f)));
console.log("OFL", await get("https://raw.githubusercontent.com/protomaps/basemaps-assets/main/fonts/OFL.txt", path.join(root, "fonts/OFL.txt")));

let ok = 0;
for (const font of ["Noto Sans Regular", "Noto Sans Medium", "Noto Sans Italic"]) {
  const ranges = [];
  for (let s = 0; s < 65536; s += 256) ranges.push(`${s}-${s + 255}`);
  for (let i = 0; i < ranges.length; i += 16) {
    const res = await Promise.all(ranges.slice(i, i + 16).map((r) =>
      get(`${base}/fonts/${encodeURIComponent(font)}/${r}.pbf`, path.join(root, "fonts", font, `${r}.pbf`))));
    ok += res.filter((x) => x === 200 || x === "skip").length;
  }
}
console.log("glyph files", ok);
