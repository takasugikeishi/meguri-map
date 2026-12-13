"""Overture 関東分（Parquet）と、OSM の補い（あれば）を、検索用の SQLite にする。

使い方: python data-svc/build_places_db.py
入力: _bulk/overture/places_kanto_2026-11-18.0.parquet（fetch_overture_kanto.py）
      _bulk/osm/kanto_shops.parquet（osm_extract.py。無ければ飛ばす）
出力: _bulk/places.sqlite
  places(rowid, id, name, lat, lng, category, source, address, brand)
  places_rtree（範囲検索）、places_fts（名前の部分一致。trigram）
"""
import os, sqlite3, time
import duckdb

ROOT = os.environ.get("MEGURI_ROOT", os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
BULK = os.path.join(ROOT, "_bulk")
OVT = os.path.join(BULK, "overture", "places_kanto_2026-11-18.0.parquet")
OSM = os.path.join(BULK, "osm", "kanto_shops.parquet")
OUT = os.path.join(BULK, "places.sqlite")


def main():
    t = time.time()
    tmp = OUT + ".tmp"
    if os.path.exists(tmp):
        os.remove(tmp)
    db = sqlite3.connect(tmp)
    db.executescript("""
      PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;
      CREATE TABLE places(rowid INTEGER PRIMARY KEY, id TEXT UNIQUE, name TEXT, lat REAL, lng REAL,
                          category TEXT, source TEXT, address TEXT, brand TEXT);
      CREATE VIRTUAL TABLE places_rtree USING rtree(rowid, minlat, maxlat, minlng, maxlng);
      CREATE VIRTUAL TABLE places_fts USING fts5(name, content='places', content_rowid='rowid', tokenize='trigram');
    """)
    con = duckdb.connect()
    parts = [f"""SELECT 'ovt:' || id AS id, name, lat, lng, category, 'overture' AS source, address, brand
                 FROM read_parquet('{OVT.replace(chr(92), '/')}') WHERE name IS NOT NULL"""]
    if os.path.exists(OSM):
        parts.append(f"""SELECT id, name, lat, lng, category, 'osm' AS source, address, brand
                         FROM read_parquet('{OSM.replace(chr(92), '/')}') WHERE name IS NOT NULL""")
    cur = con.execute(" UNION ALL ".join(parts))
    n = 0
    while True:
        batch = cur.fetchmany(50000)
        if not batch:
            break
        db.executemany("INSERT OR IGNORE INTO places(id,name,lat,lng,category,source,address,brand) VALUES (?,?,?,?,?,?,?,?)", batch)
        n += len(batch)
    db.execute("INSERT INTO places_rtree SELECT rowid, lat, lat, lng, lng FROM places")
    db.execute("INSERT INTO places_fts(places_fts) VALUES('rebuild')")
    db.commit()
    db.close()
    if os.path.exists(OUT):
        os.replace(OUT, OUT + ".old")
    os.replace(tmp, OUT)
    print(f"rows={n} sec={time.time()-t:.0f} size={os.path.getsize(OUT)/1e6:.0f}MB -> {OUT}")


if __name__ == "__main__":
    main()
