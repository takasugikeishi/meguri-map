"""経路 API の確認用の追加ケース（都営の実時刻・徒歩だけ・不正な入力）。"""
import json
import sys
import urllib.error
import urllib.request


def post(body):
    req = urllib.request.Request("http://127.0.0.1:8742/route", data=json.dumps(body).encode("utf-8"),
                                 headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=170) as r:
            return r.status, json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode("utf-8"))


def show(title, code, res):
    print(f"== {title}: HTTP {code}")
    if code != 200:
        print("   ", res)
        return
    for l in res["legs"]:
        print(f"   {l['depart'][11:16]}発 {l['arrive'][11:16]}着 {round(l['duration_s'] / 60)}分 mode={l['mode']} estimated={l['estimated']}")
        print(f"   {l['summary']}")
    print(f"   応答 {res['elapsed_ms']}ms")


# 都営大江戸線の実時刻: 新宿西口 → 大門（浜松町）
show("都営（実時刻）新宿西口→大門", *post({"stops": [
    {"name": "新宿西口駅", "lat": 35.69300, "lng": 139.69870},
    {"name": "大門駅", "lat": 35.65650, "lng": 139.75520}],
    "depart_at": "2026-12-04T14:00:00+09:00"}))
# 徒歩だけ: 秋葉原 → 末広町
show("徒歩だけ 秋葉原→末広町", *post({"stops": [
    {"name": "秋葉原駅前", "lat": 35.69836, "lng": 139.77311},
    {"name": "末広町駅", "lat": 35.70275, "lng": 139.77175}],
    "depart_at": "2026-12-05T10:00:00+09:00", "modes": ["walk"]}))
# 不正な入力
show("停留所1つ", *post({"stops": [{"lat": 35.7, "lng": 139.7}]}))
