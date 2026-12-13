# web/ — 地図画面（担当C）

PC とスマホで同じ画面。担当D の入口サーバー（8740）が `/` で配る。地図タイル・文字・アイコン画像は D が `/tiles/` で `_bulk/tiles/` から配る（CONTRACTS.md）。

## 起動
- D と一緒に: D の `server/server.mjs` が `web/` と `_bulk/tiles/` を配る。
- 画面だけ（D が無い間）: `node web/tools/serve.mjs 8750` → `http://127.0.0.1:8750/`。配信元に `/api` が無い（404）ので、自動で見本（`web/mock/plan.json`）で動く。`?mock` を付けると D があっても見本。
- D に届かない時（通信エラー）は見本にせず、最後に開いたプランの写し（localStorage）を出し、送信ボタンを止める。

## 背景の地図（課金なし・自前配信）
| 部品 | 版 | ライセンス | 出典 |
|---|---|---|---|
| MapLibre GL JS（`vendor/maplibre/`） | 6.20.0 | BSD-3-Clause（`vendor/maplibre/LICENSE.txt`） | npm `maplibre-gl`、github.com/maplibre/maplibre-gl-js |
| 地図の見た目（`map/style.json`、`tools/make-style.mjs` で生成） | @protomaps/basemaps 5.7.2、flavor light、lang ja | コード BSD-3、意匠 CC0 | github.com/protomaps/basemaps README「Licensing and Attribution Guidelines」 |
| ベクタータイル（`_bulk/tiles/kanto/{z}/{x}/{y}.mvt`、git に入れない） | Protomaps 日次ビルド 20261127（v4.15.2）から関東 138.4,34.85〜140.9,37.2、z0〜15、81,289 枚 | ODbL（OpenStreetMap の Produced Work）。地図の隅に「Protomaps © OpenStreetMap」を表示（style の attribution） | docs.protomaps.com/basemaps/downloads、build.protomaps.com |
| 文字（`_bulk/tiles/fonts/Noto Sans {Regular,Medium,Italic}`） | basemaps-assets | SIL OFL（`_bulk/tiles/fonts/OFL.txt`） | github.com/protomaps/basemaps-assets |
| アイコン画像（`_bulk/tiles/sprites/v4/light*`） | basemaps-assets v4 | MIT（tangrams/icons 由来） | 同上 |

- 漢字・かなは MapLibre の `localIdeographFontFamily` で端末の字体を使う（グリフを配らない）。
- タイルの取り直し: `cd web/tools && npm install && node extract-tiles.mjs --build <YYYYMMDD> --name kanto`（途中で止めても続きから）。文字と画像: `node fetch-assets.mjs`。見た目: `node make-style.mjs light`。
- 2026-11-28 の取得: 都心の試し 158 枚 = 25MB・5 秒。関東 81,289 枚は約 17 分（C の空き 63GB、20GB 規則の内）。GitHub の pmtiles の実行ファイルは取得が止められたので、npm の `pmtiles`（BSD-3）で範囲読みして書く自作の切り出し（`extract-tiles.mjs`）にした。

## 画面の構造（文字の見出し・説明文は置かない。名前は aria-label だけ）
- 地図: 確定の店 = 濃い青緑の丸と番号、未確定 = 白地に薄い縁の丸（番号なし）、出発地 = 黒い輪。順路の線（徒歩は実線、電車は破線、通った区間は薄く）。次に行く店 = 橙の輪。記録すると丸の色が変わる（あった=緑、無かった=赤、売り切れ=灰）。
- 次の店のカード: 番号・店名・到着の目安・根拠（種類のアイコン＋確認日、古さで色: 7日以内=青緑、30日以内=黄土、それより古い=赤、無い／売り切れの根拠は打ち消し線）、大きな「次へ」（Google Maps URLs `https://www.google.com/maps/dir/?api=1&destination=lat,lng&travelmode=walking|transit`、出発地は省いて端末の現在地から）、記録の3つ（あった／無かった／売り切れ）。今の店を記録すると、次の未記録の店へ進む。
- 一覧: 区間（徒歩/電車のアイコンと分）→ 店の行。行を押すと選択（地図が店へ動く、出典リンク・記録が開く）。地図の印を押すと一覧の行を選ぶ。
- 依頼の欄: 左から「過去のプラン」（時計のアイコン）・入力・「作り直し」（回る矢印の切り替え。aria-pressed）・送信。
  - 新しい依頼が既定。送ると新しいプランになる（`plan_id` を送らない）。「作り直し」を押した時だけ表示中のプランの `plan_id` を送り、サーバーが同じ会話の続きとして作り直す（前の版はサーバーが history に残す）。作り直しは1回ごとに戻る。見本・PC につながらない時・作成中は押せない。
  - 出発地: 新しい依頼は端末の今の位置（Android の殻は `MeguriNative.requestLocation()` → `window.__meguriLoc({lat,lng,acc})`。http の配信元では navigator.geolocation が使えないため。ブラウザは navigator.geolocation）。2 分以内に取った位置は使い回し、送る時は最大 6 秒待つ。取れない時は表示中のプランの出発地（無ければサーバーの既定）。作り直しは出発地を送らない（そのプランの出発地のまま）。殻では起動時、ブラウザでは入力欄に触れた時に取り始める。
  - 進み具合: D の `POST /api/plan` の SSE を読み、3段のアイコンと、いま開いている出典のアドレスを出す。サーバーの段 `research`・`wrapup`（1段目）、`judge`（2段目）、`route`・`arrange`（3段目。arrange はアイコンを印に替える）、`profile`（全部済み）。知らない段は表示を変えない（消さない）。プランが届いたら地図を全体に合わせる。送信中はボタンが「止める」（画面の側だけ止まる。サーバーは作り終えて保存する）。
  - 途中で切れた時: SSE から 45 秒（サーバーの心拍 15 秒 ×3）何も届かなければ切れたとみなし、`GET /api/plans/:id/live` へつなぎ直す（最大 3 回、背景にいる間は戻るまで待つ）。だめなら「PC のサーバーにつながりません」。/live が 404（終わって 10 分過ぎた・サーバーが再起動した）なら保存済みのプランを開く。
  - 背景から戻った時・読み直した後: 作成中のプランの id を localStorage（`meguri:live`）に持ち、戻った時（visibilitychange）と起動時に /live へつなぎ直して続きを受け取る。
