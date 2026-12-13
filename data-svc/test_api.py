"""API の試験。一時フォルダの台帳と別ポート（18741）で起動し、本物の台帳は触らない。外部サイトには問い合わせない。

使い方: python data-svc/test_api.py
"""
import json, os, subprocess, sys, tempfile, time, urllib.request, urllib.error

HERE = os.path.dirname(os.path.abspath(__file__))
PORT = 18741
B = f"http://127.0.0.1:{PORT}"


def call(path, body=None, raw=None):
    data = raw if raw is not None else (json.dumps(body, ensure_ascii=False).encode() if body is not None else None)
    req = urllib.request.Request(B + path, data=data, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


def main():
    tmp = tempfile.mkdtemp(prefix="meguri-test-")
    json.dump({"bandai:S1": {"id": "bandai:S1", "name": "ガシャポン試験店", "lat": 35.6984, "lng": 139.7731,
                             "category": "capsule_toy_shop", "source": "maker:bandai"}},
              open(os.path.join(tmp, "maker_shops.json"), "w", encoding="utf-8"), ensure_ascii=False)
    env = {**os.environ, "MEGURI_DATA": tmp, "MEGURI_DATA_PORT": str(PORT)}
    p = subprocess.Popen([sys.executable, os.path.join(HERE, "server.py")], env=env,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    ok = True
    try:
        for _ in range(50):
            try:
                call("/health"); break
            except Exception:
                time.sleep(0.2)

        def check(name, cond):
            nonlocal ok
            ok &= bool(cond)
            print(("PASS " if cond else "FAIL ") + name)

        s, h = call("/health")
        check("health に台帳件数", s == 200 and h["places"] > 1_000_000)
        t = time.time(); s, r = call("/places/search?q=%E3%82%AC%E3%82%B7%E3%83%A3%E3%83%9D%E3%83%B3&lat=35.6984&lng=139.7731&radius_m=800")
        check(f"秋葉原の『ガシャポン』検索で Overture とメーカー店の両方 ({(time.time()-t)*1000:.0f}ms)",
              s == 200 and {x["source"] for x in r} >= {"overture", "maker:bandai"})
        s, r = call("/places/search?lat=35.6984&lng=139.7731&radius_m=200&limit=5")
        check("位置だけの検索は近い順", s == 200 and [x["distance_m"] for x in r] == sorted(x["distance_m"] for x in r))
        s, r = call("/places/search?q=%E3%83%8B%E3%83%88%E3%83%AA")  # 2文字以下でない3文字「ニトリ」
        check("名前だけの検索", s == 200 and len(r) > 0 and all("ニトリ" in x["name"] for x in r))
        ev = {"place_id": "bandai:S1", "item": "試験品", "kind": "field", "url": "https://example.invalid/t",
              "checked_at": "2026-11-28", "result": "present"}
        s, r = call("/evidence", ev)
        check("根拠の保存", s == 200 and r["added"] == 1)
        s, r = call("/evidence", ev)
        check("同じ根拠は重ねない", s == 200 and r["added"] == 0)
        s, r = call("/places/bandai:S1")
        check("店1件に根拠が付く", s == 200 and r["evidence"][0]["url"] == ev["url"])
        s, r = call("/evidence", {"place_id": "x"})
        check("項目不足は 400", s == 400)
        s, r = call("/evidence", raw=json.dumps(ev, ensure_ascii=False).encode("cp932"))
        check("UTF-8 でない本文は 400（落ちない）", s == 400)
        s, r = call("/evidence", {**ev, "kind": "guess"})
        check("kind の検査", s == 400)
        s, r = call("/places/nope")
        check("無い店は 404", s == 404)
        s, r = call("/maker/shops?maker=takaratomy&lat=35.7&lng=139.77&q=4904790912238")
        check("タカラトミーは同意待ちを理由つきで返す", s == 200 and r["status"] == "blocked_consent")
    finally:
        p.terminate()
    print("ALL PASS" if ok else "SOME FAILED")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
