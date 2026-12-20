#!/bin/bash
# Keepalive panel AndroidVPS: jaga proses di dalam Debian tetap jalan.
# PENTING: script ini TIDAK bisa melawan Android yang membunuh aplikasi
# AndroidVPS/proot saat layar lock. Wajib: Settings aplikasi ->
# Battery optimization -> Request exemption (Unrestricted), matikan
# battery saver vendor, colok charger. Script hanya menjaga proses
# selama aplikasinya hidup.
set -u
PANEL_DIR="${PANEL_DIR:-$HOME/panel}"
PANEL_PORT="${PANEL_PORT:-8091}"
INTERVAL="${KEEPALIVE_INTERVAL:-30}"
mkdir -p "$PANEL_DIR/run" "$PANEL_DIR/logs"
PIDFILE="$PANEL_DIR/run/keepalive.pid"
LOG="$PANEL_DIR/logs/keepalive.log"

# satu instance saja
if [ -f "$PIDFILE" ]; then
  OLD=$(cat "$PIDFILE" 2>/dev/null || true)
  if [ -n "${OLD:-}" ] && [ "$OLD" != "$$" ] && kill -0 "$OLD" 2>/dev/null; then
    echo "keepalive sudah jalan (PID $OLD)"
    exit 0
  fi
fi
echo $$ > "$PIDFILE"
trap 'rm -f "$PIDFILE"' EXIT

log() {
  echo "[$(date '+%F %T' 2>/dev/null || date)] $*" >> "$LOG"
  # rotasi sederhana: >256KB potong ke 200 baris terakhir
  SIZE=$(wc -c < "$LOG" 2>/dev/null || echo 0)
  if [ "$SIZE" -gt 262144 ]; then
    tail -200 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
  fi
}
port_up() {
  (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null && { exec 3>&- 3<&-; return 0; }
  return 1
}
pid_alive() { [ -n "${1:-}" ] && kill -0 "$1" 2>/dev/null; }


# Mode root OPSIONAL: hanya bila user menyalakan toggle "Mode root" di
# Settings panel (file .root-mode) DAN su Android terdeteksi. Semua perintah
# dicatat di log, tidak ada perubahan diam-diam.
if [ -f "$PANEL_DIR/.root-mode" ]; then
  SU=""
  for c in /system/bin/su /system/xbin/su /system_ext/bin/su /product/bin/su /sbin/su /debug_ramdisk/su /data/adb/magisk/su /data/adb/ksu/bin/su /data/adb/ap/bin/su; do
    [ -x "$c" ] && { SU="$c"; break; }
  done
  if [ -n "$SU" ]; then
    PKG="com.karuhundeveloper.androidvps"
    for CMD in \
      "settings put global stay_on_while_plugged_in 3" \
      "dumpsys deviceidle whitelist +$PKG" \
      "cmd appops set $PKG RUN_IN_BACKGROUND allow" \
      "svc wifi enable"; do
      log "root-mode: su -c $CMD"
      "$SU" -c "$CMD" >> "$LOG" 2>&1 || log "root-mode gagal: $CMD (Allow di Magisk?)"
    done
  else
    log "root-mode aktif tapi su Android tidak terdeteksi dari Debian, dilewati"
  fi
fi

log "keepalive mulai (interval ${INTERVAL}s, panel port $PANEL_PORT)"
while true; do
  # 1) Panel web
  if ! port_up "$PANEL_PORT"; then
    log "panel port $PANEL_PORT mati, menyalakan start.sh"
    if [ -f "$PANEL_DIR/start.sh" ]; then
      nohup bash "$PANEL_DIR/start.sh" >/dev/null 2>&1 &
    elif [ -f "$PANEL_DIR/server.js" ]; then
      (cd "$PANEL_DIR" && PANEL_PORT="$PANEL_PORT" nohup node --max-old-space-size=64 server.js >> panel.log 2>&1 &)
    fi
  fi
  # 2) cloudflared panel-managed (hanya bila token + binary ada)
  CF_PID=""
  [ -f "$PANEL_DIR/run/cloudflared.pid" ] && CF_PID=$(cat "$PANEL_DIR/run/cloudflared.pid" 2>/dev/null || true)
  if [ -f "$PANEL_DIR/.tunnel-token" ] && ! pid_alive "$CF_PID"; then
    BIN=""
    for c in "$PANEL_DIR/bin/cloudflared" /usr/local/bin/cloudflared /usr/bin/cloudflared; do
      [ -x "$c" ] && { BIN="$c"; break; }
    done
    if [ -n "$BIN" ]; then
      log "cloudflared mati, restart"
      nohup "$BIN" tunnel --no-autoupdate run --token "$(cat "$PANEL_DIR/.tunnel-token")" \
        >> "$PANEL_DIR/logs/cloudflared.log" 2>&1 &
      echo $! > "$PANEL_DIR/run/cloudflared.pid"
    fi
  fi
  # 3) nginx lokal (hanya reload/start bila binary + config ada)
  if [ -x /usr/sbin/nginx ] && ! port_up 8080; then
    log "nginx port 8080 mati, coba start"
    nginx -t >/dev/null 2>&1 && nginx 2>/dev/null || log "nginx gagal start (cek nginx -t)"
  fi
  # 4) Node app 3000: hanya catat, jangan restart aplikasi tak dikenal
  # (project panel-managed dijaga dari menu Projects)
  sleep "$INTERVAL"
done
