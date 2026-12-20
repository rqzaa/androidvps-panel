#!/bin/bash
# Keepalive panel AndroidVPS v1.4.5: jaga proses di dalam Debian tetap
# jalan — panel, cloudflared, nginx, dan semua project enabled (termasuk
# relay port 10001) dicek tiap 15 detik, yang mati di-restart by PID/port.
# PENTING: script ini TIDAK bisa melawan Android yang membunuh aplikasi
# AndroidVPS/proot saat layar lock. Pasangannya battery-helper.sh anti-lock
# di sisi Android (Termux root: wake lock + whitelist + phantom off).
# Wajib juga: Settings aplikasi -> Battery optimization -> Request
# exemption (Unrestricted), matikan battery saver vendor, colok charger.
set -u
PANEL_DIR="${PANEL_DIR:-$HOME/panel}"
PANEL_PORT="${PANEL_PORT:-8091}"
INTERVAL="${KEEPALIVE_INTERVAL:-15}"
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
    # Anti-lock yang sama seperti battery-helper.sh (tanpa menyalakan
    # layar: stay_on_while_plugged_in TIDAK disentuh).
    for CMD in \
      "echo androidvps-antilock > /sys/power/wake_lock" \
      "/system/bin/settings put global wifi_sleep_policy 2" \
      "/system/bin/settings put global low_power 0" \
      "/system/bin/device_config put activity_manager max_phantom_processes 2147483647" \
      "/system/bin/settings put global settings_enable_monitor_phantom_procs false" \
      "/system/bin/dumpsys deviceidle disable" \
      "/system/bin/dumpsys deviceidle whitelist +com.karuhundeveloper.androidvps" \
      "/system/bin/dumpsys deviceidle whitelist +com.termux" \
      "/system/bin/cmd appops set com.karuhundeveloper.androidvps RUN_IN_BACKGROUND allow" \
      "/system/bin/cmd appops set com.karuhundeveloper.androidvps RUN_ANY_IN_BACKGROUND allow" \
      "/system/bin/cmd appops set com.termux RUN_IN_BACKGROUND allow" \
      "/system/bin/cmd appops set com.termux RUN_ANY_IN_BACKGROUND allow" \
      "/system/bin/am set-standby-bucket com.karuhundeveloper.androidvps active" \
      "/system/bin/am set-standby-bucket com.termux active" \
      "/system/bin/svc wifi enable"; do
      log "root-mode anti-lock: su -c $CMD"
      "$SU" -c "export PATH=/system/bin:/system/xbin:$PATH ANDROID_ROOT=/system ANDROID_DATA=/data; $CMD" >> "$LOG" 2>&1 || log "root-mode gagal: $CMD (Allow di Magisk?)"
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
  # 2) cloudflared panel-managed (hanya bila token + binary ada, dan
  #    tidak ada cloudflared eksternal dari aplikasi yang sudah jalan)
  CF_PID=""
  [ -f "$PANEL_DIR/run/cloudflared.pid" ] && CF_PID=$(cat "$PANEL_DIR/run/cloudflared.pid" 2>/dev/null || true)
  CF_EXTERNAL=""
  ps aux 2>/dev/null | grep -q '[c]loudflared' && CF_EXTERNAL=1
  if [ -f "$PANEL_DIR/.tunnel-token" ] && ! pid_alive "$CF_PID" && [ -z "$CF_EXTERNAL" ]; then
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
  # 4) Project enabled (relay 10001, porto, dll): port mati + PID mati
  #    -> restart dari manifest panel. Project yang sengaja di-Stop
  #    (enabled=false) tidak disentuh. Port hidup = dibiarkan, siapa pun
  #    yang menjalankannya (panel/APK/terminal).
  if [ -f "$PANEL_DIR/projects.json" ] && command -v node >/dev/null 2>&1; then
    PANEL_DIR="$PANEL_DIR" node <<'NODE' >> "$LOG" 2>&1
const fs = require('fs'), path = require('path'), net = require('net');
const { spawn } = require('child_process');
const DIR = process.env.PANEL_DIR;
let list = [];
try { list = JSON.parse(fs.readFileSync(path.join(DIR, 'projects.json'), 'utf8')); } catch (e) {}
if (!Array.isArray(list)) list = [];
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return false; } };
const portUp = port => new Promise(r => {
  if (!port) return r(false);
  const s = net.connect({ host: '127.0.0.1', port, timeout: 1200 });
  s.on('connect', () => { s.destroy(); r(true); });
  s.on('timeout', () => { s.destroy(); r(false); });
  s.on('error', () => r(false));
});
const readEnv = dir => {
  const out = {};
  try { for (const line of fs.readFileSync(path.join(dir, '.env'), 'utf8').split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  } } catch (e) {}
  return out;
};
(async () => {
  for (const p of list) {
    if (!p || !p.enabled || !p.slug || !p.path) continue;
    const pidFile = path.join(DIR, 'run', p.slug + '.pid');
    let pid = 0;
    try { pid = parseInt(fs.readFileSync(pidFile, 'utf8'), 10) || 0; } catch (e) {}
    if (pid && alive(pid)) continue;
    if (p.port && await portUp(p.port)) continue;
    const webroot = path.join(p.path, p.webRoot && p.webRoot !== '.' ? p.webRoot : '');
    let cmd = p.mode === 'pm2' ? 'pm2-runtime start ecosystem.config.js'
      : String(p.command || '').replace(/\{port\}/g, String(p.port || ''))
        .replace(/\{host\}/g, '0.0.0.0').replace(/\{webroot\}/g, webroot);
    if (!cmd && p.runtime === 'static')
      cmd = 'python3 -m http.server ' + p.port + ' --bind 0.0.0.0 --directory ' + JSON.stringify(webroot);
    if (!cmd && p.runtime === 'php')
      cmd = 'php -S 0.0.0.0:' + p.port + ' -t ' + JSON.stringify(webroot);
    if (!cmd || !fs.existsSync(p.path)) {
      console.log('[keepalive] project ' + p.slug + ' mati tapi command/path kosong, dilewati');
      continue;
    }
    fs.mkdirSync(path.join(DIR, 'run'), { recursive: true });
    fs.mkdirSync(path.join(DIR, 'logs'), { recursive: true });
    const logFd = fs.openSync(path.join(DIR, 'logs', p.slug + '.log'), 'a');
    const runCmd = /[;&|]/.test(cmd) ? cmd : 'exec ' + cmd;
    const child = spawn('/bin/sh', ['-c', runCmd], { cwd: p.path, detached: true,
      env: Object.assign({}, process.env, readEnv(p.path), p.env || {},
        { PORT: String(p.port || ''), HOST: '0.0.0.0', NODE_ENV: 'production' }),
      stdio: ['ignore', logFd, logFd] });
    child.unref(); fs.closeSync(logFd);
    fs.writeFileSync(pidFile, String(child.pid));
    console.log('[keepalive] project ' + p.slug + ' (port ' + (p.port || '-') +
      ') mati, di-restart PID ' + child.pid);
  }
})();
NODE
  fi
  sleep "$INTERVAL"
done
