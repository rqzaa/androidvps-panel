# Panel Web AndroidVPS

Panel web ringan (Node, nol dependency) yang jalan **di dalam Debian** AndroidVPS di HP.
HP cukup menjalankan aplikasi AndroidVPS saja; pengelolaan dari browser PC.
Tidak perlu rombak APK.

## Fitur
Tampilan + menu meniru aplikasi AndroidVPS (sidebar Dashboard, Services, Projects,
File, Terminal, Tunnel, Settings; palet ink/surface/aksen oranye APK).
- Dashboard: status server, load CPU + sparkline, RAM/swap/disk dengan progress bar,
  health check HTTP lokal (nginx/node/panel), proses teratas, port listen, uptime panel.
- Services: nginx, PHP-FPM, Node app, MariaDB, PostgreSQL, OpenSSH, cloudflared, panel —
  status jalan/mati/tidak terpasang. Aksi hanya yang aman & jelas di proot
  (nginx reload/test, restart via init script bila ada, restart panel), dengan konfirmasi.
  Yang tidak bisa ditulis jujur "tidak tersedia di panel — pakai aplikasi".
- Projects: scan ~/ , /var/www/html, folder projects; tipe terdeteksi
  (Node/PHP/Static/Python/Go) + port dari package.json; buka di File manager / terminal.
- File manager: browse dari `/root` sampai `/`, breadcrumb, edit file teks (maks 2 MB),
  download, upload (maks 100 MB, streaming), buat folder, rename, hapus (konfirmasi),
  tail 200 baris log (warna ANSI dirender).
- Terminal gaya APK: header "Terminal · Debian · bash", tombol ekstra
  Esc/Tab/Ctrl L/Ctrl Z/Ctrl D/Ctrl C, riwayat perintah (panah atas/bawah),
  autocomplete perintah umum (Tab), ukuran font +/-, prompt hijau, warna ANSI
  dirender jadi HTML (bukan kode mentah), `TERM=xterm-256color`.
  **Bukan PTY penuh** — program interaktif (nano, top) tidak jalan di sini;
  Ctrl Z/D tidak bisa menghentikan proses; pakai SSH/terminal aplikasi untuk itu.
- Tunnel: status proses cloudflared + panduan route hostname → localhost:8091.
  Token tunnel tidak pernah ditampilkan.
- Settings: ganti token panel dari UI (token lama wajib, berlaku setelah restart panel),
  info versi panel/Node/Debian, restart/stop panel.
- Login token + cookie HttpOnly. UI dark, tanpa CDN, jalan offline.

## Yang tetap di aplikasi AndroidVPS
Panel web tidak punya kontrol Android, jadi ini **tidak** bisa dari panel dan
ditandai "di aplikasi" di UI: install stack/runtime, buat/edit proyek + vhost,
database manager, jadwal cron, backup, battery/Wi-Fi lock, edit route/token
Cloudflare, dan update APK. Panel bukan paritas penuh APK.

## Install (di terminal AndroidVPS)
```bash
cd ~/androidvps-panel   # folder hasil unzip
bash install.sh
```
Script menyalin panel ke `~/panel`, membuat `start.sh` (watchdog restart otomatis)
dan `stop.sh`, menyalakan panel, lalu mencetak URL lokal + token login.

Port default `8091` (ganti lewat env `PANEL_PORT` sebelum start).
Token: env `PANEL_TOKEN` kalau diisi; kalau tidak, dibuat acak dan disimpan di
`~/panel/.panel-token` (mode 0600), dicetak saat install/start.

## Akses dari PC via tunnel
1. Aplikasi AndroidVPS → Services → Cloudflare Tunnel: pastikan tunnel nyala (token mode).
2. Tambah route hostname, misalnya `panel.domainkamu` → `http://localhost:8091`.
3. Buka `https://panel.domainkamu` di browser PC, login dengan token panel.

Tanpa tunnel, panel hanya bisa dibuka dari jaringan lokal: `http://<IP-HP>:8091`.

## Keamanan
- Panel ini **root-access by design**: siapa pun yang punya token bisa membaca/menulis
  semua file dan menjalankan perintah sebagai root di Debian HP. Jaga token seperti password.
- Ganti token: menu Settings di panel (token lama wajib) lalu restart panel,
  atau hapus `~/panel/.panel-token` dan restart panel untuk token acak baru.
- Jangan expose port 8091 langsung ke internet tanpa tunnel/HTTPS.

## Stop / restart
```bash
bash ~/panel/stop.sh
nohup bash ~/panel/start.sh >/dev/null 2>&1 &
tail -f ~/panel/panel.log
```

## Batasan
- RAM panel kecil (target <60 MB), tapi HP 2 GB tetap mepet: hindari upload/edit file raksasa bersamaan.
- Terminal bukan PTY; output perintah dibatasi ~1 MB, timeout 30 detik.
- Kalau Android membunuh aplikasi AndroidVPS (force close), panel ikut mati sampai aplikasi dibuka lagi.
  Aktifkan battery/Wi-Fi lock di aplikasi dan colok charger untuk jalan 24 jam.
