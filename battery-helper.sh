#!/system/bin/sh
# battery-helper.sh — jembatan baterai/sinyal Android -> panel web AndroidVPS.
#
# Kenapa perlu: panel jalan di dalam Debian proot; /system Android tidak
# ter-bind ke proot, jadi panel tidak bisa membaca dumpsys walau HP root
# (uid=0 di Debian itu root proot palsu). Helper ini jalan di sisi Android
# sebagai root, menulis JSON tiap 15 detik ke folder bersama, panel
# membacanya realtime.
#
# Cara pakai (Termux):
#   pkg install -y git
#   git clone https://github.com/rqzaa/androidvps-panel.git
#   cd ~/androidvps-panel && su -c "sh $PWD/battery-helper.sh"
# Prompt Magisk: tap Allow + centang ingat pilihan. Kalau prompt tidak
# muncul, buka aplikasi Magisk -> Superuser, beri izin root ke Termux,
# lalu ulangi. Biarkan Termux jalan (jangan swipe-kill).
# Berhenti: Ctrl+C. Sekali jalan saja: battery-helper.sh --once
#
# Aman: hanya membaca dumpsys battery/telephony/wifi + menulis satu file
# JSON. Tidak ada token, tidak ada jaringan, tidak mengubah setting apa pun.
#
# Env opsional: OUT=/path/battery.json  INTERVAL=15  DUMPSYS=/system/bin/dumpsys

INTERVAL="${INTERVAL:-15}"
DUMPSYS="${DUMPSYS:-dumpsys}"
OUT="${OUT:-/sdcard/AndroidVPS/battery.json}"

# Folder bersama: /sdcard biasanya terbaca panel. Kalau gagal tulis,
# coba storage emulated, terakhir folder home.
pick_out() {
  for d in "$(dirname "$OUT")" /sdcard/AndroidVPS /storage/emulated/0/AndroidVPS "$HOME/AndroidVPS"; do
    mkdir -p "$d" 2>/dev/null && [ -w "$d" ] && { OUT="$d/battery.json"; return 0; }
  done
  OUT="$HOME/battery.json"
}
pick_out

san() { printf '%s' "$1" | tr -d '"\\' | tr -d '\n\r\t'; }
num_or_null() { case "$1" in ''|*[!0-9.-]*) printf 'null' ;; *) printf '%s' "$1" ;; esac; }

collect() {
  BATT="$($DUMPSYS battery 2>/dev/null)"
  TEL="$($DUMPSYS telephony.registry 2>/dev/null | grep -iE 'signal|operator|rsrp|asu' | head -60)"
  WIFI="$(cmd wifi status 2>/dev/null | head -20; $DUMPSYS wifi 2>/dev/null | grep -iE 'SSID|RSSI|Link speed' | head -10)"

  get() { printf '%s\n' "$BATT" | sed -n "s/^[[:space:]]*$1:[[:space:]]*//p" | head -1; }
  LEVEL="$(get level)"; STATUS_CODE="$(get status)"; PLUGGED="$(get plugged)"
  TEMP="$(get temperature)"; VOLT="$(get voltage)"; HEALTH_CODE="$(get health)"; TECH="$(get technology)"
  case "$STATUS_CODE" in
    2) STATUS="Charging" ;; 3) STATUS="Discharging" ;; 4) STATUS="Not charging" ;;
    5) STATUS="Full" ;; *) STATUS="Unknown" ;;
  esac
  case "$HEALTH_CODE" in
    2) HEALTH="Good" ;; 3) HEALTH="Overheat" ;; 4) HEALTH="Dead" ;;
    5) HEALTH="Over voltage" ;; 6) HEALTH="Failure" ;; 7) HEALTH="Cold" ;; *) HEALTH="Unknown" ;;
  esac
  TEMPC="null"; [ -n "$TEMP" ] && TEMPC="$(awk -v t="$TEMP" 'BEGIN{printf "%.1f", t/10}')"
  VOLTV="null"; [ -n "$VOLT" ] && VOLTV="$(awk -v v="$VOLT" 'BEGIN{printf "%.2f", v/1000}')"

  DBM="$(printf '%s\n' "$TEL" | sed -n 's/.*\(-[0-9][0-9]*\)[[:space:]]*dBm.*/\1/p' | head -1)"
  [ -z "$DBM" ] && DBM="$(printf '%s\n' "$TEL" | sed -n 's/.*[Rr]srp[=:[[:space:]]]*\(-[0-9][0-9]*\).*/\1/p' | head -1)"
  ASU="$(printf '%s\n' "$TEL" | sed -n 's/.*[Aa]su[=:[[:space:]]]*\([0-9][0-9]*\).*/\1/p' | head -1)"
  OPERATOR="$(printf '%s\n' "$TEL" | sed -n 's/.*mOperatorAlphaLong=\([^ ,]*\).*/\1/p' | head -1)"
  NETTYPE="$(printf '%s\n' "$TEL" | grep -oE 'LTE|NR|5G|WCDMA|HSPA|EDGE|GPRS|CDMA|EVDO' | head -1)"

  SSID="$(printf '%s\n' "$WIFI" | sed -n 's/.*SSID:[[:space:]]*"\?\([^",]*\)".*/\1/p' | head -1)"
  [ -z "$SSID" ] && SSID="$(printf '%s\n' "$WIFI" | sed -n 's/.*connected to "\([^"]*\)".*/\1/p' | head -1)"
  case "$SSID" in *unknown*|*Unknown*) SSID="" ;; esac
  RSSI="$(printf '%s\n' "$WIFI" | sed -n 's/.*RSSI:[[:space:]]*\(-[0-9][0-9]*\).*/\1/p' | head -1)"
  LINK="$(printf '%s\n' "$WIFI" | sed -n 's/.*Link speed:[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -1)"

  TS="$(date +%s)"
  TMP="$OUT.tmp.$$"
  {
    printf '{"ts":%s,"source":"battery-helper",' "$TS"
    printf '"battery":{"percent":%s,"status":"%s","plugged":%s,"tempC":%s,"voltageV":%s,"health":"%s","technology":"%s"},' \
      "$(num_or_null "$LEVEL")" "$(san "$STATUS")" "$(num_or_null "$PLUGGED")" "$TEMPC" "$VOLTV" "$(san "$HEALTH")" "$(san "$TECH")"
    printf '"signal":{"dbm":%s,"asu":%s,"operator":%s,"type":%s},' \
      "$(num_or_null "$DBM")" "$(num_or_null "$ASU")" \
      "$([ -n "$OPERATOR" ] && printf '"%s"' "$(san "$OPERATOR")" || printf 'null')" \
      "$([ -n "$NETTYPE" ] && printf '"%s"' "$(san "$NETTYPE")" || printf 'null')"
    printf '"wifi":{"ssid":%s,"rssi":%s,"linkSpeedMbps":%s}}' \
      "$([ -n "$SSID" ] && printf '"%s"' "$(san "$SSID")" || printf 'null')" \
      "$(num_or_null "$RSSI")" "$(num_or_null "$LINK")"
    printf '\n'
  } > "$TMP" 2>/dev/null && mv -f "$TMP" "$OUT" 2>/dev/null
}

if [ "$1" = "--once" ]; then
  collect && echo "battery-helper: tertulis ke $OUT" && cat "$OUT"
  exit 0
fi

echo "battery-helper jalan: menulis $OUT tiap ${INTERVAL} detik. Ctrl+C berhenti."
echo "Biarkan Termux tetap hidup (jangan swipe-kill), layar boleh mati."
while true; do
  collect
  sleep "$INTERVAL"
done
