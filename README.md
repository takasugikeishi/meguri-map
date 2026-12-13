# Meguri-Map

チャットと地図の両方を起点にして、「どこで買えるか」「どこへ行くか」といった外出プランを調べるための調査エンジンです。入口はブラウザと Android アプリで、プラン生成には Claude CLI を子プロセスで起動し、結果を SSE で逐次表示します。

## 特徴

- 店舗データベースを自前で構築: Overture Maps と OpenStreetMap の関東データ 1,497,851 件を SQLite に収め、空間検索に R*Tree 索引、店名の部分一致検索に FTS5（trigram）全文索引を使用。検索の応答は実測で 15〜22ms（秋葉原・半径 800m）
- OSM の生データ（526MB の .osm.pbf）は DuckDB の ST_ReadOSM で抽出・Parquet 化し、SQLite 構築のパイプラインにつないでいる
- 店舗検索 API は Python 標準ライブラリのみで実装し、自動テスト 12 項目で検証。入口サーバーも npm 依存なし（Node.js 標準モジュールのみ）

## 仕組み

- **入口サーバー**（`server/`、Node.js）: ブラウザと Android アプリの入口。プラン生成は Claude CLI を子プロセスで起動し、結果を SSE で逐次表示します。npm 依存なし（Node 標準モジュールのみ）。
- **店舗データサービス**（`data-svc/`、Python）: 店舗データの台帳と検索 API。
  - Overture Maps と OpenStreetMap の関東データを **DuckDB**（ST_ReadOSM）で抽出・Parquet 化し、約150万件を **SQLite** データベースに構築
  - 空間検索には R*Tree 索引、店名の部分一致検索には FTS5（trigram）全文索引を使用
  - メーカー公式サイトの設置店情報の取り込みと、出典・確認日つきの根拠（evidence）管理
  - API 本体は Python 標準ライブラリのみで実装
- **経路探索**（`routing/`）: MOTIS を使った経路探索サービスとの連携
- **画面**（`web/`）: MapLibre ベースの地図 UI
- **Android アプリ**（`android/`）: WebView で画面を包む軽量クライアント

## 技術要素

- 言語: JavaScript（Node.js）、Python、Java（Android）
- データベース: SQLite（R*Tree / FTS5）、DuckDB、Parquet
- データ出典: Overture Maps、OpenStreetMap
- 外部 API（任意）: Google Maps Embed、ホットペッパー、楽天、Yahoo! など。キーは `.env` で渡します（`.env.example` 参照）

## 注意

- 巨大な元データと生成済みデータベース（`_bulk/`）はこのリポジトリに含みません。台帳の作り方は `data-svc/README.md` にあります。
- 設計ドキュメントは `docs/` にあります。
