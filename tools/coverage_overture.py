"""Overture Places が、メーカー公式の設置店一覧をどれだけ含むかを測る。

使い方: python tools/coverage_overture.py <設置店JSON> <出力JSON> [半径m=150]
設置店JSON: ガシャポンどこ？の getShops.php の応答（gplus_data に shop_title・latitude・longitude）。
判定: 設置店の座標から半径以内に、名前が似ている Overture の店があれば「含む」。
"""
import json, math, os, sys, unicodedata, difflib
import duckdb

RELEASE = "2026-11-18.0"
SRC = f"s3://overturemaps-us-west-2/release/{RELEASE}/theme=places/type=place/*"

shops_path, out_path = sys.argv[1], sys.argv[2]
radius = float(sys.argv[3]) if len(sys.argv) > 3 else 150.0
shops = json.load(open(shops_path, encoding="utf-8"))["gplus_data"]

lat = [float(s["latitude"]) for s in shops]
lng = [float(s["longitude"]) for s in shops]
pad = 0.003
con = duckdb.connect()
# 列名は 2026-11-18.0 を DESCRIBE して確認済み（names.primary, basic_category, taxonomy.primary, bbox）。
# 関東分を _bulk に取り込み済み（data-svc/fetch_overture_kanto.py）なら、手元の Parquet を読む。
LOCAL = os.environ.get("OVERTURE_PARQUET", "_bulk/overture/"
                       f"places_kanto_{RELEASE}.parquet")
if os.path.exists(LOCAL):
    rows = con.execute(f"""
      SELECT name, lat, lng, category AS cat FROM read_parquet('{LOCAL}')
      WHERE lng BETWEEN {min(lng)-pad} AND {max(lng)+pad} AND lat BETWEEN {min(lat)-pad} AND {max(lat)+pad}
    """).fetchall()
else:
    con.execute("INSTALL httpfs; LOAD httpfs; SET s3_region='us-west-2';")
    rows = con.execute(f"""
      SELECT names.primary AS name, (bbox.ymin+bbox.ymax)/2 AS lat, (bbox.xmin+bbox.xmax)/2 AS lng,
             basic_category AS cat
      FROM read_parquet('{SRC}', hive_partitioning=1)
      WHERE bbox.xmin BETWEEN {min(lng)-pad} AND {max(lng)+pad}
        AND bbox.ymin BETWEEN {min(lat)-pad} AND {max(lat)+pad}
    """).fetchall()

def norm(t):
    t = unicodedata.normalize("NFKC", t or "").lower()
    for w in [" ", "　", "店", "株式会社", "(", ")", "・", "-"]:
        t = t.replace(w, "")
    return t

def dist(a, b, c, d):
    return math.hypot((a - c) * 111000, (b - d) * 111000 * math.cos(math.radians(a)))

result = []
for s in shops:
    sl, sg, sn = float(s["latitude"]), float(s["longitude"]), norm(s["shop_title"])
    best = None
    for name, la, lo, cat in rows:
        if abs(la - sl) > 0.002 or abs(lo - sg) > 0.0025:
            continue
        d = dist(sl, sg, la, lo)
        if d > radius:
            continue
        n = norm(name)
        score = difflib.SequenceMatcher(None, sn, n).ratio()
        if n and (n in sn or sn in n):
            score = max(score, 0.9)
        if best is None or score > best[0]:
            best = (round(score, 2), name, round(d), cat)
    hit = best is not None and best[0] >= 0.6
    result.append({"shop": s["shop_title"], "distance_from_center_m": int(s["distance"]),
                   "hit": hit, "best": best})

n_hit = sum(r["hit"] for r in result)
summary = {"release": RELEASE, "overture_rows_in_bbox": len(rows), "shops": len(result),
           "hit": n_hit, "rate": round(n_hit / len(result), 3), "radius_m": radius}
json.dump({"summary": summary, "rows": result}, open(out_path, "w", encoding="utf-8"),
          ensure_ascii=False, indent=1)
print(json.dumps(summary, ensure_ascii=False))
