# Claude Code はこの種のバックエンドに向くか／Gemini はなぜ速いか（調査 2026-11-29）

ユーザー「Claude Code 自体が、そもそもこの手のバックエンドに向いていないのかどうかを調査するべき」「ジェミニの内部は直接調べる方法がないので、考察している人がいないか調査」。サブ 2 件が公式資料と第三者の記事で調べた。

## Claude Code（-p／Agent SDK）
- 公式の位置づけ: Agent SDK は「Claude Code をライブラリとして使い本番のエージェントを作る」。headless（-p）の用途例はスクリプト・CI・PR レビュー。https://code.claude.com/docs/en/agent-sdk/overview 、https://code.claude.com/docs/en/headless
- 起動: -p はフック・スキル・MCP・CLAUDE.md を探して読む。--bare で省けるが、サブスクリプションのログインは使えず API キーが要る（headless のページ）。GitHub #43655 は `claude -p "hi"` の起動に毎回 6〜8 秒（Max 契約）。
- 固定の文脈: 1 往復ごとに入力約 28,407 トークン（システムプロンプト約 6.6k、ツール定義 27 個で約 18.9k）。https://c-daniele.github.io/en/posts/2026-05-18-coding-harness-comparison/
- WebSearch は題名と URL だけを返す。本文は別のモデル呼び出し（WebFetch）が読む。https://code.claude.com/docs/en/tools-reference
- 規約: OAuth（Pro/Max のログイン）は契約者本人が純正アプリを通常に使うためのもの。製品・サービスを作る開発者は Agent SDK でも API キーで認証する。自分専用の個人アプリを名指しする文は無い。https://code.claude.com/docs/en/legal-and-compliance
- API を直接呼ぶ場合に使える速さの仕組み: 並列ツールの実行を呼ぶ側が決める、server tool の web_search（API 側で検索、1,000 回 10 ドル）、prompt caching（Anthropic の発表で長いプロンプトの遅延を最大 85% 削減）、Haiku 5.5 を effort low。いずれも API キーが前提。
- 遅さの内訳の研究: Microsoft の Sutradhara（arXiv 2601.12967）は、本番規模でツール呼び出しが最終応答までの時間の 30〜85% を占め、順番に実行すると並列化の余地が使われないと報告。

## Gemini
- 公式: Grounding with Google Maps は「Maps で検索するのと似た動きをするテキスト検索のツール」。場所・レビュー・写真・住所・営業時間を、2.5 億以上の場所の Google Maps のデータから引く。Vertex AI 版の告知は「毎日更新される Google Maps の情報（現在の営業時間・臨時休業）」。https://aistudio.google.com/docs/maps-grounding 、https://developers.googleblog.com/your-ai-is-now-a-local-expert-grounding-with-google-maps-is-now-ga/
- The Decoder はこれを「Google Maps の現在の構造化された位置データへの接続」と書いた。https://the-decoder.com/google-brings-live-google-maps-data-to-its-gemini-models/
- Gemini アプリの内部を説明した公式資料は無い。速さの理由を説明した公式資料も無い。
- 速度の第三者測定（Artificial Analysis、最初の回答トークンまで）: Gemini 3 Flash（推論なし）1.31 秒、Claude 4.5 Haiku（推論なし）0.60 秒、Claude Sonnet 5.5（low）3.70 秒。https://artificialanalysis.ai/providers/google
- 考察: LatentRAG（arXiv 2605.06285）は、エージェント型の検索の遅さの原因を「長い思考と追加の検索を順番に生成する部分」とし、単純な質問は 1 回の検索で答える方が効率がよいと書いた。
- 正確さの限界の報告: Droid Life（2026-03-31）は Ask Maps が 2 年近く前に閉店した店を候補に出したと報告。Birdeye は、見つけた営業時間をそのまま繰り返すので誤りが全員に伝わると主張。

## 手元の実測との対応
- 質問1（112 秒）: Claude が考えて書く 72 秒、道具 15 回（ウェブ検索 5 回で計 20 秒、ページ読み 6 回で計 13 秒）。
- 同じ質問1を Haiku（打ち切りなし、試験用サーバー）で: 139 秒、道具 26 回以上。答えは「09:15 に開いている店は無し、最も早いのは日高屋 西千葉南口店 10:30」。Sonnet（112 秒）は 11:00 開店の 3 軒を挙げ、日高屋は出なかった。
