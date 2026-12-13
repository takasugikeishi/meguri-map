"""OSM の鉄道路線（PTv2 の route リレーション）から「推定」GTFS を作る。

時刻表のオープンデータが登録なしで取れない事業者（JR・東京メトロ・私鉄）の穴埋め用。
実際の時刻ではなく、駅間距離と路線の種類から決めた走行時間と、路線ごとの推定の運転間隔で
05:00〜24:30 の列車を等間隔に並べる。出力の agency 名・route_desc に「推定」と明記し、
API は route_id の接頭辞 `est_` で「推定」と分かるようにする。

使い方:
  python osm_rail_gtfs.py <kanto.osm.pbf> <出力フォルダ> [--exclude-operator 東京都交通局]
"""
import argparse
import csv
import json
import math
import os
import re
import sys
from collections import defaultdict

import osmium

# 東京23区を含み、通過する路線を切らない程度に広い範囲（南, 西, 北, 東）
CORE_BBOX = (35.50, 139.55, 35.85, 139.95)   # 23区（この中に駅が1つも無い路線は捨てる）
CLIP_BBOX = (35.30, 139.20, 36.10, 140.30)   # 路線の駅はこの範囲だけ残す

ROUTE_TYPES = {"train": 2, "subway": 1, "light_rail": 0, "tram": 0, "monorail": 2}
STOP_ROLES = ("stop", "stop_entry_only", "stop_exit_only")
PLATFORM_ROLES = ("platform", "platform_entry_only", "platform_exit_only")

# 巡航速度 km/h（加減速と停車は DWELL_S で別に足す）
CRUISE_KMH = {"train": 55.0, "subway": 50.0, "light_rail": 40.0, "monorail": 45.0, "tram": 18.0}
DWELL_S = 45
DETOUR = 1.10  # 線路は直線より長い

SERVICE_START = 5 * 3600
SERVICE_END = 24 * 3600 + 30 * 60


def in_bbox(lat, lon, b):
    return b[0] <= lat <= b[2] and b[1] <= lon <= b[3]


def haversine_m(a, b):
    r = 6371000.0
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 2 * r * math.asin(math.sqrt(h))


def headway_s(route, name, operator):
    """推定の運転間隔（秒）。実際の時刻表ではない。"""
    n = name or ""
    if any(k in n for k in ("特急", "新幹線", "ライナー", "スカイライナー", "成田エクスプレス", "踊り子", "あずさ", "かいじ", "ひたち", "ときわ")):
        return None  # 指定席の特急類は巡りの足にしない
    if "山手線" in n:
        return 4 * 60
    if any(k in n for k in ("京浜東北", "中央線快速", "中央・総武", "総武線各駅", "埼京", "常磐線各駅", "東横", "田園都市")):
        return 5 * 60
    if route == "subway":
        return 5 * 60
    if any(k in n for k in ("急行", "快速", "準急", "通勤")):
        return 15 * 60
    if route in ("tram", "light_rail", "monorail"):
        return 8 * 60
    if "JR" in n or "東日本旅客鉄道" in (operator or ""):
        return 8 * 60
    return 10 * 60


class RelHandler(osmium.SimpleHandler):
    def __init__(self, exclude_ops):
        super().__init__()
        self.rels = []
        self.exclude_ops = exclude_ops
        self.skipped = []

    def relation(self, r):
        t = r.tags
        if t.get("type") != "route":
            return
        route = t.get("route")
        if route not in ROUTE_TYPES:
            return
        name = t.get("name", "")
        op = t.get("operator", "")
        net = t.get("network", "")
        if any(x and (x in op or x in net) for x in self.exclude_ops):
            self.skipped.append((r.id, name, "real_data"))
            return
        if t.get("service") == "high_speed" or "新幹線" in name:
            return
        stops, plats = [], []
        for m in r.members:
            if m.role in STOP_ROLES and m.type == "n":
                stops.append(("n", m.ref))
            elif m.role in PLATFORM_ROLES:
                plats.append((m.type, m.ref))
        self.rels.append({
            "id": r.id, "route": route, "name": name, "operator": op, "network": net,
            "ref": t.get("ref", ""), "colour": t.get("colour", ""),
            "stops": stops, "plats": plats,
        })


