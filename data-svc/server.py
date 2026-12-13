"""担当A 店データの HTTP API（docs/CONTRACTS.md）。127.0.0.1:8741 だけで待ち受ける。

起動: python data-svc/server.py   （環境変数 MEGURI_DATA_PORT で番号を変えられる）
依存: Python 3.11 標準ライブラリのみ（makers.py も同じ）。店の台帳は _bulk/places.sqlite（build_places_db.py）。

GET  /places/search?q=&lat=&lng=&radius_m=&limit=[&sort=match]   → [{id, name, lat, lng, category, source, distance_m?}]
     expand=1: 種類の言葉（ラーメン・コンビニ等）と略称（スタバ等）を、名前の言い換えと category に広げる（lat/lng が要る）
     sort=exact: 名前の完全一致だけ先、ほかは近い順（単語の即時検索用）
     sort=match: 名前の完全一致 → 前方一致 → 部分一致、同じ段では駅が先、その後は近い順（入力中の候補用）
GET  /places/{id}                                    → 店1件 + evidence[]（Overture の店は website・phone も。build_contacts_db.py）
POST /evidence {place_id, item, kind, url, checked_at, result}
GET  /maker/shops?maker=bandai&lat=&lng=&q=[&refresh=1]
GET  /health
"""
import json, math, os, sqlite3, sys, threading, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import makers  # noqa: E402

