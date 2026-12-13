#!/bin/bash
# OPPO Reno7 A（検証用。POCO には入れない）で、台帳 9 節の測れる行を測る。出力は _bulk/check/oppo-measure.txt。
# 前提: アプリが入っていて、つなぐ先（origin）が保存済み。座標は 1080x2400・シートが「peek」の時のもの。
A="$LOCALAPPDATA/Android/Sdk/platform-tools/adb.exe"
D=$("$A" devices | awk '/adb-4b77182c/{print $1}')
PKG=jp.megurimap.app
OUT="$(dirname "$0")/../../../../_bulk/check/oppo-measure.txt"
sh() { "$A" -s "$D" shell "$@"; }
gfx() { sh dumpsys gfxinfo $PKG | grep -E "Total frames rendered|Janky frames:|50th percentile|90th percentile|99th percentile|Number Frame deadline missed" | sed 's/^ *//' | tr '\n' ' '; echo; }
{
echo "== 起動（am start -S -W、5回）"
for i in 1 2 3 4 5; do sh am start -S -W -n $PKG/.MainActivity | awk '/TotalTime/{print $2}'; sleep 4; done
sleep 4
echo "== 待機 5秒（何もしない）"
sh dumpsys gfxinfo $PKG reset >/dev/null; sleep 5; gfx
echo "== 地図のドラッグ 300px/600ms ×3"
sh dumpsys gfxinfo $PKG reset >/dev/null
for i in 1 2 3; do sh input swipe 540 1100 540 800 600; sleep 0.8; sh input swipe 540 800 540 1100 600; sleep 0.8; done; gfx
echo "== 地図のはじき 600px/80ms ×3"
sh dumpsys gfxinfo $PKG reset >/dev/null
for i in 1 2 3; do sh input swipe 300 1200 800 700 80; sleep 1.5; done; gfx
echo "== シートを引き上げて戻す（つまみ） ×3"
sh dumpsys gfxinfo $PKG reset >/dev/null
for i in 1 2 3; do sh input swipe 540 1938 540 1000 300; sleep 0.9; sh input swipe 540 1000 540 1900 300; sleep 0.9; done
sh input swipe 540 1938 540 1000 300; sleep 0.9; sh input swipe 540 330 540 1950 300; sleep 0.9
gfx
echo "== メモリ"
sh dumpsys meminfo $PKG | grep -E "TOTAL PSS|TOTAL RSS|TOTAL:" | head -3
} | tee "$OUT"
