"""Geofabrik の関東 OSM（pbf）から、名前つきの店・施設を抜き出して Parquet にする。

使い方: python data-svc/osm_extract.py
入力: _bulk/osm/kanto-20261127.osm.pbf（https://download.geofabrik.de/asia/japan/kanto-latest.osm.pbf）
出力: _bulk/osm/kanto_shops.parquet（id, name, lat, lng, category, address, brand）
対象: shop / amenity / leisure / tourism / vending のどれかを持ち、name がある node と way（way は構成点の平均）。
読み方: DuckDB の spatial 拡張 ST_ReadOSM（2026-11-28、pyosmium の FileProcessor は Windows で 504MB 読んだ所から進まなかったため切り替え）。
"""
import os, time
import duckdb

ROOT = os.environ.get("MEGURI_ROOT", os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SRC = os.path.join(ROOT, "_bulk", "osm", "kanto-20261127.osm.pbf").replace("\\", "/")
OUT = os.path.join(ROOT, "_bulk", "osm", "kanto_shops.parquet").replace("\\", "/")
TMP = os.path.join(ROOT, "_bulk", "osm", "duckdb_tmp").replace("\\", "/")


def main():
    t0 = time.time()
    con = duckdb.connect()
    con.execute(f"INSTALL spatial; LOAD spatial; SET temp_directory='{TMP}'; SET preserve_insertion_order=false;")
    cat = """coalesce('shop='||tags['shop'], 'amenity='||tags['amenity'], 'leisure='||tags['leisure'],
                      'tourism='||tags['tourism'], 'vending='||tags['vending'])"""
    addr = """nullif(concat_ws('', tags['addr:province'], tags['addr:city'], tags['addr:quarter'],
                      tags['addr:neighbourhood'], tags['addr:block_number'], tags['addr:housenumber']), '')"""
    con.execute(f"""
      CREATE TABLE tagged AS
      SELECT kind, id, tags['name'] AS name, {cat} AS category, {addr} AS address, tags['brand'] AS brand,
             lat, lon, refs
      FROM ST_ReadOSM('{SRC}')
      WHERE kind IN ('node','way') AND tags['name'] IS NOT NULL AND {cat} IS NOT NULL
    """)
    print("tagged", con.execute("SELECT kind, count(*) FROM tagged GROUP BY 1").fetchall(), f"{time.time()-t0:.0f}s", flush=True)
    con.execute("CREATE TABLE wref AS SELECT id AS wid, unnest(refs) AS nid FROM tagged WHERE kind='way'")
    con.execute(f"""
      CREATE TABLE wpos AS
      SELECT w.wid, avg(n.lat) AS lat, avg(n.lon) AS lon
      FROM wref w JOIN (SELECT id, lat, lon FROM ST_ReadOSM('{SRC}') WHERE kind='node'
                        AND id IN (SELECT nid FROM wref)) n ON n.id = w.nid
      GROUP BY w.wid
    """)
    con.execute(f"""
      COPY (
        SELECT 'osm:n'||id AS id, name, lat, lon AS lng, category, address, brand FROM tagged WHERE kind='node'
        UNION ALL
        SELECT 'osm:w'||t.id, t.name, p.lat, p.lon, t.category, t.address, t.brand
        FROM tagged t JOIN wpos p ON p.wid = t.id WHERE t.kind='way'
      ) TO '{OUT}' (FORMAT parquet, COMPRESSION zstd)
    """)
    n = con.execute(f"SELECT count(*) FROM '{OUT}'").fetchone()[0]
    print(f"rows={n} sec={time.time()-t0:.0f} -> {OUT}")


if __name__ == "__main__":
    main()
