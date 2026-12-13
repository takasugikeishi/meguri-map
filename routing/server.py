"""Meguri-Map 担当B: 経路 API（127.0.0.1:8742）。

POST /route  {stops:[{lat,lng,name?,stay_s?}], depart_at, modes:["walk","transit"]}
  → {legs:[{from,to,mode,depart,arrive,duration_s,summary,estimated,steps[],google_maps_url}], total_s}
GET  /health → {ok, motis}

中身の経路計算は MOTIS（127.0.0.1:8743、_bulk/routing/work/data）。MOTIS は最初の要求で起動し、
IDLE_STOP_S 秒使われなければ止める（待機中にメモリを持たない）。標準ライブラリだけで動く。
"""
import json
import os
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
BULK = os.environ.get("MEGURI_ROUTING_BULK", os.path.normpath(os.path.join(HERE, "..", "..", "..", "..", "_bulk", "routing")))
if not os.path.isdir(BULK):  # 本体のチェックアウト（routing/ が repo 直下）から動かした時
    BULK = os.path.normpath(os.path.join(HERE, "..", "_bulk", "routing"))
WORK = os.path.join(BULK, "work")
MOTIS_EXE = os.path.join(BULK, "motis", "motis.exe")
MOTIS = os.environ.get("MEGURI_MOTIS_URL", "http://127.0.0.1:8743")
PORT = int(os.environ.get("MEGURI_ROUTING_PORT", "8742"))
IDLE_STOP_S = int(os.environ.get("MEGURI_MOTIS_IDLE_S", "900"))
JST = timezone(timedelta(hours=9))

TRANSIT_JA = {
    "WALK": "徒歩", "SUBWAY": "地下鉄", "METRO": "地下鉄", "RAIL": "電車", "REGIONAL_RAIL": "電車",
    "SUBURBAN": "電車", "HIGHSPEED_RAIL": "新幹線", "LONG_DISTANCE": "電車", "TRAM": "路面電車",
    "BUS": "バス", "COACH": "バス", "MONORAIL": "モノレール",
}


class Motis:
    """MOTIS の起動・停止（窓を出さない）。"""

    def __init__(self):
        self.proc = None
        self.lock = threading.Lock()
        self.last_used = 0.0

    def alive(self):
        try:
            with urllib.request.urlopen(MOTIS + "/api/v1/health", timeout=2) as r:
                return r.status == 200
        except Exception:
            return False

    def ensure(self):
        self.last_used = time.time()
        if self.alive():
            return
        with self.lock:
            if self.alive():
                return
            if not os.path.exists(os.path.join(WORK, "data")):
                raise RuntimeError(f"MOTIS のデータが無い: {WORK}/data（README の import を先に）")
            flags = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW
            log = open(os.path.join(WORK, "motis-server.log"), "ab")
            self.proc = subprocess.Popen([MOTIS_EXE, "server", "-d", "data"], cwd=WORK,
                                         stdout=log, stderr=subprocess.STDOUT, creationflags=flags)
            t0 = time.time()
            while time.time() - t0 < 180:
                if self.proc.poll() is not None:
                    raise RuntimeError("MOTIS が起動直後に終了した（work/motis-server.log）")
                if self.alive():
                    print(f"motis up in {time.time() - t0:.1f}s", file=sys.stderr)
                    return
                time.sleep(0.5)
            raise RuntimeError("MOTIS が 180 秒で応答しない")

    def reaper(self):
        while True:
            time.sleep(30)
            if IDLE_STOP_S > 0 and self.proc and self.proc.poll() is None and time.time() - self.last_used > IDLE_STOP_S:
                with self.lock:
                    print("motis idle stop", file=sys.stderr)
                    self.proc.terminate()
                    try:
                        self.proc.wait(20)
                    except subprocess.TimeoutExpired:
                        self.proc.kill()
                    self.proc = None


motis = Motis()


def parse_time(s):
    if not s:
        return datetime.now(JST)
    dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=JST)
    return dt


