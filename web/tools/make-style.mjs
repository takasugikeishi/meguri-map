// 背景の地図の見た目（MapLibre の style）を、@protomaps/basemaps（BSD-3、意匠は CC0）から作り、web/map/style.json に書く。
// タイル・文字・アイコン画像の URL は「/tiles/…」の相対で書き、画面（app.js）が読み込む時に自分のアドレスを付ける。
import { layers, namedFlavor } from "@protomaps/basemaps";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const flavorName = process.argv[2] || "light";
const flavor = namedFlavor(flavorName);
const style = {
  version: 8,
  glyphs: "/tiles/fonts/{fontstack}/{range}.pbf",
  sprite: `/tiles/sprites/v4/${flavorName}`,
  sources: {
    protomaps: {
      type: "vector",
      tiles: ["/tiles/kanto/{z}/{x}/{y}.mvt"],
      minzoom: 0,
      maxzoom: 15,
      bounds: [138.4, 34.85, 140.9, 37.2],
      attribution: '<a href="https://github.com/protomaps/basemaps">Protomaps</a> © <a href="https://openstreetmap.org/copyright">OpenStreetMap</a>',
    },
  },
  layers: layers("protomaps", flavor, { lang: "ja" }),
};
const out = path.resolve(here, "../map/style.json");
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(style));
console.log(`${out} layers=${style.layers.length} bytes=${fs.statSync(out).size}`);
