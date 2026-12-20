#!/bin/bash
# Install panel web AndroidVPS di dalam Debian HP. Idempotent, tidak menghapus data.
set -e
DIR="$HOME/panel"
SRC="$(cd "$(dirname "$0")" && pwd)"
PORT="${PANEL_PORT:-8091}"

command -v node >/dev/null || { echo "Node belum ada. Install stack dulu dari aplikasi AndroidVPS."; exit 1; }
mkdir -p "$DIR/run" "$DIR/logs"

# 1) Matikan keepalive + start.sh + server panel lama BY PID + cek cwd.
#    Urutan penting: keepalive dulu supaya tidak menyalakan ulang di tengah install.
kill_by_cwd() {
  local pat="$1" sig="${2:-TERM}"
  for pid in $(ps aux 2>/dev/null | grep "$pat" | awk '{print $2}'); do
    [ "$pid" = "$$" ] && continue
    cwd="$(readlink /proc/$pid/cwd 2>/dev/null || true)"
    cmd="$(tr '\0' ' ' < /proc/$pid/cmdline 2>/dev/null || true)"
    case "$cwd|$cmd" in
      "$DIR|"*|*"|$DIR/"*|*"$DIR/start.sh"*|*"$DIR/keepalive.sh"*)
        kill -"$sig" "$pid" 2>/dev/null || true ;;
    esac
  done
}
if [ -f "$DIR/run/keepalive.pid" ]; then
  KP="$(cat "$DIR/run/keepalive.pid" 2>/dev/null || true)"
  [ -n "$KP" ] && kill "$KP" 2>/dev/null || true
fi
kill_by_cwd '[k]eepalive.sh'
kill_by_cwd '[s]tart.sh'
kill_by_cwd '[s]erver.js'
sleep 1
kill_by_cwd '[s]tart.sh' 9
kill_by_cwd '[s]erver.js' 9

# 2) Tunggu port benar-benar bebas (maks ~10 detik)
port_up() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null && { exec 3>&- 3<&-; return 0; }; return 1; }
for i in 1 2 3 4 5 6 7 8 9 10; do
  port_up "$PORT" || break
  echo "Port $PORT masih dipakai proses lama, menunggu… ($i)"
  sleep 1
done
if port_up "$PORT"; then
  echo "PERINGATAN: port $PORT masih dipakai. Proses di port itu:"
  ps aux 2>/dev/null | grep -E '[s]erver.js|[s]tart.sh|[k]eepalive' || true
  echo "Matikan PID di atas manual (kill -9 <pid>), lalu jalankan install lagi."
  exit 1
fi

# 3) Copy file baru + rotasi log lama (error lama tidak tampil lagi di dashboard)
if [ "$SRC/server.js" != "$DIR/server.js" ]; then cp "$SRC/server.js" "$DIR/server.js"; fi
if [ -f "$SRC/keepalive.sh" ] && [ "$SRC/keepalive.sh" != "$DIR/keepalive.sh" ]; then cp "$SRC/keepalive.sh" "$DIR/keepalive.sh"; fi
if [ -f "$SRC/battery-helper.sh" ] && [ "$SRC/battery-helper.sh" != "$DIR/battery-helper.sh" ]; then cp "$SRC/battery-helper.sh" "$DIR/battery-helper.sh"; fi
chmod +x "$DIR/keepalive.sh" "$DIR/battery-helper.sh" 2>/dev/null || true
if [ -f "$DIR/panel.log" ]; then mv -f "$DIR/panel.log" "$DIR/panel.log.1"; fi
: > "$DIR/panel.log"

cat > "$DIR/start.sh" <<'EOS'
#!/bin/bash
cd "$HOME/panel"
export PANEL_PORT="${PANEL_PORT:-8091}"
# singleton: satu loop start.sh saja
PIDFILE="$HOME/panel/run/start.pid"
mkdir -p "$HOME/panel/run"
if [ -f "$PIDFILE" ]; then
  OLD="$(cat "$PIDFILE" 2>/dev/null || true)"
  if [ -n "$OLD" ] && [ "$OLD" != "$$" ] && kill -0 "$OLD" 2>/dev/null; then
    echo "start.sh sudah jalan (PID $OLD)" >> panel.log
    exit 0
  fi
