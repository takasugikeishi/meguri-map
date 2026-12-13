// Protomaps の日次ビルド（OSM 由来、ODbL）から、範囲を決めてベクタータイルを切り出し、
// _bulk/tiles/<name>/{z}/{x}/{y}.mvt（展開済み）に書く。途中で止めても、既にあるタイルは飛ばして続きから。
// 使い方: node extract-tiles.mjs --build 20261127 --bbox 138.4,34.85,140.9,37.2 --maxzoom 15 --name kanto [--count]
import { PMTiles, FetchSource } from "pmtiles";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, arr) => {
  if (v.startsWith("--")) a.push([v.slice(2), arr[i + 1]?.startsWith("--") || arr[i + 1] === undefined ? true : arr[i + 1]]);
  return a;
}, []));
const build = args.build || "20261127";
const [w, s, e, n] = (args.bbox || "138.4,34.85,140.9,37.2").split(",").map(Number);
const maxz = Number(args.maxzoom ?? 15);
const name = args.name || "kanto";
const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(args.out || path.join(here, "../../../../../_bulk/tiles", name));
const conc = Number(args.concurrency || 24);

const lon2x = (lon, z) => Math.floor(((lon + 180) / 360) * 2 ** z);
const lat2y = (lat, z) => {
  const r = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
};
const jobs = [];
for (let z = 0; z <= maxz; z++) {
  for (let x = lon2x(w, z); x <= lon2x(e, z); x++)
    for (let y = lat2y(n, z); y <= lat2y(s, z); y++) jobs.push([z, x, y]);
}
console.log(`tiles=${jobs.length} out=${out}`);
if (args.count) process.exit(0);

const pm = new PMTiles(new FetchSource(`https://build.protomaps.com/${build}.pmtiles`));
const header = await pm.getHeader();
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "meta.json"), JSON.stringify({
  source: `https://build.protomaps.com/${build}.pmtiles`, build, bbox: [w, s, e, n], minzoom: 0, maxzoom: maxz,
  license: "ODbL (OpenStreetMap Produced Work)", attribution: "Protomaps © OpenStreetMap",
  tileType: header.tileType, extracted_at: new Date().toISOString(),
}, null, 2));

let done = 0, bytes = 0, empty = 0, skipped = 0, i = 0;
const t0 = Date.now();
async function worker() {
  while (i < jobs.length) {
    const [z, x, y] = jobs[i++];
    const f = path.join(out, String(z), String(x), `${y}.mvt`);
    if (fs.existsSync(f)) { skipped++; done++; continue; }
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await pm.getZxy(z, x, y);
        if (r && r.data) {
          fs.mkdirSync(path.dirname(f), { recursive: true });
          const buf = Buffer.from(r.data);
          fs.writeFileSync(f + ".part", buf);
          fs.renameSync(f + ".part", f);
          bytes += buf.length;
        } else empty++;
        break;
      } catch (err) {
        if (attempt >= 5) { console.error(`fail ${z}/${x}/${y}: ${err.message}`); break; }
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
    done++;
    if (done % 2000 === 0) {
      const sec = (Date.now() - t0) / 1000;
      console.log(`${done}/${jobs.length} ${(bytes / 1e6).toFixed(0)}MB empty=${empty} skipped=${skipped} ${sec.toFixed(0)}s`);
    }
  }
}
await Promise.all(Array.from({ length: conc }, worker));
console.log(`done ${done}/${jobs.length} ${(bytes / 1e6).toFixed(1)}MB empty=${empty} skipped=${skipped} ${((Date.now() - t0) / 1000).toFixed(0)}s`);