- 過去のプラン: 時計のアイコンで `GET /api/plans` の一覧（題名・更新の日時・確定と未確定の数）を開き、選ぶとそのプランを表示する。外側を押す・Esc で閉じる。
- 表示倍率: viewport は `initial-scale=0.8`（台帳 1.A の既定 80%。スマホの WebView・ブラウザで効く。PC のブラウザでは効かない）。
- 記録は localStorage（プランごと）と、D 経由で `POST /api/places/evidence`（kind=field）。
- 幅 600px 未満: 地図は全面、依頼は上に浮かぶ、順路は下のシート（つまみ・次のカードで引く。止まり位置は 次のカードだけ／半分／全面。はじくと向きの隣へ、端では指より小さく伸びる）。600px 以上: 右の欄（840 以上 400px、600〜840 は 340px、高さ 480 未満は 320px）。

## 領域×操作の表（台帳 2.6）
| 領域 | タップ | 長押し | ドラッグ | はじく | 横スワイプ | ピンチ | ダブルタップ |
|---|---|---|---|---|---|---|---|
| 地図（作業面） | 店の印: 選択（state）／他: 効かない | 効かない | 地図が指に付く（cause-effect） | 慣性で流れる（magnitude） | 地図の移動（ドラッグと同じ） | 拡大縮小（magnitude）、回転は無効 | 拡大（magnitude） |
| シートのつまみ・次のカード（Compact） | つまみ: peek⇔半分（state） | 効かない | シートが指に付く、端では小さく伸びる（cause-effect・limit） | 向きの隣の止まり位置へ（magnitude） | 効かない | 効かない | 効かない |
| 一覧 | 行: 選択と地図の移動（state・mapping） | 効かない | 縦スクロール（cause-effect） | 慣性スクロール（WebView 標準） | 効かない | 効かない | 効かない |
| 部品（次へ・記録・送信・全体表示・出典） | 押した印（縮む）→ 結果（confirmation） | 効かない | 効かない | 効かない | 効かない | 効かない | 効かない |
| 依頼の欄 | 入力（キーボード） | 文字の選択（標準） | 効かない | 効かない | 効かない | 効かない | 効かない |

位置＝値の部品（スライダー）は無い（台帳 2.6.A の5 に当たらない）。

## 確かめ方
- PC（窓を出さない headless Chromium）: `node web/tools/check-web.mjs` → `_bulk/check/`。
- 2026-11-28 の確認（運用評価の修正）: worktree のサーバーを 8756 で起動し、台本サーバー（/api/plan と /live だけ台本で返し、他は 8756 へ中継）で headless Chromium から操作。一覧 2 件→別のプランを選んで切り替わった／新しい依頼の本文に plan_id なし・origin=端末の位置（試験の位置 35.7123,139.7034）／「作り直し」を押すと plan_id=表示中の id・origin なし、送った後は押していない状態へ戻る／位置の権限なしでは origin=表示中のプランの出発地／段の並び research→judge→未知の段（変化なし）→arrange→profile で、作成中に段が消えない／送信の途中で接続を切るとつなぎ直してプランが届く（エラー表示なし）／作成中に読み直すと /live から続きを受け取ってプランが届く／visibilitychange で作成中の id へつなぎ直す／無音 46 秒でつなぎ直して回復、/live もつながらない時は 52 秒で「PC のサーバーにつながりません」／412px の端末（isMobile）で innerWidth 515・倍率 0.8。check-web.mjs は 7 つの大きさ × 文字 1.0/2.0 の全 14 組で重なり・はみ出し・44px 未満・画面外が 0。7つの大きさ × 文字 1.0/2.0 で、重なり・はみ出し・44px 未満・画面外を数え、次へ・記録・選択・逐次表示を操作する。
- OPPO 実機: `bash android/measure.sh`（起動・カクつき・待機・メモリ）、`node web/tools/cdp-longtask.mjs`（WebView の長いタスク）。結果は `android/README.md` の表。
