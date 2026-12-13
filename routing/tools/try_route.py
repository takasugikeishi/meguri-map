"""経路 API を実際に呼んで結果を表示する（README の例はこれの出力）。

python try_route.py [depart_at]   例: python try_route.py 2026-12-05T10:00:00+09:00
"""
import json
import sys
import urllib.request

STOPS = [
    {"name": "秋葉原駅前", "lat": 35.69836, "lng": 139.77311},
    {"name": "池袋駅東口", "lat": 35.72977, "lng": 139.71129, "stay_s": 1800},
    {"name": "中野ブロードウェイ", "lat": 35.70887, "lng": 139.66573, "stay_s": 1800},
]

body = {
    "stops": STOPS,
    "depart_at": sys.argv[1] if len(sys.argv) > 1 else "2026-12-05T10:00:00+09:00",
    "modes": ["walk", "transit"],
}
req = urllib.request.Request("http://127.0.0.1:8742/route", data=json.dumps(body).encode("utf-8"),
                             headers={"Content-Type": "application/json"}, method="POST")
with urllib.request.urlopen(req, timeout=300) as r:
    res = json.loads(r.read().decode("utf-8"))
if "--json" in sys.argv:
    print(json.dumps(res, ensure_ascii=False, indent=1))
    sys.exit(0)
for l in res["legs"]:
    print(f"{l['from']['name']} → {l['to']['name']}: {l['depart'][11:16]}発 {l['arrive'][11:16]}着 "
          f"{round(l['duration_s'] / 60)}分（乗換{l.get('transfers', 0)}回）")
    for s in l["steps"]:
        mark = " [推定時刻]" if s["estimated"] else ""
        what = "徒歩" if s["mode"] == "walk" else f"{s['line']}（{s['agency']}）"
        print(f"    {s['depart'][11:16]}→{s['arrive'][11:16]} {what} {s['from']}→{s['to']}{mark}")
print(f"合計 {round(res['total_s'] / 60)}分 / 応答 {res['elapsed_ms']}ms")
