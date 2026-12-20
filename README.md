# Panel Web AndroidVPS

Panel web ringan (Node, nol dependency) yang jalan **di dalam Debian** AndroidVPS di HP.
HP cukup menjalankan aplikasi AndroidVPS saja; pengelolaan dari browser PC.
Tidak perlu rombak APK.

## Fitur
- Dashboard: load CPU, RAM, swap, disk, proses teratas, port listen, uptime panel.
- File manager: browse dari `/root` sampai `/`, edit file teks (maks 2 MB), download,
  upload (maks 100 MB, streaming), buat folder, rename, hapus (konfirmasi), tail 200 baris log.
- Terminal (command runner): perintah sekali jalan, timeout 30 detik, `cd` persisten.
  **Bukan PTY penuh** — program interaktif (nano, top) tidak jalan di sini; pakai SSH/terminal aplikasi untuk itu.
- Login token + cookie HttpOnly. UI dark, tanpa CDN, jalan offline.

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
- Ganti token: hapus `~/panel/.panel-token`, restart panel, token baru dibuat.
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
