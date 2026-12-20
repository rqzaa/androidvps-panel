#!/system/bin/sh
# battery-helper.sh — anti-lock + jembatan baterai/sinyal Android -> panel
# web AndroidVPS. v1.4.6: Status HP battery/signal terbaca lagi.
# Helper menulis battery.json ke SEMUA folder bersama writable (nsenter
# namespace init bisa mengubah arti /sdcard), battery fallback sysfs
# power_supply, signal fallback cmd phone/getprop.
#
# Kenapa perlu: panel jalan di dalam Debian proot; /system Android tidak
# ter-bind ke proot, jadi panel tidak bisa menyentuh Android walau HP root
# (uid=0 di Debian itu root proot palsu). Helper ini jalan di sisi Android
# sebagai root: (1) menerapkan anti-lock, (2) menulis JSON tiap 15 detik ke
# folder bersama, panel membacanya realtime (Settings -> Anti-lock).
#
# Anti-lock yang diterapkan (best-effort, hasil diverifikasi + dilaporkan
# ke panel, bukan sekadar diklaim):
#   - kernel partial wake lock (/sys/power/wake_lock): CPU tidak suspend
#     walau layar mati; dilepas saat helper berhenti (Ctrl+C)
#   - termux-wake-lock bila Termux:API terpasang
#   - wifi_sleep_policy=2 (Wi-Fi tidak tidur), svc wifi enable
#   - doze whitelist + appops RUN_IN_BACKGROUND/RUN_ANY_IN_BACKGROUND
#     allow + standby bucket active untuk AndroidVPS + Termux
#   - phantom process killer dimatikan (max_phantom_processes raksasa +
#     monitor phantom procs off) — ini yang sering membunuh proot
#   - battery saver (low_power) dimatikan, doze dimatikan
#     (DISABLE_DOZE=0 untuk melewati yang terakhir)
# APK sendiri sudah memegang partial wake lock + Wi-Fi lock selama server
# start; helper ini menutup celah doze/phantom/vendor freezer di atasnya.
#
# Cara pakai (Termux, tanpa git):
#   pkg install -y curl
#   curl -LO https://raw.githubusercontent.com/rqzaa/androidvps-panel/main/battery-helper.sh
#   su -c "sh $PWD/battery-helper.sh"
# Update: Ctrl+C helper lama, ulangi curl + su di atas (instance lama
# juga dimatikan by PID otomatis). v1.4.5: binary ketemu tapi wrapper
# app_process exit 2 tanpa stderr (namespace/CLASSPATH su Magisk) —
# helper kini relaunch via nsenter ke namespace init, export
# BOOTCLASSPATH framework, dan fallback app_process langsung.
# Prompt Magisk: tap Allow + centang ingat pilihan. Kalau prompt tidak
# muncul, buka aplikasi Magisk -> Superuser, beri izin root ke Termux,
# lalu ulangi. Biarkan Termux jalan (jangan swipe-kill), layar boleh mati.
# Berhenti: Ctrl+C. Sekali jalan saja: battery-helper.sh --once
# Update helper lama: jalankan perintah yang sama, instance lama dimatikan
# by PID otomatis.
#
# Batas jujur: custom ROM/vendor freezer agresif masih bisa membunuh
# aplikasi. Opsi terakhir: Developer options -> Stay awake while charging
# + brightness minimum (layar redup, server pasti hidup).
#
# Memory: helper juga menulis RAM/swap/zram (/proc/meminfo, /proc/swaps,
# /sys/block/zram*) tiap loop, dan menjalankan perintah allowlist dari
# panel (file panel-command.json di folder yang sama): drop-caches dan
# reset-swap (ditolak bila RAM available tidak cukup menampung swap
# terpakai + 256MB). Hasil + available sebelum/sesudah dilaporkan balik
# di battery.json. Jujur: drop_caches membuang page cache, tidak menambah
# RAM bebas beneran — angka available sebelum/sesudah yang bicara.
#
# Env opsional: OUT=/path/battery.json INTERVAL=15 DUMPSYS=dumpsys
#   ANTI_LOCK=1 DISABLE_DOZE=1 APK_PKG=... TERMUX_PKG=com.termux

# su (Magisk) sering memberi PATH kosong/Termux saja: settings, svc,
# device_config, cmd, dumpsys, am ada di /system/bin dan tidak ketemu.
# Export PATH Android + env app_process, lalu resolve binary absolut.
SYSTEM_BIN_DIR="${SYSTEM_BIN_DIR:-/system/bin}"
export PATH="$SYSTEM_BIN_DIR:/system/bin:/system/xbin:/system_ext/bin:/product/bin:${PATH:-}"
export ANDROID_ROOT="${ANDROID_ROOT:-/system}"
export ANDROID_DATA="${ANDROID_DATA:-/data}"
resolve_bin() {
  # $1 nama; cetak path absolut bila ada, else nama polos (PATH fallback)
  for d in "$SYSTEM_BIN_DIR" /system/bin /system/xbin /system_ext/bin /product/bin; do
    [ -x "$d/$1" ] && { printf '%s' "$d/$1"; return 0; }
  done
  command -v "$1" 2>/dev/null || printf '%s' "$1"
}
BIN_SETTINGS="$(resolve_bin settings)"
BIN_SVC="$(resolve_bin svc)"
BIN_CMD="$(resolve_bin cmd)"
BIN_AM="$(resolve_bin am)"
BIN_DEVICE_CONFIG="$(resolve_bin device_config)"
BIN_SWAPOFF="$(resolve_bin swapoff)"
BIN_SWAPON="$(resolve_bin swapon)"
BIN_MKSWAP="$(resolve_bin mkswap)"
BIN_APP_PROCESS="$(resolve_bin app_process)"
BIN_NSENTER="$(resolve_bin nsenter)"
BIN_ENV="$(resolve_bin env)"
FRAMEWORK_DIR="${FRAMEWORK_DIR:-/system/framework}"