ROOT = os.environ.get("MEGURI_ROOT", os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DB = os.environ.get("MEGURI_PLACES_DB", os.path.join(ROOT, "_bulk", "places.sqlite"))
DATA = makers.DATA
EVIDENCE = os.path.join(DATA, "evidence.jsonl")
MAKER_SHOPS = os.path.join(DATA, "maker_shops.json")
KINDS = {"maker_official", "shop_official", "sns", "field"}
RESULTS = {"present", "absent", "soldout"}
_wlock = threading.Lock()
_local = threading.local()


def db():
    if not hasattr(_local, "db"):
        _local.db = sqlite3.connect(f"file:{DB}?mode=ro", uri=True, check_same_thread=False)
    return _local.db


def dist_m(a, b, c, d):
    return round(math.hypot((a - c) * 111000, (b - d) * 111000 * math.cos(math.radians(a))))


# ---------- 品揃えの台帳・メーカー設置店の記録 ----------
def load_maker_shops():
    return json.load(open(MAKER_SHOPS, encoding="utf-8")) if os.path.exists(MAKER_SHOPS) else {}


def save_maker_shops(shops):
    with _wlock:
        cur = load_maker_shops()
        for s in shops:
            s = {k: v for k, v in s.items() if k != "distance_m"}
            cur[s["id"]] = s
        os.makedirs(DATA, exist_ok=True)
        json.dump(cur, open(MAKER_SHOPS, "w", encoding="utf-8"), ensure_ascii=False, indent=0)


def read_evidence(place_id=None):
    if not os.path.exists(EVIDENCE):
        return []
    out = []
    for line in open(EVIDENCE, encoding="utf-8"):
        if line.strip():
            e = json.loads(line)
            if place_id is None or e["place_id"] == place_id:
                out.append(e)
    return out


def add_evidence(items):
    """同じ (place_id, item, url, 確認日) は1件にまとめる。"""
    with _wlock:
        seen = {(e["place_id"], e["item"], e["url"], e["checked_at"][:10]) for e in read_evidence()}
        new = [e for e in items if (e["place_id"], e["item"], e["url"], e["checked_at"][:10]) not in seen]
        os.makedirs(DATA, exist_ok=True)
        with open(EVIDENCE, "a", encoding="utf-8") as f:
            for e in new:
                f.write(json.dumps(e, ensure_ascii=False) + "\n")
    return len(new)


# ---------- 検索 ----------
STATIONS = {"train_station", "subway_station", "amenity=bus_station"}


def match_key(q, r):
    """sort=match の並び（入力中の候補）: 名前の完全一致 → 前方一致 → 部分一致、その中で駅を先、その後は近い順。"""
    n = (r.get("name") or "").replace(" ", "").replace("\u3000", "")
    qq = q.replace(" ", "").replace("\u3000", "")
    cls = 0 if n == qq else 1 if n.startswith(qq) else 2
    return (cls, 0 if r.get("category") in STATIONS else 1, r.get("distance_m", 0))


# 種類の言葉と略称（expand=1 の時だけ。単語の即時検索用）。n=名前に含む語、c=台帳の category
_PARK = ["leisure=park", "park"]
WORDS = {
    "ラーメン": {"n": ["ラーメン", "らーめん", "らあめん", "拉麺", "中華そば", "麺屋", "麺処", "つけ麺"]},
    "寿司": {"n": ["寿司", "鮨", "すし", "スシ"]}, "すし": {"n": ["寿司", "鮨", "すし", "スシ"]},
    "うどん": {"n": ["うどん", "饂飩"]}, "そば": {"n": ["そば", "蕎麦"]}, "蕎麦": {"n": ["そば", "蕎麦"]},
    "カレー": {"n": ["カレー"]}, "焼肉": {"n": ["焼肉", "焼き肉"]}, "牛丼": {"n": ["牛丼", "吉野家", "すき家", "松屋"]},
    "居酒屋": {"n": ["居酒屋"], "c": ["amenity=pub"]}, "パン屋": {"n": ["ベーカリー", "パン"], "c": ["shop=bakery"]},
    "カフェ": {"n": ["カフェ", "珈琲", "喫茶"], "c": ["cafe", "amenity=cafe", "coffee_shop", "shop=coffee"]},
    "喫茶店": {"n": ["喫茶", "珈琲"], "c": ["cafe", "amenity=cafe", "coffee_shop"]},
    "コーヒー": {"n": ["コーヒー", "珈琲"], "c": ["coffee_shop", "shop=coffee", "cafe", "amenity=cafe"]},
    "コンビニ": {"c": ["convenience_store", "shop=convenience"]},
    "スーパー": {"c": ["shop=supermarket", "shop=grocery"]},
    "コインランドリー": {"n": ["コインランドリー", "ランドリー"]},  # category の laundry はクリーニング店を含むので使わない
    "ランドリー": {"n": ["ランドリー"]},
    "薬局": {"n": ["薬局", "ドラッグ"], "c": ["pharmacy_and_drug_store", "amenity=pharmacy"]},
    "ドラッグストア": {"n": ["ドラッグ", "薬局"], "c": ["pharmacy_and_drug_store", "amenity=pharmacy"]},
    "カラオケ": {"n": ["カラオケ"], "c": ["amenity=karaoke_box", "leisure=karaoke"]},
    "本屋": {"n": ["書店", "本屋", "ブックス"], "c": ["books_music_and_video_store", "shop=books"]},
    "書店": {"n": ["書店", "本屋", "ブックス"], "c": ["books_music_and_video_store", "shop=books"]},
    "駐車場": {"n": ["駐車場", "パーキング"], "c": ["parking", "amenity=parking"]},
    "駐輪場": {"n": ["駐輪場"], "c": ["amenity=bicycle_parking"]},
    "atm": {"c": ["atm", "amenity=atm"]}, "銀行": {"c": ["bank_or_credit_union", "amenity=bank"]},
    "ジム": {"n": ["ジム", "フィットネス"], "c": ["gym", "fitness_studio", "leisure=fitness_centre"]},
    "ホテル": {"c": ["hotel", "tourism=hotel"]}, "トイレ": {"c": ["amenity=toilets"]},
    "郵便局": {"c": ["amenity=post_office"]}, "公園": {"c": _PARK},
    "美容院": {"n": ["美容室", "ヘア"], "c": ["shop=hairdresser"]}, "美容室": {"n": ["美容室", "ヘア"], "c": ["shop=hairdresser"]},
    "病院": {"c": ["hospital", "amenity=hospital"]},
    "歯医者": {"n": ["歯科"], "c": ["dental_clinic", "amenity=dentist"]}, "歯科": {"n": ["歯科"], "c": ["dental_clinic", "amenity=dentist"]},
    "ガソリンスタンド": {"c": ["gas_station", "amenity=fuel", "fueling_station"]},
    "家電": {"c": ["electronics_store", "shop=electronics"]},
    # 2026-11-29 比較 3 回目の再試 Q9: 調べ役が「家電量販店」「ゲームショップ」で引いて 0 件になり、「近くに店が無い」と答えた。
    # electronics_store は携帯の店を多く含むので、量販店は店名の系列で引く
    "家電量販店": {"n": ["ヨドバシ", "ビックカメラ", "ヤマダ", "ケーズ", "ノジマ", "エディオン", "コジマ", "ジョーシン", "ベスト電器"]},
    "量販店": {"n": ["ヨドバシ", "ビックカメラ", "ヤマダ", "ケーズ", "ノジマ", "エディオン", "コジマ", "ジョーシン", "ベスト電器"]},
    "ゲームショップ": {"n": ["ゲオ", "GEO", "TSUTAYA", "ブックオフ", "駿河屋"], "c": ["toys_and_games_store", "shop=video_games", "shop=games", "shop=toys"]},
    "ゲーム": {"n": ["ゲオ", "GEO", "駿河屋"], "c": ["toys_and_games_store", "shop=video_games", "shop=games"]},
    "おもちゃ": {"c": ["toys_and_games_store", "shop=toys"]},
    "ホビー": {"c": ["arts_crafts_and_hobby_store", "shop=hobby"]},
    "ゲームセンター": {"n": ["ゲーム"], "c": ["arcade", "leisure=amusement_arcade"]}, "ゲーセン": {"n": ["ゲーム"], "c": ["arcade", "leisure=amusement_arcade"]},
    "映画館": {"n": ["シネマ"], "c": ["movie_theater", "amenity=cinema"]},
    "バー": {"c": ["bar", "amenity=bar"]}, "パブ": {"c": ["amenity=pub"]},
    "レストラン": {"c": ["restaurant", "amenity=restaurant"]}, "ファストフード": {"c": ["fast_food_restaurant", "amenity=fast_food"]},
    "駅": {"c": ["train_station", "subway_station"]},
    "スタバ": {"n": ["スターバックス", "STARBUCKS", "Starbucks"]}, "マック": {"n": ["マクドナルド", "McDonald"]},
    "マクド": {"n": ["マクドナルド", "McDonald"]}, "ファミマ": {"n": ["ファミリーマート", "FamilyMart"]},
    "セブン": {"n": ["セブン-イレブン", "セブンイレブン", "7-Eleven"]}, "ドンキ": {"n": ["ドン・キホーテ", "ドンキ"]},
    "ミスド": {"n": ["ミスタードーナツ"]}, "サイゼ": {"n": ["サイゼリヤ"]}, "ケンタ": {"n": ["ケンタッキー"]},
}


def expand_word(q):
    k = (q or "").strip().lower().replace(" ", "").replace("\u3000", "")
    w = WORDS.get(k) or WORDS.get(k.removesuffix("屋").removesuffix("店").removesuffix("さん"))
    return (w.get("n", []), w.get("c", [])) if w else ([], [])


def search(q, lat, lng, radius_m, limit, sort=None, expand=False):
    rows = []
    args = []
    where = []
    if lat is not None and lng is not None:
        dlat = radius_m / 111000
        dlng = radius_m / (111000 * math.cos(math.radians(lat)))
        where.append("p.rowid IN (SELECT rowid FROM places_rtree WHERE minlat>=? AND maxlat<=? AND minlng>=? AND maxlng<=?)")
        args += [lat - dlat, lat + dlat, lng - dlng, lng + dlng]
    if q:
        names, cats = expand_word(q) if expand and lat is not None else ([], [])
        ors, oargs = [], []
        if len(q) >= 3:
            ors.append("p.rowid IN (SELECT rowid FROM places_fts WHERE places_fts MATCH ?)")
            oargs.append('"' + q.replace('"', '""') + '"')
        else:  # trigram は3文字から。2文字以下は LIKE
            ors.append("p.name LIKE ?")
            oargs.append(f"%{q}%")
        for n in names:  # 種類の言葉・略称の言い換え（範囲で絞った後なので LIKE で足りる）
            ors.append("p.name LIKE ?")
            oargs.append(f"%{n}%")
        if cats:
            ors.append(f"p.category IN ({','.join('?' * len(cats))})")
            oargs += cats
        where.append("(" + " OR ".join(ors) + ")")
        args += oargs
    if not where:
        raise ValueError("q か lat/lng のどちらかが要る")
    sql = f"SELECT p.id, p.name, p.lat, p.lng, p.category, p.source FROM places p WHERE {' AND '.join(where)}"
    if lat is None:
        sql += f" LIMIT {int(limit)}"
    for pid, name, la, lo, cat, src in db().execute(sql, args):
        r = {"id": pid, "name": name, "lat": la, "lng": lo, "category": cat, "source": src}
        rows.append(r)
    for s in load_maker_shops().values():
        if q and q.lower() not in s["name"].lower():
            continue
        if lat is not None and dist_m(lat, lng, s["lat"], s["lng"]) > radius_m:
            continue
        if lat is None and not q:
            continue
        rows.append({k: s[k] for k in ("id", "name", "lat", "lng", "category", "source")})
    if lat is not None:
        for r in rows:
            r["distance_m"] = dist_m(lat, lng, r["lat"], r["lng"])
        rows = [r for r in rows if r["distance_m"] <= radius_m]
        if sort == "match" and q:
            rows.sort(key=lambda r: match_key(q, r))
        elif sort == "exact" and q:  # 単語の即時検索: 名前の完全一致（駅名など）だけ先、ほかは近い順
            rows.sort(key=lambda r: (match_key(q, r)[0] != 0, r["distance_m"]))
        else:
            rows.sort(key=lambda r: r["distance_m"])
    return rows[:limit]


def get_place(pid):
    if pid.startswith(("bandai:",)):
        p = load_maker_shops().get(pid)
    else:
        r = db().execute("SELECT id,name,lat,lng,category,source,address,brand FROM places WHERE id=?", (pid,)).fetchone()
        p = dict(zip(["id", "name", "lat", "lng", "category", "source", "address", "brand"], r)) if r else None
    if p is None:
        return None
    return {**p, **contact(pid), "evidence": read_evidence(pid)}


CONTACT_DB = os.environ.get("MEGURI_CONTACT_DB", os.path.join(ROOT, "_bulk", "places_contact.sqlite"))


def contact(pid):
    """電話・公式サイト（Overture の値。build_contacts_db.py）。表に値がある項目だけ返す。"""
    if not pid.startswith("ovt:") or not os.path.exists(CONTACT_DB):
        return {}
    if not hasattr(_local, "cdb"):
        _local.cdb = sqlite3.connect(f"file:{CONTACT_DB}?mode=ro", uri=True, check_same_thread=False)
    r = _local.cdb.execute("SELECT website, phone FROM contact WHERE id=?", (pid,)).fetchone()
    if not r:
        return {}
    out = {k: v for k, v in zip(("website", "phone"), r) if v}
    if out:
        out["contact_source"] = "overture"
    return out


def maker_shops(maker, lat, lng, q, refresh):
    if maker != "bandai":
        if maker == "takaratomy":
            return {"maker": maker, **makers.takaratomy_shops(q or "")}
        raise ValueError("maker は bandai か takaratomy")
    if not q:
        shops, fetched, api = makers.bandai_shops_near(lat, lng, refresh=refresh)
        save_maker_shops(shops)
        return {"maker": maker, "query": None, "fetched_at": fetched, "api": api, "shops": shops}
    products, fetched_p, purl = makers.bandai_products(q, refresh)
    if not products:
        return {"maker": maker, "query": q, "products": [], "shops": [], "source_url": purl, "fetched_at": fetched_p}
    # 商品名に検索語がそのまま入る商品を優先し、先頭の1件で設置店を引く
    ql = q.lower()
    products.sort(key=lambda p: (ql not in p["name"].lower(), len(p["name"])))
    prod = products[0]
    shops, n_vending, fetched, api = makers.bandai_shops_for_product(prod["jan_code"], lat, lng, refresh)
    save_maker_shops(shops)
    ev = [{"place_id": s["id"], "item": prod["name"], "item_code": prod["jan_code"], "kind": "maker_official",
           "url": prod["url"], "api": api, "shop_url": s["shop_url"], "checked_at": fetched, "result": "present"}
          for s in shops]
    added = add_evidence(ev)
    for s in shops:
        s["evidence"] = {"kind": "maker_official", "item": prod["name"], "url": prod["url"], "checked_at": fetched}
    return {"maker": maker, "query": q, "product": prod, "other_products": products[1:10],
            "source_url": prod["url"], "fetched_at": fetched, "api": api, "vending_count": n_vending,
            "evidence_added": added, "shops": shops}


# ---------- HTTP ----------
class H(BaseHTTPRequestHandler):
    def _send(self, code, obj):
        b = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def log_message(self, fmt, *a):
        sys.stderr.write("[data-svc] " + fmt % a + "\n")

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        qs = {k: v[0] for k, v in urllib.parse.parse_qs(u.query).items()}
        f = lambda k: float(qs[k]) if qs.get(k) not in (None, "") else None  # noqa: E731
        try:
            if u.path == "/health":
                n = db().execute("SELECT count(*) FROM places").fetchone()[0]
                return self._send(200, {"ok": True, "places": n, "maker_shops": len(load_maker_shops()),
                                        "evidence": len(read_evidence())})
            if u.path == "/places/search":
                return self._send(200, search(qs.get("q", "").strip(), f("lat"), f("lng"),
                                              f("radius_m") or 1000, int(qs.get("limit") or 50), qs.get("sort"),
                                              qs.get("expand") == "1"))
            if u.path.startswith("/places/"):
                p = get_place(urllib.parse.unquote(u.path[len("/places/"):]))
                return self._send(200, p) if p else self._send(404, {"error": "not found"})
            if u.path == "/maker/shops":
                lat, lng = f("lat"), f("lng")
                if lat is None or lng is None:
                    return self._send(400, {"error": "lat と lng が要る"})
                return self._send(200, maker_shops(qs.get("maker", "bandai"), lat, lng, qs.get("q", "").strip(),
                                                   qs.get("refresh") == "1"))
            return self._send(404, {"error": "not found"})
        except ValueError as e:
            return self._send(400, {"error": str(e)})
        except Exception as e:  # 相手先の不調など
            return self._send(502, {"error": f"{type(e).__name__}: {e}"})

    def do_POST(self):
        if self.path != "/evidence":
            return self._send(404, {"error": "not found"})
        try:
            e = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
            if not e.get("item") and e.get("condition"):  # CONTRACTS の新名 condition を旧名 item に写す
                e["item"] = e["condition"]
            miss = [k for k in ("place_id", "item", "kind", "url", "checked_at", "result") if not e.get(k)]
            if miss:
                return self._send(400, {"error": f"足りない項目: {miss}"})
            if e["kind"] not in KINDS or e["result"] not in RESULTS:
                return self._send(400, {"error": f"kind は {sorted(KINDS)}、result は {sorted(RESULTS)}"})
            n = add_evidence([e])
            return self._send(200, {"ok": True, "added": n})
        except (json.JSONDecodeError, UnicodeDecodeError):
            return self._send(400, {"error": "UTF-8 の JSON ではない"})


def main():
    port = int(os.environ.get("MEGURI_DATA_PORT", "8741"))
    ThreadingHTTPServer.allow_reuse_address = False  # Windows で同じポートに二重に待ち受けない（見張りの実測で 8742 に4つ並んだ）
    srv = ThreadingHTTPServer(("127.0.0.1", port), H)
    print(f"data-svc listening http://127.0.0.1:{port}  db={DB}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
