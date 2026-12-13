# 担当の分け方とつなぎ目の取り決め（2026-11-28、管理役が書く。変える時は管理役に報告）

設計は `docs/DESIGN.md`。Android の画面・操作・性能は共通の台帳 開発台帳ドキュメント に従う。
方針: 課金しない。OSS で近道する（自作より既存の OSS を組み合わせる。参照は `OSS_REFERENCE\`（ローカルの参照用フォルダ）、コードの複製はしない）。

## 担当（1担当 = 1セッション = 1ブランチ）
| 担当 | 持ち場（このフォルダ以外は書かない） | 出すもの |
|---|---|---|
| A 店データ | `data-svc/`、`data/`（大きい元データは git に入れない） | 店の台帳と品揃えの台帳、検索の HTTP API（ポート 8741） |
| B 経路計算 | `routing/` | 乗換・徒歩の経路の HTTP API（ポート 8742） |
| C 地図画面 | `web/`、`android/` | PC とスマホで同じ画面（ブラウザ）と、Android の殻アプリ |
| D サーバーとAI | `server/`、`prompt/` | 入口のサーバー（ポート 8740）、Claude Code の起動、プラン生成 |
| 管理役 | `docs/`、`HANDOFF.md`、統合 | 取り決め・統合・実機確認 |

## ポートと待ち受け
- 8740 入口（D）。PC は `http://127.0.0.1:8740/`、スマホは Tailscale のアドレス。127.0.0.1 と Tailscale のアドレスだけで待ち受ける（Explain-Desk と同じ）。
- 8741 店データ（A）、8742 経路（B）は 127.0.0.1 だけ。画面は D を通して呼ぶ（D が `/api/places/*` → 8741、`/api/route/*` → 8742 に中継）。
- 地図タイル（C が用意）は D が `/tiles/` で配る。

## API（JSON。座標は WGS84、lat/lng の名前つき）
- A `GET /places/search?q=&lat=&lng=&radius_m=&limit=[&sort=match|exact][&expand=1]` → `[{id, name, lat, lng, category, source}]`。`sort=match` は入力中の候補用で、名前の完全一致 → 前方一致 → 部分一致、同じ段では駅が先、その後は近い順。`expand=1` は種類の言葉を名前の言い換えと category に広げる（data-svc の WORDS 表、送信した単語の即時検索用）。`sort=exact` は名前の完全一致を先、その後は近い順
- A `GET /places/{id}` → 店1件と、その店の品揃えの記録 `evidence[]`。Overture の店には、値がある時だけ `website`・`phone`・`contact_source: "overture"` が付く（`_bulk/places_contact.sqlite`、`python data-svc/build_contacts_db.py` で作る。無ければ付かない）
- A `POST /evidence` `{place_id, condition, kind: "official_listing"|"official_site"|"sns"|"open_data"|"field", source_id, url, checked_at, result: "present"|"absent"|"soldout"|"open"|"closed"|"held"|"other", note}` → 保存（根拠の台帳。`condition` は依頼の条件を文で持つ。題材を問わない。旧名 `item`・`maker_official`・`shop_official` は読み込み時に新名へ写す）
- A `GET /sources` → 取り込み口（情報源の部品）の一覧 `[{id, title, topic, url}]`。`GET /sources/{id}/search?q=&lat=&lng=` → その情報源の結果を正規化したもの（出典 URL つき）。ガシャポンどこ？は `bandai-gashapon` という1部品。旧 `GET /maker/shops` はこの写しとして残してよい
- A `GET /profile`・`PUT /profile` → 好みの台帳（趣味・考え・過去の評価。ユーザーが画面で見て直せる）。保存は `data/profile.json`
- B `POST /route` `{stops:[{lat,lng}], depart_at, modes:["walk","transit"]}` → `{legs:[{from,to,mode,depart,arrive,duration_s,summary}], total_s}`
- D `POST /api/plan` `{request: "依頼文", origin:{lat,lng}, depart_at}` → SSE で進み具合、最後に `plan` を送る
- `plan` の形: `{id, title, stops:[{place_id, name, lat, lng, status:"confirmed"|"unconfirmed", evidence[], arrive, depart}], legs:[...], created_at}`。保存は `data/plans/<id>.json`（D）。

## 「確定」の定義（DESIGN.md と同じ）
順路に入るのは、依頼の条件を満たす `evidence`（`official_listing` / `official_site` / `sns` / `open_data` / `field`）が出典 URL と確認日つきで1つ以上ある行き先だけ。他は `unconfirmed`。

## 題材を決め打ちしない（2026-11-28 ユーザー指示）
ガシャポン巡りも、お出かけプランも一例（2026-11-28 ユーザー「お出かけプランについてもあくまで一例です」）。依頼は地図を使うこと全般（プラン作り・場所の調べもの・比較・記録など）で、必要なデータの種類も答えの形（順路・候補の一覧・地図上の印だけ等）も依頼ごとに変わる。`plan` の `legs` は空でもよく、順路を作らない答え（候補を地図に並べるだけ等）も同じ形で返す。コード・指示文・画面の文言・アイコンに特定の題材（ガチャ・品揃え・売り切れ等）を決め打ちしない。題材ごとの部分は A の取り込み口の部品と、D の指示文の中の「情報源の選び方」に閉じ込める。

## 共通
- 大きい元データ（Overture・OSM・GTFS・タイル）は `_bulk\`（git に入れない）。書き込む前に空きを確かめ、空き − 見積もりが 20GB 未満なら始めない。
- 前景のコマンドには timeout。常駐は背景で。ユーザーの画面に窓を出さない。
- 各担当は自分のフォルダに `README.md`（起動方法・確かめた結果）を置く。