# v1.4.5: su Magisk dari Termux sering di mount namespace sendiri tanpa
# framework ter-bind benar -> wrapper settings/svc/device_config (script
# app_process) exit 2 tanpa stderr walau binary ketemu. Relaunch diri
# sekali ke namespace init (pid 1): mount/uts/ipc/net/pid. Guard env
# anti-loop; hanya di Android asli (/system/bin/settings ada) atau
# FORCE_NSENTER=1 (tes). Gagal nsenter -> lanjut tanpa, bukan mati.
case "$0" in /*) SELF="$0" ;; *) SELF="$PWD/$0" ;; esac
NSENTERED=0
[ -n "$ANTI_LOCK_NSENTERED" ] && NSENTERED=1
if [ -z "$ANTI_LOCK_NSENTERED" ] && [ -x "$BIN_NSENTER" ] && [ -f "$SELF" ] \
   && { [ -x /system/bin/settings ] || [ "$FORCE_NSENTER" = "1" ]; } \
   && [ "$(id -u 2>/dev/null)" = "0" ]; then
  MNT_SELF="$(readlink /proc/self/ns/mnt 2>/dev/null)"
  MNT_INIT="$(readlink /proc/1/ns/mnt 2>/dev/null)"
  if [ -n "$MNT_SELF" ] && [ -n "$MNT_INIT" ] && [ "$MNT_SELF" != "$MNT_INIT" ]; then
    if "$BIN_NSENTER" -t 1 -m -u -i -n -p -- true 2>/dev/null; then
      echo "battery-helper: relaunch ke namespace init via nsenter..."
      exec "$BIN_NSENTER" -t 1 -m -u -i -n -p -- "$BIN_ENV" ANTI_LOCK_NSENTERED=1 sh "$SELF" "$@"
    else
      echo "battery-helper: nsenter ke init gagal, lanjut di namespace sekarang."
    fi
  fi
fi

# BOOTCLASSPATH/CLASSPATH sering hilang di su Magisk -> app_process
# tidak bisa load framework -> exit 2. Bangun dari jar standar yang ada.
if [ -z "$BOOTCLASSPATH" ]; then
  for j in core-oj core-libart okhttp bouncycastle apache-xml core-icu4j \
           framework ext telephony-common voip-common ims-common \
           framework-atb-backward-compat; do
    [ -f "$FRAMEWORK_DIR/$j.jar" ] && BOOTCLASSPATH="${BOOTCLASSPATH:+$BOOTCLASSPATH:}$FRAMEWORK_DIR/$j.jar"
  done
  export BOOTCLASSPATH
fi
if [ -z "$CLASSPATH" ] && [ -f "$FRAMEWORK_DIR/framework.jar" ]; then
  CLASSPATH="$FRAMEWORK_DIR/framework.jar"; export CLASSPATH
fi
DIAG_TXT=""
INTERVAL="${INTERVAL:-15}"
DUMPSYS="${DUMPSYS:-$(resolve_bin dumpsys)}"
OUT="${OUT:-/sdcard/AndroidVPS/battery.json}"
ANTI_LOCK="${ANTI_LOCK:-1}"
DISABLE_DOZE="${DISABLE_DOZE:-1}"
APK_PKG="${APK_PKG:-com.karuhundeveloper.androidvps}"
TERMUX_PKG="${TERMUX_PKG:-com.termux}"
WAKE_LOCK_FILE="${WAKE_LOCK_FILE:-/sys/power/wake_lock}"
WAKE_UNLOCK_FILE="${WAKE_UNLOCK_FILE:-/sys/power/wake_unlock}"
WAKE_NAME="androidvps-antilock"
LOOP=0
APPLY_ERRORS=0
APPLIED=0
MEMINFO_FILE="${MEMINFO_FILE:-/proc/meminfo}"
SWAPS_FILE="${SWAPS_FILE:-/proc/swaps}"
ZRAM_DIR="${ZRAM_DIR:-/sys/block}"
DROP_CACHES_FILE="${DROP_CACHES_FILE:-/proc/sys/vm/drop_caches}"
COMPACT_FILE="${COMPACT_FILE:-/proc/sys/vm/compact_memory}"
LAST_CMD_JSON="null"
LAST_ERRORS_JSON="[]"
ERR_ITEMS=""

# Folder bersama v1.4.6: tulis ke SEMUA kandidat writable, bukan satu.
# Nsenter ke namespace init mengubah mount /sdcard (FUSE emulated bisa
# beda dari namespace Termux/proot panel), jadi satu path saja bisa
# nyangkut di namespace yang tidak dilihat panel. Kandidat: sdcard,
# storage emulated/self/runtime, data media, data local tmp, shared
# projects tersembunyi, Termux storage, home.
OUT_DIRS=""
pick_out() {
  for d in "$(dirname "$OUT")" /sdcard/AndroidVPS /storage/emulated/0/AndroidVPS \
           /storage/self/primary/AndroidVPS /mnt/runtime/default/emulated/0/AndroidVPS \
           /mnt/sdcard/AndroidVPS /data/media/0/AndroidVPS /data/local/tmp/AndroidVPS \
           /mnt/projects/.androidvps "$HOME/storage/shared/AndroidVPS" "$HOME/AndroidVPS"; do
    case " $OUT_DIRS " in *" $d "*) continue ;; esac
    if mkdir -p "$d" 2>/dev/null && [ -w "$d" ]; then
      OUT_DIRS="${OUT_DIRS:+$OUT_DIRS }$d"
    fi
  done
  if [ -n "$OUT_DIRS" ]; then
    OUT="$(printf '%s' "$OUT_DIRS" | cut -d' ' -f1)/battery.json"
  else
    OUT="$HOME/battery.json"; OUT_DIRS="$HOME"
  fi
}
pick_out
OUT_DIR="$(dirname "$OUT")"
PIDFILE="$OUT_DIR/.battery-helper.pid"

# Satu instance: matikan helper lama by PID (cek cmdline, bukan pkill).
if [ "$1" != "--once" ] && [ -f "$PIDFILE" ]; then
  OLD="$(cat "$PIDFILE" 2>/dev/null)"
  if [ -n "$OLD" ] && [ "$OLD" != "$$" ] && kill -0 "$OLD" 2>/dev/null; then
    if tr '\0' ' ' < "/proc/$OLD/cmdline" 2>/dev/null | grep -q battery-helper; then
      echo "battery-helper lama (PID $OLD) dimatikan, diganti instance ini."
      kill "$OLD" 2>/dev/null
      sleep 1
    fi
  fi
  echo $$ > "$PIDFILE" 2>/dev/null
fi

release_wakelock() {
  [ -w "$WAKE_UNLOCK_FILE" ] && echo "$WAKE_NAME" > "$WAKE_UNLOCK_FILE" 2>/dev/null
  [ "$1" != "--once" ] && rm -f "$PIDFILE" 2>/dev/null
}
trap 'release_wakelock; exit 0' INT TERM

san() { printf '%s' "$1" | tr -d '"\\' | tr -d '\n\r\t'; }
num_or_null() { case "$1" in ''|*[!0-9.-]*) printf 'null' ;; *) printf '%s' "$1" ;; esac; }
bool() { [ "$1" = "1" ] && printf 'true' || printf 'false'; }

ERR_TMP="${TMPDIR:-/data/local/tmp}/.antilock-err.$$"
# Redirect stderr ke folder yang tidak ada = perintah tidak pernah jalan
# dan exit 2 tanpa stderr. Fallback ke folder bersama yang pasti writable.
[ -w "$(dirname "$ERR_TMP")" ] || ERR_TMP="$OUT_DIR/.antilock-err.$$"
LAST_ERR_TXT=""
run_cmd_q() { # diam: set LAST_ERR_TXT, return code asli
  "$@" >/dev/null 2>"$ERR_TMP"; RC=$?
  LAST_ERR_TXT="$(cat "$ERR_TMP" 2>/dev/null | tr '\n\r' '  ' | cut -c1-300)"
  [ -n "$LAST_ERR_TXT" ] || LAST_ERR_TXT="exit $RC tanpa stderr"
  return $RC
}
record_error() { # $1 label, $2 stderr
  APPLY_ERRORS=$((APPLY_ERRORS + 1))
  echo "anti-lock gagal: $1 — $2"
  [ -n "$ERR_ITEMS" ] && ERR_ITEMS="$ERR_ITEMS,"
  ERR_ITEMS="$ERR_ITEMS\"$1 — $(san "$2")\""
}
run_cmd() { run_cmd_q "$@" || { record_error "$*" "$LAST_ERR_TXT"; return 1; }; }
# settings/device_config/svc wrapper app_process; gagal -> jalur native
# cmd. Error hanya dicatat bila KEDUA jalur gagal (stderr dua-duanya).
# Jalur terakhir: app_process langsung, lewati wrapper script yang
# exit 2. CLASSPATH jar perintahnya, class persis isi wrapper Android.
app_process_run() { # $1 jar $2 class, sisanya argumen
  _jar="$1"; _cls="$2"; shift 2
  _old_cp="$CLASSPATH"; CLASSPATH="$FRAMEWORK_DIR/$_jar"; export CLASSPATH
  run_cmd_q "$BIN_APP_PROCESS" "$SYSTEM_BIN_DIR" "$_cls" "$@"; _rc=$?
  CLASSPATH="$_old_cp"; export CLASSPATH
  return $_rc
}
settings_put() {
  run_cmd_q "$BIN_SETTINGS" put global "$1" "$2" && return 0
  E1="$LAST_ERR_TXT"
  run_cmd_q "$BIN_CMD" settings put global "$1" "$2" && return 0
  E2="$LAST_ERR_TXT"
  app_process_run settings.jar com.android.commands.settings.Settings put global "$1" "$2" && return 0
  record_error "settings put global $1 $2" "settings: $E1 | cmd: $E2 | app_process: $LAST_ERR_TXT"; return 1
}
device_config_put() {
  run_cmd_q "$BIN_DEVICE_CONFIG" put "$1" "$2" "$3" && return 0
  E1="$LAST_ERR_TXT"
  run_cmd_q "$BIN_CMD" device_config put "$1" "$2" "$3" && return 0
  E2="$LAST_ERR_TXT"
  app_process_run deviceconfig.jar com.android.commands.deviceconfig.DeviceConfig put "$1" "$2" "$3" && return 0
  record_error "device_config put $1 $2 $3" "device_config: $E1 | cmd: $E2 | app_process: $LAST_ERR_TXT"; return 1
}
wifi_enable() {
  run_cmd_q "$BIN_SVC" wifi enable && return 0
  E1="$LAST_ERR_TXT"
  run_cmd_q "$BIN_CMD" wifi set-wifi-enabled enabled && return 0
  E2="$LAST_ERR_TXT"
  app_process_run svc.jar com.android.commands.svc.Svc wifi enable && return 0
  record_error "svc wifi enable" "svc: $E1 | cmd: $E2 | app_process: $LAST_ERR_TXT"; return 1
}
# cmd/am juga wrapper app_process: fallback class langsungnya.
cmd_run() {
  run_cmd_q "$BIN_CMD" "$@" && return 0
  E1="$LAST_ERR_TXT"
  app_process_run cmd.jar com.android.commands.cmd.Cmd "$@" && return 0
  record_error "cmd $*" "cmd: $E1 | app_process: $LAST_ERR_TXT"; return 1
}
am_run() {
  run_cmd_q "$BIN_AM" "$@" && return 0
  E1="$LAST_ERR_TXT"
  app_process_run am.jar com.android.commands.am.Am "$@" && return 0
  record_error "am $*" "am: $E1 | app_process: $LAST_ERR_TXT"; return 1
}
# Get dengan rantai yang sama (stdout), untuk verifikasi + diagnosis.
settings_get() {
  V="$("$BIN_SETTINGS" get global "$1" 2>/dev/null)" && [ -n "$V" ] && { printf '%s' "$V"; return 0; }
  V="$("$BIN_CMD" settings get global "$1" 2>/dev/null)" && [ -n "$V" ] && { printf '%s' "$V"; return 0; }
  _old_cp="$CLASSPATH"; CLASSPATH="$FRAMEWORK_DIR/settings.jar"; export CLASSPATH
  V="$("$BIN_APP_PROCESS" "$SYSTEM_BIN_DIR" com.android.commands.settings.Settings get global "$1" 2>/dev/null)"; _rc=$?
  CLASSPATH="$_old_cp"; export CLASSPATH
  [ $_rc -eq 0 ] && [ -n "$V" ] && { printf '%s' "$V"; return 0; }
  return 1
}
device_config_get() {
  V="$("$BIN_DEVICE_CONFIG" get "$1" "$2" 2>/dev/null)" && [ -n "$V" ] && { printf '%s' "$V"; return 0; }
  V="$("$BIN_CMD" device_config get "$1" "$2" 2>/dev/null)" && [ -n "$V" ] && { printf '%s' "$V"; return 0; }
  _old_cp="$CLASSPATH"; CLASSPATH="$FRAMEWORK_DIR/deviceconfig.jar"; export CLASSPATH
  V="$("$BIN_APP_PROCESS" "$SYSTEM_BIN_DIR" com.android.commands.deviceconfig.DeviceConfig get "$1" "$2" 2>/dev/null)"; _rc=$?
  CLASSPATH="$_old_cp"; export CLASSPATH
  [ $_rc -eq 0 ] && [ -n "$V" ] && { printf '%s' "$V"; return 0; }
  return 1
}
# Diagnosis sekali jalan: tampil di Termux + panel, biar exit 2
# berikutnya ketahuan sebabnya, bukan tebakan.
diagnose() {
  D_ID="$(id 2>/dev/null)"
  D_JAR="$(ls -l "$FRAMEWORK_DIR/settings.jar" 2>&1 | head -1)"
  D_WSP="$(settings_get wifi_sleep_policy)"; D_RC=$?
  echo "diagnosis: $D_ID"
  echo "diagnosis: nsentered=$NSENTERED settings.jar: $D_JAR"
  echo "diagnosis: BOOTCLASSPATH ${BOOTCLASSPATH:-KOSONG}"
  echo "diagnosis: settings get global wifi_sleep_policy = ${D_WSP:-<gagal>} (exit $D_RC)"
  DIAG_TXT="nsentered=$NSENTERED; $D_ID; settings.jar $D_JAR; BOOTCLASSPATH ${BOOTCLASSPATH:-KOSONG}; wifi_sleep_policy=${D_WSP:-gagal} exit $D_RC"
}

apply_antilock() {
  [ "$ANTI_LOCK" = "1" ] || return 0
  APPLY_ERRORS=0; ERR_ITEMS=""
  # Kernel partial wake lock: cegah CPU suspend tanpa layar nyala.
  if [ -w "$WAKE_LOCK_FILE" ]; then
    echo "$WAKE_NAME" > "$WAKE_LOCK_FILE" 2>/dev/null || APPLY_ERRORS=$((APPLY_ERRORS + 1))
  else
    APPLY_ERRORS=$((APPLY_ERRORS + 1))
    echo "anti-lock: $WAKE_LOCK_FILE tidak bisa ditulis (bukan root?)"
  fi
  # Termux wake lock bila Termux:API ada (best-effort, sebagai root
  # intent-nya kadang ditolak — kernel wake lock di atas yang utama).
  for twl in "$(command -v termux-wake-lock 2>/dev/null)" \
             /data/data/com.termux/files/usr/bin/termux-wake-lock; do
    [ -n "$twl" ] && [ -x "$twl" ] && { "$twl" >/dev/null 2>&1; break; }
  done
  # Wi-Fi tidak tidur saat layar mati.
  settings_put wifi_sleep_policy 2
  wifi_enable
  # Battery saver + adaptive battery mati.
  settings_put low_power 0
  settings_put adaptive_battery_management_enabled 0
  # Phantom process killer (Android 12+): pembunuh proot nomor satu.
  device_config_put activity_manager max_phantom_processes 2147483647
  settings_put settings_enable_monitor_phantom_procs false
  # Doze mati total (server colok charger; DISABLE_DOZE=0 untuk skip).
  [ "$DISABLE_DOZE" = "1" ] && run_cmd "$DUMPSYS" deviceidle disable
  for pkg in "$APK_PKG" "$TERMUX_PKG"; do
    run_cmd "$DUMPSYS" deviceidle whitelist "+$pkg"
    cmd_run appops set "$pkg" RUN_IN_BACKGROUND allow
    cmd_run appops set "$pkg" RUN_ANY_IN_BACKGROUND allow
    am_run set-standby-bucket "$pkg" active
  done
  APPLIED=1
  LAST_ERRORS_JSON="[$ERR_ITEMS]"
}

# Verifikasi keadaan nyata untuk dilaporkan ke panel (bukan klaim).
antilock_json() {
  if [ "$ANTI_LOCK" != "1" ]; then printf 'null'; return; fi
  WL=0
  [ -r "$WAKE_LOCK_FILE" ] && grep -qw "$WAKE_NAME" "$WAKE_LOCK_FILE" 2>/dev/null && WL=1
  WSP="$(settings_get wifi_sleep_policy)"
  WHITELIST="$($DUMPSYS deviceidle whitelist 2>/dev/null)"
  WL_APK=0; printf '%s\n' "$WHITELIST" | grep -q "$APK_PKG" && WL_APK=1
  WL_TMX=0; printf '%s\n' "$WHITELIST" | grep -q "$TERMUX_PKG" && WL_TMX=1
  APPOPS="$("$BIN_CMD" appops get "$APK_PKG" RUN_ANY_IN_BACKGROUND 2>/dev/null)"
  AO=0; printf '%s' "$APPOPS" | grep -qi allow && AO=1
  BUCKET="$("$BIN_AM" get-standby-bucket "$APK_PKG" 2>/dev/null | tr -d ' \n\r')"
  PHANTOM="$(device_config_get activity_manager max_phantom_processes | tr -d ' \n\r')"
  SCREEN="$($DUMPSYS power 2>/dev/null | sed -n 's/.*mWakefulness=\([A-Za-z]*\).*/\1/p' | head -1)"
  printf '{"applied":%s,"wakeLock":%s,"wifiSleepPolicy":%s,"whitelistApk":%s,"whitelistTermux":%s,"appopsApk":%s,"standbyApk":%s,"phantomMax":%s,"dozeDisableTried":%s,"screen":%s,"errors":%s,"lastErrors":%s,"nsentered":%s,"diag":"%s","bins":{"settings":"%s","svc":"%s","cmd":"%s","dumpsys":"%s"}}' \
    "$(bool "$APPLIED")" "$(bool "$WL")" "$(num_or_null "$WSP")" \
    "$(bool "$WL_APK")" "$(bool "$WL_TMX")" "$(bool "$AO")" \
    "$([ -n "$BUCKET" ] && printf '"%s"' "$(san "$BUCKET")" || printf 'null')" \
    "$([ -n "$PHANTOM" ] && printf '"%s"' "$(san "$PHANTOM")" || printf 'null')" \
    "$(bool "$DISABLE_DOZE")" \
    "$([ -n "$SCREEN" ] && printf '"%s"' "$(san "$SCREEN")" || printf 'null')" \
    "$APPLY_ERRORS" "$LAST_ERRORS_JSON" "$(bool "$NSENTERED")" "$(san "$DIAG_TXT" | cut -c1-500)" \
    "$(san "$BIN_SETTINGS")" "$(san "$BIN_SVC")" "$(san "$BIN_CMD")" "$(san "$DUMPSYS")"
}

