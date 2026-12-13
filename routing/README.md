# routing/ — 担当B 経路計算（電車＋徒歩、課金なし・手元で計算）

`POST http://127.0.0.1:8742/route` で、複数の店を順に回る経路（各区間の発着時刻・所要・乗換）を返す。

## 仕組み

```
POST /route ──> routing/server.py (127.0.0.1:8742, Python 標準ライブラリだけ)
                   │ 区間ごとに /api/v6/plan
                   ▼
                MOTIS v2.11.4 (127.0.0.1:8743, 最初の要求で起動・15分使われなければ停止)
                   ├─ 時刻表: 都営地下鉄・荒川線・日暮里舎人ライナー（実時刻）, 都営バス（実時刻）,
                   │          その他の鉄道（OSM の路線から作った推定時刻）
                   └─ 徒歩: OpenStreetMap 関東（乗換の徒歩と駅⇔店の徒歩）
```

### エンジンに MOTIS を選んだ理由（OpenTripPlanner ではなく）

| | MOTIS 2 | OpenTripPlanner 2 |
|---|---|---|
| この PC で動かす準備 | 公式の Windows 版 `motis-windows.zip`（52MB）を展開するだけ | Java 21 か Docker が要る（この PC は Java 無し、Docker は起動していない: 2026-11-28 確認） |
| 待機中のメモリ | データをファイルに写像して使う C++ 製（実測は下の「常駐」） | JVM のヒープを常に数GB 持つ（参考記事は `-Xmx8G`） |
| 入力 | GTFS ＋ OSM（OTP と同じ） | GTFS ＋ OSM |

同じ GTFS＋OSM を読むので、あとで OTP に替えることもできる。

## 時刻表データの網羅（東京23区の鉄道・2026-11-28 に取得して確認）

ODPT のカタログ（ckan.odpt.org）の各データセットのライセンス欄と、`api-public.odpt.org`（登録なし）からの実際のダウンロードで確かめた。
GTFS データリポジトリ（gtfs-data.jp、登録なし）は全 545 件のうち関東（埼玉・千葉・東京・神奈川）の 47 件がすべてバス・乗合タクシーで、鉄道は無い（`api.gtfs-data.jp/v2/files` の一覧で確認）。

| 事業者 | 登録なしで取れるか | ODPT 上の状態 | このエンジンでの扱い |
|---|---|---|---|
| 都営地下鉄（浅草・三田・新宿・大江戸）・都電荒川線・日暮里舎人ライナー | ○ `api-public.odpt.org/.../Toei-Train-GTFS.zip`（CC BY 4.0） | 公開 | **実時刻**（平日・土休日、2026-11-21〜2027-03-12） |
| 都営バス | ○ `.../ToeiBus-GTFS.zip`（CC BY 4.0） | 公開 | **実時刻** |
| 東京メトロ | × | 基本ライセンス（開発者登録で取れる） | 推定時刻 |
| りんかい線（TWR）・つくばエクスプレス（MIR）・多摩モノレール・横浜市営地下鉄 | × | 基本ライセンス（開発者登録で取れる） | 推定時刻 |
| JR東日本・京王・東武・相鉄 | × | 「オープンデータチャレンジ限定ライセンス」（チャレンジ期間・参加登録のみ） | 推定時刻 |
| 小田急・西武・京急・東急・ゆりかもめ | × | 列車時刻表のデータセットが無い（駅時刻表・路線・駅のみ） | 推定時刻 |
| 京成・北総・東京モノレール | × | 鉄道のデータセットが見当たらない | 推定時刻 |

**推定時刻とは**: OSM の路線（PTv2 の route リレーション）の駅順から、駅間の直線距離×1.1 を巡航速度（地下鉄 50km/h・一般の鉄道 55km/h）で割り、停車 45 秒を足した走行時間で、05:00〜24:30 に等間隔（山手線 4 分、主要路線・地下鉄 5 分、JR その他 8 分、私鉄各停 10 分、急行・快速 15 分）の列車を並べたもの。実際の時刻ではない。API の各区間・各乗車に `estimated: true` が付き、`summary` に「（推定時刻）」と出る。
特急・新幹線（指定席）は巡りの足にしないので入れていない。

### ODPT の開発者登録で増えるもの（管理役に報告済み）

開発者登録（無料・アカウント作成が要るのでエージェントはしない）をすると、東京メトロ全線・りんかい線・つくばエクスプレス・多摩モノレールが**実時刻**になる（基本ライセンス）。23区で推定のまま残るのは JR東日本と私鉄各社。JR東日本・京王・東武・相鉄は「チャレンジ限定」で、チャレンジ期間外は使えない。

京王井の頭線は OSM の路線に駅の並びが無い向きがあり、片方向だけ入っている（`_bulk/routing/gtfs/osm_est/_report.json` の `skip_no_stops`）。

