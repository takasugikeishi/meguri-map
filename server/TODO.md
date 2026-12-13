# 担当D（入口サーバーとAI）の一覧

- [x] 待ち受け: 127.0.0.1＋Tailscale（10秒ごとに見直し） → 実測済み（127.0.0.1 と 100.x.x.x）
- [x] 中継 /api/places/* → 8741: A 無しで見本（x-meguri-mock: 1）、A ありで本物 → 両方実測
- [x] 中継 /api/route → 8742: B 無しで徒歩の概算、B ありで本物 → 両方実測
- [x] 住所の座標 /api/geocode（国土地理院） → 実測済み
- [x] 静的配信 web/・tiles/（Range） → web 未配置時の仮ページを実測
- [x] Claude 用の道具 server/tools/meguri.mjs → 実測済み
- [x] 「確定」の機械判定（引用の照合・座標は台帳か国土地理院） → 試験10件通過
- [x] SSE のつなぎ直し /api/plans/:id/live → 実測済み
- [x] 調べる段の上限と --resume でのまとめ → 実測済み
- [x] 実依頼1件（秋葉原・ちいかわ）: 確定1・未確定3、evidence に URL・確認日・照合済みの引用 → README に記録
- [x] 作り直し（plan_id で --resume） → revision 2、82 秒
- [ ] 調べる段が 45 回で打ち切られがち（約7〜8分）: A の GET /maker/shops が実装されたら、それを先に使う指示に変えて回数を測り直す
- [ ] 在庫の印がどの商品の行のものかまでの照合: 未 → gashapon.jp の行の形（商品名 … 在庫状況： 印）で行単位に照合
- [ ] 店の台帳の日本の網羅度の実測（HANDOFF の次の最優先）: 担当A の持ち場

## 題材を決め打ちしない形へ（2026-11-28 管理役・ユーザー指示）
- [x] 指示文 prompt/plan-system.md: ガシャポン決め打ち → 題材ごとに情報源を選ぶ汎用の指示、ガチャは例の1つ
- [x] 答えの形 prompt/plan-schema.json: item → condition、kind 5種、result 7種、profile_hints
- [x] 判定 judge: 旧 kind → 新 kind で判定、旧名は読み替え
- [ ] 好みの台帳: 読み書きは実装済み、A に /profile が無く実測は未 → A の GET /profile を読み、依頼と profile_hints を PUT /profile で足す（A 無しでも止まらない）
- [x] 中継: /api/profile・/api/sources* を A へ（見本つき）、道具に profile・sources・source を足す
- [x] 根拠の台帳への保存: POST /evidence を新しい形（condition・source_id・note）で送る
- [x] 試験 judge.test.mjs を新しい kind で直す
- [x] ガシャポン以外の実依頼1件を通し README に結果
- [x] 依頼の種類で答えの形を選ぶ（route / list / map）: 順路と比べる依頼の2件を通した
- [ ] 地図に印だけ（map）の依頼: 未実測
