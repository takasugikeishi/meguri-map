# data-svc（担当A 店データ）

店の台帳・品揃えの台帳・メーカー公式の設置店を返す HTTP API。`127.0.0.1:8741` だけで待ち受ける（docs/CONTRACTS.md）。
依存は Python 3.11 の標準ライブラリだけ（台帳を作る時だけ `duckdb`、OSM の抜き出しに `osmium`）。

## 起動

```powershell
python data-svc/server.py
```

`MEGURI_DATA_PORT` で番号、`MEGURI_PLACES_DB` で台帳ファイル、`MEGURI_DATA` で品揃えの台帳の置き場を変えられる。

## 台帳を作る（初回だけ。大きい元データは `_bulk/`、git に入れない）

| 順 | コマンド | 結果（2026-11-28 実測） |
|---|---|---|
| 1 | `python data-svc/fetch_overture_kanto.py` | Overture 2026-11-18.0 の関東（lng 138.3–140.95, lat 34.85–37.2）1,132,988 件、71.8MB、38 秒 |
| 2 | `curl -L https://download.geofabrik.de/asia/japan/kanto-latest.osm.pbf -o _bulk/osm/kanto-20261127.osm.pbf` | 526MB |
| 3 | `python data-svc/osm_extract.py` | 名前つきの shop/amenity/leisure/tourism/vending 364,863件 → `_bulk/osm/kanto_shops.parquet`、75 秒（DuckDB ST_ReadOSM。pyosmium の FileProcessor は Windows で 504MB 読んだ所から進まなかった） |
| 4 | `python data-svc/build_places_db.py` | `_bulk/places.sqlite` 1,497,851件（Overture 1,132,988＋OSM 364,863）、436MB。範囲索引 R*Tree ＋ 名前の部分一致 FTS5 trigram。**API サーバーを止めてから実行**（Windows では開いている台帳を差し替えられない。`timeout python server.py` を背景で止めても python 本体が残ることがあるので、残りを確かめて止める） |

書き込みの前に空きを確認する（空き − 見積もり が 20GB 未満なら中止。1 は自分で確かめて止まる）。

## API

| | |
|---|---|
| `GET /places/search?q=&lat=&lng=&radius_m=&limit=` | `[{id, name, lat, lng, category, source, distance_m}]`。lat/lng があれば近い順。q は3文字以上で全文索引、2文字以下は LIKE |
| `GET /places/{id}` | 店1件＋`evidence[]`。id は `ovt:<Overture id>`・`osm:n<id>`/`osm:w<id>`・`bandai:<shop_code>` |
| `POST /evidence` | `{place_id, item, kind, url, checked_at, result}` を `data/evidence.jsonl` に追記。同じ (店, 品, URL, 確認日) は重ねない |
| `GET /maker/shops?maker=bandai&lat=&lng=&q=` | q が商品名なら、公式の商品検索 → その商品の設置店（距離つき）。各店に出典 URL（商品ページ）と確認日。同時に品揃えの台帳へ `maker_official / present` を記録。q なしなら地点の周りの設置店。`refresh=1` で取り直し |
| `GET /health` | 台帳の件数 |

メーカー公式への問い合わせは必要な時だけ。同じホストへは3秒以上あけ、同じ問い合わせは12時間 `data/maker_cache/` から返す。

### メーカー公式の取り込み口（2026-11-28 に実際の応答で確認）
- バンダイ「ガシャポンどこ？」: 商品検索 `GET gashapon.jp/products/result.php?free=` → `detail.php?jan_code=<16桁>`。設置店 `POST gashapon.jp/shop/leaflet/getShopProducts.php`（product_code = jan_code の先頭13桁）。地点の周り `POST .../getShops.php`。店ページ `shop/shop.php?shop_code=`。※ `shop/leaflet/result.php` は 404 ページだった。
- タカラトミーアーツ「ガチャ」: 商品ページ `takaratomy-arts.co.jp/items/item.html?n=<番号>` の「この商品の取扱店舗」は、免責（売り切れの可能性・全店未掲載・予告なく変更）への「同意する」を押してから `items/shoplist.html?shohincd=<JAN>` に移る作り。規約の同意にあたるので取得していない（API は `status: blocked_consent` を返す）。

## 確かめた結果（2026-11-28）

- `python data-svc/test_api.py`（一時台帳・ポート18741。外部へは問い合わせない）: 12 項目すべて PASS（OSM を足した台帳でも再実行して PASS）。秋葉原 800m の「ガシャポン」検索 15〜22ms。OSM 由来の「ガシャポン横丁」（osm:n12435639807）も名前検索で出る。
- 実際の公式へ: `GET /maker/shops?maker=bandai&lat=35.6984&lng=139.7731&q=ポンデクルール ちいかわ` → 商品「ポンデクルール ちいかわ マルチカラーパウダー」（jan 4582770137750000）、設置店 100 件。最寄りは「ガシャポンバンダイオフィシャルショップ秋葉原店」76m、出典 `https://gashapon.jp/products/detail.php?jan_code=4582770137750000`、確認日 2026-11-28T08:09:28+09:00。`GET /places/bandai:S90000835` でその根拠が返る。
- 同じく「ちいかわ ふわふわフロッキードール」は公式の応答が `status:true` で設置店 0 件（取り込みの誤りではなく公式の結果）。

## 網羅度（docs/coverage-checklist.md に詳細）
`python tools/coverage_overture.py`（元の規則）と `python data-svc/coverage_classify.py`（売場そのもの／施設／欠けの3段）。結果 JSON は `data/coverage/`。