## 起動方法

データは `_bulk
outing\`（git に入れない）。2026-11-28 にこの手順で作った。

### 1. データの用意（初回と、時刻表の更新時だけ）

書く量: 取り込み結果 `work/data` が約 0.9GB、元データ約 0.6GB。始める前に C: の空きを見て、空き − 2GB が 20GB 未満なら始めない。

```powershell
$B = "$PSScriptRoot\..\_bulk\routing"
New-Item -ItemType Directory -Force "$B\dl\motis","$B\dl\osm","$B\dl\gtfs","$B\gtfs\toei","$B\gtfs\toei_bus","$B\work" | Out-Null
curl.exe -L -o "$B\dl\motis\motis-windows.zip" https://github.com/motis-project/motis/releases/download/v2.11.4/motis-windows.zip
curl.exe -L -o "$B\dl\osm\kanto-latest.osm.pbf" https://download.geofabrik.de/asia/japan/kanto-latest.osm.pbf
curl.exe -L -o "$B\dl\gtfs\toei-train.zip" https://api-public.odpt.org/api/v4/files/Toei/data/Toei-Train-GTFS.zip
curl.exe -L -o "$B\dl\gtfs\toei-bus.zip" https://api-public.odpt.org/api/v4/files/Toei/data/ToeiBus-GTFS.zip
Expand-Archive -Force "$B\dl\motis\motis-windows.zip" "$B\motis"
Expand-Archive -Force "$B\dl\gtfs\toei-train.zip" "$B\gtfs\toei"
Expand-Archive -Force "$B\dl\gtfs\toei-bus.zip" "$B\gtfs\toei_bus"
# 推定時刻の GTFS（pyosmium が要る。routing\.venv に入れた: python -m venv routing\.venv; routing\.venv\Scripts\pip install osmium）
routing\.venv\Scripts\python routing\tools\osm_rail_gtfs.py "$B\dl\osm\kanto-latest.osm.pbf" "$B\gtfs\osm_est"
Copy-Item routing\motis\config.yml "$B\work\config.yml"
Push-Location "$B\work"; ..\motis\motis.exe import -c config.yml -d data; Pop-Location   # 最大メモリ 3.7GB
```

都営の時刻表は期間つき（地下鉄 2026-11-21〜2027-03-12）。期間が切れる前に 2 行目の GTFS を取り直して import をやり直す。MOTIS は今日から 120 日分を読む（`num_days: 120`）。

### 2. API の起動

```powershell
Start-Process -WindowStyle Hidden pythonw -ArgumentList "-X","utf8","routing\server.py"
```

ログは `_bulk\routing\work\api.log`（API）と `motis-server.log`（MOTIS）。

`127.0.0.1:8742` で待ち受ける（Python 標準ライブラリだけ）。MOTIS（`127.0.0.1:8743`）は最初の `/route` で窓を出さずに起動し、15 分使われなければ止める（`MEGURI_MOTIS_IDLE_S` で秒数を変えられる。0 で止めない）。

## API

`POST /route`（docs/CONTRACTS.md の形に、項目を足した）

| 入力 | |
|---|---|
| `stops` | `[{lat, lng, name?, stay_s?}]` 2 つ以上。`stay_s` はその店にいる秒数（次の区間の出発を遅らせる） |
| `depart_at` | ISO 8601。時差が無ければ日本時間。省略で今 |
| `modes` | `["walk","transit"]`（既定）か `["walk"]` |

| 出力 `legs[]` | |
|---|---|
| `from` / `to` | 入力の店 |
| `mode` | `transit` / `walk` / `none`（経路なし） |
| `depart` / `arrive` / `duration_s` | 区間の出発・到着（日本時間）と所要秒 |
| `wait_s` / `transfers` | 店を出られる時刻から出発までの待ち秒、乗換回数 |
| `summary` | 「徒歩1分 → JR山手線 池袋→高田馬場 4分（推定時刻） → …」 |
| `estimated` | 推定時刻の乗車を含むか |
| `steps[]` | 徒歩・乗車ごとの `{mode, vehicle, line, agency, headsign, from, to, depart, arrive, duration_s, distance_m, estimated}` |
| `google_maps_url` | 当日のナビ用（無料の Google Maps URLs。スマホの Google マップが開く） |

`total_s`（最初の出発時刻から最後の到着まで）、`sources`（出典）、`elapsed_ms`。`GET /health` → `{ok, motis}`。入力の誤りは 400、MOTIS の失敗は 502。

## 確かめた結果（2026-11-28、この PC で実行）

`python routing\tools\try_route.py 2026-12-05T10:00:00+09:00`（秋葉原駅前 → 池袋駅東口（30 分滞在）→ 中野ブロードウェイ、土曜 10:00 発）:

```
秋葉原駅前 → 池袋駅東口: 10:03発 10:24着 21分（乗換1回）
    10:03→10:04 徒歩 秋葉原駅前→秋葉原
    10:04→10:05 JR中央・総武緩行線（東日本旅客鉄道） 秋葉原→御茶ノ水 [推定時刻]
    10:05→10:09 徒歩 御茶ノ水→御茶ノ水
    10:11→10:23 東京メトロ丸ノ内線（東京地下鉄） 御茶ノ水→池袋 [推定時刻]
    10:23→10:24 徒歩 池袋→池袋駅東口
