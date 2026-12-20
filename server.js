'use strict';
/* Panel web ringan AndroidVPS — Node nol dependency.
   Jalan di dalam Debian (proot) HP, diakses browser PC via Cloudflare Tunnel.
   Env: PANEL_PORT (default 8091), PANEL_TOKEN (kalau kosong: generate + simpan .panel-token 0600). */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { exec, execFile } = require('child_process');

const PORT = parseInt(process.env.PANEL_PORT || '8091', 10);
const START = Date.now();
const MAX_EDIT = 2 * 1024 * 1024;
const MAX_UPLOAD = 100 * 1024 * 1024;

let TOKEN = process.env.PANEL_TOKEN || '';
if (!TOKEN) {
  const tokenFile = path.join(__dirname, '.panel-token');
  try { TOKEN = fs.readFileSync(tokenFile, 'utf8').trim(); } catch (e) { /* belum ada */ }
  if (!TOKEN) {
    TOKEN = crypto.randomBytes(18).toString('base64url').slice(0, 24);
    fs.writeFileSync(tokenFile, TOKEN + '\n', { mode: 0o600 });
  }
}
const SESSION = crypto.createHmac('sha256', TOKEN).update('androidvps-panel-session').digest('hex');

let termCwd = fs.existsSync('/root') ? '/root' : os.homedir();
const loginFails = new Map();

