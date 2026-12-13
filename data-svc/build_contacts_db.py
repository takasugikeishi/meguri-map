"""店の台帳の補い: Overture の電話・公式サイトを、id で引ける小さな SQLite にする（places.sqlite は作り直さない）。

使い方: python data-svc/build_contacts_db.py
入力: _bulk/overture/places_kanto_2026-11-18.0.parquet（build_places_db.py と同じ）
出力: _bulk/places_contact.sqlite  contact(id TEXT PRIMARY KEY, website, phone)。id は places.id と同じ 'ovt:' つき
server.py の GET /places/{id} が、この表にある値だけを website・phone として足す（無ければ足さない）。
"""
import os, sqlite3, time
import duckdb

ROOT = os.environ.get("MEGURI_ROOT", os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
BULK = os.path.join(ROOT, "_bulk")
OVT = os.path.join(BULK, "overture", "places_kanto_2026-11-18.0.parquet")
OUT = os.path.join(BULK, "places_contact.sqlite")


def main():
    t = time.time()
    tmp = OUT + ".tmp"
    if os.path.exists(tmp):
        os.remove(tmp)
    db = sqlite3.connect(tmp)
    db.executescript("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;"
                     "CREATE TABLE contact(id TEXT PRIMARY KEY, website TEXT, phone TEXT) WITHOUT ROWID;")
    cur = duckdb.connect().execute(
        f"""SELECT 'ovt:' || id, NULLIF(trim(website), ''), NULLIF(trim(phone), '')
            FROM read_parquet('{OVT.replace(chr(92), '/')}')
            WHERE name IS NOT NULL AND (NULLIF(trim(website), '') IS NOT NULL OR NULLIF(trim(phone), '') IS NOT NULL)""")
    n = 0
    while True:
        batch = cur.fetchmany(50000)
        if not batch:
            break
        db.executemany("INSERT OR IGNORE INTO contact VALUES (?,?,?)", batch)
        n += len(batch)
    db.commit()
    db.close()
    os.replace(tmp, OUT)
    print(f"rows={n} sec={time.time()-t:.0f} size={os.path.getsize(OUT)/1e6:.0f}MB -> {OUT}")


if __name__ == "__main__":
    main()