池袋駅東口 → 中野ブロードウェイ: 10:55発 11:23着 28分（乗換1回）
    10:55→11:03 徒歩 池袋駅東口→池袋
    11:03→11:07 JR山手線（東日本旅客鉄道） 池袋→高田馬場 [推定時刻]
    11:07→11:11 徒歩 高田馬場→高田馬場
    11:11→11:17 東京メトロ東西線 通勤快速（東京地下鉄） 高田馬場→中野 [推定時刻]
    11:17→11:23 徒歩 中野→中野ブロードウェイ
合計 83分 / 応答 5204ms
```

応答の JSON（1 区間目の先頭 2 つの `steps` だけ）:

```json
{
 "legs": [
  {
   "from": {"name": "秋葉原駅前", "lat": 35.69836, "lng": 139.77311},
   "to": {"name": "池袋駅東口", "lat": 35.72977, "lng": 139.71129, "stay_s": 1800},
   "mode": "transit",
   "depart": "2026-12-05T10:03:00+09:00",
   "arrive": "2026-12-05T10:24:00+09:00",
   "duration_s": 1260,
   "wait_s": 180,
   "transfers": 1,
   "summary": "徒歩1分 → JR中央・総武緩行線 秋葉原→御茶ノ水 1分（推定時刻） → 徒歩4分 → 東京メトロ丸ノ内線 御茶ノ水→池袋 12分（推定時刻） → 徒歩1分",
   "estimated": true,
   "steps": [
    {"mode": "walk", "vehicle": "徒歩", "line": "", "agency": "", "headsign": "", "from": "秋葉原駅前", "to": "秋葉原",
     "depart": "2026-12-05T10:03:00+09:00", "arrive": "2026-12-05T10:04:00+09:00", "duration_s": 60, "distance_m": 47, "estimated": false},
    {"mode": "transit", "vehicle": "電車", "line": "JR中央・総武緩行線", "agency": "東日本旅客鉄道", "headsign": "三鷹", "from": "秋葉原", "to": "御茶ノ水",
     "depart": "2026-12-05T10:04:00+09:00", "arrive": "2026-12-05T10:05:00+09:00", "duration_s": 60, "distance_m": 0, "estimated": true}
   ],
   "google_maps_url": "https://www.google.com/maps/dir/?api=1&origin=35.69836%2C139.77311&destination=35.72977%2C139.71129&travelmode=transit"
  }
 ],
 "total_s": 4980,
 "depart_at": "2026-12-05T10:00:00+09:00",
 "elapsed_ms": 171
}
```

`python routing\tools\check_cases.py`:

| ケース | 結果 |
|---|---|
| 都営（実時刻）新宿西口駅 → 大門駅、金曜 14:00 | 14:02 発 14:30 着 28 分、`estimated: false`。「徒歩2分 → 大江戸線 新宿西口→都庁前 2分 → 徒歩2分 → 大江戸線 都庁前→大門 18分 → 徒歩2分」。応答 129ms |
| 徒歩だけ 秋葉原駅前 → 末広町駅 | 10:00 発 10:08 着、`mode: walk`。応答 6ms |
| 停留所 1 つ | HTTP 400 `stops は2つ以上` |

応答時間: MOTIS 起動直後の最初の要求 5.2 秒（MOTIS の起動そのものは 1.0 秒）、2 回目以降の同じ 2 区間は 171ms。

## 常駐（メモリ・CPU、2026-11-28 に測定）

| プロセス | 待機中のメモリ（working set） | 待機 30 秒間の CPU |
|---|---|---|
| `server.py`（8742） | 24MB | 0.00 秒 |
| MOTIS（8743、要求のあと） | 351MB | 0.00 秒 |
| MOTIS の取り込み（import、初回だけ） | 最大 3,693MB | — |

無使用での停止: `MEGURI_MOTIS_IDLE_S=60` で起動して 1 回計算 → 117 秒後に `/health` が `motis: false`（MOTIS が終了）→ 次の `/route` で MOTIS が 1.0 秒で起動し直し、同じ経路（合計 83 分）を返した。既定は 900 秒。止まっている間に残るのは `server.py` の 24MB だけ。

