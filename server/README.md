# 入口サーバーと AI（担当D）

ポート 8740 の入口。Node 24 の標準モジュールだけで動く（npm の依存なし）。土台は Explain-Desk の `server.mjs` と同じ仕組み（公式の claude を起動し stream-json を SSE で逐次転送、127.0.0.1 と Tailscale のアドレスだけで待ち受け、Tailscale は 10 秒ごとに見直し）。

## 起動

```powershell
node server/server.mjs
```

PC は `http://127.0.0.1:8740/`、スマホは `http://<PC の Tailscale アドレス>:8740/`。起動すると待ち受けたアドレスを表示する。

| 環境変数 | 既定 | 意味 |
|---|---|---|
| `MEGURI_PORT` | 8740 | 待ち受けポート |
| `MEGURI_MOCK` | `auto` | `auto`: A・B がつながらない時だけ見本を返す / `on`: 常に見本 / `off`: 見本を出さず 502 |
| `MEGURI_PLACES_PORT` / `MEGURI_ROUTE_PORT` | 8741 / 8742 | A・B の場所（127.0.0.1） |
| `MEGURI_WEB` | `<repo>/web` | 画面（C）の置き場 |
| `MEGURI_TILES` | `<repo>/_bulk/tiles` | 地図タイルの置き場（`/tiles/` で配る。Range 対応なので `.pmtiles` も可） |
| `MEGURI_MODEL` / `MEGURI_EFFORT` | `sonnet` / `medium` | プラン生成の Claude |
| `MEGURI_STAY_MIN` | 15 | 順路の答えで、1か所の滞在（分）。到着・出発の目安に使う |
| `MEGURI_PLAN_TIMEOUT_MS` | 1200000 | プラン生成の上限（20分） |

## 道（API）

| 道 | 中身 |
|---|---|
| `GET /api/health` | A・B の起動状況、見本の切り替え、画面・タイルの有無 |
| `/api/places/*`、`/api/profile`、`/api/sources*` | 127.0.0.1:8741（A）へ中継（場所の台帳・好みの台帳・取り込み口）。A が無い時、または A に `/profile`・`/sources` がまだ無い（404）時は見本（見出し `x-meguri-mock: 1`） |
| `/api/route/*`、`POST /api/route` | 127.0.0.1:8742 へ中継（`POST /api/route` → B の `/route`）。B が無い時は徒歩の概算（直線距離×1.3、時速 4.5km、`mock: true`） |
| `GET /api/geocode?q=住所` | 国土地理院の住所検索（無料・キー不要）で座標 |
| `POST /api/plan` | `{request, origin:{lat,lng}, depart_at, plan_id?}` → SSE。依頼の種類は問わない（順路・比べる・地図に印）。`plan_id` を付けると、その答えの Claude の会話を `--resume` で続けて作り直す |
| `GET /api/plans` | 保存したプランの一覧（新しい順） |
| `GET /api/plans/:id` | プラン1件（`data/plans/<id>.json`）。PC とスマホで同じものを開ける |
| `GET /api/plans/:id/live` | 作成中のプランの SSE につなぎ直す（最初からの出来事を送り直す。終わって 10 分は残る） |
| `/tiles/...` | 地図タイル |
| `/...` | `web/` の静的配信 |

### SSE の出来事
`start {id, request, origin, depart_at, revision}` → `progress {stage: research|wrapup|judge|route|arrange|profile, text}` → `tool {name, what, n}`（Claude が開いた検索・ページ）／`delta {t}`（Claude の文） → `plan {plan}` → `done {id, error}`。

### plan の形（CONTRACTS.md に足した項目つき。題材・依頼の種類を問わない）
- `answer_type`: `route`（順路）/ `list`（候補を並べて比べる）/ `map`（地図に印だけ）。Claude が依頼の文から選ぶ。`route` の時だけ B で順路を計算し、ほかは `legs` が空。
- `condition`: 依頼の条件を1文にしたもの。`profile_hints`: 依頼の文に書かれていた好み（好みの台帳に足したもの）。
- `stops[]`: 確定の場所（route は順路の順、ほかは出発地から近い順）→ 未確定の場所。各場所に `status`、`evidence[]`、`category`、`attributes[]`（比べる観点 `{name, value, url}`。出典 URL のある値だけ）、`arrive`・`depart`（route の確定の場所だけ）、`reasons[]`（未確定の理由）、`coord_source`（`places`=A の台帳 / `geocode`=国土地理院）。
- `evidence[]`: `{kind, condition, source_id?, url, checked_at, result, posted_at?, quote?, source_name?, url_check, http, quote_check, rejected?}`。kind は `official_listing` / `official_site` / `sns` / `open_data` / `field`（旧名 `maker_official`→`official_listing`、`shop_official`→`official_site` に読み替え）。result は `present`・`open`・`held` が条件を満たす側、`absent`・`soldout`・`closed` が満たさない側、`other`。`url_check` はサーバーが出典 URL を実際に開いた結果（`ok` / `blocked` / `dead`）。
- `legs[]`: `{from, to, depart, arrive, duration_s, parts[], mock?}`。`from`/`to` は `stops` の番号（`-1` は出発地）。`parts` は B の `legs` そのもの。
- `route_source`: `B`（B が計算）/ `mock`（見本の徒歩概算）/ `none`（順路を作らない答え、または確定の場所が無い）。

