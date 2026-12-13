# android/ — Meguri-Map の殻アプリ（担当C）

WebView で D の画面を開くだけのアプリ（`jp.megurimap.app`）。画面（`web/`、tools を除く）はアプリに同梱し、データ（`/api`）と地図タイル（`/tiles`）だけを PC から取る。Gradle なし（Explain-Desk と同じ作り方）。

- つなぐ先: 既定は PC の Tailscale のアドレス `http://100.x.x.x:8740`（D の入口）。試験の時だけ `adb shell am start -n jp.megurimap.app/.MainActivity --es origin http://127.0.0.1:8750`（`default` で戻す）。OPPO から PC の開発配信へは `adb reverse tcp:8750 tcp:8750`。
- 外のアドレス（Google マップ・出典）は端末のアプリで開く。画面からは `MeguriNative.openExternal(url)` と `MeguriNative.haptic("confirm"|"reject"|"tick")`（`performHapticFeedback`）。
- 位置: `ACCESS_FINE_LOCATION`・`ACCESS_COARSE_LOCATION`。画面が `MeguriNative.requestLocation()` を呼ぶと、権限が無ければ実行時に確認を出し、許可されたら 2 分以内の最後の位置か、fused → gps → network の順に `getCurrentLocation` で1回だけ取って `window.__meguriLoc(...)` で返す（取れなければ null）。常駐・背景では取らない。navigator.geolocation（127.0.0.1 など安全な配信元の時だけ効く）は `onGeolocationPermissionsShowPrompt` で端末の権限に合わせて答える。
- 版: versionCode 2 / versionName 0.2.0（2026-11-28。画面を同梱しているので、画面を直したら versionCode を上げて `adb install -r`）。
- 台帳 7 節: 注入スクリプトは無い。スクロールバーは出さない。WebView は MATCH_PARENT。端まで描く版の余白は WindowInsets（systemBars＋ime）。
- ビルド: `bash android/build.sh` → `android/out/meguri-map.apk`（約 0.5MB）。画面を直したら作り直して `adb install -r`。アイコンは `node android/make-icon.mjs`。
- 2026-11-28 エミュレータ emulator-5554 で確認: versionCode 2 を入れ、位置の権限を外して起動 → 約 17 秒後（エミュレータが遅い）に「Allow Meguri-Map to access this device's location?」の確認が出た → 「While using the app」で FINE・COARSE とも granted → 画面の `__meguri.here` が端末の位置（geo fix 35.7123,139.7034）になり、`requestLocation()` の2回目は 208ms で返った。fused は位置を返さず（エミュレータ）、gps へ回って取れた。入れた直後の初回起動で ANR（FocusEvent の待ち 5 秒）が1回出た。2回目以降の起動では出ていない。
- 検証は OPPO Reno7 A だけ（台帳 8 節）。POCO にも 2026-11-28 に導入した（本人が確認画面で許可）。エミュレータは使わない。

## 台帳 9 節の表（2026-11-28、OPPO Reno7 A 60Hz・Android 12、debug 鍵で署名した APK、見本データ、`adb reverse` で PC の `web/tools/serve.mjs` につないだ状態）
| 行 | 測り方 | 結果 | 合格 |
|---|---|---|---|
| 起動 | `am start -S -W` 5回（`measure.sh`） | 478 / 590 / 596 / 598 / 603ms、中央値 596ms（直す前の版は 745/609/576/556/552、中央値 576ms） | 変更前（初版）が無いので比較は次回から |
| カクつき | `gfxinfo reset` → 操作 → janky% と p99 | 地図のドラッグ300px×6: 285コマ・janky 6.0%・p99 34ms。はじき×3: 231コマ・3.5%・p99 28ms。シートの上げ下げ×4: 89コマ・10.1%・p99 32ms・最長 32ms。700ms 超 0 | 60Hz（16.7ms）の約2倍以内・700ms 超 0 |
| WebView の主スレッド | CDP の longtask（`cdp-longtask.mjs`、本物のタッチ） | 記録・取り消し・地図ドラッグ・シート・一覧の行・依頼の送信で 200ms 超 0（最長: はじき 62ms、送信 54ms）。注入スクリプト無し。冷えた起動（am start -S、読み込み〜地図表示の約3秒）は 200ms 超が 3件（352・329・212ms）。温まった読み直しでは 200ms 超 0（最長 149ms。CPU は maplibre-gl.mjs 828ms、シェーダーの準備 getProgramParameter 67ms。道具 web/tools/cdp-startprof.mjs） | 決めた操作では合格。起動中の 3件は未解決 |
| レスポンシブ | headless Chromium（`check-web.mjs`）7つの大きさ × 文字 1.0/2.0 × (a)重なり (b)はみ出し (c)44px 未満 (e)画面外 | 全 14 組で 0 件。OPPO 実機は 1 つの大きさ（CSS 423×約1000px）で目視の撮影のみ。(d) 何も無い四角形の判定と、実機の文字の拡大（OPPO は adb で変えられない）は未 | 一部未 |
| 動き | `ui-motion-design` の検査器と実機フレーム | 時間は M3 のトークンだけ（100/150/250/300ms と曲線）。検査器は未実行 | 未 |
| 領域×操作 | `web/README.md` の表と実測 | 表に空欄 0。待機5秒: 0 コマ。ドラッグ・はじきのフレームは上の行。指への追従の比（2.6.D の shift.py）と端の伸びの量は未測定 | 一部未測定 |
| 触覚 | 実機で体感 | 定数（CONFIRM・REJECT・CLOCK_TICK）は実装。体感の確認は人が要る | 未 |
| 背景 | 30分の batterystats | 常駐・背景処理を持たない作り（サービス・ウェイクロック無し）。30分の測定は未 | 未 |
| メモリ | `dumpsys meminfo` | TOTAL PSS 136.8MB（地図の表示中） | 合格 |
| 審美 | ユーザーが実機で触る | — | ユーザーの承認待ち（AI は承認しない） |

実機の操作で確かめたこと（本物のタッチ）: 「次へ」で Google マップのアプリが `https://www.google.com/maps/dir/?api=1&destination=35.70035%2C139.77155&travelmode=walking` で開いた（OPPO のマップに位置情報の許可が未設定で、許可の画面が出た。権限は変えていない）。「あった」で 1 番が緑になり次の店が 2 番へ進んだ。シートは指で全面まで上がった。送信で 3 段の進み具合と出典のアドレスが出て、プランが届くと地図が順路全体に合わせて動いた。
