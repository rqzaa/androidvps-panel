# AndroidVPS Panel Web v1.3.0

Panel web di dalam Debian HP (aplikasi AndroidVPS), dirombak total
menyamai APK: label, urutan layar, kartu, pill status, dan segmented
tab mengikuti aplikasi. Satu file Node.js nol dependency, ringan
untuk HP kentang. HP cukup menjalankan aplikasi AndroidVPS; panel
diakses dari browser PC lewat LAN (`http://IP-HP:8091`) atau
Cloudflare Tunnel.

## Install / update

```bash
git clone https://github.com/rqzaa/androidvps-panel.git && cd androidvps-panel && bash install.sh
```

Update: `cd ~/androidvps-panel && git pull && bash install.sh`
(token panel + token tunnel tetap). Install mematikan panel lama
by PID + cek cwd, menunggu port bebas, merotasi log lama, lalu
memverifikasi versi baru yang menjawab — anti `EADDRINUSE` dan
anti panel kosong versi lama.

## Layar (samain APK)

- **Home**: header `Server running/stopped`, panel **System**
  (CPU %, RAM, Storage, Network rate, sparkline), tombol
  **Start/Stop server**, URL LAN, **SERVICES** + Manage, kartu
  Cloudflare Tunnel, **Status HP** (baterai, sinyal, Wi-Fi,
  throughput, ping, suhu), **ACTIVITY** (log sejak panel start,
  bukan error lama). Realtime SSE satu ticker bersama (5 detik),
  berhenti saat tab disembunyikan.
- **Services** segmented `Processes | Runtimes | Databases |
  Schedules` seperti APK.
  - *Processes*: kartu per service (nginx/Caddy/PHP-FPM/Node/
    MariaDB/PostgreSQL/Supervisor/Cron/OpenSSH/Tunnel/Panel),
    pill Running/Stopped, Start/Stop/Restart, **Logs/Detail**
    (log per service + **config editor** allowlist dengan backup).
  - *Runtimes*: katalog APK (PHP 8.1–8.6, Node 18–24, Go,
    Python, Caddy, MariaDB, PostgreSQL, OpenSSH, Supervisor,
    Cron) — **Install / Remove / Set default** dari panel dengan
    perintah yang sama seperti APK, log streaming, konfirmasi.
  - *Databases*: MariaDB/PostgreSQL daftar + buat/drop
    database+user, **Detail** (tabel + ukuran).
  - *Schedules*: cron CRUD penuh (preset APK), pause/resume,
    Run now, log; job aplikasi read-only.
- **Projects**: kartu seperti APK (runtime · mode · port, path,
  command, health `Healthy · HTTP …`, disk), **New/Edit/Remove**,
  Start/Stop/Restart, **Detail** tab Overview/Logs (realtime)/
  **Env editor (.env)**/**Domain-route**/Settings, **Git pull/
  status**, Terminal/Files shortcut, manifest export/import.
- **File** (tambahan panel, APK tidak punya): manager, edit,
  upload/download, cari, chmod, kompres/ekstrak anti-traversal.
- **Terminal**: gaya APK, ANSI berwarna, riwayat, extra keys.
  Command runner, bukan PTY (nano/top pakai terminal APK/SSH).
- **Tunnel**: panel **Connector token** (save/ganti/hapus, 0600,
  tidak pernah ditampilkan), **Connector** (status, koneksi,
  Start/Stop/Restart, install cloudflared, log), **PUBLIC
  ROUTES** lokal CRUD + Test, **ROUTE LOG**. Apply route ke
  Cloudflare butuh API token — dari aplikasi/dashboard; panel
  tidak menyimpan API token.
- **Settings**: section APK `DEVICE / SERVER / PROJECTS /
  BACKUPS / REMOTE ACCESS / WEB SERVER / UPDATES / ABOUT` +
  panel: ganti token, backup/restore, log/diagnostik, update,
  SSH keys (list/tambah/hapus), keepalive, **mode root** +
  **Tes akses root**.

## Baterai/sinyal root

HP root + custom ROM: aktifkan **Mode root** di Settings, lalu
**Tes akses root** — panel mencari `su` di semua lokasi umum
(Magisk/KernelSU/APatch/system), tes grant `uid=0`, membaca
`dumpsys battery` + telephony (dBm/operator/tipe jaringan) +
Wi-Fi (SSID/RSSI), cache 30 detik, prompt Magisk Allow sekali.
Catatan jujur: di proot, `/system` Android sering tidak ter-bind
ke Debian — kalau tes bilang su tidak ditemukan, baterai/sinyal
memang tidak bisa dibaca dari panel walau HP root; fallback
sysfs tetap dicoba dan panel menampilkan apa adanya.

## Anti-stop saat layar lock

`keepalive.sh` cek panel + cloudflared + nginx tiap 30 detik,
restart yang mati. **Tidak bisa melawan Android** yang membunuh
aplikasi saat lock. Wajib: aplikasi → **Settings → Battery
optimization → Request exemption**, battery saver mati, charger
colok. Mode root opsional menjalankan perintah tercatat di log
(stay awake, whitelist doze, RUN_IN_BACKGROUND, svc wifi).

## Sync dengan aplikasi

State APK (manifest project, jadwal, token) ada di storage
Android di luar Debian — tidak terbaca panel. Sync lewat
filesystem bersama: folder projects, `~/.avps`, supervisor conf,
cron `avps-*`, vhost, config tunnel dibaca realtime; manifest
panel dicerminkan ke `/root/.avps/panel-projects.json`. Perubahan
yang menyentuh filesystem Debian muncul dua arah; kontrol
Android murni tetap di aplikasi.

## Paritas per layar APK vs panel

| Layar APK | Panel v1.3.0 | Masih di aplikasi |
|---|---|---|
| Home | Ada: System, Start/Stop, Services, Tunnel, Activity + Status HP | Install Debian/stack |
| Services · Processes | Ada: start/stop/restart, log, config editor | Supervisor backoff APK |
| Services · Runtimes | Ada: install/remove/set default + log | — |
| Services · Databases | Ada: MariaDB+PostgreSQL, detail tabel/ukuran | Bootstrap kredensial admin |
| Services · Schedules | Ada: CRUD, run now, log | Edit job APK (read-only) |
| Projects | Ada: CRUD, detail, env, domain, git, log realtime | Shared storage izin, PM2 ecosystem |
| Files | Ada (APK tidak punya) | — |
| Terminal | Sebagian: command runner ANSI | PTY penuh (nano/top) |
| Tunnel | Ada: token, connector, route lokal, test, log | Apply route via API token CF |
| Settings | Ada: SSH keys, backup, update panel, root test | Battery exemption, phantom, MCP, web-server switch, update APK, hapus Debian |

## Keamanan

Semua route wajib login token. Token panel + token tunnel 0600,
tidak ditampilkan, disensor dari log/diagnostik, dikecualikan
dari backup. Aksi destruktif wajib konfirmasi; uninstall runtime
ketik `HAPUS`; drop database/hapus folder ketik nama. Config
editor hanya file allowlist + backup `.bak-panel`. Jangan
bagikan token ke siapa pun.
