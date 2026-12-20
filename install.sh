#!/bin/bash
# Install panel web AndroidVPS di dalam Debian HP. Idempotent, tidak menghapus data.
set -e
DIR="$HOME/panel"
SRC="$(cd "$(dirname "$0")" && pwd)"

command -v node >/dev/null || { echo "Node belum ada. Install stack dulu dari aplikasi AndroidVPS."; exit 1; }
mkdir -p "$DIR"
if [ "$SRC/server.js" != "$DIR/server.js" ]; then cp "$SRC/server.js" "$DIR/server.js"; fi
if [ -f "$SRC/keepalive.sh" ] && [ "$SRC/keepalive.sh" != "$DIR/keepalive.sh" ]; then cp "$SRC/keepalive.sh" "$DIR/keepalive.sh"; fi
chmod +x "$DIR/keepalive.sh" 2>/dev/null || true

cat > "$DIR/start.sh" <<'EOS'
#!/bin/bash
cd "$HOME/panel"
export PANEL_PORT="${PANEL_PORT:-8091}"
# watchdog sederhana: nyalakan ulang kalau mati
while true; do
  node --max-old-space-size=64 server.js >> panel.log 2>&1
  echo "[$(date)] panel mati, restart 3 detik..." >> panel.log
  sleep 3
done
EOS
chmod +x "$DIR/start.sh"

cat > "$DIR/stop.sh" <<'EOS'
#!/bin/bash
# Matikan panel by PID (bukan pkill -f)
for pid in $(ps aux | grep '[s]erver.js' | awk '{print $2}'); do kill "$pid" 2>/dev/null || true; done
for pid in $(ps aux | grep '[s]tart.sh' | awk '{print $2}'); do kill "$pid" 2>/dev/null || true; done
echo "Panel dimatikan."
EOS
chmod +x "$DIR/stop.sh"

# Kalau panel lama jalan, matikan dulu by PID supaya tidak dobel port
bash "$DIR/stop.sh" >/dev/null 2>&1 || true
sleep 1
nohup bash "$DIR/start.sh" >/dev/null 2>&1 &
sleep 2
# keepalive anti-stop di dalam Debian (panel+cloudflared+nginx)
if [ -f "$DIR/keepalive.sh" ]; then
  nohup bash "$DIR/keepalive.sh" >/dev/null 2>&1 &
fi

echo "==============================================="
echo "Panel jalan: http://127.0.0.1:8091"
if [ -f "$DIR/.panel-token" ]; then
  echo "Token login: $(cat "$DIR/.panel-token")"
else
  echo "Token login: lihat baris terakhir $DIR/panel.log"
fi
echo "-----------------------------------------------"
echo "Akses dari PC lewat Cloudflare Tunnel bawaan APK:"
echo "1. Di aplikasi AndroidVPS: Services -> Cloudflare Tunnel, pastikan tunnel nyala."
echo "2. Tambah route/hostname, mis. panel.domainkamu -> http://localhost:8091"
echo "3. Buka https://panel.domainkamu di browser PC, login pakai token di atas."
echo "JANGAN bagikan token ini ke siapa pun."
echo "Stop panel: bash ~/panel/stop.sh | Log: tail -f ~/panel/panel.log"
echo "Keepalive jalan (cek panel/cloudflared/nginx tiap 30 detik)."
echo "WAJIB anti-stop saat layar lock: aplikasi AndroidVPS -> Settings ->"
echo "Battery optimization -> Request exemption, matikan battery saver, colok charger."
echo "==============================================="