## 「確定」の判定（Claude に任せず、サーバーが機械的に行う。`plan.mjs` の `judge`）
1. Claude（`prompt/plan-system.md`、答えの形は `prompt/plan-schema.json`）が、依頼の種類（答えの形）と条件を決め、題材に合う情報源（公式の検索・一覧、公式サイト・SNS、公開データ、A の取り込み口）を選んで、候補の場所と根拠を集める。使える道具は WebSearch・WebFetch と、`node server/tools/meguri.mjs`（好みの台帳・場所の台帳・取り込み口・住所の座標）だけ。好みの台帳はサーバーが先に読んで依頼と一緒に渡す。
2. サーバーが根拠を1つずつ検査する: 種類が5種のどれかか、出典 URL があるか、確認日が今日以前か、field は A の台帳にあるか、出典 URL を実際に開いて 404・410・名前解決の失敗でないか、引用がその出典ページにあるか。
3. 有効な根拠に条件を満たす結果（present・open・held）が1つ以上あり、最新の根拠が満たさない側でなく、座標がある場所だけを `confirmed` にする。他は `unconfirmed`（理由つき）。
4. 座標は A の台帳の値か、出典に書かれた住所を国土地理院で引いた値だけ使う（Claude が書いた座標は使わない）。
5. `route` の答えだけ、確定の場所を出発地から近い順に並べ、区間ごとに B（無ければ見本）で所要時間を出す。
6. 有効な根拠は A の `POST /evidence` に新しい形（`condition`・`kind`・`source_id`・`note`=引用）で送って根拠の台帳に貯める（place_id のある場所だけ）。
7. A に好みの台帳がある時は、依頼（`history`）と `profile_hints`（`notes`）を足して `PUT /profile` する。

### 調べる段の上限
道具 45 回（`MEGURI_MAX_TOOLS`）か 8 分（`MEGURI_RESEARCH_MS`）を超えたら claude を止め、同じ会話を `--resume` して道具なしで「開いたページの根拠だけ」でまとめさせる（SSE に `progress {stage:"wrapup"}`）。

### 根拠の照合（サーバーが行う）
各根拠の出典 URL をサーバーが開き、Claude が写した `quote` がそのページの本文（HTML の札を外し NFKC・空白を除いた形）にあるかを照合する（`quote_check`: `found` / `not_found` / `unverifiable` / `missing`）。`found` でない根拠は外す。ログインが要る SNS のようにサーバーが読めないページは `unverifiable` で、根拠にならない。

## 確かめた結果（2026-11-28）

試験: `node --test server/test/judge.test.mjs` → 10 件通過（根拠なし・URL なし・確認日なし／未来・対象外の種類・404・台帳に無い現地の記録・最新が売り切れ・座標なし・言い換えた引用・読めない出典は未確定、そろえば確定で座標は国土地理院）。

見本の切り替え: A・B が無い間は `/api/places/search` が見本（`x-meguri-mock: 1`）、`/api/route` が徒歩の概算（`mock: true`）。`MEGURI_MOCK=off` では両方 502。`/api/plans/:id/live` で作成中の SSE に途中から入り直し、それまでの 54 件の出来事を受け直せた。

実際の依頼「秋葉原周辺で、ガシャポンの「ちいかわ」のカプセルトイがある店を回りたい」（出発 秋葉原駅、2026-11-28 14:00）:

| 回 | サーバーの版 | 道具 | 結果 | 分かったこと |
|---|---|---|---|---|
| 1 | 照合なし・上限なし | 97 回 | 確定 1・未確定 3 | 公式の店ページ（在庫○の行）と公式 X の入荷告知で1店確定。上限が無いと 15 分近くかかる |
| 上限試験 | 上限 8 回 | 9 回 → まとめ | 確定 2・未確定 1 | 打ち切り→`--resume` でまとめ→保存まで動いた。ただし Claude が「人気キーワード欄に載っている」だけで present にし、座標も Claude の値が使われた → 引用の照合と、座標を台帳・国土地理院だけにする修正を入れた |
| 2 | 照合あり・上限 45 | 45 回 → まとめ | 確定 0・未確定 5 | 第三者の在庫サイトしか見つけられず、全店が根拠なし。指示文に公式の店ページの在庫一覧の読み方を足した |
| 3 | 今の版 | 45 回 → まとめ | 確定 1・未確定 3 | 下の結果。A・B は起動済みで、本物の中継で通った |
| 作り直し | 今の版（`plan_id` で `--resume`） | 10 回 | 確定 1・未確定 2 | revision 2、82 秒。同じ会話の続きで、指定した2店を調べ直した |

3回目の結果（`server/examples/plan-akiba-chiikawa.json`、SSE の記録は `plan-akiba-chiikawa.sse.txt`）:
- SSE: `start` → `progress`（research → wrapup → judge → route）→ `tool` 45 件（公式の店ページ `gashapon.jp/shop/shop.php?shop_code=…&paging=…` を順に開いた）→ `delta` → `plan` → `done`。
- 確定: ガシャポンバンダイオフィシャルショップ秋葉原店（`bandai:S90000835`、座標は A の台帳）。根拠 `maker_official`、出典 https://gashapon.jp/shop/shop.php?shop_code=S90000835&paging=2 、確認日 2026-11-28、引用「ポンデクルール ちいかわ マルチカラーパウダー ガシャポン 500円」は出典ページで照合済み（`quote_check: found`）。到着 14:02・出発 14:17（B の計算で徒歩 2 分、Google マップの URL つき）。
- 未確定（理由「根拠が無い」）: ガシャポンのデパート秋葉原店、イエローサブマリン秋葉原店、ジョナサン秋葉原駅前。
- PC（127.0.0.1）と Tailscale のアドレス（100.x.x.x）の両方で `GET /api/plans/<id>` が同じプランを返した。

分かっている弱点:
- 調べる段は道具 45 回で打ち切ることが多い（約 7〜8 分）。公式の店ページを店ごと・ページごとに開くため。A の `GET /maker/shops`（未実装で 404）が品物ごとの設置店を返せば、Claude の道具の回数は大きく減る。
- 引用の照合は「その文がページにあるか」までで、在庫の印（〇・△・×）がどの商品の行のものかまでは見ていない。

### 題材と依頼の種類を決め打ちしない版で通した2件（2026-11-28）
A（8741）が止まっていた時に通したので、場所の台帳・好みの台帳・取り込み口は見本に落ち、Claude は公式サイトから探した。好みの台帳への書き込み（`PUT /profile`）は、A に台帳が無いので行われていない。B（8742）は起動していた。

| 依頼 | answer_type | 道具 | 所要 | 結果 |
|---|---|---|---|---|
| 雨の日に一人で楽しめる屋内の場所を、上野駅の周りで午後に2〜3か所回りたい | `route` | 25 回 | 250 秒 | 確定 3・未確定 0。B が順路を計算（徒歩 9分・5分・5分） |
| 東京駅の近くで、無料で入れる展望スペースを比べたい（開いている時間と場所を地図で見比べる） | `list` | 39 回 | 270 秒 | 確定 3・未確定 0。`legs` は空、各場所に比べる観点 4 つ（出典 URL つき） |

- 順路（`server/examples/route-ueno-rainy.json`）: 国立西洋美術館（ターナー展）→ 東京国立博物館（大徳寺展）→ 東京都美術館（オルセー美術館展）。根拠はどれも `official_site` で、会期（`held`）と開館時間（`open`）の文を公式の展示ページで照合済み（`quote_check: found`）。照合できなかった1件（休館日の文）は外された。
- 比べる（`server/examples/list-tokyo-observation.json`）: 東京ミッドタウン八重洲 5F テラス、KITTE ガーデン、新丸ビル ガーデンテラス。開いている時間の文を公式ページ（新丸ビルは千代田区の観光の公式一覧）で照合済み。「無料」だけの短い引用は `引用が無い・短すぎる` で外された。比べる観点（階数・眺望・閉館時間・閉鎖の条件など）は出典 URL つき。
- 依頼の文に書かれていた好み（`profile_hints`）は、2件とも依頼の言い換えだけが入った。
- PC（127.0.0.1）と Tailscale のアドレスの両方で `GET /api/plans/<id>` が 200。