fi
echo $$ > "$PIDFILE"
trap 'rm -f "$PIDFILE"' EXIT
DELAY=3
while true; do
  node --max-old-space-size=96 server.js >> panel.log 2>&1
  CODE=$?
  # rotasi log bila >512KB
  SIZE=$(wc -c < panel.log 2>/dev/null || echo 0)
  if [ "$SIZE" -gt 524288 ]; then mv -f panel.log panel.log.1; : > panel.log; fi
  echo "[$(date)] panel mati (exit $CODE), restart $DELAY detik..." >> panel.log
  sleep "$DELAY"
  # backoff bila crash beruntun (mis. EADDRINUSE), reset setelah jalan lama
  if [ "$DELAY" -lt 30 ]; then DELAY=$((DELAY*2)); fi
done
EOS
chmod +x "$DIR/start.sh"

cat > "$DIR/stop.sh" <<'EOS'
#!/bin/bash
# Matikan panel by PID + cek cwd (bukan pkill -f)
DIR="$HOME/panel"
if [ -f "$DIR/run/keepalive.pid" ]; then kill "$(cat "$DIR/run/keepalive.pid")" 2>/dev/null || true; fi
for pat in '[k]eepalive.sh' '[s]tart.sh' '[s]erver.js'; do
  for pid in $(ps aux 2>/dev/null | grep "$pat" | awk '{print $2}'); do
    cwd="$(readlink /proc/$pid/cwd 2>/dev/null || true)"
    cmd="$(tr '\0' ' ' < /proc/$pid/cmdline 2>/dev/null || true)"
    case "$cwd|$cmd" in "$DIR|"*|*"$DIR/start.sh"*|*"$DIR/keepalive.sh"*) kill "$pid" 2>/dev/null || true ;; esac
  done
done
sleep 1
for pid in $(ps aux 2>/dev/null | grep '[s]erver.js' | awk '{print $2}'); do
  if [ "$(readlink /proc/$pid/cwd 2>/dev/null)" = "$DIR" ]; then kill -9 "$pid" 2>/dev/null || true; fi
done
echo "Panel dimatikan."
EOS
chmod +x "$DIR/stop.sh"

# 4) Start + keepalive
PANEL_PORT="$PORT" nohup bash "$DIR/start.sh" >/dev/null 2>&1 &
sleep 2
if [ -f "$DIR/keepalive.sh" ]; then
  PANEL_DIR="$DIR" PANEL_PORT="$PORT" nohup bash "$DIR/keepalive.sh" >/dev/null 2>&1 &
fi

# 5) Verifikasi versi baru yang menjawab (bukan proses lama)
VER=$(grep -m1 -o "PANEL_VERSION = '[0-9.]*'" "$DIR/server.js" | grep -o '[0-9.]*' || echo '?')
OK=""
for i in 1 2 3 4 5 6 7 8; do
  sleep 1
  if curl -s --max-time 3 "http://127.0.0.1:$PORT/login" 2>/dev/null | grep -q "Panel web v$VER"; then OK=1; break; fi
done
echo "==============================================="
if [ -n "$OK" ]; then
  echo "Panel v$VER jalan dan terverifikasi: http://127.0.0.1:$PORT"
else
  echo "PERINGATAN: panel v$VER belum terverifikasi di port $PORT."
  echo "Cek log: tail -20 ~/panel/panel.log"
fi
if [ -f "$DIR/.panel-token" ]; then
  echo "Token login: $(cat "$DIR/.panel-token")"
else
  echo "Token login: lihat $DIR/.panel-token setelah panel start pertama"
fi
echo "-----------------------------------------------"
echo "Buka panel dari PC: http://<IP-HP>:$PORT atau hostname tunnel → localhost:$PORT"
echo "JANGAN bagikan token ini ke siapa pun."
echo "Stop panel: bash ~/panel/stop.sh | Log: tail -f ~/panel/panel.log"
echo "WAJIB anti-stop saat layar lock: aplikasi AndroidVPS -> Settings ->"
echo "Battery optimization -> Request exemption, matikan battery saver, colok charger."
echo "ANTI-LOCK + MEMORY (v1.4.4): jalankan helper root di Termux, satu code:"
echo "  pkg install -y curl && curl -LO https://raw.githubusercontent.com/rqzaa/androidvps-panel/main/battery-helper.sh && su -c \"sh \$PWD/battery-helper.sh\""
echo "Lalu panel Settings -> Anti-lock (wake lock/whitelist/heartbeat) + Memory"
echo "(RAM/swap/zram, Bersihkan RAM, reset swap/zram, auto-clean threshold)."
echo "Baterai/sinyal root: panel Settings -> Mode root ON -> Tes akses root."
echo "==============================================="
