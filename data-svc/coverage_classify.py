"""網羅度の外れを「照合規則の誤り」と「本当の欠け」に分ける。

使い方: python data-svc/coverage_classify.py <設置店JSON> <出力JSON> [半径m=150]
1段目（tools/coverage_overture.py と同じ）: 店名そのものが似ている店が半径以内にある → direct
2段目: 店名から売場のブランド（ガシャポンバンダイオフィシャルショップ等）を外した残り
       ＝入っている施設・場所の名前で照合 → host（施設は台帳にある。売場は施設の中）
3段目: 駅の改札内・駅前の売場（JR○○駅）は、駅（train_station）が半径以内にあれば → station
残り → missing（台帳に無い）
"""
import json, math, os, re, sys, unicodedata, difflib
import duckdb

# 照合先の台帳。";" で区切ると足し合わせて照合する（例: Overture;OSM）
PARQ = os.environ.get("COVERAGE_PARQUETS",
                      "_bulk/overture/places_kanto_2026-11-18.0.parquet")
BRANDS = ["ガシャポンバンダイオフィシャルショップ", "ガシャポンのデパート", "宮沢模型のガシャポンのデパート",
          "宮沢模型の", "ガチャガチャの森", "ガシャココ", "カプセル楽局", "カプセルパーク", "カプセルマーケット",
          "#c-pla", "c-pla", "ガシャポンタウン", "ガシャポン", "バンダイナムコcrossstore",
          "ガンダムシリーズポップアップコーナー", "strict-g", "ガシャポンコーナー", "ファミリーマート"]


def norm(t):
    t = unicodedata.normalize("NFKC", t or "").lower()
    t = re.sub(r"[（(].*?[)）]", "", t)
    for w in [" ", "　", "店", "株式会社", "・", "-", "　"]:
        t = t.replace(w, "")
    return t


def strip_brand(n):
    changed = True
    while changed:
        changed = False
        for b in BRANDS:
            if n.startswith(b) and len(n) > len(b):
                n, changed = n[len(b):], True
    return n


def dist(a, b, c, d):
    return math.hypot((a - c) * 111000, (b - d) * 111000 * math.cos(math.radians(a)))


GACHA = re.compile(r"(ガシャ|ガチャ|がちゃ|gasha|gacha|cpla|カプセル|capsule)")  # norm() で「-」は消える
TOYCAT = {"toys_and_games_store", "arts_crafts_and_hobby_store", "shop=toys", "shop=games", "vending=toys", "shop=hobby"}


def sim(a, b):
    """名前の類似度。部分一致は、短い方が4文字以上の時だけ 0.9 に上げる（「中野」「柏店」の誤一致を防ぐ）。"""
    if not a or not b:
        return 0.0
    s = difflib.SequenceMatcher(None, a, b).ratio()
    if min(len(a), len(b)) >= 4 and (a in b or b in a):
        s = max(s, 0.9)
    return s


def is_itself(shop_n, cand_n, cand_cat):
    """候補が、ガチャ売場そのもの（またはガチャ以外の店ならその店自身）か。"""
    if GACHA.search(shop_n):
        return bool(GACHA.search(cand_n)) or cand_cat in TOYCAT
    if STATION.search(shop_n):  # 駅の中の売場は「施設（駅）」の段で扱う
        return False
    return shop_n[:3] in cand_n  # 同じ店名（チェーン名）で始まる店か


STATION = re.compile(r"(^jr|^小田急|改札|駅構内)")


def main():
    shops_path, out_path = sys.argv[1], sys.argv[2]
    radius = float(sys.argv[3]) if len(sys.argv) > 3 else 150.0
    shops = json.load(open(shops_path, encoding="utf-8"))["gplus_data"]
    lat = [float(s["latitude"]) for s in shops]
    lng = [float(s["longitude"]) for s in shops]
    pad = 0.003
    files = [x for x in PARQ.split(";") if x]
    rows = duckdb.connect().execute(f"""
      SELECT name, lat, lng, category FROM read_parquet({files!r})
      WHERE name IS NOT NULL AND lng BETWEEN {min(lng)-pad} AND {max(lng)+pad} AND lat BETWEEN {min(lat)-pad} AND {max(lat)+pad}
    """).fetchall()
    out, counts = [], {"direct": 0, "host": 0, "station": 0, "missing": 0}
    for s in shops:
        sl, sg = float(s["latitude"]), float(s["longitude"])
        sn = norm(s["shop_title"])
        hn = strip_brand(sn)
        near = [(n, la, lo, c, dist(sl, sg, la, lo)) for n, la, lo, c in rows
                if abs(la - sl) < 0.002 and abs(lo - sg) < 0.0025]
        near = [x for x in near if x[4] <= radius]
        best_d = max(near, key=lambda x: sim(sn, norm(x[0])), default=None)
        best_h = max(near, key=lambda x: sim(hn, norm(x[0])), default=None)
        sd = sim(sn, norm(best_d[0])) if best_d else 0
        sh = sim(hn, norm(best_h[0])) if best_h and hn != sn else 0
        station = [x for x in near if x[3] in ("train_station", "public_transit_facility_or_service", "b2b_transportation_and_storage_service", "travel_and_transportation") and "駅" in x[0]]
        gacha_near = [x for x in near if GACHA.search(norm(x[0])) and sim(hn, norm(x[0])) >= 0.5]
        if sd >= 0.6 and is_itself(sn, norm(best_d[0]), best_d[3]):
            kind, m = "direct", best_d
        elif gacha_near and GACHA.search(sn):
            kind, m = "direct", min(gacha_near, key=lambda x: x[4])
        elif STATION.search(sn) and station:
            kind, m = "station", min(station, key=lambda x: x[4])
        elif sd >= 0.6:
            kind, m = "host", best_d
        elif sh >= 0.6:
            kind, m = "host", best_h
        else:
            kind, m = "missing", best_d
        counts[kind] += 1
        out.append({"shop": s["shop_title"], "address": s["shop_address"], "kind": kind,
                    "match": None if m is None else {"name": m[0], "category": m[3], "dist_m": round(m[4])},
                    "score_direct": round(sd, 2), "score_host": round(sh, 2), "host_key": hn})
    n = len(shops)
    summary = {"sources": files, "shops": n, "radius_m": radius, **counts,
               "rate_direct": round(counts["direct"] / n, 3),
               "rate_location": round((n - counts["missing"]) / n, 3)}
    json.dump({"summary": summary, "rows": out}, open(out_path, "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    main()
