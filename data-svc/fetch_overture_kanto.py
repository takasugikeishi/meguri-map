"""Overture Places の関東分を _bulk/ に Parquet で取り込む（1回だけ。再実行で上書き）。

使い方: python data-svc/fetch_overture_kanto.py [出力先]
既定の出力: <Meguri-Map>/_bulk/overture/places_kanto_<RELEASE>.parquet
範囲: 関東1都6県を覆う外接範囲（lng 138.3-140.95, lat 34.85-37.2）。
"""
import os, sys, time, shutil
import duckdb

RELEASE = "2026-11-18.0"
SRC = f"s3://overturemaps-us-west-2/release/{RELEASE}/theme=places/type=place/*"
BBOX = (138.3, 34.85, 140.95, 37.2)  # xmin, ymin, xmax, ymax
ROOT = os.environ.get("MEGURI_ROOT", os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "_bulk", "overture", f"places_kanto_{RELEASE}.parquet")
os.makedirs(os.path.dirname(out), exist_ok=True)

free_gb = shutil.disk_usage(os.path.dirname(out)).free / 1e9
if free_gb - 2 < 20:  # 見積もり 2GB 以下
    sys.exit(f"空き {free_gb:.1f}GB: 20GB 規則で中止")

t = time.time()
con = duckdb.connect()
con.execute("INSTALL httpfs; LOAD httpfs; SET s3_region='us-west-2';")
x0, y0, x1, y1 = BBOX
con.execute(f"""
COPY (
  SELECT id, names.primary AS name, basic_category AS category, taxonomy.primary AS taxonomy,
         taxonomy.hierarchy AS hierarchy, brand.names.primary AS brand, confidence, operating_status,
         addresses[1].freeform AS address, addresses[1].region AS region, websites[1] AS website,
         phones[1] AS phone, (bbox.ymin+bbox.ymax)/2 AS lat, (bbox.xmin+bbox.xmax)/2 AS lng,
         list_transform(sources, lambda s: s.dataset) AS datasets
  FROM read_parquet('{SRC}', hive_partitioning=1)
  WHERE bbox.xmin BETWEEN {x0} AND {x1} AND bbox.ymin BETWEEN {y0} AND {y1}
) TO '{out.replace(chr(92), '/')}' (FORMAT parquet, COMPRESSION zstd)
""")
n = con.execute(f"SELECT count(*) FROM '{out.replace(chr(92), '/')}'").fetchone()[0]
print(f"rows={n} size={os.path.getsize(out)/1e6:.1f}MB sec={time.time()-t:.0f} -> {out}")
