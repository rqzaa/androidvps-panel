# AndroidVPS Panel Web v1.2.2

Panel web di dalam Debian HP (aplikasi AndroidVPS), tampilan + fitur
menyamai aplikasi semaksimal yang bisa dari dalam Debian proot.
Satu file Node.js nol dependency, ringan untuk HP kentang.
HP cukup menjalankan aplikasi AndroidVPS; panel diakses dari browser
PC lewat LAN (`http://IP-HP:8091`) atau Cloudflare Tunnel.

## v1.2.2 — perbaikan bug

- Fix panel kosong setelah login (menu + konten tidak muncul): fungsi
  `showLog` yang hilang kini didefinisikan; menu navigasi dirender
  statis di HTML dan error render tampil sebagai pesan, bukan halaman
  kosong. HTML panel `Cache-Control: no-store`.
- Fix terminal: `cd folder && perintah` dan `cd folder; perintah`
  kini benar (argumen cd pertama saja, sisa jalan di folder baru).

## Install / update

```bash
git clone https://github.com/rqzaa/androidvps-panel.git && cd androidvps-panel && bash install.sh
```

Update: `cd ~/androidvps-panel && git pull && bash install.sh`
(token panel + token tunnel tetap, keepalive ikut terpasang).

## Fitur

- **Dashboard realtime (SSE)**: load/RAM/swap/disk, ringkasan
  services/projects/schedules/tunnel, disk per project, log panel,
  kartu **Status HP** (baterai + ikon level/charging, sinyal/Wi-Fi,
  IP lokal, throughput naik/turun, ping, suhu CPU). Indikator Live,
  berhenti saat tab disembunyikan. Animasi halus CSS, hormat
  `prefers-reduced-motion`.
- **Services** tab: Services (status + aksi aman), Databases
  (MariaDB/PostgreSQL: daftar, buat/hapus database+user bila CLI +
  kredensial lokal aplikasi tersedia), Schedules (cron panel:
  tambah/edit/pause/run now/log; job aplikasi tampil read-only),
  Runtimes (deteksi PHP multi, Node, Go, Python, nginx, Caddy,
  MariaDB, PostgreSQL, OpenSSH, Supervisor, dll).
- **Projects CRUD**: buat Static/PHP/Node/Python/Go/Worker (folder +
  starter + port bebas otomatis, opsional git clone), edit, hapus
  (konfirmasi ketik nama), start/stop/restart, log, health check,
  disk usage, vhost nginx, manifest export/import, adopsi project
  terdeteksi dari folder aplikasi.
- **File**: manager, edit, upload/download, cari file, properti,
  chmod, kompres/ekstrak tar.gz/zip (anti path traversal).
- **Terminal**: gaya aplikasi, ANSI berwarna, riwayat, salin output.
- **Tunnel**: simpan/ganti/hapus **token connector** Cloudflare
  (file 0600, tidak pernah ditampilkan lagi, tidak masuk backup/log),
  install cloudflared resmi dari GitHub, start/stop/restart/log,
  daftar route hostname→port lokal + tes route.
- **Settings**: ganti token, backup/restore panel (token dikecualikan),
  log + diagnostik (token disensor), cek + tombol update, SSH info +
  tambah public key, toggle **keepalive**, toggle **mode root**.

## Anti-stop saat layar lock (wajib dibaca)

Script `keepalive.sh` di Debian cek panel + cloudflared + nginx tiap
30 detik dan restart yang mati. **Script tidak bisa melawan Android**
yang membunuh aplikasi/proot saat lock. Wajib di HP:

1. Aplikasi AndroidVPS → **Settings → Battery optimization →
   Request exemption** (Unrestricted).
2. Matikan battery saver vendor (Xiaomi/Samsung/Oppo/Vivo),
   izinkan autostart/background.
3. Colok charger. Foreground service + wake lock + Wi-Fi lock
   bawaan aplikasi aktif otomatis saat server start.

HP root (opsional): aktifkan **Mode root** di Settings panel
(default mati). Bila su terdeteksi, keepalive menjalankan perintah
tercatat di log: `stay_on_while_plugged_in`, whitelist doze untuk
`com.karuhundeveloper.androidvps`, `RUN_IN_BACKGROUND allow`,
`svc wifi enable`. Prompt Magisk bisa muncul sekali: Allow + ingat.
DenyList tidak perlu. Alternatif tanpa root: Developer options →
Stay awake while charging.

Baterai/sinyal dibaca dari sysfs, atau via `su dumpsys` bila HP root
dan su terjangkau dari Debian (cache 10 detik). Bila proot memblokir,
panel jujur menampilkan "tidak terbaca dari Debian".

## Sync dengan aplikasi

Manifest project aplikasi disimpan di storage Android (di luar
Debian), jadi panel memakai manifest sendiri `~/panel/projects.json`
dan membaca folder bersama (`/root/projects`, `/mnt/projects`,
`/var/www`, `~/.avps`, supervisor conf) secara realtime: perubahan
di aplikasi yang menyentuh filesystem Debian langsung muncul di web.
Ini sync satu arah dari filesystem bersama, bukan kontrol langsung
aplikasi Android.

## Paritas fitur aplikasi vs panel

| Fitur aplikasi AndroidVPS | Panel web |
|---|---|
| Dashboard monitoring + Network | Ada (+ Status HP, realtime SSE) |
| Services status/start/stop | Sebagian (aksi aman saja) |
| Databases MariaDB/PostgreSQL | Ada (bila CLI+kredensial lokal ada) |
| Schedules cron | Ada (job panel; job aplikasi read-only) |
| Runtimes deteksi versi | Ada |
| Install runtime/stack/Debian | Di aplikasi |
| Projects CRUD + start/stop/log/health | Ada (manifest panel sendiri) |
| File manager | Ada (+ cari/chmod/kompres) |
| Terminal | Ada (ANSI, riwayat) |
| Cloudflare Tunnel token + start/stop | Ada |
| Route publik via API token Cloudflare | Di aplikasi / dashboard Cloudflare |
| Backup/restore project | Sebagian (backup panel+manifest) |
| Manifest export/import | Ada (format panel) |
| SSH server info + public key | Sebagian (install/port/password di aplikasi) |
| Battery optimization / phantom killer | Di aplikasi (panduan di Settings panel) |
| Foreground service, wake/Wi-Fi lock | Di aplikasi (otomatis saat server start) |
| MCP server, update aplikasi, hapus Debian | Di aplikasi |

## Keamanan

Semua route wajib login token. Token panel + token tunnel disimpan
0600, tidak ditampilkan, disensor dari log/diagnostik, dikecualikan
dari backup. Aksi destruktif wajib konfirmasi; hapus folder/database
konfirmasi ketik nama. Jangan bagikan token ke siapa pun.