def iso_jst(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone(JST).isoformat(timespec="seconds")


def motis_plan(a, b, t, modes):
    q = {
        "fromPlace": f"{a['lat']},{a['lng']}",
        "toPlace": f"{b['lat']},{b['lng']}",
        "time": t.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "numItineraries": "5",
        "directModes": "WALK",
        "maxDirectTime": "3600",
        "maxPreTransitTime": "1200",
        "maxPostTransitTime": "1200",
        "useRoutedTransfers": "true",
        "detailedTransfers": "false",
        "joinInterlinedLegs": "true",
    }
    if "transit" not in modes:
        q["transitModes"] = ""  # 徒歩だけ
    url = MOTIS + "/api/v6/plan?" + urllib.parse.urlencode(q)
    with urllib.request.urlopen(url, timeout=60) as r:
        return json.loads(r.read().decode("utf-8"))


def pick(plan, t):
    cands = list(plan.get("itineraries") or []) + list(plan.get("direct") or [])
    cands = [c for c in cands if c.get("endTime")]
    if not cands:
        return None
    # 着が最も早いもの、同着なら乗換が少ないもの
    return min(cands, key=lambda c: (c["endTime"], c.get("transfers", 0), c.get("duration", 0)))


def decode_polyline(enc, precision=6):
    """Google 式の符号化された線（MOTIS の legGeometry）を [[lng, lat], ...] にする。"""
    pts, i, lat, lng, f = [], 0, 0, 0, 10 ** precision
    while i < len(enc):
        for k in (0, 1):
            r, sh = 0, 0
            while True:
                b = ord(enc[i]) - 63
                i += 1
                r |= (b & 0x1F) << sh
                sh += 5
                if b < 0x20:
                    break
            d = ~(r >> 1) if r & 1 else r >> 1
            if k == 0:
                lat += d
            else:
                lng += d
        pts.append([round(lng / f, 6), round(lat / f, 6)])
    return pts


def step_of(leg):
    mode = leg.get("mode", "")
    route_id = str(leg.get("routeId") or "")
    trip_id = str(leg.get("tripId") or "")
    estimated = "est_" in route_id or "est_" in trip_id or "推定" in str(leg.get("agencyName") or "")
    line = leg.get("routeLongName") or leg.get("routeShortName") or leg.get("displayName") or ""
    if estimated:  # OSM の路線名は「(千葉 → 三鷹)」「: 荻窪→池袋」のように向きを含む
        for sep in (" : ", " (", "（", "("):
            line = line.split(sep)[0]
    return {
        "mode": "walk" if mode == "WALK" else "transit",
        "vehicle": TRANSIT_JA.get(mode, mode),
        "line": line,
        "agency": (leg.get("agencyName") or "").replace("（推定時刻）", ""),
        "headsign": leg.get("headsign") or "",
        "from": leg.get("from", {}).get("name", ""),
        "to": leg.get("to", {}).get("name", ""),
        "depart": iso_jst(leg["startTime"]),
        "arrive": iso_jst(leg["endTime"]),
        "duration_s": int(leg.get("duration", 0)),
        "distance_m": int(leg.get("distance", 0) or 0),
        "estimated": estimated,
        "geometry": decode_polyline((leg.get("legGeometry") or {}).get("points", ""), int((leg.get("legGeometry") or {}).get("precision", 6))),
    }


def summarize(steps):
    parts = []
    for s in steps:
        mins = round(s["duration_s"] / 60)
        if s["mode"] == "walk":
            if mins > 0:
                parts.append(f"徒歩{mins}分")
        else:
            mark = "（推定時刻）" if s["estimated"] else ""
            parts.append(f"{s['line'] or s['vehicle']} {s['from']}→{s['to']} {mins}分{mark}")
    return " → ".join(parts) or "移動なし"


def gmaps_url(a, b, travelmode):
    q = {"api": "1", "origin": f"{a['lat']},{a['lng']}", "destination": f"{b['lat']},{b['lng']}", "travelmode": travelmode}
    return "https://www.google.com/maps/dir/?" + urllib.parse.urlencode(q)


def route(body):
    stops = body.get("stops") or []
    if len(stops) < 2:
        raise ValueError("stops は2つ以上")
    for s in stops:
        float(s["lat"]), float(s["lng"])
    modes = body.get("modes") or ["walk", "transit"]
    t = parse_time(body.get("depart_at"))
    motis.ensure()
    legs, t_start = [], t
    for i in range(len(stops) - 1):
        a, b = stops[i], stops[i + 1]
        if i > 0:
            t = t + timedelta(seconds=int(a.get("stay_s", body.get("stay_s", 0)) or 0))
        plan = motis_plan(a, b, t, modes)
        it = pick(plan, t)
        if not it:
            legs.append({"from": a, "to": b, "mode": "none", "depart": None, "arrive": None,
                         "duration_s": None, "summary": "経路が見つからない", "estimated": False, "steps": []})
            continue
        steps = [step_of(l) for l in it.get("legs", [])]
        if steps:  # MOTIS は出発・到着の地点を START / END と名付ける
            if steps[0]["from"] in ("START", ""):
                steps[0]["from"] = a.get("name") or "出発地"
            if steps[-1]["to"] in ("END", ""):
                steps[-1]["to"] = b.get("name") or "到着地"
        transit = any(s["mode"] == "transit" for s in steps)
        depart = iso_jst(it["startTime"])
        arrive = iso_jst(it["endTime"])
        legs.append({
            "from": a, "to": b,
            "mode": "transit" if transit else "walk",
            "depart": depart, "arrive": arrive,
            "duration_s": int((parse_time(arrive) - parse_time(depart)).total_seconds()),
            "wait_s": int((parse_time(depart) - t).total_seconds()),
            "transfers": int(it.get("transfers", 0)),
            "summary": summarize(steps),
            "estimated": any(s["estimated"] for s in steps),
            "steps": steps,
            "google_maps_url": gmaps_url(a, b, "transit" if transit else "walking"),
        })
        t = parse_time(arrive)
    done = [l for l in legs if l["arrive"]]
    total = int((parse_time(done[-1]["arrive"]) - t_start).total_seconds()) if done else None
    return {"legs": legs, "total_s": total, "depart_at": t_start.isoformat(timespec="seconds"),
            "sources": ["都営交通 GTFS（ODPT, CC BY 4.0）", "推定時刻（OpenStreetMap の路線から生成, ODbL）", "徒歩: OpenStreetMap"]}


class H(BaseHTTPRequestHandler):
    def _send(self, code, obj):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.startswith("/health"):
            return self._send(200, {"ok": True, "motis": motis.alive()})
        self._send(404, {"error": "not found"})

    def do_POST(self):
        if not self.path.startswith("/route"):
            return self._send(404, {"error": "not found"})
        try:
            n = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(n).decode("utf-8") or "{}")
            t0 = time.time()
            res = route(body)
            res["elapsed_ms"] = int((time.time() - t0) * 1000)
            self._send(200, res)
        except (ValueError, KeyError, TypeError) as e:
            self._send(400, {"error": str(e)})
        except Exception as e:  # MOTIS 側の失敗
            self._send(502, {"error": f"{type(e).__name__}: {e}"})

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (self.log_date_time_string(), fmt % args))


def main():
    if sys.stderr is None:  # pythonw（窓なし）で起動した時は標準エラーが無い
        sys.stderr = open(os.path.join(WORK, "api.log"), "a", encoding="utf-8", buffering=1)
    threading.Thread(target=motis.reaper, daemon=True).start()
    ThreadingHTTPServer.allow_reuse_address = False  # Windows で同じポートに二重に待ち受けない（見張りの実測で 8742 に4つ並んだ）
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), H)
    print(f"routing api on 127.0.0.1:{PORT} (motis={MOTIS}, work={WORK})", file=sys.stderr)
    try:
        srv.serve_forever()
    finally:
        if motis.proc and motis.proc.poll() is None:
            motis.proc.terminate()


if __name__ == "__main__":
    main()