function authed(req) {
  const m = /(?:^|;\s*)panel_session=([a-f0-9]+)/.exec(req.headers.cookie || '');
  if (!m) return false;
  const a = Buffer.from(m[1]), b = Buffer.from(SESSION);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function send(res, code, body, type) {
  res.writeHead(code, { 'Content-Type': type || 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function json(res, code, obj) { send(res, code, JSON.stringify(obj)); }
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) { reject(new Error('body terlalu besar')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const b = await readBody(req, MAX_EDIT + 512 * 1024);
  return JSON.parse(b.toString('utf8') || '{}');
}
function normPath(p) {
  if (!p || typeof p !== 'string') p = '/root';
  return path.resolve('/', '.' + (p.startsWith('/') ? p : '/' + p));
}
function fmtSize(n) {
  if (n < 1024) return n + ' B';
  const u = ['KB', 'MB', 'GB', 'TB']; let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return n.toFixed(1) + ' ' + u[i];
}
function run(cmd, opts) {
  return new Promise(resolve => {
    exec(cmd, Object.assign({ timeout: 10000, maxBuffer: 1024 * 1024 }, opts || {}),
      (err, stdout, stderr) => resolve({ err, out: (stdout || '') + (stderr || '') }));
  });
}

async function stats() {
  const mem = {};
  try {
    for (const line of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) {
      const m = /^(\w+):\s+(\d+)/.exec(line); if (m) mem[m[1]] = parseInt(m[2], 10) * 1024;
    }
  } catch (e) { /* proot bisa beda */ }
  const df = await run("df -h / 2>/dev/null | tail -1");
  const ps = await run("ps aux --sort=-%mem 2>/dev/null | head -11 || ps aux 2>/dev/null | head -11");
  const ports = await run("ss -tln 2>/dev/null | head -20");
  const up = Math.floor((Date.now() - START) / 1000);
  return {
    hostname: os.hostname(), platform: os.platform() + ' ' + os.arch(),
    load: os.loadavg().map(x => x.toFixed(2)).join(' / '), cpus: os.cpus().length,
    memTotal: mem.MemTotal || os.totalmem(), memAvail: mem.MemAvailable || os.freemem(),
    swapTotal: mem.SwapTotal || 0, swapFree: mem.SwapFree || 0,
    disk: df.out.trim(), procs: ps.out.trim(), ports: ports.out.trim(),
    panelUptime: Math.floor(up / 3600) + 'j ' + Math.floor(up % 3600 / 60) + 'm ' + (up % 60) + 'd',
    panelRss: process.memoryUsage().rss, time: new Date().toString(), cwd: termCwd
  };
}

async function tailFile(file, lines) {
  const st = await fs.promises.stat(file);
  const want = Math.min(st.size, 512 * 1024);
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(want);
    await fh.read(buf, 0, want, st.size - want);
    const all = buf.toString('utf8').split('\n');
    return all.slice(-lines - 1).join('\n');
  } finally { await fh.close(); }
}

const LOGIN_HTML = `<!doctype html><html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>AndroidVPS Panel — Login</title>
<style>body{background:#0a0a0a;color:#fff;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{width:min(92vw,360px)}h1{font-size:28px;margin:0 0 6px}p{color:#aaa;margin:0 0 20px}
input{width:100%;box-sizing:border-box;background:#161616;border:1px solid #333;color:#fff;padding:12px;border-radius:8px;font-size:16px}
button{width:100%;margin-top:12px;background:#f59e0b;border:0;color:#111;font-weight:700;padding:12px;border-radius:8px;font-size:16px;cursor:pointer}
.err{color:#f87171;min-height:20px;margin-top:10px}</style></head><body>
<form class="card" method="POST" action="/login"><h1>AndroidVPS Panel.</h1>
<p>Masukkan token panel dari terminal HP.</p>
<input type="password" name="token" placeholder="Token panel" autocomplete="current-password" autofocus>
<button type="submit">Masuk</button><div class="err">__ERR__</div></form></body></html>`;

const APP_HTML = `<!doctype html><html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>AndroidVPS Panel</title>
<style>
*{box-sizing:border-box}body{background:#0a0a0a;color:#eee;font-family:system-ui,sans-serif;margin:0}
header{display:flex;align-items:center;gap:14px;padding:14px 18px;border-bottom:1px solid #262626;flex-wrap:wrap}
header h1{font-size:20px;margin:0}.dot{color:#4ade80}nav button{background:none;border:1px solid #333;color:#eee;padding:8px 14px;border-radius:8px;cursor:pointer}
nav button.on{border-color:#f59e0b;color:#f59e0b}main{padding:18px;max-width:1100px;margin:auto}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px}
.card{border:1px solid #262626;border-radius:10px;padding:14px}.card b{display:block;color:#999;font-weight:500;font-size:13px;margin-bottom:6px}
.card span{font-size:20px}.orange{color:#f59e0b}.green{color:#4ade80}
pre{background:#111;border:1px solid #262626;border-radius:10px;padding:12px;overflow:auto;font-size:12px;white-space:pre-wrap;word-break:break-all}
table{width:100%;border-collapse:collapse;font-size:14px}td,th{padding:8px 6px;border-bottom:1px solid #1f1f1f;text-align:left}
a{color:#f59e0b;text-decoration:none;cursor:pointer}button.act{background:#1c1c1c;border:1px solid #333;color:#eee;padding:6px 10px;border-radius:6px;cursor:pointer;margin:2px}
input,textarea{background:#141414;border:1px solid #333;color:#eee;border-radius:8px;padding:9px;font-size:14px}
textarea{width:100%;min-height:50vh;font-family:ui-monospace,monospace}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:10px 0}.muted{color:#888}.hide{display:none}
#termOut{min-height:300px}.cwd{color:#4ade80;font-family:ui-monospace,monospace}
</style></head><body>
<header><h1>AndroidVPS Panel <span class="dot">●</span></h1>
<nav><button id="tab-dash" class="on" onclick="tab('dash')">Dashboard</button>
<button id="tab-files" onclick="tab('files')">File</button>
<button id="tab-term" onclick="tab('term')">Terminal</button></nav>
<span style="flex:1"></span><form method="POST" action="/logout"><button class="act">Keluar</button></form></header>
<main>
<section id="view-dash"><div class="grid" id="cards"></div>
<h3>Proses teratas</h3><pre id="procs">memuat…</pre>
<h3>Port listen</h3><pre id="ports">memuat…</pre></section>

<section id="view-files" class="hide">
<div class="row"><button class="act" onclick="up()">⬆ Naik</button>
<input id="curPath" style="flex:1;min-width:200px" value="/root">
<button class="act" onclick="list(document.getElementById('curPath').value)">Buka</button>
<button class="act" onclick="mkdir()">+ Folder</button>
<label class="act" style="cursor:pointer">⬆ Upload<input type="file" id="upFile" class="hide" onchange="upload(this)"></label>
<span class="muted" id="upStat"></span></div>
<table><thead><tr><th>Nama</th><th>Ukuran</th><th>Diubah</th><th>Aksi</th></tr></thead><tbody id="fileRows"></tbody></table>
<div id="editor" class="hide"><h3 id="editName"></h3><textarea id="editBody"></textarea>
<div class="row"><button class="act" onclick="save()">💾 Simpan</button>
<button class="act" onclick="document.getElementById('editor').classList.add('hide')">Tutup</button>
<span class="muted" id="saveStat"></span></div></div>
<pre id="tailOut" class="hide"></pre></section>

<section id="view-term" class="hide">
<p class="muted">Terminal (command runner) — bukan PTY penuh: perintah jalan sekali, output tampil, timeout 30 detik. <code>cd</code> persisten.</p>
<pre id="termOut"></pre>
<div class="row"><span class="cwd" id="cwdLbl">/root $</span>
<input id="cmd" style="flex:1;min-width:200px" placeholder="perintah…" onkeydown="if(event.key==='Enter')execCmd()">
<button class="act" onclick="execCmd()">Jalankan</button></div></section>
</main>
<script>
let cur='/root', editPath='';
function tab(n){for(const v of['dash','files','term']){document.getElementById('view-'+v).classList.toggle('hide',v!==n);
document.getElementById('tab-'+v).classList.toggle('on',v===n)}if(n==='dash')dash();if(n==='files')list(cur)}
function fmt(n){if(n<1024)return n+' B';const u=['KB','MB','GB','TB'];let i=-1;do{n/=1024;i++}while(n>=1024&&i<3);return n.toFixed(1)+' '+u[i]}
async function dash(){const s=await(await fetch('/api/stats')).json();
const c=[['Host',s.hostname],['Platform',s.platform],['Load CPU ('+s.cpus+' core)',s.load],
['RAM bebas',fmt(s.memAvail)+' / '+fmt(s.memTotal)],['Swap bebas',fmt(s.swapFree)+' / '+fmt(s.swapTotal)],
['Disk /',s.disk.split(/\\s+/).slice(1,4).join(' ')||s.disk],['Panel jalan',s.panelUptime],
['RAM panel',fmt(s.panelRss)],['Waktu',s.time]];
document.getElementById('cards').innerHTML=c.map(x=>'<div class="card"><b>'+x[0]+'</b><span>'+x[1]+'</span></div>').join('');
document.getElementById('procs').textContent=s.procs||'(tidak terbaca)';
document.getElementById('ports').textContent=s.ports||'(ss tidak tersedia di proot)';
document.getElementById('cwdLbl').textContent=s.cwd+' $'}
async function list(p){const r=await fetch('/api/files?path='+encodeURIComponent(p));const d=await r.json();
if(d.error){alert(d.error);return}cur=d.path;document.getElementById('curPath').value=cur;
document.getElementById('fileRows').innerHTML=d.items.map(f=>'<tr><td>'+(f.dir?'📁 <a onclick="list(\\''+f.path+'\\')">'+f.name+'</a>':'📄 '+f.name)+'</td><td>'+(f.dir?'—':fmt(f.size))+'</td><td>'+f.mtime+'</td><td>'+
(f.dir?'':'<button class="act" onclick="edit(\\''+f.path+'\\')">Edit</button><button class="act" onclick="tail(\\''+f.path+'\\')">Tail</button><a class="act" href="/api/download?path='+encodeURIComponent(f.path)+'">Unduh</a>')+
'<button class="act" onclick="rename(\\''+f.path+'\\')">Rename</button><button class="act" onclick="del(\\''+f.path+'\\')">Hapus</button></td></tr>').join('')}
function up(){list(cur.replace(/\\/+[^/]+\\/?$/,'')||'/')}
async function edit(p){const d=await(await fetch('/api/file?path='+encodeURIComponent(p))).json();
if(d.error){alert(d.error);return}editPath=p;document.getElementById('editName').textContent=p;
document.getElementById('editBody').value=d.content;document.getElementById('editor').classList.remove('hide')}
async function save(){const r=await fetch('/api/file/save',{method:'POST',headers:{'Content-Type':'application/json'},
body:JSON.stringify({path:editPath,content:document.getElementById('editBody').value})});
const d=await r.json();document.getElementById('saveStat').textContent=d.error||'tersimpan ✓';list(cur)}
async function tail(p){const d=await(await fetch('/api/tail?path='+encodeURIComponent(p))).json();
const el=document.getElementById('tailOut');el.classList.remove('hide');el.textContent=d.error||d.content}
async function mkdir(){const n=prompt('Nama folder baru di '+cur);if(!n)return;
const d=await(await fetch('/api/mkdir',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path:cur+'/'+n})})).json();
if(d.error)alert(d.error);list(cur)}
async function rename(p){const n=prompt('Nama baru:',p.split('/').pop());if(!n)return;
const d=await(await fetch('/api/rename',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({from:p,to:p.replace(/[^/]+$/,n)})})).json();
if(d.error)alert(d.error);list(cur)}
async function del(p){if(!confirm('Hapus permanen '+p+' ?'))return;
const d=await(await fetch('/api/delete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path:p})})).json();
if(d.error)alert(d.error);list(cur)}
async function upload(inp){const f=inp.files[0];if(!f)return;const st=document.getElementById('upStat');st.textContent='upload '+f.name+'…';
const r=await fetch('/api/upload?path='+encodeURIComponent(cur)+'&name='+encodeURIComponent(f.name),{method:'POST',body:f});
const d=await r.json();st.textContent=d.error||('upload ✓ '+f.name);inp.value='';list(cur)}
async function execCmd(){const inp=document.getElementById('cmd');const cmd=inp.value.trim();if(!cmd)return;inp.value='';
const out=document.getElementById('termOut');out.textContent+='\\n$ '+cmd+'\\n';
const d=await(await fetch('/api/exec',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cmd})})).json();
out.textContent+=(d.output||d.error||'')+'\\n';document.getElementById('cwdLbl').textContent=(d.cwd||'')+' $';out.scrollTop=out.scrollHeight}
dash();setInterval(()=>{if(!document.getElementById('view-dash').classList.contains('hide'))dash()},15000);
</script></body></html>`;

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  try {
    if (p === '/login' && req.method === 'GET') {
      if (authed(req)) { res.writeHead(302, { Location: '/' }); return res.end(); }
      return send(res, 200, LOGIN_HTML.replace('__ERR__', ''), 'text/html; charset=utf-8');
    }
    if (p === '/login' && req.method === 'POST') {
      const ip = req.socket.remoteAddress || '?';
      const fails = loginFails.get(ip) || 0;
      if (fails >= 5) await new Promise(r => setTimeout(r, 3000));
      const body = (await readBody(req, 4096)).toString('utf8');
      const given = new URLSearchParams(body).get('token') || '';
      const a = Buffer.from(given), b = Buffer.from(TOKEN);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        loginFails.delete(ip);
        res.writeHead(302, { Location: '/', 'Set-Cookie': 'panel_session=' + SESSION + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000' });
        return res.end();
      }
      loginFails.set(ip, fails + 1);
      await new Promise(r => setTimeout(r, 800));
      return send(res, 401, LOGIN_HTML.replace('__ERR__', 'Token salah.'), 'text/html; charset=utf-8');
    }
    if (!authed(req)) {
      if (p.startsWith('/api/')) return json(res, 401, { error: 'belum login' });
      res.writeHead(302, { Location: '/login' }); return res.end();
    }
    if (p === '/' && req.method === 'GET') return send(res, 200, APP_HTML, 'text/html; charset=utf-8');
    if (p === '/logout' && req.method === 'POST') {
      res.writeHead(302, { Location: '/login', 'Set-Cookie': 'panel_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' });
      return res.end();
    }
    if (p === '/api/stats') return json(res, 200, await stats());

    if (p === '/api/files') {
      const dir = normPath(u.searchParams.get('path'));
      const names = await fs.promises.readdir(dir);
      const items = [];
      for (const name of names) {
        const full = path.join(dir, name);
        try {
          const st = await fs.promises.stat(full);
          items.push({ name, path: full, dir: st.isDirectory(), size: st.size, mtime: st.mtime.toISOString().slice(0, 16).replace('T', ' ') });
        } catch (e) { items.push({ name, path: full, dir: false, size: 0, mtime: '?' }); }
      }
      items.sort((x, y) => (y.dir - x.dir) || x.name.localeCompare(y.name));
      return json(res, 200, { path: dir, items });
    }
    if (p === '/api/file' && req.method === 'GET') {
      const file = normPath(u.searchParams.get('path'));
      const st = await fs.promises.stat(file);
      if (st.size > MAX_EDIT) return json(res, 413, { error: 'file >2MB, pakai Tail/Unduh saja' });
      return json(res, 200, { path: file, content: await fs.promises.readFile(file, 'utf8') });
    }
    if (p === '/api/file/save' && req.method === 'POST') {
      const d = await readJson(req);
      const file = normPath(d.path);
      if (Buffer.byteLength(d.content || '') > MAX_EDIT) return json(res, 413, { error: 'isi >2MB' });
      await fs.promises.writeFile(file, d.content || '');
      return json(res, 200, { ok: true });
    }
    if (p === '/api/download') {
      const file = normPath(u.searchParams.get('path'));
      const st = await fs.promises.stat(file);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size,
        'Content-Disposition': 'attachment; filename="' + path.basename(file).replace(/"/g, '') + '"' });
      return fs.createReadStream(file).pipe(res);
    }
    if (p === '/api/upload' && req.method === 'POST') {
      const dir = normPath(u.searchParams.get('path'));
      const name = path.basename(u.searchParams.get('name') || 'upload.bin');
      const dest = path.join(dir, name);
      let n = 0;
      const ws = fs.createWriteStream(dest);
      req.on('data', c => { n += c.length; if (n > MAX_UPLOAD) { ws.destroy(); fs.unlink(dest, () => {}); json(res, 413, { error: 'upload >100MB' }); req.destroy(); } });
      req.pipe(ws);
      ws.on('finish', () => { if (!res.writableEnded) json(res, 200, { ok: true, size: n }); });
      ws.on('error', e => { if (!res.writableEnded) json(res, 500, { error: e.message }); });
      return;
    }
    if (p === '/api/mkdir' && req.method === 'POST') {
      const d = await readJson(req);
      await fs.promises.mkdir(normPath(d.path), { recursive: true });
      return json(res, 200, { ok: true });
    }
    if (p === '/api/rename' && req.method === 'POST') {
      const d = await readJson(req);
      await fs.promises.rename(normPath(d.from), normPath(d.to));
      return json(res, 200, { ok: true });
    }
    if (p === '/api/delete' && req.method === 'POST') {
      const d = await readJson(req);
      const target = normPath(d.path);
      if (target === '/') return json(res, 400, { error: 'tidak boleh hapus /' });
      await fs.promises.rm(target, { recursive: true, force: true });
      return json(res, 200, { ok: true });
    }
    if (p === '/api/tail') {
      const file = normPath(u.searchParams.get('path'));
      return json(res, 200, { content: await tailFile(file, 200) });
    }
    if (p === '/api/exec' && req.method === 'POST') {
      const d = await readJson(req);
      const cmd = String(d.cmd || '').trim();
      if (!cmd) return json(res, 400, { error: 'perintah kosong' });
      const cd = /^cd(?:\s+(.+))?$/.exec(cmd);
      if (cd) {
        const dest = cd[1] ? path.resolve(termCwd, cd[1].replace(/^~(?=\/|$)/, os.homedir())) : os.homedir();
        try { if (!(await fs.promises.stat(dest)).isDirectory()) throw new Error('bukan folder'); termCwd = dest; }
        catch (e) { return json(res, 200, { output: 'cd: ' + e.message, cwd: termCwd }); }
        return json(res, 200, { output: '', cwd: termCwd });
      }
      const r = await run(cmd, { cwd: termCwd, timeout: 30000, shell: '/bin/bash' });
      const code = r.err && typeof r.err.code === 'number' ? '\n[exit ' + r.err.code + ']' : '';
      return json(res, 200, { output: r.out + code, cwd: termCwd });
    }
    return json(res, 404, { error: 'tidak ditemukan' });
  } catch (e) {
    if (!res.writableEnded) json(res, 500, { error: e.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('AndroidVPS Panel jalan di http://127.0.0.1:' + PORT);
  console.log('Token login: ' + TOKEN);
});
