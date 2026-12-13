# 打ち切りをやめる（2026-11-29 ユーザー指示）

ユーザー「打ち切りは今後やめてほしい。途中でやめさせたらそのレンダリング自体が未達であり、評価ができなくなる。Claude バックエンドで使うアプリはすべてこのルール。打ち切らせずに素早く精度の高い回答を出す方法を考えるのが開発目的」。

- [x] 共有台帳に規則を入れる: 無し → AGENTS.md に全プロジェクト共通の項目
- [x] 道具の回数の打ち切り（MAX_TOOLS 既定 10）: 有り → 既定で無し
- [x] 時間の打ち切り（RESEARCH_MS 既定 35 秒）: 有り → 既定で無し
- [x] 指示文の「道具 8 回まで・1 分以内」: 有り → 削除し、速さは道具の並べ方で出す書き方へ
- [x] VISION と HANDOFF に記録: 無し → 有り
- [x] 試験を通す: 34 件 → 34 件通過
- [x] 常駐 8740 を新しい作りで再起動: 旧 → 新、/api/health で確認
- [x] Google マップで変えられる範囲を公式で調べる: 未 → Maps SDK と Places API の機能と料金を出典つきで
- 実施: MAX_TOOLS と RESEARCH_MS の既定を Infinity にした（env で明示した試験の時だけ効く）。node で 5>=Infinity は false、経過>Infinity は false を確認。
- 試験（打ち切り撤去後）: ℹ tests 34 ℹ pass 34 ℹ fail 0 
- Google マップの範囲: サブが公式で確認（2026-11-29）。VISION.md に記載。
- 8740: 08:53:29 に新しい作りで起動、/api/health ok（places・route up）。
- 台帳: Codex-Shared-Policy AGENTS.md 79（コミット d6d7595）。
- 道具回数: MEGURI_MAX_TOOLS 既定 Infinity（コミット d3817a2）。
- 時間: MEGURI_RESEARCH_MS 既定 Infinity（コミット d3817a2）。
- 指示文: plan-system.md の「道具 8 回まで・1分以内」を削除、並べて呼ぶ・範囲を広げる指示へ。
- 試験: 34 件通過（打ち切り撤去後、node --test server/test/*.test.mjs）。
- Google マップ: 無料=Maps SDK の地図表示とスタイル・マーカー・線・UI の重ね・POI タップ、Maps URLs。有料=営業時間・評価（Enterprise 月 1,000 回無料）、口コミ（月 1,000 回無料）、マップ ID のスタイル（月 10,000 回無料）。
