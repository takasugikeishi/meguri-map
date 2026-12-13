#!/usr/bin/env bash
# 使う人の場面の依頼を順に送り、送信→最初の出来事・答えまでの秒数、確定の数、依頼した数を1行ずつ記録する。
# 使い方: bash tools/e2e/ai_requests.sh <出力.tsv>   （8740 が動いていること。出発地は西千葉駅の近く）
OUT="${1:-ai_requests.tsv}"; : > "$OUT"
printf 'no\t依頼\t求めた数\t最初の出来事ms\t答えms\t確定\t未確定\t形\tエラー\n' >> "$OUT"
ORIGIN='{"lat":35.6233,"lng":140.1036}'
n=0
while IFS=$'\t' read -r want q; do
  [ -z "$q" ] && continue; n=$((n+1))
  body=$(mktemp); printf '{"request":"%s","origin":%s}' "$q" "$ORIGIN" > "$body"
  s=$(date +%s%3N); first=""; ans=""; conf=""; err=""
  while IFS= read -r l; do
    case "$l" in
      event:*) e=${l#event: };;
      data:*) t=$(( $(date +%s%3N) - s )); [ -z "$first" ] && first=$t
        if [ "$e" = plan ]; then ans=$t
          conf=$(printf '%s' "${l:6}" | python -X utf8 -c "import json,sys;p=json.load(sys.stdin)['plan'];print(sum(1 for x in p['stops'] if x.get('status')=='confirmed'), sum(1 for x in p['stops'] if x.get('status')!='confirmed'), p.get('answer_type'))")
        fi
        [ "$e" = done ] && err=$(printf '%s' "${l:6}" | python -X utf8 -c "import json,sys;print(json.load(sys.stdin).get('error') or '')");;
    esac
  done < <(curl -s -N -m 420 -X POST -H "content-type: application/json" --data-binary @"$body" http://127.0.0.1:8740/api/plan)
  rm -f "$body"
  read c u ty <<< "$conf"
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$n" "$q" "$want" "$first" "$ans" "$c" "$u" "$ty" "$err" >> "$OUT"
  sleep 4
done <<'EOF'
2	近くで温かい飲み物を買える店を2つ
2	雨でも散歩できる屋根のある場所を2つ
3	秋葉原駅の近くでガシャポンを置いている店を3つ地図に出して
2	今日やっている千葉市内の美術の展示を2つ
3	このあと2時間で西千葉駅から回れるカフェと本屋を3か所、順番に回りたい
1	西千葉駅の近くで今から入れるラーメン屋を1つ
EOF
echo end >> "$OUT"