mem_kb() { sed -n "s/^$1:[[:space:]]*\([0-9]*\).*/\1/p" "$MEMINFO_FILE" 2>/dev/null | head -1; }

memory_json() {
  SWAPS_JSON=""; FIRST=1
  if [ -r "$SWAPS_FILE" ]; then
    while read -r NAME TYPE SIZE USED PRIO; do
      case "$NAME" in Filename|'') continue ;; esac
      [ "$FIRST" = 1 ] || SWAPS_JSON="$SWAPS_JSON,"
      FIRST=0
      SWAPS_JSON="$SWAPS_JSON{\"name\":\"$(san "$NAME")\",\"type\":\"$(san "$TYPE")\",\"sizeKB\":$(num_or_null "$SIZE"),\"usedKB\":$(num_or_null "$USED"),\"priority\":$(num_or_null "$PRIO")}"
    done < "$SWAPS_FILE"
  fi
  ZRAM_JSON=""; FIRST=1
  for z in "$ZRAM_DIR"/zram*; do
    [ -d "$z" ] || continue
    DISK="$(cat "$z/disksize" 2>/dev/null)"
    MM="$(cat "$z/mm_stat" 2>/dev/null)"
    ORIG="$(printf '%s' "$MM" | awk '{print $1}')"
    COMPR="$(printf '%s' "$MM" | awk '{print $2}')"
    MEMUSED="$(printf '%s' "$MM" | awk '{print $3}')"
    ALGO="$(sed -n 's/.*\[\([^]]*\)\].*/\1/p' "$z/comp_algorithm" 2>/dev/null | head -1)"
    [ "$FIRST" = 1 ] || ZRAM_JSON="$ZRAM_JSON,"
    FIRST=0
    ZRAM_JSON="$ZRAM_JSON{\"name\":\"$(basename "$z")\",\"diskSizeBytes\":$(num_or_null "$DISK"),\"origBytes\":$(num_or_null "$ORIG"),\"comprBytes\":$(num_or_null "$COMPR"),\"memUsedBytes\":$(num_or_null "$MEMUSED"),\"algorithm\":$([ -n "$ALGO" ] && printf '"%s"' "$(san "$ALGO")" || printf 'null')}"
  done
  printf '{"ramTotalKB":%s,"ramFreeKB":%s,"ramAvailableKB":%s,"cachedKB":%s,"buffersKB":%s,"swapTotalKB":%s,"swapFreeKB":%s,"swaps":[%s],"zram":[%s]}' \
    "$(num_or_null "$(mem_kb MemTotal)")" "$(num_or_null "$(mem_kb MemFree)")" \
    "$(num_or_null "$(mem_kb MemAvailable)")" "$(num_or_null "$(mem_kb Cached)")" \
    "$(num_or_null "$(mem_kb Buffers)")" "$(num_or_null "$(mem_kb SwapTotal)")" \
    "$(num_or_null "$(mem_kb SwapFree)")" "$SWAPS_JSON" "$ZRAM_JSON"
}

