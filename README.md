# AndroidVPS Panel Web v1.4.2

v1.4.2: fix Save token Tunnel (id input tidak cocok handler), status token langsung update, Logs/Test route tidak error null.

Panel web di dalam Debian HP (aplikasi AndroidVPS), dirombak total
menyamai APK: label, urutan layar, kartu, pill status, segmented
tab, switch, chips, tombol, input, dan dialog mengikuti design
system Compose aplikasi (token warna/radius/spacing/tipografi persis
`ui/theme` + `Components.kt` APK). Satu file Node.js nol dependency, ringan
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
  command, health `Healthy · HTTP …`, disk), **New/Edit/Remove**.
  Dialog **New project** persis APK: NAME, RUNTIME chips
  (PHP/Go/Static/Worker/Node.js/Python), LOCATION App/Shared
  storage, VERSION chip runtime terpasang (peringatan merah bila
  belum terpasang), PROCESS MODE (Site/Direct/PM2/Supervisor),
  PORT default 8081 naik bila terpakai + teks reserved APK,
  WEB ROOT, START COMMAND default per runtime, GIT URL
  (OPTIONAL) clone depth-1 + deteksi runtime/command dari
  package.json/composer.json/go.mod/requirements.txt. Port
  terpakai/reserved ditolak dengan nama pemakainya + saran port
  bebas + tombol pakai saran. Config per project digenerate
  saat Create: manifest, `.env` starter, vhost nginx+Caddy
  (Site), supervisor program (Worker), ecosystem.config.js
  (PM2). Project baru tidak auto-start, seperti APK.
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
  **Tes akses root** + panduan **battery-helper**.

## Baterai/sinyal: battery-helper (Magisk + Termux)

Panel jalan di Debian proot; `/system` Android **tidak ter-bind**
ke proot, jadi panel tidak bisa membaca `dumpsys` langsung walau
HP root. `uid=0` di Debian itu root proot palsu — panel v1.4.1
tidak lagi menghitungnya sebagai root Android; **Tes akses root**
di Settings menampilkan diagnosis manusiawi (mount yang terlihat,
su Android vs su Debian, dumpsys ada/tidak).

Jalur yang jalan: `battery-helper.sh` di sisi Android sebagai
root, menulis baterai/sinyal/Wi-Fi tiap 15 detik (atomik) ke
`/sdcard/AndroidVPS/battery.json`; panel mendeteksi file itu dari
beberapa kandidat path bind sdcard dan menampilkannya realtime
di Status HP (umur data tampil, basi >60 detik ditandai).

```bash
# di Termux (install dari F-Droid)
pkg install -y git
git clone https://github.com/rqzaa/androidvps-panel.git
cd ~/androidvps-panel && su -c "sh $PWD/battery-helper.sh"
```

Prompt **Magisk** muncul: tap **Allow** + centang ingat pilihan.
Kalau prompt tidak muncul, buka aplikasi **Magisk → Superuser**,
beri izin root ke **Termux**, lalu ulangi perintah terakhir.
Biarkan Termux jalan (jangan swipe-kill); layar boleh mati.
Helper aman: hanya membaca `dumpsys battery/telephony/wifi` +
menulis satu file JSON, tanpa token/jaringan/setting apa pun.
Sekali jalan saja: `battery-helper.sh --once`.

Kalau suatu saat `su` Android + `dumpsys` memang terjangkau dari
Debian, panel tetap membacanya langsung (Mode root + Tes akses
root membuktikan lewat `level:` dumpsys, bukan uid=0 saja).

## Anti-stop saat layar lock

`keepalive.sh` cek panel + cloudflared + nginx tiap 30 detik,
restart yang mati. **Tidak bisa melawan Android** yang membunuh
aplikasi saat lock. Wajib: aplikasi → **Settings → Battery
optimization → Request exemption**, battery saver mati, charger
colok. Mode root opsional menjalankan perintah tercatat di log
(stay awake, whitelist doze, RUN_IN_BACKGROUND, svc wifi).

## Sync dengan aplikasi

Dari source APK: manifest project `projects.json` dan jadwal
`schedules.json` disimpan di storage internal aplikasi
(`filesDir`), settings/token di SharedPreferences (token
terenkripsi) — semuanya **di luar Debian, tidak terjangkau
panel**. Yang hidup di filesystem Debian bersama dan disync
dua arah realtime (SSE, tanpa refresh):

- **Projects**: panel scan `/root/projects/*` + `/mnt/projects/*`.
  Folder buatan APK otomatis diimpor + ditandai badge
  `APK`/`folder`; runtime/port/command/web root dibaca dari
  vhost nginx/Caddy `avps-<slug>`, supervisor
  `avps-<slug>.conf` + `/root/.avps/workers/<slug>.sh`,
  `ecosystem.config.js`, `.env`, `package.json`/`composer.json`/
  `go.mod`/`app.py`. Buat project di APK → muncul di panel.
  Project buatan panel menulis config format APK yang sama
  (vhost, supervisor, ecosystem, `.env`, `.avps-project.json`
  per folder, mirror `/root/.avps/panel-projects.json`) supaya
  terminal/APK melihat file + config-nya. Indikator sync +
  waktu terakhir sync tampil di halaman Projects.
- **Services/Databases**: status + kredensial dari
  `/root/.avps/mariadb.cnf`/`postgres.cnf` bersama.
- **Schedules**: job APK terbaca dari `/etc/cron.d/avps-*` +
  script `/root/.avps/jobs/` (nama, jadwal, command); job panel
  ditulis ke cron.d format sama.
- **Tunnel**: connector token panel sendiri (token APK
  terenkripsi di aplikasi); route publik tetap Cloudflare.

Jalan keluar manifest terkunci: **Export** di panel menghasilkan
manifest format APK persis — import di aplikasi lewat
**Settings → Project manifest → Import**. Sebaliknya export dari
aplikasi, **Import** di panel (config langsung digenerate).
Tanpa langkah manual itu, daftar project APK dan panel disatukan
lewat folder + config bersama di atas; kontrol Android murni
tetap di aplikasi.

## Paritas per layar APK vs panel

| Layar APK | Panel v1.4.2 | Masih di aplikasi |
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
