#!/bin/sh
# temp-guard.sh — jaga suhu HP AndroidVPS (Redmi 5A)
# Jalan di Termux sebagai root: su -c "sh temp-guard.sh"
# Cek suhu baterai tiap 60 dtk:
#   >= 45C  : catat peringatan
#   >= 48C  : drop caches + bunuh proses CPU terberat non-esensial
#   >= 52C  : sama + jeda lebih lama, catat KRITIS
# Panel/relay/cloudflared/nginx TIDAK pernah dibunuh.
# Status ditulis ke /sdcard/AndroidVPS/temp-guard.json + log temp-guard.log

OUT_DIR=/sdcard/AndroidVPS
mkdir -p "$OUT_DIR" 2>/dev/null
# Termux tanpa izin storage / root SELinux: fallback ke folder script
if [ ! -w "$OUT_DIR" ]; then OUT_DIR=$(dirname "$0"); fi
echo "temp-guard jalan, status+log di $OUT_DIR"
LOG="$OUT_DIR/temp-guard.log"
STATE="$OUT_DIR/temp-guard.json"
WARN=45
ACT=48
CRIT=52

read_temp() {
  # sysfs dulu (persepuluh derajat), fallback dumpsys battery
  for f in /sys/class/power_supply/battery/temp /sys/class/power_supply/Battery/temp; do
    if [ -r "$f" ]; then
      v=$(cat "$f" 2>/dev/null)
      case "$v" in ''|*[!0-9-]*) ;; *) echo $((v / 10)); return;; esac
    fi
  done
  v=$(dumpsys battery 2>/dev/null | sed -n 's/.*temperature: *\([0-9-]*\).*/\1/p' | head -1)
  case "$v" in ''|*[!0-9-]*) echo "";; *) echo $((v / 10));; esac
}

log() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >> "$LOG"; }

cool_down() {
  # drop caches (root)
  sync; echo 3 > /proc/sys/vm/drop_caches 2>/dev/null
  # bunuh 1 proses CPU terberat yang bukan esensial
  ps -eo pid,pcpu,comm 2>/dev/null | sort -k2 -rn | head -20 | while read pid cpu comm; do
    case "$comm" in
      *cloudflared*|*nginx*|*sshd*|*init*|*system*|*surfaceflinger*|*zygote*) continue;;
    esac
    # node panel/relay/status dilindungi lewat cmdline
    cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null)
    case "$cmd" in
      *panel*|*relay*|*status*|*8091*|*10001*|*8081*) continue;;
    esac
    if [ "${cpu%.*}" -ge 50 ] 2>/dev/null; then
      log "PANAS: bunuh pid=$pid cpu=$cpu% comm=$comm"
      kill "$pid" 2>/dev/null
      break
    fi
  done
}

log "temp-guard mulai (warn ${WARN}C, aksi ${ACT}C, kritis ${CRIT}C)"
while true; do
  T=$(read_temp)
  NOW=$(date +%s)
  if [ -z "$T" ]; then
    printf '{"tempC":null,"level":"unknown","ts":%s}\n' "$NOW" > "$STATE.tmp" && mv "$STATE.tmp" "$STATE"
    sleep 60; continue
  fi
  LEVEL=ok
  if [ "$T" -ge "$CRIT" ]; then
    LEVEL=kritis; log "KRITIS suhu ${T}C — pendinginan agresif"; cool_down
  elif [ "$T" -ge "$ACT" ]; then
    LEVEL=aksi; log "PANAS suhu ${T}C — pendinginan"; cool_down
  elif [ "$T" -ge "$WARN" ]; then
    LEVEL=waspada; log "waspada suhu ${T}C"
  fi
  printf '{"tempC":%s,"level":"%s","ts":%s}\n' "$T" "$LEVEL" "$NOW" > "$STATE.tmp" && mv "$STATE.tmp" "$STATE"
  # log jangan membengkak
  if [ -f "$LOG" ] && [ "$(wc -c < "$LOG")" -gt 262144 ]; then
    tail -200 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
  fi
  sleep 60
done
