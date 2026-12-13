# 古い Claude 本体・モデル指定の一掃と再評価（2026-11-29 ユーザー指示）

ユーザー「同種の問題が絶対に起こりえないようにしてください。ほかの類いのアプリについても。評価を一新、評価試験をもう一度やる」。

- [x] npm の claude 本体を最新に: 2.1.186 → 2.1.332（sonnet/opus/haiku が 5.5 系に解決されることを実測）
- [x] 常駐サーバーを再起動して新しい本体を使わせる: Meguri-Map・Explain-Desk・Pocket-Agent
- [x] 版の検査をセッション開始に登録: 無し → claude-cli-version-guard（古ければ裏で更新）、訓練 PASS
- [x] 台帳に 81 として記録: 無し → 有り（Codex-Shared-Policy AGENTS.md）
- [x] 比較試験 16 問を Sonnet 5.5 で取り直す: 旧（Sonnet 4.6）→ docs/COMPARE-GEMINI-R3.md
- [x] 結果を HANDOFF・VISION に反映してコミット
- 進行（10:50）: 比較試験は 15/16 問を測定済み。照合と COMPARE-GEMINI-R3.md はサブが作成中。