# Perintah allowlist dari panel: panel-command.json {"id":"...","action":"..."}
# Hanya drop-caches + reset-swap. File dihapus setelah dijalankan.
run_panel_command() {
  CMD_FILE="${CMD_FILE:-}"
  if [ -z "$CMD_FILE" ]; then
    for d in $OUT_DIRS; do
      [ -f "$d/panel-command.json" ] && { CMD_FILE="$d/panel-command.json"; break; }
    done
  fi
  [ -n "$CMD_FILE" ] && [ -f "$CMD_FILE" ] || return 0
  RAW="$(cat "$CMD_FILE" 2>/dev/null)"
  rm -f "$CMD_FILE" 2>/dev/null
  CID="$(printf '%s' "$RAW" | sed -n 's/.*"id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)"
  ACTION="$(printf '%s' "$RAW" | sed -n 's/.*"action"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)"
  BEFORE="$(mem_kb MemAvailable)"
  OK=0; DETAIL=""
  case "$ACTION" in
    drop-caches)
      sync
      if echo 3 > "$DROP_CACHES_FILE" 2>/dev/null; then
        echo 1 > "$COMPACT_FILE" 2>/dev/null
        OK=1; DETAIL="drop_caches=3 + compact_memory"
      else
        DETAIL="drop_caches tidak bisa ditulis (bukan root?)"
      fi
      ;;
    reset-swap)
      SWAP_USED=$(( $(mem_kb SwapTotal) - $(mem_kb SwapFree) ))
      AVAIL="$(mem_kb MemAvailable)"
      # Guard: swapoff memindahkan isi swap ke RAM. Tolak bila RAM
      # available tidak menampung swap terpakai + margin 256MB.
      if [ -z "$AVAIL" ] || [ "$AVAIL" -lt $((SWAP_USED + 262144)) ]; then
        DETAIL="DITOLAK: RAM available ${AVAIL:-?}KB < swap terpakai ${SWAP_USED}KB + 256MB, swapoff bisa OOM-kill server"
      else
        OK=1
        while read -r NAME TYPE SIZE USED PRIO; do
          case "$NAME" in Filename|'') continue ;; esac
          if "$BIN_SWAPOFF" "$NAME" 2>/dev/null; then
            ZN="$(basename "$NAME")"
            if [ -w "$ZRAM_DIR/$ZN/reset" ]; then
              echo 1 > "$ZRAM_DIR/$ZN/reset" 2>/dev/null
              "$BIN_MKSWAP" "$NAME" >/dev/null 2>&1
            fi
            "$BIN_SWAPON" -p "${PRIO:-0}" "$NAME" 2>/dev/null || "$BIN_SWAPON" "$NAME" 2>/dev/null || OK=0
            DETAIL="$DETAIL $NAME reset+swapon"
          else
            OK=0; DETAIL="$DETAIL $NAME swapoff GAGAL"
          fi
        done < "$SWAPS_FILE"
        [ -z "$DETAIL" ] && { OK=0; DETAIL="tidak ada swap/zram aktif"; }
      fi
      ;;
    *)
      DETAIL="action tidak dikenal/ditolak: $(san "$ACTION")"
      ;;
  esac
  AFTER="$(mem_kb MemAvailable)"
  LAST_CMD_JSON="{\"id\":\"$(san "$CID")\",\"action\":\"$(san "$ACTION")\",\"ok\":$(bool "$OK"),\"detail\":\"$(san "$DETAIL")\",\"beforeAvailableKB\":$(num_or_null "$BEFORE"),\"afterAvailableKB\":$(num_or_null "$AFTER"),\"ts\":$(date +%s)}"
  echo "panel-command $ACTION ok=$OK $DETAIL"
}

