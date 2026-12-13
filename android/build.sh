#!/bin/bash
# Meguri-Map の APK を作る（Gradle なし。Explain-Desk と同じ作り方）。出力: android/out/meguri-map.apk
# 画面（web/）はアプリに同梱する（tools/ は入れない）。画面を直したら、必ず作り直して入れ直す。
set -e
cd "$(dirname "$0")"
SDK="${ANDROID_SDK_ROOT:-$LOCALAPPDATA/Android/Sdk}"; BT="$SDK/build-tools/35.0.0"; PLAT="$SDK/platforms/android-35/android.jar"
JAVAC="javac"; command -v javac >/dev/null 2>&1 || JAVAC="/c/Program Files/Android/Android Studio/jbr/bin/javac.exe"
KEYTOOL="keytool"; command -v keytool >/dev/null 2>&1 || KEYTOOL="/c/Program Files/Android/Android Studio/jbr/bin/keytool.exe"
export JAVA_HOME="${JAVA_HOME:-/c/Program Files/Android/Android Studio/jbr}"
mkdir -p out && find out -mindepth 1 -delete
mkdir -p out/cls out/res out/pkg/assets/web
"$BT/aapt2" compile --dir res -o out/res.zip
"$BT/aapt2" link -o out/base.apk -I "$PLAT" --manifest AndroidManifest.xml --min-sdk-version 30 --target-sdk-version 35 -R out/res.zip --auto-add-overlay
"$JAVAC" --release 11 -classpath "$PLAT" -d out/cls src/jp/megurimap/app/*.java 2>&1 | grep -v "^warning\|^Note\|^1 warning" || true
"$BT/d8.bat" --min-api 30 --lib "$PLAT" --output out out/cls/jp/megurimap/app/*.class
(cd ../web && tar --exclude=./tools -cf - .) | (cd out/pkg/assets/web && tar -xf -)
cp out/base.apk out/unsigned.apk
python -I -c "
import zipfile,os,sys
z=zipfile.ZipFile('out/unsigned.apk','a',zipfile.ZIP_DEFLATED)
z.write('out/classes.dex','classes.dex')
for d,_,fs in os.walk('out/pkg'):
    for f in fs:
        p=os.path.join(d,f); z.write(p,os.path.relpath(p,'out/pkg').replace(os.sep,'/'))
z.close()"
KS="$HOME/.android/megurimap.keystore"
[ -f "$KS" ] || "$KEYTOOL" -genkeypair -keystore "$KS" -alias mm -keyalg RSA -keysize 2048 -validity 36500 -storepass megurimap -keypass megurimap -dname "CN=Meguri-Map" >/dev/null 2>&1
"$BT/zipalign" -f 4 out/unsigned.apk out/aligned.apk
"$BT/apksigner.bat" sign --ks "$KS" --ks-pass pass:megurimap --out out/meguri-map.apk out/aligned.apk
ls -la out/meguri-map.apk
