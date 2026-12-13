"""メーカー公式の設置店検索の取り込み口。必要な時だけ取りに行き、結果は data/maker_cache に置く。

相手のサーバーへの配慮:
- 同じホストへの問い合わせは 3 秒以上あける（プロセス内の全スレッドで共有）。
- 同じ問い合わせは 12 時間キャッシュを返す（refresh=True の時だけ取り直す）。

バンダイ「ガシャポンどこ？」（2026-11-28 に実際の応答で確認）
- 商品検索: GET https://gashapon.jp/products/result.php?free=<語>  → detail.php?jan_code=<16桁> と商品名
- 商品の設置店: POST https://gashapon.jp/shop/leaflet/getShopProducts.php
    pref, free, product_code(=jan_code の先頭13桁), gplus_type=gplus, center_lat, center_lng, map_distance_flg
    → {status, gplus_data:[{shop_code, shop_title, shop_address, latitude, longitude, distance, ...}], vending_data}
- 地点の周りの設置店: POST https://gashapon.jp/shop/leaflet/getShops.php（同じ引数。1回300件まで）
- 店のページ: https://gashapon.jp/shop/shop.php?shop_code=<shop_code>

タカラトミーアーツ「ガチャ」（2026-11-28 に確認）
- 商品ページ: https://www.takaratomy-arts.co.jp/items/item.html?n=<商品番号>
- 取扱店舗一覧: /items/shoplist.html?shohincd=<JAN> へ、画面上の免責への「同意する」を押してから移る作り
  （同意画面の文言: 売り切れの可能性・全店舗は未掲載・予告なく変更）。同意をエージェントが代わりに押すのは
  規約の同意にあたるため、ユーザーの承認が出るまで取得しない（takaratomy_shops は理由つきで空を返す）。
"""
import hashlib, html, json, os, re, threading, time, urllib.parse, urllib.request
from datetime import datetime, timezone, timedelta

JST = timezone(timedelta(hours=9))
HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.environ.get("MEGURI_DATA", os.path.join(HERE, "..", "data"))
CACHE = os.path.join(DATA, "maker_cache")
UA = "Mozilla/5.0 (Meguri-Map personal route planner; low-rate)"
MIN_INTERVAL = 3.0
TTL = 12 * 3600

_lock = threading.Lock()
_last = {}


def now_iso():
    return datetime.now(JST).isoformat(timespec="seconds")


def _http(url, data=None, referer=None):
    host = urllib.parse.urlparse(url).netloc
    with _lock:
        wait = _last.get(host, 0) + MIN_INTERVAL - time.time()
        if wait > 0:
            time.sleep(wait)
        _last[host] = time.time()
    body = urllib.parse.urlencode(data).encode() if data is not None else None
    req = urllib.request.Request(url, data=body, headers={"User-Agent": UA, **({"Referer": referer} if referer else {})})
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read().decode("utf-8", "replace")


def _cached(key, fn, refresh=False):
    os.makedirs(CACHE, exist_ok=True)
    path = os.path.join(CACHE, hashlib.sha1(key.encode()).hexdigest()[:16] + ".json")
    if not refresh and os.path.exists(path):
        c = json.load(open(path, encoding="utf-8"))
        if time.time() - c["fetched_epoch"] < TTL:
            c["cache"] = "hit"
            return c
    value = fn()
    c = {"key": key, "fetched_at": now_iso(), "fetched_epoch": time.time(), "value": value}
    json.dump(c, open(path, "w", encoding="utf-8"), ensure_ascii=False)
    c["cache"] = "miss"
    return c


# ---------- バンダイ ----------
GP = "https://gashapon.jp"


def bandai_products(q, refresh=False):
    url = f"{GP}/products/result.php?free={urllib.parse.quote(q)}"

    def fetch():
        h = _http(url)
        out = []
        for m in re.finditer(r'href="detail\.php\?jan_code=(\d+)"[\s\S]*?class="c-card__name">([^<]*)<'
                             r'[\s\S]*?c-card__price--main">([^<]*)<', h):
            out.append({"jan_code": m.group(1), "name": html.unescape(m.group(2)).strip(),
                        "price_yen": m.group(3).strip(),
                        "url": f"{GP}/products/detail.php?jan_code={m.group(1)}"})
        return out

    c = _cached("bandai_products:" + q, fetch, refresh)
    return c["value"], c["fetched_at"], url


def _norm_shop(s):
    return {"id": "bandai:" + s["shop_code"], "maker": "bandai", "shop_code": s["shop_code"],
            "name": s["shop_title"], "address": s.get("shop_address"), "pref": s.get("shop_pref"),
            "lat": float(s["latitude"]), "lng": float(s["longitude"]),
            "distance_m": int(float(s.get("distance") or 0)),
            "shop_url": f"{GP}/shop/shop.php?shop_code={s['shop_code']}",
            "category": "capsule_toy_shop", "source": "maker:bandai"}


def bandai_shops_for_product(jan_code, lat, lng, refresh=False):
    code = jan_code[:13]
    api = f"{GP}/shop/leaflet/getShopProducts.php"
    ref = f"{GP}/products/detail.php?jan_code={jan_code}"
    data = {"pref": "", "free": "", "product_code": code, "gplus_type": "gplus",
            "center_lat": f"{lat:.5f}", "center_lng": f"{lng:.5f}", "map_distance_flg": "1"}
    c = _cached(f"bandai_shop_products:{code}:{lat:.3f}:{lng:.3f}",
                lambda: json.loads(_http(api, data, ref)), refresh)
    v = c["value"]
    return [_norm_shop(s) for s in v.get("gplus_data", [])], len(v.get("vending_data") or []), c["fetched_at"], api


def bandai_shops_near(lat, lng, free="", refresh=False):
    api = f"{GP}/shop/leaflet/getShops.php"
    data = {"pref": "", "free": free, "product_code": "", "gplus_type": "gplus",
            "center_lat": f"{lat:.5f}", "center_lng": f"{lng:.5f}", "map_distance_flg": "1"}
    c = _cached(f"bandai_shops:{free}:{lat:.3f}:{lng:.3f}",
                lambda: json.loads(_http(api, data, f"{GP}/shop/gplus_list.php")), refresh)
    return [_norm_shop(s) for s in c["value"].get("gplus_data", [])], c["fetched_at"], api


# ---------- タカラトミーアーツ ----------
TTA = "https://www.takaratomy-arts.co.jp"


def takaratomy_shops(jan_code):
    return {"status": "blocked_consent",
            "reason": "取扱店舗一覧は免責への『同意する』の後に出る作り。規約の同意はユーザーの承認待ち。",
            "shoplist_url": f"{TTA}/items/shoplist.html?shohincd={jan_code}"}
