# 題材を決め打ちしない形への変更（2026-11-28、管理役の依頼。CONTRACTS.md の改訂に合わせる）

- [ ] 根拠の名前: item / maker_official / shop_official → condition / official_listing・official_site・sns・open_data・field、source_id・note を足す
- [ ] 旧データの写し: data/evidence.jsonl の旧名を読み込み時に新名へ写す
- [ ] result の種類: open/closed/held/other も受ける
- [ ] 取り込み口の部品化: makers.py → data-svc/sources/（1情報源＝1ファイル、自動で一覧へ。bandai-gashapon・takaratomy-arts）
- [ ] GET /sources と GET /sources/{id}/search
- [ ] 旧 GET /maker/shops を bandai-gashapon 部品の写しにする
- [ ] 店の記録ファイル: data/maker_shops.json → data/source_places.json（旧名も読む）
- [ ] 好みの台帳: GET/PUT /profile（data/profile.json）
- [ ] 試験 test_api.py を新しい形に、README に新しい題材の部品を足す手順