class GeoHandler(osmium.SimpleHandler):
    def __init__(self, want_nodes, want_ways):
        super().__init__()
        self.want_nodes = want_nodes
        self.want_ways = want_ways
        self.nodes = {}
        self.ways = {}
        self.stations = []

    def node(self, n):
        t = n.tags
        if n.id in self.want_nodes:
            self.nodes[n.id] = (n.location.lat, n.location.lon, t.get("name", ""))
        if t.get("railway") in ("station", "halt") or (t.get("public_transport") == "station" and t.get("train") == "yes"):
            if n.location.valid() and in_bbox(n.location.lat, n.location.lon, CLIP_BBOX):
                self.stations.append((n.location.lat, n.location.lon, t.get("name", "")))

    def way(self, w):
        if w.id not in self.want_ways:
            return
        pts = [(nd.lat, nd.lon) for nd in w.nodes if nd.location.valid()]
        if pts:
            lat = sum(p[0] for p in pts) / len(pts)
            lon = sum(p[1] for p in pts) / len(pts)
            self.ways[w.id] = (lat, lon, w.tags.get("name", ""))


def clean_name(s):
    s = re.sub(r"[（(].*?[)）]", "", s or "").strip()
    s = re.sub(r"\s*(\d+|[０-９]+)番線.*$", "", s)
    s = re.sub(r"駅$", "", s)
    return s.strip()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("pbf")
    ap.add_argument("out")
    ap.add_argument("--exclude-operator", action="append", default=["東京都交通局", "都営"])
    a = ap.parse_args()

    rh = RelHandler(a.exclude_operator)
    rh.apply_file(a.pbf)
    print(f"route relations: {len(rh.rels)} (real-data skipped: {len(rh.skipped)})", file=sys.stderr)

    want_nodes, want_ways = set(), set()
    for r in rh.rels:
        for t, i in r["stops"] + r["plats"]:
            (want_nodes if t == "n" else want_ways).add(i)
    gh = GeoHandler(want_nodes, want_ways)
    gh.apply_file(a.pbf, locations=True, idx="flex_mem")
    print(f"geo nodes={len(gh.nodes)} ways={len(gh.ways)} stations={len(gh.stations)}", file=sys.stderr)

    # 駅名の補完用の格子
    grid = defaultdict(list)
    for s in gh.stations:
        grid[(round(s[0], 2), round(s[1], 2))].append(s)

    def nearest_station(lat, lon):
        best, bd = None, 400.0
        for dy in (-0.01, 0, 0.01):
            for dx in (-0.01, 0, 0.01):
                for s in grid.get((round(lat + dy, 2), round(lon + dx, 2)), []):
                    d = haversine_m((lat, lon), (s[0], s[1]))
                    if d < bd and s[2]:
                        best, bd = s, d
        return best

    def loc(t, i):
        return gh.nodes.get(i) if t == "n" else gh.ways.get(i)

    os.makedirs(a.out, exist_ok=True)
    agencies, routes, stops, trips, stop_times = {}, [], {}, [], []
    report = []
    for r in rh.rels:
        hw = headway_s(r["route"], r["name"], r["operator"])
        members = r["stops"] if len(r["stops"]) >= 2 else r["plats"]
        pts = []
        for t, i in members:
            g = loc(t, i)
            if not g:
                continue
            lat, lon, nm = g
            if not in_bbox(lat, lon, CLIP_BBOX):
                continue
            st = nearest_station(lat, lon)
            name = clean_name(st[2] if st else nm) or clean_name(nm)
            if not name:
                continue
            if pts and pts[-1][2] == name:
                continue  # 同じ駅の停止位置と乗り場が続いた
            pts.append((lat, lon, name))
        in_core = any(in_bbox(p[0], p[1], CORE_BBOX) for p in pts)
        status = "ok"
        if hw is None:
            status = "skip_limited_express"
        elif len(pts) < 2:
            status = "skip_no_stops"
        elif not in_core:
            status = "skip_outside_23ku"
        report.append({"rel": r["id"], "name": r["name"], "operator": r["operator"], "route": r["route"],
                       "stops": len(pts), "status": status, "headway_min": (hw or 0) / 60})
        if status != "ok":
            continue
        op = r["operator"] or r["network"] or "不明"
        ag_id = "est_" + str(abs(hash(op)) % 10**8)
        agencies[ag_id] = op
        route_id = f"est_{r['id']}"
        routes.append((route_id, ag_id, r["ref"], r["name"], "estimated_from_osm",
                       ROUTE_TYPES[r["route"]], (r["colour"] or "").lstrip("#")[:6]))
        # 停留所: 駅名＋座標で共有（同じ駅の上下線・別路線は別の stop だが、MOTIS が徒歩で乗換をつなぐ）
        stop_ids = []
        for lat, lon, name in pts:
            sid = f"est_{round(lat, 4)}_{round(lon, 4)}"
            stops.setdefault(sid, (name, lat, lon))
            stop_ids.append(sid)
        # 区間の所要
        seg = [0]
        for k in range(1, len(pts)):
            d = haversine_m(pts[k - 1], pts[k]) * DETOUR
            seg.append(int(d / (CRUISE_KMH[r["route"]] / 3.6) + DWELL_S))
        t0 = SERVICE_START
        n = 0
        while t0 <= SERVICE_END:
            trip_id = f"{route_id}_{n}"
            trips.append((route_id, "everyday", trip_id, pts[-1][2]))
            t = t0
            for k, sid in enumerate(stop_ids):
                t += seg[k]
                hh = t // 3600
                ts = f"{hh:02d}:{(t % 3600) // 60:02d}:{t % 60:02d}"
                stop_times.append((trip_id, ts, ts, sid, k + 1))
            t0 += hw
            n += 1

    def w(name, header, rows):
        with open(os.path.join(a.out, name), "w", encoding="utf-8", newline="") as f:
            cw = csv.writer(f)
            cw.writerow(header)
            cw.writerows(rows)

    w("agency.txt", ["agency_id", "agency_name", "agency_url", "agency_timezone", "agency_lang"],
      [(k, f"{v}（推定時刻）", "https://www.openstreetmap.org/copyright", "Asia/Tokyo", "ja") for k, v in agencies.items()])
    w("routes.txt", ["route_id", "agency_id", "route_short_name", "route_long_name", "route_desc", "route_type", "route_color"], routes)
    w("stops.txt", ["stop_id", "stop_name", "stop_lat", "stop_lon"],
      [(k, v[0], f"{v[1]:.6f}", f"{v[2]:.6f}") for k, v in stops.items()])
    w("trips.txt", ["route_id", "service_id", "trip_id", "trip_headsign"], trips)
    w("stop_times.txt", ["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"], stop_times)
    w("calendar.txt", ["service_id", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "start_date", "end_date"],
      [("everyday", 1, 1, 1, 1, 1, 1, 1, "20261101", "20271231")])
    w("feed_info.txt", ["feed_publisher_name", "feed_publisher_url", "feed_lang", "feed_version"],
      [("Meguri-Map 推定（OSM の路線から生成。実際の時刻表ではない）", "https://www.openstreetmap.org/copyright", "ja", "osm-estimate-1")])
    with open(os.path.join(a.out, "_report.json"), "w", encoding="utf-8") as f:
        json.dump({"relations": report, "skipped_real_data": rh.skipped}, f, ensure_ascii=False, indent=1)
    ok = [x for x in report if x["status"] == "ok"]
    print(f"routes ok={len(ok)} stops={len(stops)} trips={len(trips)} stop_times={len(stop_times)}", file=sys.stderr)


if __name__ == "__main__":
    main()