collect() {
  BATT="$($DUMPSYS battery 2>/dev/null)"
  TEL="$($DUMPSYS telephony.registry 2>/dev/null | grep -iE 'signal|operator|rsrp|asu|mSignalStrength' | head -80)"
  # Fallback signal: cmd phone + getprop operator (dumpsys telephony
  # kadang kosong/permission di custom ROM).
  PHONE="$("$BIN_CMD" phone 2>/dev/null | head -40)"
  TEL="$TEL
$PHONE"
  PROP_OP="$(getprop gsm.operator.alpha 2>/dev/null)"
  [ -z "$PROP_OP" ] && PROP_OP="$(getprop gsm.sim.operator.alpha 2>/dev/null)"
  PROP_NET="$(getprop gsm.network.type 2>/dev/null)"
  WIFI="$("$BIN_CMD" wifi status 2>/dev/null | head -20; $DUMPSYS wifi 2>/dev/null | grep -iE 'SSID|RSSI|Link speed' | head -10)"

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
  # Fallback battery sysfs: dumpsys battery bisa kosong walau helper
  # jalan (app_process/permission), /sys/class/power_supply selalu ada.
  if [ -z "$LEVEL" ]; then
    for ps in "${POWER_SUPPLY_DIR:-/sys/class/power_supply}"/battery \
              "${POWER_SUPPLY_DIR:-/sys/class/power_supply}"/*; do
      [ -r "$ps/capacity" ] || continue
      LEVEL="$(cat "$ps/capacity" 2>/dev/null)"
      [ -n "$LEVEL" ] || continue
      SYS_STATUS="$(cat "$ps/status" 2>/dev/null)"
      [ -n "$SYS_STATUS" ] && STATUS="$SYS_STATUS"
      SYS_TEMP="$(cat "$ps/temp" 2>/dev/null)"
      [ -z "$TEMP" ] && [ -n "$SYS_TEMP" ] && TEMP="$SYS_TEMP"
      SYS_VOLT="$(cat "$ps/voltage_now" 2>/dev/null)"
      [ -z "$VOLT" ] && [ -n "$SYS_VOLT" ] && VOLT="$((SYS_VOLT / 1000))"
      [ -z "$TECH" ] && TECH="$(cat "$ps/technology" 2>/dev/null)"
      case "$STATUS" in Charging|Full) PLUGGED="${PLUGGED:-1}" ;; esac
      break
    done
  fi
  TEMPC="null"; [ -n "$TEMP" ] && TEMPC="$(awk -v t="$TEMP" 'BEGIN{printf "%.1f", t/10}')"
  VOLTV="null"; [ -n "$VOLT" ] && VOLTV="$(awk -v v="$VOLT" 'BEGIN{printf "%.2f", v/1000}')"

  DBM="$(printf '%s\n' "$TEL" | sed -n 's/.*\(-[0-9][0-9]*\)[[:space:]]*dBm.*/\1/p' | head -1)"
  [ -z "$DBM" ] && DBM="$(printf '%s\n' "$TEL" | sed -n 's/.*[Rr]srp[=:[[:space:]]]*\(-[0-9][0-9]*\).*/\1/p' | head -1)"
  ASU="$(printf '%s\n' "$TEL" | sed -n 's/.*[Aa]su[=:[[:space:]]]*\([0-9][0-9]*\).*/\1/p' | head -1)"
  OPERATOR="$(printf '%s\n' "$TEL" | sed -n 's/.*mOperatorAlphaLong=\([^ ,]*\).*/\1/p' | head -1)"
  [ -z "$OPERATOR" ] && OPERATOR="$PROP_OP"
  NETTYPE="$(printf '%s\n' "$TEL" | grep -oE 'LTE|NR|5G|WCDMA|HSPA|EDGE|GPRS|CDMA|EVDO' | head -1)"
  [ -z "$NETTYPE" ] && NETTYPE="$(printf '%s' "$PROP_NET" | tr 'a-z' 'A-Z' | grep -oE 'LTE|NR|5G|WCDMA|HSPA|EDGE|GPRS|CDMA|EVDO' | head -1)"

  SSID="$(printf '%s\n' "$WIFI" | sed -n 's/.*SSID:[[:space:]]*"\?\([^",]*\)".*/\1/p' | head -1)"
  [ -z "$SSID" ] && SSID="$(printf '%s\n' "$WIFI" | sed -n 's/.*connected to "\([^"]*\)".*/\1/p' | head -1)"
  case "$SSID" in *unknown*|*Unknown*) SSID="" ;; esac
  RSSI="$(printf '%s\n' "$WIFI" | sed -n 's/.*RSSI:[[:space:]]*\(-[0-9][0-9]*\).*/\1/p' | head -1)"
  LINK="$(printf '%s\n' "$WIFI" | sed -n 's/.*Link speed:[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -1)"

  TS="$(date +%s)"
  TMP="$OUT_DIR/.battery.json.src.$$"
  WRITTEN_JSON=""; _first=1
  for d in $OUT_DIRS; do
    [ "$_first" = 1 ] || WRITTEN_JSON="$WRITTEN_JSON,"
    _first=0; WRITTEN_JSON="$WRITTEN_JSON\"$d/battery.json\""
  done
  {
    printf '{"ts":%s,"source":"battery-helper","helperPid":%s,' "$TS" "$$"
    printf '"battery":{"percent":%s,"status":"%s","plugged":%s,"tempC":%s,"voltageV":%s,"health":"%s","technology":"%s"},' \
      "$(num_or_null "$LEVEL")" "$(san "$STATUS")" "$(num_or_null "$PLUGGED")" "$TEMPC" "$VOLTV" "$(san "$HEALTH")" "$(san "$TECH")"
    printf '"signal":{"dbm":%s,"asu":%s,"operator":%s,"type":%s},' \
      "$(num_or_null "$DBM")" "$(num_or_null "$ASU")" \
      "$([ -n "$OPERATOR" ] && printf '"%s"' "$(san "$OPERATOR")" || printf 'null')" \
      "$([ -n "$NETTYPE" ] && printf '"%s"' "$(san "$NETTYPE")" || printf 'null')"
    printf '"wifi":{"ssid":%s,"rssi":%s,"linkSpeedMbps":%s},' \
      "$([ -n "$SSID" ] && printf '"%s"' "$(san "$SSID")" || printf 'null')" \
      "$(num_or_null "$RSSI")" "$(num_or_null "$LINK")"
    printf '"antilock":%s,' "$(antilock_json)"
    printf '"memory":%s,"lastCommand":%s,"writtenPaths":[%s]}' "$(memory_json)" "$LAST_CMD_JSON" "$WRITTEN_JSON"
    printf '\n'
  } > "$TMP" 2>/dev/null || return 1
  # Atomic per folder: tmp di folder tujuan lalu mv.
  _ok=0
  for d in $OUT_DIRS; do
    _t="$d/.battery.json.tmp.$$"
    if cp "$TMP" "$_t" 2>/dev/null && mv -f "$_t" "$d/battery.json" 2>/dev/null; then
      _ok=1
    else
      rm -f "$_t" 2>/dev/null
    fi
  done
  rm -f "$TMP" 2>/dev/null
  [ "$_ok" = 1 ]
}

diagnose
apply_antilock

if [ "$1" = "--once" ]; then
  run_panel_command
  collect && echo "battery-helper: tertulis ke semua folder: $OUT_DIRS" && cat "$OUT"
  release_wakelock --once
  exit 0
fi

echo "battery-helper anti-lock jalan: menulis battery.json ke $OUT_DIRS tiap ${INTERVAL} detik. Ctrl+C berhenti."
echo "Wake lock + whitelist + phantom off diterapkan, layar boleh mati/lock."
echo "Biarkan Termux tetap hidup (jangan swipe-kill). Status: panel Settings -> Anti-lock."
while true; do
  run_panel_command
  collect
  LOOP=$((LOOP + 1))
  # Terapkan ulang tiap ~1 menit: ROM/vendor kadang me-reset whitelist,
  # appops, atau phantom limit setelah lock/update.
  if [ $((LOOP % 4)) -eq 0 ]; then apply_antilock; fi
  sleep "$INTERVAL"
done
