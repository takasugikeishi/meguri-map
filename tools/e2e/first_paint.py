"""起動してから地図が画面に描かれるまでを、画面写真の時系列で測る（使う人が見る「地図が出た」）。
使い方: python -X utf8 tools/e2e/first_paint.py <adbのシリアル>
地図の領域（上の入力欄と下の一覧を除く帯）の画素のばらつき（標準偏差）が、描かれた地図の値の 8 割に届いた最初の時刻を出す。
"""
import io, subprocess, sys, time, os
from PIL import Image, ImageStat

serial = sys.argv[1]
ADB = os.path.join(os.environ["LOCALAPPDATA"], "Android", "Sdk", "platform-tools", "adb.exe")

def adb(*a, **k):
    return subprocess.run([ADB, "-s", serial, *a], capture_output=True, timeout=30, **k)

def shot():
    img = Image.open(io.BytesIO(adb("exec-out", "screencap", "-p").stdout)).convert("L")
    w, h = img.size
    band = img.crop((0, int(h * 0.15), w, int(h * 0.55)))
    return ImageStat.Stat(band).stddev[0]

adb("shell", "am", "force-stop", "jp.megurimap.app")
time.sleep(1)
t0 = time.time()
subprocess.Popen([ADB, "-s", serial, "shell", "am", "start", "-n", "jp.megurimap.app/.MainActivity", "--es", "origin", "http://127.0.0.1:8740"])
rows = []
while time.time() - t0 < 7:
    rows.append((time.time() - t0, shot()))
final = rows[-1][1]
blank = next((i for i, (t, s) in enumerate(rows) if s < 5), 0)  # 起動前の画面（ランチャー）を除く: 一度白くなった後から数える
first = next((t for t, s in rows[blank:] if s >= final * 0.8), None)
prev = rows[max(blank, [i for i, (t, s) in enumerate(rows) if t == first][0] - 1)][0] if first is not None else None
print("時系列(秒, ばらつき):", ", ".join(f"{t:.2f}:{s:.0f}" for t, s in rows))
print(f"地図が描かれた時刻: {prev:.2f}〜{first:.2f} 秒の間" if first is not None else "描かれなかった")
