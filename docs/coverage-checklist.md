# 店の台帳の網羅度 実測の一覧（2026-11-28）

- [x] 公式の設置店一覧: 未取得 → ガシャポンどこ？の秋葉原中心300件を取得（getShops.php、1回）
- [x] Overture の版: 2026-11-18.0。列名は DuckDB の DESCRIBE で確認（`names.primary`・`basic_category`・`taxonomy.primary`・`bbox` が実在。`basic_category` の推測は正しかった）
- [x] Overture の取得範囲: 関東の外接範囲を `_bulk/overture/places_kanto_2026-11-18.0.parquet` に取り込み（1,132,988件、71.8MB、data-svc/fetch_overture_kanto.py）。設置店300件は秋葉原から最大43.8kmまで広がっていた
- [x] 照合の規則: 元の規則（半径150m・名前の類似度0.6以上）は、短い部分一致（「上野マルイ」→「リーム」）と同じモールの別テナントを「含む」に数えていた。3段に分けた: ①ガチャ売場そのもの（またはその店自身）②入っている施設・駅はある ③無い（data-svc/coverage_classify.py）
- [x] 照合スクリプト: tools/coverage_overture.py（手元の Parquet を優先して読む）、data-svc/coverage_classify.py
- [x] 含有率（Overture 2026-11-18.0、300件）: 元の規則 235件 78.3%。①売場そのもの 92件 30.7%。①＋②（施設・駅まで）自動 268件、目視補正（地名だけの誤一致15件を除き、英字「Bookoff」等の規則の誤り3件を足す）後 256件 85.3%。記録: data/coverage/overture_akiba_result.json・overture_akiba_classified.json・overture_akiba_audit_20261128.json
- [x] 本当に欠けている例: ガシャポン横丁（御徒町）、カプセルラボ池袋・原宿、#C-pla パルコ錦糸町・アクアシティ、羽田空港 GASHAPON SKY SHOP、ガシャタウン昭島、カプセルパーク FLAT小平。施設は載っているが売場が無い例: イオンレイクタウン mori（大阪王将など別テナントだけ）、ららぽーと立川立飛
- [x] OSM で補う: Geofabrik 関東（2026-11-27、526MB）から名前つきの店・施設 364,863件（node 262,773・way 102,090）を `_bulk/osm/kanto_shops.parquet` に（data-svc/osm_extract.py、DuckDB の ST_ReadOSM で75秒）。OSM 単独では売場そのもの 41件 13.7%。Overture＋OSM で売場そのもの 98件 32.7%（OSM で増えた6件: ガシャポン横丁、#C-pla マルイファミリー志木、ファミリーマート4件。目視で同じ店と確認）、施設・駅まで自動判定 281件 93.7%（目視補正は未実施）。記録: data/coverage/osm_akiba_classified.json・overture_osm_akiba_classified.json。台帳 `_bulk/places.sqlite` は Overture＋OSM の両方を入れる
- [x] 結論: ガチャ売場の台帳としては Overture・OSM とも3割前後で足りない。売場はメーカー公式の設置店（座標・住所つき）を独立した店として入れ、Overture＋OSM は一般の店と施設に使う（data-svc の API はこの形で実装済み）
- [x] Foursquare OS Places: 取得経路を確認。2025年10月以降は、Foursquare の Places ポータルで無料アカウントを作り、アクセストークンで取得する（公開 S3 は終了。出典: foursquare.com/resources/blog/data/evolving-fsq-open-source-places）。アカウント作成はユーザーの承認が要るので保留。Overture Places にも Foursquare 由来の 3,757,439 件が入っている（docs.overturemaps.org/guides/places、2026年10月の版）
- [ ] タカラトミーアーツの取扱店: 取り込み口だけ（免責への「同意する」が要るため未取得） → ユーザーの承認後に shoplist.html を取り込み、maker=takaratomy で設置店を返す
- [x] 設計書への反映: DESIGN.md の未確認1を実測値で置き換えた（HANDOFF は管理役が更新）
