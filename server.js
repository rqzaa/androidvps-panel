'use strict';
/* Panel web ringan AndroidVPS — Node nol dependency.
   Jalan di dalam Debian (proot) HP, diakses browser PC via Cloudflare Tunnel.
   Env: PANEL_PORT (default 8091), PANEL_TOKEN (kalau kosong: generate + simpan .panel-token 0600). */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const net = require('net');
const PANEL_VERSION = '1.4.6';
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
  const heavy = await cached('stats-heavy', 30000, async () => {
    const [df, ps, ports] = await Promise.all([
      run("df -h / 2>/dev/null | tail -1"),
      run("ps aux --sort=-%mem 2>/dev/null | head -11 || ps aux 2>/dev/null | head -11"),
      run("ss -tln 2>/dev/null | head -20")]);
    return { disk: df.out.trim(), procs: ps.out.trim(), ports: ports.out.trim() };
  }).catch(() => ({ disk: '', procs: '', ports: '' }));
  const up = Math.floor((Date.now() - START) / 1000);
  return {
    hostname: os.hostname(), platform: os.platform() + ' ' + os.arch(),
    load: os.loadavg().map(x => x.toFixed(2)).join(' / '), cpus: cpuCount(),
    memTotal: mem.MemTotal || os.totalmem(), memAvail: mem.MemAvailable || os.freemem(),
    swapTotal: mem.SwapTotal || 0, swapFree: mem.SwapFree || 0,
    disk: heavy.disk, procs: heavy.procs, ports: heavy.ports,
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


/* ===== v1.2: paritas fitur APK sebisa Debian ===== */
const https = require('https');
const { spawn } = require('child_process');
const PANEL_DIR = process.env.PANEL_DATA_DIR || __dirname;
const PROJECTS_ROOT = process.env.PANEL_PROJECTS_ROOT || '/root/projects';
const CRON_DIR = process.env.PANEL_CRON_DIR || '/etc/cron.d';
const RESERVED_PORTS = [8080, 3000, 2222, 3306, 5432, 2019, PORT];
function shQ(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }
function slugify(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48); }
function readJsonFile(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; } }
function writeJsonFile(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(obj, null, 2)); fs.renameSync(tmp, file);
}
function httpProbe(port, timeoutMs) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const rq = http.get({ host: '127.0.0.1', port, path: '/', timeout: timeoutMs || 1500 }, rs => { rs.resume(); resolve({ code: rs.statusCode, ms: Date.now() - t0 }); });
    rq.on('timeout', () => { rq.destroy(); resolve({ code: 0, ms: null }); });
    rq.on('error', () => resolve({ code: 0, ms: null }));
  });
}
async function duBytes(dir) {
  const r = await run('du -sb ' + shQ(dir) + ' 2>/dev/null | cut -f1', { timeout: 15000 });
  const n = parseInt(r.out.trim(), 10); return isNaN(n) ? null : n;
}
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return false; } }

/* ----- Projects (manifest panel, format field sama APK) ----- */
const projManifestFile = () => path.join(PANEL_DIR, 'projects.json');
function loadManifest() { const m = readJsonFile(projManifestFile(), []); return Array.isArray(m) ? m : []; }
function saveManifest(list) { writeJsonFile(projManifestFile(), list);
  try { fs.mkdirSync('/root/.avps', { recursive: true });
    writeJsonFile('/root/.avps/panel-projects.json', list); } catch (e) {} }
function projPidFile(slug) { return path.join(PANEL_DIR, 'run', slug + '.pid'); }
function projLogFile(slug) { return path.join(PANEL_DIR, 'logs', slug + '.log'); }
function projRunning(p) {
  try { const pid = parseInt(fs.readFileSync(projPidFile(p.slug), 'utf8'), 10); return pid && pidAlive(pid) ? pid : 0; }
  catch (e) { return 0; }
}
function detectType(dir) {
  try {
    if (fs.existsSync(path.join(dir, 'package.json'))) return 'node';
    if (fs.existsSync(path.join(dir, 'composer.json')) || fs.existsSync(path.join(dir, 'index.php')) ||
        fs.existsSync(path.join(dir, 'public/index.php'))) return 'php';
    if (fs.existsSync(path.join(dir, 'go.mod'))) return 'go';
    if (fs.existsSync(path.join(dir, 'requirements.txt')) || fs.existsSync(path.join(dir, 'app.py')) ||
        fs.existsSync(path.join(dir, 'main.py'))) return 'python';
    if (fs.existsSync(path.join(dir, 'index.html'))) return 'static';
  } catch (e) {}
  return 'static';
}
function defaultCommand(runtime, port) {
  return { node: 'node server.js', python: 'python3 app.py', go: 'go run .', worker: '',
    php: 'php -S 0.0.0.0:{port} -t {webroot}', static: '' }[runtime] || '';
}
function starterFiles(dir, runtime, name) {
  fs.mkdirSync(dir, { recursive: true });
  const put = (f, c) => { const fp = path.join(dir, f); if (!fs.existsSync(fp)) { fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, c); } };
  if (runtime === 'node') {
    put('package.json', JSON.stringify({ name: slugify(name), version: '1.0.0', main: 'server.js', scripts: { start: 'node server.js' } }, null, 2));
    put('server.js', "const http=require('http');const port=process.env.PORT||3000;\nhttp.createServer((req,res)=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({app:'" + slugify(name) + "',ok:true}))}).listen(port,'0.0.0.0',()=>console.log('jalan di '+port));\n");
  } else if (runtime === 'python') {
    put('app.py', "import os\nfrom http.server import BaseHTTPRequestHandler, HTTPServer\nclass H(BaseHTTPRequestHandler):\n    def do_GET(self):\n        self.send_response(200); self.send_header('Content-Type','text/plain'); self.end_headers()\n        self.wfile.write(b'halo dari " + slugify(name) + "')\nHTTPServer(('0.0.0.0', int(os.environ.get('PORT','8000'))), H).serve_forever()\n");
  } else if (runtime === 'go') {
    put('go.mod', 'module ' + slugify(name) + '\n\ngo 1.22\n');
    put('main.go', 'package main\n\nimport ("fmt";"net/http";"os")\nfunc main(){port:=os.Getenv("PORT");if port==""{port="8081"}\nhttp.HandleFunc("/",func(w http.ResponseWriter,r *http.Request){fmt.Fprintln(w,"halo dari ' + slugify(name) + '")})\nhttp.ListenAndServe("0.0.0.0:"+port,nil)}\n');
  } else if (runtime === 'php') {
    put('public/index.php', "<?php echo 'halo dari " + slugify(name) + " · PHP ' . PHP_VERSION;\n");
  } else if (runtime === 'static') {
    put('index.html', '<!doctype html><html lang="id"><meta charset="utf-8"><title>' + name + '</title><body style="font-family:system-ui;background:#0B0C0E;color:#F2F4F7;padding:40px"><h1>' + name + '</h1><p>Static site jalan dari AndroidVPS Panel.</p></body></html>\n');
  } else if (runtime === 'worker') {
    put('worker.sh', '#!/bin/sh\necho "worker ' + slugify(name) + ' jalan"\nwhile true; do sleep 60; done\n');
  }
}
function vhostText(p) {
  const root = path.join(p.path, p.webRoot && p.webRoot !== '.' ? p.webRoot : '');
  if (p.runtime === 'php') return 'server {\n    listen ' + p.port + ';\n    server_name _;\n    root ' + root + ';\n    index index.php index.html;\n    location / { try_files $uri $uri/ /index.php?$query_string; }\n    location ~ \\.php$ {\n        include fastcgi_params;\n        fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;\n        fastcgi_pass unix:/run/php/php-fpm.sock;\n    }\n}\n';
  return 'server {\n    listen ' + p.port + ';\n    server_name _;\n    root ' + root + ';\n    index index.html;\n    location / { try_files $uri $uri/ =404; }\n}\n';
}

/* ----- Sync APK: folder project + config generated APK di Debian ----- */
function readTextSafe(f){ try { return fs.readFileSync(f,'utf8'); } catch(e){ return ''; } }
function enrichProjectFolder(dir, name, root) {
  const slug = slugify(name);
  const out = { id:'apk:'+dir, name, slug, runtime:detectType(dir), version:'', path:dir,
    webRoot: fs.existsSync(path.join(dir,'public/index.php'))?'public':'.', command:'', port:0,
    mode:'direct', enabled:false, gitUrl:'', createdAt:Date.now(),
    storage: root==='/mnt/projects'?'shared':'internal', source:'folder' };
  // config panel per-project (ditulis panel, format field APK)
  const meta = readJsonFile(path.join(dir,'.avps-project.json'), null);
  if (meta && typeof meta==='object') {
    for (const k of ['name','runtime','version','webRoot','command','port','mode','enabled','gitUrl','createdAt','storage'])
      if (meta[k]!==undefined && meta[k]!=='' && meta[k]!==0) out[k]=meta[k];
    out.source='panel-config';
  }
  // vhost nginx APK: /etc/nginx/conf.d/avps-<slug>.conf (listen/root/fastcgi)
  for (const vf of ['/etc/nginx/conf.d/avps-'+slug+'.conf', path.join(PANEL_DIR,'vhosts','avps-'+slug+'.conf')]) {
    const t = readTextSafe(vf); if (!t) continue;
    out.source='apk'; out.mode='site';
    const lm=/listen\s+(\d+)/.exec(t); if(lm) out.port=parseInt(lm[1],10);
    const rm=/root\s+([^;]+);/.exec(t);
    if(rm){ const rel=path.relative(dir, rm[1].trim()); if(rel && !rel.startsWith('..')) out.webRoot=rel; }
    if(/fastcgi|index\.php/.test(t)) out.runtime='php'; else if(out.runtime==='static'||!out.command) out.runtime=out.runtime==='php'?'php':'static';
    break;
  }
  // vhost Caddy APK: /etc/caddy/conf.d/avps-<slug>.caddy (:port, root *, php_fastcgi)
  for (const vf of ['/etc/caddy/conf.d/avps-'+slug+'.caddy', path.join(PANEL_DIR,'vhosts','avps-'+slug+'.caddy')]) {
    const t = readTextSafe(vf); if (!t) continue;
    out.source='apk'; out.mode='site';
    const pm=/^:(\d+)\s*\{/m.exec(t); if(pm&&!out.port) out.port=parseInt(pm[1],10);
    const rm=/root\s+\*\s+(\S+)/.exec(t);
    if(rm){ const rel=path.relative(dir, rm[1].trim()); if(rel && !rel.startsWith('..')) out.webRoot=rel; }
    if(/php_fastcgi/.test(t)) out.runtime='php';
    break;
  }
  // supervisor worker APK: conf + /root/.avps/workers/<slug>.sh (exec /bin/sh -c 'cmd')
  const sup = readTextSafe('/etc/supervisor/conf.d/avps-'+slug+'.conf');
  const workerSh = readTextSafe('/root/.avps/workers/'+slug+'.sh');
  if (sup || workerSh) {
    out.source='apk'; out.mode='supervisor'; out.runtime='worker'; out.port=0;
    const cm=/exec \/bin\/sh -c '((?:[^']|'\\'')*)'/.exec(workerSh);
    if(cm) out.command=cm[1].replace(/'\\''/g,"'");
    const pm=/export .*PORT=(\d+)/.exec(workerSh); if(pm&&parseInt(pm[1],10)>0) out.port=parseInt(pm[1],10);
  }
  // PM2 ecosystem APK
  const eco = readTextSafe(path.join(dir,'ecosystem.config.js'));
  if (eco) {
    out.mode='pm2'; out.runtime='node'; if(out.source==='folder') out.source='apk';
    const pm=/PORT:\s*['"]?(\d+)/.exec(eco); if(pm&&!out.port) out.port=parseInt(pm[1],10);
    const sm=/script:\s*['"]([^'"]+)['"]/.exec(eco), am=/args:\s*['"]([^'"]*)['"]/.exec(eco);
    if(sm&&!out.command) out.command=(sm[1]+' '+(am?am[1]:'')).trim();
  }
  // .env PORT
  const envT = readTextSafe(path.join(dir,'.env'));
  const epm=/^PORT=(\d+)/m.exec(envT); if(epm&&!out.port) out.port=parseInt(epm[1],10);
  // deteksi repo/command
  const det = detectClonedProject(dir);
  if (!out.command && det.command) out.command=det.command;
  if (out.source==='folder') { out.runtime=det.runtime; if(det.webRoot) out.webRoot=det.webRoot; }
  if (!out.command && out.mode!=='site' && out.mode!=='supervisor') out.command=defaultCommand(out.runtime,out.port);
  if ((out.runtime==='php'||out.runtime==='static') && out.mode==='direct' && !eco) out.mode='site';
  // git remote
  const gitCfg = readTextSafe(path.join(dir,'.git','config'));
  const gm=/url\s*=\s*(\S+)/.exec(gitCfg); if(gm&&!out.gitUrl) out.gitUrl=gm[1];
  try { out.createdAt = Math.round(fs.statSync(dir).birthtimeMs||fs.statSync(dir).mtimeMs); } catch(e){}
  return out;
}
let _lastSyncAt = null, _lastImported = 0;
function scanApkProjects(manifest) {
  let changed=false; let importedNow=0;
  const byPath=new Map(manifest.map(x=>[x.path,x]));
  for (const root of [PROJECTS_ROOT,'/mnt/projects']) {
    let names=[]; try{ names=fs.readdirSync(root); }catch(e){ continue; }
    for (const name of names) {
      if (name.startsWith('.')||name==='node_modules') continue;
      const full=path.join(root,name);
      try{ if(!fs.statSync(full).isDirectory()) continue; }catch(e){ continue; }
      const det=enrichProjectFolder(full,name,root);
      const cur=byPath.get(full);
      if (!cur) {
        const proj=Object.assign({},det,{id:crypto.randomBytes(8).toString('hex'),
          importedAt:Date.now()});
        manifest.push(proj); byPath.set(full,proj); changed=true; importedNow++;
      } else if (cur.source==='apk'||cur.source==='folder'||cur.source==='panel-config') {
        // refresh dari config APK bila berubah di aplikasi
        for (const k of ['runtime','mode','webRoot','command','gitUrl','storage'])
          if (det[k] && cur[k]!==det[k]) { cur[k]=det[k]; changed=true; }
        if (det.port && cur.port!==det.port) { cur.port=det.port; changed=true; }
        if (cur.source!==det.source && det.source==='apk') { cur.source='apk'; changed=true; }
      }
    }
  }
  _lastSyncAt=Date.now(); if(importedNow) _lastImported=importedNow;
  if (changed) saveManifest(manifest);
  return manifest;
}
async function projectList(withDisk) {
  const manifest = scanApkProjects(loadManifest());
  const byPath = new Map(manifest.map(p => [p.path, Object.assign({}, p, { source: p.source || 'panel' })]));
  const roots = [PROJECTS_ROOT, '/mnt/projects', '/var/www'];
  for (const root of roots) {
    let names = []; try { names = fs.readdirSync(root); } catch (e) { continue; }
    for (const name of names) {
      if (name.startsWith('.') || name === 'node_modules' || name === 'panel' || name === 'html') continue;
      const full = path.join(root, name);
      try { if (!fs.statSync(full).isDirectory()) continue; } catch (e) { continue; }
      if (byPath.has(full)) continue;
      byPath.set(full, enrichProjectFolder(full, name, root));
    }
  }
  const items = await Promise.all([...byPath.values()].map(async p => {
    const pid = projRunning(p);
    const health = p.port ? await cached('probe:' + p.port, 10000, () => httpProbe(p.port, 900)) : { code: 0, ms: null };
    const disk = withDisk ? await cached('du:' + p.slug, 300000, () => duBytes(p.path)).catch(() => null)
      : cachePeek('du:' + p.slug);
    return Object.assign({}, p, { running: !!pid, pid: pid || null,
      health: p.port ? health : null, disk, exists: fs.existsSync(p.path) });
  }));
  items.sort((a, b) => a.name.localeCompare(b.name));
  return items;
}
const RESERVED_PORT_NAMES = { 8080: 'nginx', 3000: 'demo app bawaan stack', 2222: 'SSH', 3306: 'MariaDB', 5432: 'PostgreSQL', 2019: 'Caddy' };
function portListening(port) {
  return new Promise(resolve => {
    const srv = require('net').createServer();
    srv.once('error', () => resolve(true));
    srv.listen(port, '0.0.0.0', () => srv.close(() => resolve(false)));
  });
}
async function nextFreePort(manifest) {
  const used = new Set(manifest.map(p => p.port).concat(RESERVED_PORTS));
  for (let port = 8081; port <= 8999; port++) {
    if (used.has(port)) continue;
    if (!(await portListening(port))) return port;
  }
  for (let port = 9000; port < 65535; port++) {
    if (used.has(port)) continue;
    if (!(await portListening(port))) return port;
  }
  return 0;
}
async function validateProjectPort(port, manifest, selfId) {
  const suggestion = await nextFreePort(manifest);
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    return { error: 'Port must be between 1024 and 65535. Saran port bebas: ' + suggestion, suggestion };
  if (port === PORT)
    return { error: 'Port ' + port + ' dipakai panel AndroidVPS ini, saran ' + suggestion, suggestion };
  if (RESERVED_PORTS.includes(port))
    return { error: 'Port ' + port + ' dipakai ' + (RESERVED_PORT_NAMES[port] || 'service bawaan') + ' (reserved), saran ' + suggestion, suggestion };
  const other = manifest.find(x => x.id !== selfId && x.port === port);
  if (other)
    return { error: 'Port ' + port + ' sudah dipakai project "' + other.name + '", saran ' + suggestion, suggestion };
  if (await portListening(port))
    return { error: 'Port ' + port + ' sedang dipakai proses lain di Debian, saran ' + suggestion, suggestion };
  return null;
}
function normalizeProjectMode(runtime, mode) {
  if (runtime === 'php') return mode === 'direct' ? 'direct' : 'site';
  if (runtime === 'static') return 'site';
  if (runtime === 'worker') return 'supervisor';
  if (runtime === 'node') return mode === 'pm2' ? 'pm2' : 'direct';
  return 'direct';
}
function sanitizeWebRoot(value, runtime) {
  if (runtime !== 'php' && runtime !== 'static') return '.';
  const clean = String(value || '').trim().replace(/^\/+|\/+$/g, '') || (runtime === 'php' ? 'public' : '.');
  if (clean.split('/').includes('..')) return null;
  return clean;
}
function uniqueSlug(name, manifest) {
  const base = (slugify(name) || 'project').slice(0, 32);
  let slug = base, n = 2;
  const used = new Set(manifest.map(x => x.slug));
  while (used.has(slug)) slug = base + '-' + (n++);
  return slug;
}
function caddyText(p) {
  const root = path.join(p.path, p.webRoot && p.webRoot !== '.' ? p.webRoot : '');
  return ':' + p.port + ' {\n\troot * ' + root + '\n\tencode gzip\n' +
    (p.runtime === 'php' ? '\tphp_fastcgi unix//run/php/php-fpm.sock\n' : '') + '\tfile_server\n}\n';
}
function apkManifestEntry(p){ return { id:p.id, name:p.name, slug:p.slug, runtime:p.runtime,
  version:p.version||'', path:p.path, webRoot:p.webRoot||'.', command:p.command||'',
  port:p.port||0, mode:p.mode||'direct', enabled:!!p.enabled, gitUrl:p.gitUrl||'',
  createdAt:p.createdAt||Date.now(), storage:p.storage||'internal' }; }
function generateProjectConfig(p) {
  const notes = [];
  try {
    fs.mkdirSync(p.path, { recursive: true });
    try { writeJsonFile(path.join(p.path, '.avps-project.json'), apkManifestEntry(p)); notes.push('.avps-project.json'); } catch(e){}
    const envFile = path.join(p.path, '.env');
    if (!fs.existsSync(envFile)) {
      fs.writeFileSync(envFile, 'HOST=0.0.0.0\nPORT=' + (p.port || '') + '\nNODE_ENV=production\n');
      notes.push('.env starter');
    }
    if (p.mode === 'site') {
      fs.mkdirSync(path.join(PANEL_DIR, 'vhosts'), { recursive: true });
      fs.writeFileSync(path.join(PANEL_DIR, 'vhosts', 'avps-' + p.slug + '.conf'), vhostText(p));
      fs.writeFileSync(path.join(PANEL_DIR, 'vhosts', 'avps-' + p.slug + '.caddy'), caddyText(p));
      notes.push('vhost nginx+caddy');
      for (const [dir, file, body] of [['/etc/nginx/conf.d', 'avps-' + p.slug + '.conf', vhostText(p)],
                                      ['/etc/caddy/conf.d', 'avps-' + p.slug + '.caddy', caddyText(p)]]) {
        try { if (fs.existsSync(path.dirname(dir))) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, file), body); } } catch (e) {}
      }
    }
    if (p.mode === 'supervisor') {
      const workerDir = '/root/.avps/workers', logDir = '/root/.avps/logs', confDir = '/etc/supervisor/conf.d';
      for (const d of [workerDir, logDir, path.join(PANEL_DIR, 'supervisor')]) fs.mkdirSync(d, { recursive: true });
      const script = '#!/bin/sh\ncd ' + shQ(p.path) + ' || exit 1\nexport HOST=0.0.0.0 PORT=' + (p.port || 0) +
        ' NODE_ENV=production\nexec /bin/sh -c ' + shQ(String(p.command || '').replace(/\{port\}/g, String(p.port || 0)).replace(/\{host\}/g, '0.0.0.0')) + '\n';
      const scriptFile = path.join(workerDir, p.slug + '.sh');
      try { fs.writeFileSync(scriptFile, script); fs.chmodSync(scriptFile, 0o755); } catch (e) {}
      const conf = '[program:avps-' + p.slug + ']\ncommand=/bin/sh ' + scriptFile + '\ndirectory=' + p.path +
        '\nautostart=true\nautorestart=true\nstartsecs=3\nstopasgroup=true\nkillasgroup=true\n' +
        'stdout_logfile=' + logDir + '/' + p.slug + '.log\nstderr_logfile=' + logDir + '/' + p.slug + '.err.log\n' +
        'stdout_logfile_maxbytes=1MB\nstderr_logfile_maxbytes=1MB\n';
      fs.writeFileSync(path.join(PANEL_DIR, 'supervisor', 'avps-' + p.slug + '.conf'), conf);
      try { if (fs.existsSync('/etc/supervisor')) { fs.mkdirSync(confDir, { recursive: true }); fs.writeFileSync(path.join(confDir, 'avps-' + p.slug + '.conf'), conf); } } catch (e) {}
      notes.push('supervisor program avps-' + p.slug);
    }
    if (p.mode === 'pm2') {
      const parts = String(p.command || 'node server.js').trim().split(/\s+/);
      const body = 'module.exports = {\n  apps: [{\n    name: ' + JSON.stringify(p.slug) +
        ',\n    script: ' + JSON.stringify(parts[0] || 'node') + ',\n    args: ' + JSON.stringify(parts.slice(1).join(' ')) +
        ",\n    interpreter: 'none',\n    cwd: " + JSON.stringify(p.path) +
        ',\n    env: { HOST: \'0.0.0.0\', PORT: ' + JSON.stringify(String(p.port)) + ", NODE_ENV: 'production' },\n" +
        '    autorestart: true,\n    max_restarts: 10,\n    restart_delay: 1000\n  }]\n};\n';
      fs.writeFileSync(path.join(p.path, 'ecosystem.config.js'), body);
      notes.push('ecosystem.config.js (PM2)');
    }
  } catch (e) { notes.push('config gagal sebagian: ' + e.message); }
  return notes;
}
function detectClonedProject(dir) {
  const out = { runtime: detectType(dir), command: '', webRoot: '.', note: '' };
  try {
    const pkgFile = path.join(dir, 'package.json');
    if (fs.existsSync(pkgFile)) {
      const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
      out.runtime = 'node';
      if (pkg.scripts && pkg.scripts.start) out.command = 'npm start';
      else if (pkg.main) out.command = 'node ' + pkg.main;
      else if (fs.existsSync(path.join(dir, 'server.js'))) out.command = 'node server.js';
      else if (fs.existsSync(path.join(dir, 'index.js'))) out.command = 'node index.js';
      if (pkg.engines && pkg.engines.node) out.note = 'engines.node ' + pkg.engines.node;
    } else if (fs.existsSync(path.join(dir, 'composer.json'))) {
      out.runtime = 'php';
      out.webRoot = fs.existsSync(path.join(dir, 'public/index.php')) ? 'public' : '.';
    } else if (fs.existsSync(path.join(dir, 'go.mod'))) {
      out.runtime = 'go'; out.command = 'go run .';
      const m = /^go\s+([\d.]+)/m.exec(fs.readFileSync(path.join(dir, 'go.mod'), 'utf8'));
      if (m) out.note = 'go ' + m[1];
    } else if (fs.existsSync(path.join(dir, 'requirements.txt')) || fs.existsSync(path.join(dir, 'app.py')) || fs.existsSync(path.join(dir, 'main.py'))) {
      out.runtime = 'python';
      out.command = fs.existsSync(path.join(dir, 'app.py')) ? 'python3 app.py' : 'python3 main.py';
    } else if (fs.existsSync(path.join(dir, 'public/index.php'))) { out.runtime = 'php'; out.webRoot = 'public'; }
    else if (fs.existsSync(path.join(dir, 'index.html'))) out.runtime = 'static';
  } catch (e) { out.note = 'deteksi repo gagal: ' + e.message; }
  return out;
}
async function startProject(p) {
  _cache.delete('probe:' + p.port);
  generateProjectConfig(p);
  if (projRunning(p)) return { ok: true, note: 'sudah jalan' };
  fs.mkdirSync(path.join(PANEL_DIR, 'run'), { recursive: true });
  fs.mkdirSync(path.join(PANEL_DIR, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(PANEL_DIR, 'vhosts'), { recursive: true });
  const webroot = path.join(p.path, p.webRoot && p.webRoot !== '.' ? p.webRoot : '');
  let cmd = p.mode === 'pm2'
    ? ((p.version ? '/root/.nvm/versions/node/v' + p.version.replace(/^v/, '') + '/bin/pm2-runtime' : 'pm2-runtime') + ' start ecosystem.config.js')
    : (p.command || defaultCommand(p.runtime, p.port))
    .replace(/\{port\}/g, String(p.port)).replace(/\{host\}/g, '0.0.0.0').replace(/\{webroot\}/g, webroot);
  let note = '';
  if (p.runtime === 'static' || p.runtime === 'php') {
    const vhost = vhostText(p);
    fs.writeFileSync(path.join(PANEL_DIR, 'vhosts', 'avps-' + p.slug + '.conf'), vhost);
    note = 'vhost ditulis ke ~/panel/vhosts/avps-' + p.slug + '.conf';
    try {
      if (fs.existsSync('/etc/nginx/conf.d') && fs.existsSync('/usr/sbin/nginx')) {
        fs.writeFileSync('/etc/nginx/conf.d/avps-' + p.slug + '.conf', vhost);
        const t = await run('nginx -t 2>&1 && nginx -s reload 2>&1', { timeout: 15000, shell: '/bin/bash' });
        note += '; nginx: ' + (t.err ? 'reload gagal, panel tetap jalan via proses langsung' : 'vhost aktif + reload OK');
      }
    } catch (e) { note += '; nginx vhost tidak ditulis (' + e.message + ')'; }
    if (!cmd) cmd = p.runtime === 'php'
      ? 'php -S 0.0.0.0:' + p.port + ' -t ' + shQ(webroot)
      : 'python3 -m http.server ' + p.port + ' --bind 0.0.0.0 --directory ' + shQ(webroot);
  }
  if (!cmd) return { error: 'command kosong, isi command dulu di Edit' };
  const logFd = fs.openSync(projLogFile(p.slug), 'a');
  const child = spawn('/bin/sh', ['-c', cmd], { cwd: p.path, detached: true,
    env: Object.assign({}, process.env, readEnvFile(p.path), p.env || {}, { PORT: String(p.port), HOST: '0.0.0.0', NODE_ENV: 'production' }),
    stdio: ['ignore', logFd, logFd] });
  child.unref(); fs.closeSync(logFd);
  fs.writeFileSync(projPidFile(p.slug), String(child.pid));
  return { ok: true, pid: child.pid, note };
}
function stopProject(p) {
  _cache.delete('probe:' + p.port);
  const pid = projRunning(p);
  if (pid) { try { process.kill(-pid, 'SIGTERM'); } catch (e) { try { process.kill(pid, 'SIGTERM'); } catch (e2) {} } }
  try { fs.unlinkSync(projPidFile(p.slug)); } catch (e) {}
  return { ok: true, wasRunning: !!pid };
}

/* ----- Schedules (cron panel + baca job APK) ----- */
const schedFile = () => path.join(PANEL_DIR, 'schedules.json');
function loadSchedules() { const s = readJsonFile(schedFile(), []); return Array.isArray(s) ? s : []; }
function validCronField(f, min, max) {
  return f.split(',').every(part => {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part); if (!m) return false;
    if (m[2] && parseInt(m[2], 10) < 1) return false;
    if (m[1] === '*') return true;
    return m[1].split('-').every(n => { const v = parseInt(n, 10); return v >= min && v <= max; });
  });
}
function validCron(s) {
  const f = String(s || '').trim().split(/\s+/); if (f.length !== 5) return false;
  return validCronField(f[0], 0, 59) && validCronField(f[1], 0, 23) && validCronField(f[2], 1, 31) &&
    validCronField(f[3], 1, 12) && validCronField(f[4], 0, 7);
}
function syncCronFiles(jobs) {
  let synced = false, note = '';
  try {
    fs.mkdirSync(CRON_DIR, { recursive: true });
    fs.mkdirSync(path.join(PANEL_DIR, 'jobs'), { recursive: true });
    fs.mkdirSync(path.join(PANEL_DIR, 'logs', 'jobs'), { recursive: true });
    const keep = new Set();
    for (const j of jobs) {
      const script = path.join(PANEL_DIR, 'jobs', 'panel-' + j.id + '.sh');
      fs.writeFileSync(script,
        '#!/bin/sh\ncd ' + shQ(j.cwd || '/root') + ' 2>/dev/null || cd /root\n' +
        'echo "== cron $(date -Is 2>/dev/null || date)" >> ' + shQ(path.join(PANEL_DIR, 'logs', 'jobs', j.id + '.log')) + '\n' +
        '{ ' + j.command + ' ; } >> ' + shQ(path.join(PANEL_DIR, 'logs', 'jobs', j.id + '.log')) + ' 2>&1\n');
      fs.chmodSync(script, 0o755);
      if (j.enabled) {
        keep.add('avps-panel-' + j.id);
        fs.writeFileSync(path.join(CRON_DIR, 'avps-panel-' + j.id),
          '# AndroidVPS Panel job: ' + j.name.replace(/\n/g, ' ') + '\n' + j.schedule + ' root /bin/sh ' + script + '\n');
      }
    }
    for (const f of fs.readdirSync(CRON_DIR)) {
      if (f.startsWith('avps-panel-') && !keep.has(f)) fs.unlinkSync(path.join(CRON_DIR, f));
    }
    synced = true;
  } catch (e) { note = 'file cron tidak bisa ditulis (' + e.message + '), job tersimpan di panel saja'; }
  return { synced, note };
}
function apkCronJobs() {
  const out = [];
  try {
    for (const f of fs.readdirSync(CRON_DIR)) {
      if (!f.startsWith('avps-') || f.startsWith('avps-panel-')) continue;
      try {
        const txt = fs.readFileSync(path.join(CRON_DIR, f), 'utf8');
        const line = txt.split('\n').find(l => l.trim() && !l.startsWith('#')) || '';
        const nm = /scheduled job:\s*(.+)/.exec(txt);
        let command = '';
        try { const sh = fs.readFileSync('/root/.avps/jobs/' + f + '.sh', 'utf8');
          const cm = /cd '[^']*' && (.+)/.exec(sh); if (cm) command = cm[1].replace(/\s*\} >>.*$/, ''); } catch (e) {}
        out.push({ id: f, name: nm ? nm[1].trim() : f, schedule: line.split(/\s+/).slice(0, 5).join(' '),
          command, enabled: true, source: 'apk' });
      } catch (e) {}
    }
  } catch (e) {}
  return out;
}

/* ----- Databases ----- */
const DB_NAME_RE = /^[A-Za-z0-9_]{1,64}$/;
async function mariaQuery(sql) {
  const cnf = '/root/.avps/mariadb.cnf';
  const base = fs.existsSync(cnf) ? 'mariadb --defaults-extra-file=' + cnf + ' -N -B'
    : 'mariadb -u root -N -B';
  const r = await run(base + ' -e ' + shQ(sql) + ' 2>&1', { timeout: 15000, shell: '/bin/bash' });
  return r;
}
async function pgQuery(sql) {
  const env = Object.assign({}, process.env);
  if (fs.existsSync('/root/.pgpass')) env.PGPASSFILE = '/root/.pgpass';
  const r = await run('psql -h 127.0.0.1 -U avps -d postgres -t -A -F "|" -c ' + shQ(sql) + ' 2>&1',
    { timeout: 15000, shell: '/bin/bash', env });
  return r;
}
async function databasesInfo() {
  const mariaBin = fs.existsSync('/usr/sbin/mariadbd') || fs.existsSync('/usr/sbin/mysqld');
  const pgBin = fs.existsSync('/usr/lib/postgresql');
  const out = { mariadb: { installed: mariaBin, up: false, databases: [], users: [], error: '' },
                postgresql: { installed: pgBin, up: false, databases: [], users: [], error: '' } };
  if (mariaBin) {
    const r = await mariaQuery('SHOW DATABASES;');
    if (!r.err) { out.mariadb.up = true; out.mariadb.databases = r.out.split('\n').map(s => s.trim()).filter(Boolean)
      .filter(d => !['information_schema', 'performance_schema', 'mysql', 'sys'].includes(d));
      const u = await mariaQuery('SELECT User, Host FROM mysql.user;');
      if (!u.err) out.mariadb.users = u.out.split('\n').map(s => s.trim()).filter(Boolean);
    } else out.mariadb.error = 'MariaDB tidak merespons (mati atau kredensial admin tidak terbaca). Nyalakan dari aplikasi.';
  }
  if (pgBin) {
    const r = await pgQuery("SELECT datname FROM pg_database WHERE datistemplate=false;");
    if (!r.err) { out.postgresql.up = true; out.postgresql.databases = r.out.split('\n').map(s => s.trim()).filter(Boolean);
      const u = await pgQuery('SELECT rolname FROM pg_roles WHERE rolcanlogin;');
      if (!u.err) out.postgresql.users = u.out.split('\n').map(s => s.trim()).filter(Boolean);
    } else out.postgresql.error = 'PostgreSQL tidak merespons (mati atau kredensial avps tidak terbaca). Nyalakan dari aplikasi.';
  }
  return out;
}

/* ----- Runtimes ----- */
async function runtimesInfo() {
  const items = [];
  const add = (name, version, where) => items.push({ name, version: version || '', path: where || '', installed: !!version });
  const ver = async (cmd, re) => { const r = await run(cmd + ' 2>&1 | head -2', { timeout: 2000, shell: '/bin/bash' });
    const m = re.exec(r.out); return m ? m[1] : ''; };
  let phpVers = [];
  try { phpVers = fs.readdirSync('/etc/php').filter(d => /^\d+\.\d+$/.test(d)).sort(); } catch (e) {}
  let nodeVers = [];
  try { nodeVers = fs.readdirSync('/root/.nvm/versions/node').sort(); } catch (e) {}
  let goVers = [];
  try { goVers = fs.readdirSync('/root/.gvm/versions').sort(); } catch (e) {}
  let pgVers = [];
  try { pgVers = fs.readdirSync('/usr/lib/postgresql').sort(); } catch (e) {}
  const probes = {};
  const jobs = [];
  const probe = (key, cmd, re) => jobs.push(ver(cmd, re).then(v => { probes[key] = v; }).catch(() => { probes[key] = ''; }));
  if (!phpVers.length && fs.existsSync('/usr/bin/php')) probe('php', 'php -v', /PHP ([\d.]+)/);
  probe('composer', 'composer --version', /Composer version ([\d.]+)/);
  if (!nodeVers.length) probe('node', 'node -v', /(v[\d.]+)/);
  probe('pm2', 'pm2 -v', /([\d.]+)/);
  if (!goVers.length) probe('go', 'go version', /go([\d.]+)/);
  probe('python', 'python3 --version', /Python ([\d.]+)/);
  probe('uv', 'uv --version', /uv ([\d.]+)/);
  probe('nginx', 'nginx -v', /nginx\/([\d.]+)/);
  probe('caddy', 'caddy version', /v?([\d.]+)/);
  probe('mariadb', 'mariadbd --version', /Ver ([\d.]+)/);
  if (fs.existsSync('/usr/sbin/sshd')) probe('sshd', '/usr/sbin/sshd -V', /OpenSSH[_ ]([\d.]+)/);
  probe('supervisor', 'supervisord --version', /([\d.]+)/);
  probe('sqlite', 'sqlite3 --version', /([\d.]+)/);
  probe('git', 'git --version', /git version ([\d.]+)/);
  await Promise.all(jobs);
  if (!phpVers.length && probes.php) phpVers = [probes.php];
  for (const v of phpVers) add('PHP ' + v, v, '/usr/sbin/php-fpm' + v);
  if (!phpVers.length) add('PHP', '', '');
  add('Composer', probes.composer, '/usr/local/bin/composer');
  for (const v of nodeVers) add('Node ' + v.replace(/^v/, ''), v, '/root/.nvm/versions/node/' + v);
  if (!nodeVers.length) add('Node', probes.node, '/usr/local/bin/node');
  add('PM2', probes.pm2, '');
  for (const v of goVers) add('Go ' + v.replace(/^go/, ''), v, '/root/.gvm/versions/' + v);
  if (!goVers.length) add('Go', probes.go, '');
  add('Python', probes.python, '/usr/bin/python3');
  add('uv', probes.uv, '/root/.local/bin/uv');
  add('nginx', probes.nginx, '/usr/sbin/nginx');
  add('Caddy', probes.caddy, '/usr/local/bin/caddy');
  add('MariaDB', probes.mariadb, '/usr/sbin/mariadbd');
  add('PostgreSQL', pgVers.join(', '), '/usr/lib/postgresql');
  add('OpenSSH', fs.existsSync('/usr/sbin/sshd') ? (probes.sshd || 'terpasang') : '', '/usr/sbin/sshd');
  add('Supervisor', probes.supervisor, '/usr/bin/supervisord');
  add('cron', fs.existsSync('/usr/sbin/cron') ? 'terpasang' : '', '/usr/sbin/cron');
  add('SQLite', probes.sqlite, '');
  add('Git', probes.git, '');
  return items;
}
/* Katalog runtimes: cache persisten + stale-while-revalidate, tidak pernah blokir UI */
const RUNTIMES_CACHE_FILE = () => path.join(PANEL_DIR, '.runtimes-cache.json');
let runtimesRefreshing = null;
function runtimesCacheLoad() {
  const hit = cachePeek('runtimes');
  if (hit) return hit;
  try {
    const d = JSON.parse(fs.readFileSync(RUNTIMES_CACHE_FILE(), 'utf8'));
    if (d && Array.isArray(d.items)) {
      _cache.set('runtimes', { at: d.at || 0, data: d.items });
      return d.items;
    }
  } catch (e) {}
  return null;
}
function runtimesRefresh() {
  if (runtimesRefreshing) return runtimesRefreshing;
  runtimesRefreshing = runtimesInfo().then(items => {
    _cache.set('runtimes', { at: Date.now(), data: items });
    try { fs.writeFileSync(RUNTIMES_CACHE_FILE(), JSON.stringify({ at: Date.now(), items })); } catch (e) {}
    return items;
  }).catch(() => cachePeek('runtimes') || []).finally(() => { runtimesRefreshing = null; });
  return runtimesRefreshing;
}
async function runtimesSWR() {
  const hit = runtimesCacheLoad();
  const entry = _cache.get('runtimes');
  const age = entry ? Date.now() - entry.at : Infinity;
  if (hit && age < 600000) return { items: hit, stale: false, cacheAgeSec: Math.round(age / 1000) };
  if (hit) { runtimesRefresh(); return { items: hit, stale: true, cacheAgeSec: Math.round(age / 1000) }; }
  const items = await Promise.race([
    runtimesRefresh(),
    new Promise(r => setTimeout(() => r(null), 4500)),
  ]);
  return { items: items || [], stale: !items, cacheAgeSec: null,
    note: items ? '' : 'Deteksi runtime masih jalan di background (HP sibuk), buka lagi tab ini sebentar lagi.' };
}

/* ----- Tunnel routes lokal ----- */
function tunnelRoutes() {
  const routes = [];
  for (const cf of ['/root/.cloudflared/config.yml', '/etc/cloudflared/config.yml']) {
    try {
      const txt = fs.readFileSync(cf, 'utf8'); let host = null;
      for (const line of txt.split('\n')) {
        const h = /hostname:\s*(\S+)/.exec(line); if (h) host = h[1];
        const s = /service:\s*(\S+)/.exec(line);
        if (s) { routes.push({ hostname: host || '(catch-all)', service: s[1], source: cf }); host = null; }
      }
    } catch (e) {}
  }
  for (const dir of ['/etc/nginx/conf.d', path.join(PANEL_DIR, 'vhosts')]) {
    try {
      for (const f of fs.readdirSync(dir)) {
        if (!f.startsWith('avps-') || !f.endsWith('.conf')) continue;
        const txt = fs.readFileSync(path.join(dir, f), 'utf8');
        const listen = /listen\s+(\d+)/.exec(txt); const root = /root\s+([^;]+);/.exec(txt);
        routes.push({ hostname: f.replace(/^avps-|\.conf$/g, '') + ' (vhost lokal)',
          service: 'http://127.0.0.1:' + (listen ? listen[1] : '?') + (root ? ' → ' + root[1].trim() : ''), source: dir });
      }
    } catch (e) {}
  }
  return routes;
}


/* ----- Tunnel connector token (panel-managed) ----- */
const tunnelTokenFile = () => path.join(PANEL_DIR, '.tunnel-token');
const tunnelPidFile = () => path.join(PANEL_DIR, 'run', 'cloudflared.pid');
const tunnelLogFile = () => path.join(PANEL_DIR, 'logs', 'cloudflared.log');
const tunnelRoutesFile = () => path.join(PANEL_DIR, 'tunnel-routes.json');
function findCloudflared() {
  if (process.env.PANEL_CLOUDFLARED) return fs.existsSync(process.env.PANEL_CLOUDFLARED) ? process.env.PANEL_CLOUDFLARED : '';
  const cands = [path.join(PANEL_DIR, 'bin', 'cloudflared'),
    '/usr/local/bin/cloudflared', '/usr/bin/cloudflared', '/root/.local/bin/cloudflared'];
  for (const c of cands) if (c && fs.existsSync(c)) return c;
  return '';
}
function tunnelPid() {
  try { const pid = parseInt(fs.readFileSync(tunnelPidFile(), 'utf8'), 10);
    return pid && pidAlive(pid) ? pid : 0; } catch (e) { return 0; }
}
async function tunnelStatus() {
  return cached('tunnel-status', 8000, tunnelStatusFresh);
}
async function tunnelStatusFresh() {
  const bin = findCloudflared();
  const pid = tunnelPid();
  const ps = await run('ps aux 2>/dev/null | grep [c]loudflared');
  const external = !!ps.out.trim() && !pid;
  let version = '';
  if (bin) { const r = await run(shQ(bin) + ' --version 2>&1 | head -1', { timeout: 6000, shell: '/bin/bash' });
    version = r.out.trim().slice(0, 80); }
  return { tokenSaved: fs.existsSync(tunnelTokenFile()), binary: bin || null, version,
    managedPid: pid || null, running: !!pid || external, external,
    arch: os.arch() };
}
function redactSecrets(text) {
  let out = String(text || '');
  if (TOKEN) out = out.split(TOKEN).join('[token disembunyikan]');
  try { const tt = fs.readFileSync(tunnelTokenFile(), 'utf8').trim();
    if (tt) out = out.split(tt).join('[token disembunyikan]'); } catch (e) {}
  return out.replace(/Token login: \S+/g, 'Token login: [token disembunyikan]');
}
function startTunnel() {
  if (tunnelPid()) return { ok: true, note: 'cloudflared panel sudah jalan' };
  const bin = findCloudflared();
  if (!bin) return { error: 'binary cloudflared belum ada — tap Install cloudflared dulu' };
  let token = '';
  try { token = fs.readFileSync(tunnelTokenFile(), 'utf8').trim(); } catch (e) {}
  if (!token) return { error: 'token connector belum disimpan' };
  fs.mkdirSync(path.join(PANEL_DIR, 'run'), { recursive: true });
  fs.mkdirSync(path.join(PANEL_DIR, 'logs'), { recursive: true });
  const logFd = fs.openSync(tunnelLogFile(), 'a');
  const child = spawn(bin, ['tunnel', '--no-autoupdate', 'run', '--token', token],
    { detached: true, stdio: ['ignore', logFd, logFd] });
  child.unref(); fs.closeSync(logFd);
  fs.writeFileSync(tunnelPidFile(), String(child.pid));
  return { ok: true, pid: child.pid };
}
function stopTunnel() {
  const pid = tunnelPid();
  if (pid) { try { process.kill(pid, 'SIGTERM'); } catch (e) {} }
  try { fs.unlinkSync(tunnelPidFile()); } catch (e) {}
  return { ok: true, wasRunning: !!pid };
}
function installCloudflared() {
  return new Promise(resolve => {
    const archMap = { arm64: 'arm64', x64: 'amd64', arm: 'arm' };
    const arch = archMap[os.arch()];
    if (!arch) return resolve({ error: 'arch tidak didukung: ' + os.arch() });
    const binDir = path.join(PANEL_DIR, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const dest = path.join(binDir, 'cloudflared');
    const tmp = dest + '.download';
    const url = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-' + arch;
    const get = (u, hops) => {
      https.get(u, { headers: { 'User-Agent': 'androidvps-panel' }, timeout: 30000 }, rs => {
        if ([301, 302, 307, 308].includes(rs.statusCode) && rs.headers.location && hops < 6) {
          rs.resume(); return get(rs.headers.location, hops + 1);
        }
        if (rs.statusCode !== 200) { rs.resume(); return resolve({ error: 'download gagal HTTP ' + rs.statusCode }); }
        const ws = fs.createWriteStream(tmp);
        rs.pipe(ws);
        ws.on('finish', async () => {
          try {
            fs.renameSync(tmp, dest); fs.chmodSync(dest, 0o755);
            const r = await run(shQ(dest) + ' --version 2>&1 | head -1', { timeout: 10000, shell: '/bin/bash' });
            if (r.err) return resolve({ error: 'binary terdownload tapi --version gagal: ' + r.out.trim().slice(0, 200) });
            resolve({ ok: true, version: r.out.trim(), path: dest });
          } catch (e) { resolve({ error: e.message }); }
        });
        ws.on('error', e => resolve({ error: e.message }));
      }).on('error', e => resolve({ error: 'download gagal: ' + e.message }))
        .on('timeout', function () { this.destroy(); resolve({ error: 'download timeout' }); });
    };
    get(url, 0);
  });
}


/* ----- Status HP: baterai, sinyal, suhu (sysfs, cache 5s) ----- */
let phoneCache = { at: 0, data: null };
let netPrev = null, pingCache = { at: 0, ms: null };
function sysRead(file) { try { return fs.readFileSync(file, 'utf8').trim(); } catch (e) { return null; } }
async function phoneStatus() {
  if (Date.now() - phoneCache.at < 10000 && phoneCache.data) return phoneCache.data;
  let battery = null;
  try {
    for (const name of fs.readdirSync('/sys/class/power_supply')) {
      const base = '/sys/class/power_supply/' + name;
      const cap = sysRead(base + '/capacity');
      if (cap == null) continue;
      const tempRaw = sysRead(base + '/temp');
      const voltRaw = sysRead(base + '/voltage_now');
      const currRaw = sysRead(base + '/current_now');
      battery = { name, percent: parseInt(cap, 10), status: sysRead(base + '/status') || '',
        tempC: tempRaw != null ? Math.round(parseInt(tempRaw, 10) / 10) / 10 : null,
        voltageV: voltRaw != null ? Math.round(parseInt(voltRaw, 10) / 10000) / 100 : null,
        currentMa: currRaw != null ? Math.round(parseInt(currRaw, 10) / 1000) : null };
      break;
    }
  } catch (e) {}
  let cpuTempC = null;
  try {
    for (const name of fs.readdirSync('/sys/class/thermal')) {
      if (!name.startsWith('thermal_zone')) continue;
      const t = sysRead('/sys/class/thermal/' + name + '/temp');
      if (t != null) { const v = parseInt(t, 10); cpuTempC = v > 1000 ? Math.round(v / 100) / 10 : v; break; }
    }
  } catch (e) {}
  const ifaces = [];
  const ni = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ni)) {
    for (const a of addrs || []) if (a.family === 'IPv4' && !a.internal) ifaces.push({ name, ip: a.address });
  }
  let wireless = null;
  try {
    const lines = fs.readFileSync('/proc/net/wireless', 'utf8').split('\n').slice(2).filter(Boolean);
    if (lines.length) {
      const p = lines[0].trim().split(/\s+/);
      wireless = { iface: p[0].replace(':', ''), linkQuality: parseFloat(p[2]), levelDbm: parseFloat(p[3]) };
    }
  } catch (e) {}
  let throughput = null;
  try {
    let rx = 0, tx = 0;
    for (const line of fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2)) {
      const m = /^\s*(\w+):\s*(\d+)(?:\s+\d+){7}\s+(\d+)/.exec(line);
      if (m && m[1] !== 'lo') { rx += parseInt(m[2], 10); tx += parseInt(m[3], 10); }
    }
    const now = Date.now();
    if (netPrev && now > netPrev.at) {
      const dt = (now - netPrev.at) / 1000;
      throughput = { downKBs: Math.max(0, Math.round((rx - netPrev.rx) / dt / 102.4) / 10),
        upKBs: Math.max(0, Math.round((tx - netPrev.tx) / dt / 102.4) / 10),
        totalRx: rx, totalTx: tx };
    }
    netPrev = { rx, tx, at: now };
  } catch (e) {}
  if (Date.now() - pingCache.at > 30000) {
    pingCache.at = Date.now();
    const t0 = Date.now();
    pingCache.ms = await new Promise(resolve => {
      const s = net.connect({ host: '1.1.1.1', port: 443, timeout: 2000 });
      s.on('connect', () => { s.destroy(); resolve(Date.now() - t0); });
      s.on('timeout', () => { s.destroy(); resolve(null); });
      s.on('error', () => resolve(null));
    });
  }
  const helper = readBatteryHelper();
  const root = rootModeOn() ? await suPhone().catch(() => null) : null;
  const data = { battery: (helper && helper.battery) || (root && root.battery) || battery, cpuTempC, ifaces, wireless,
    throughput, pingMs: pingCache.ms, rootDetected: !!findAndroidSu().length,
    signal: (helper && helper.signal) || (root ? root.signal : null),
    wifi: (helper && helper.wifi) || (root ? root.wifi : null),
    helper: helper ? { path: helper.path, ageSec: helper.ageSec, stale: helper.stale,
      pid: helper.helperPid, writtenPaths: helper.writtenPaths } : null,
    helperDiag: batteryHelperDiag(),
    antiLock: helper ? helper.antiLock : null,
    memory: (helper && helper.memory) || localMemory(),
    rootMode: rootModeOn(), suDetail: suGrant.detail };
  phoneCache = { at: Date.now(), data };
  return data;
}
function keepalivePid() {
  try { const pid = parseInt(fs.readFileSync(path.join(PANEL_DIR, 'run', 'keepalive.pid'), 'utf8'), 10);
    return pid && pidAlive(pid) ? pid : 0; } catch (e) { return 0; }
}


/* ----- Root opsional (HP root+custom ROM): deteksi, jangan asumsi ----- */
const APK_PACKAGE = 'com.karuhundeveloper.androidvps';
function androidSu() { const all = findSuAll(); return all.length ? all[0] : null; }
let suCache = { at: 0, data: null };
async function suPhone() {
  if (!rootModeOn()) return null;
  if (Date.now() - suCache.at < 30000 && suCache.data) return suCache.data;
  if (Date.now() - suCache.at < 30000 && suGrant.ok === false) return null;
  suCache.at = Date.now();
  suCache.data = await suPhoneFresh().catch(() => null);
  return suCache.data;
}
function rootModeOn() { return fs.existsSync(path.join(PANEL_DIR, '.root-mode')); }
/* ----- Sync state APK di filesystem Debian bersama ----- */
function syncState() {
  const roots = [path.join(os.homedir(), '.avps'), '/root/.avps', '/etc/supervisor/conf.d',
    '/etc/cron.d', PROJECTS_ROOT, '/mnt/projects', '/var/www', '/etc/nginx/conf.d', '/etc/caddy/conf.d'];
  let latest = 0; const found = []; const fp = [];
  for (const p of roots) {
    try {
      const st = fs.statSync(p); found.push(p); if (st.mtimeMs > latest) latest = st.mtimeMs;
      for (const f of fs.readdirSync(p).slice(0, 120)) {
        try { const fst = fs.statSync(path.join(p, f));
          if (fst.mtimeMs > latest) latest = fst.mtimeMs;
          fp.push(p + '/' + f + ':' + Math.round(fst.mtimeMs)); } catch (e) {}
      }
    } catch (e) {}
  }
  let manifest = [];
  try { manifest = scanApkProjects(loadManifest()); } catch (e) { manifest = loadManifest(); }
  return { sharedPaths: found, mtime: latest || null,
    fingerprint: require('crypto').createHash('md5').update(fp.sort().join('|')).digest('hex'),
    lastSyncAt: _lastSyncAt, imported: _lastImported,
    projectsTotal: manifest.length,
    projectsFromApk: manifest.filter(x => x.source === 'apk' || x.source === 'folder').length,
    supervisor: supervisorPrograms().map(x => x.name),
    cronJobs: apkCronJobs().length,
    locked: ['projects.json + schedules.json + settings/tunnel token di storage Android aplikasi (filesDir/SharedPreferences terenkripsi), tidak terjangkau dari Debian'],
    note: 'Sync dua arah lewat filesystem bersama: folder /root/projects + /mnt/projects, vhost nginx/caddy, supervisor, cron, ~/.avps. Manifest APK terkunci storage Android — pakai Export di panel lalu Import manifest di aplikasi (Settings → Project manifest), atau sebaliknya.' };
}
/* ----- SSE realtime ----- */
const sseClients = new Set();
function sseSend(res, event, data) {
  try { res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'); } catch (e) {}
}
async function liveStats() {
  const total = os.totalmem(), free = os.freemem();
  let disk = null;
  try { const st = fs.statfsSync('/'); disk = { total: st.blocks * st.bsize, used: (st.blocks - st.bfree) * st.bsize }; } catch (e) {}
  return { load: os.loadavg().map(x => Math.round(x * 100) / 100), cpus: cpuCount(),
    ramUsed: total - free, ramTotal: total, disk, phone: await phoneStatus(), ts: Date.now() };
}
async function liveStatus() {
  const manifest = scanApkProjects(loadManifest());
  const running = manifest.filter(x => projRunning(x)).length;
  return { projectsRunning: running, projectsTotal: manifest.length,
    tunnelUp: !!tunnelPid(), sync: syncState(), ts: Date.now() };
}

/* ===== v1.4.0: rombak samain APK, perbaikan root/perf/sync ===== */
function execP(file, args, timeoutMs) {
  return new Promise(resolve => {
    execFile(file, args || [], { timeout: timeoutMs || 8000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ err, out: (stdout || '') + (stderr || '') }));
  });
}
let _cpuCount = 0;
function cpuCount() {
  if (_cpuCount) return _cpuCount;
  let n = 0;
  try { n = os.cpus().length; } catch (e) {}
  if (!n) { try { n = (fs.readFileSync('/proc/cpuinfo', 'utf8').match(/^processor\s*:/gm) || []).length; } catch (e) {} }
  if (!n) { try { const s = fs.readFileSync('/sys/devices/system/cpu/online', 'utf8').trim();
    for (const part of s.split(',')) { const m = /^(\d+)-(\d+)$/.exec(part.trim());
      n += m ? (parseInt(m[2], 10) - parseInt(m[1], 10) + 1) : 1; } } catch (e) {} }
  if (!n) { try { n = (fs.readFileSync('/proc/stat', 'utf8').match(/^cpu\d+\s/gm) || []).length; } catch (e) {} }
  _cpuCount = n || 1;
  return _cpuCount;
}
const _cache = new Map();
async function cached(key, ttlMs, fn) {
  const hit = _cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.data;
  if (hit && hit.pending) return hit.pending;
  const pending = Promise.resolve().then(fn).then(data => {
    _cache.set(key, { at: Date.now(), data }); return data;
  }).catch(e => { _cache.delete(key); throw e; });
  _cache.set(key, { at: hit ? hit.at : 0, data: hit ? hit.data : undefined, pending });
  return pending;
}
function cachePeek(key) { const h = _cache.get(key); return h && h.data !== undefined ? h.data : null; }
function panelLogSinceStart(lines) {
  try {
    const txt = fs.readFileSync(path.join(PANEL_DIR, 'panel.log'), 'utf8');
    const marker = '=== panel v' + PANEL_VERSION + ' start';
    const idx = txt.lastIndexOf(marker);
    const slice = idx >= 0 ? txt.slice(idx) : '';
    const all = slice.split('\n').filter(l => l && !/^Token login:/.test(l));
    return { log: redactSecrets(all.slice(-(lines || 20)).join('\n')), sinceStart: idx >= 0,
      startedAt: new Date(START).toISOString() };
  } catch (e) { return { log: '', sinceStart: false, startedAt: new Date(START).toISOString() }; }
}
const SU_CANDIDATES = ['/system/bin/su', '/system/xbin/su', '/system_ext/bin/su', '/product/bin/su',
  '/sbin/su', '/debug_ramdisk/su', '/data/adb/magisk/su', '/data/adb/ksu/bin/su', '/data/adb/ap/bin/su'];
function findAndroidSu() {
  const found = [];
  for (const c of SU_CANDIDATES) { try { fs.accessSync(c, fs.constants.X_OK); found.push(c); } catch (e) {} }
  return found;
}
function findDebianSu() {
  const found = [];
  for (const dir of (process.env.PATH || '').split(':')) {
    if (!dir) continue; const c = path.join(dir, 'su');
    try { fs.accessSync(c, fs.constants.X_OK); if (!found.includes(c) && !SU_CANDIDATES.includes(c)) found.push(c); } catch (e) {}
  }
  return found;
}
function findSuAll() { return findAndroidSu(); }
function dumpsysPaths() {
  return ['/system/bin/dumpsys', '/apex/com.android.shell/bin/dumpsys', '/system_ext/bin/dumpsys']
    .filter(c => { try { fs.accessSync(c, fs.constants.X_OK); return true; } catch (e) { return false; } });
}
function mountVisible() {
  const out = {};
  for (const p of ['/system', '/apex', '/sdcard', '/storage/emulated/0', '/storage', '/data']) {
    try { out[p] = fs.statSync(p).isDirectory(); } catch (e) { out[p] = false; }
  }
  return out;
}
/* battery-helper.sh (dijalankan user sebagai root di Termux/Android) menulis JSON ke folder bersama */
function batteryHelperCandidates() {
  const list = [];
  if (process.env.PANEL_BATTERY_FILE) list.push(process.env.PANEL_BATTERY_FILE);
  list.push(path.join(PANEL_DIR, 'battery.json'),
    '/sdcard/AndroidVPS/battery.json', '/storage/emulated/0/AndroidVPS/battery.json',
    '/mnt/sdcard/AndroidVPS/battery.json', '/storage/self/primary/AndroidVPS/battery.json',
    '/mnt/runtime/default/emulated/0/AndroidVPS/battery.json', '/data/media/0/AndroidVPS/battery.json',
    path.join(os.homedir(), 'storage/shared/AndroidVPS/battery.json'), '/sdcard/battery.json',
    '/storage/emulated/0/battery.json', '/data/local/tmp/AndroidVPS/battery.json',
    '/mnt/projects/.androidvps/battery.json', '/data/local/tmp/battery.json',
    path.join(os.homedir(), 'battery.json'), '/root/battery.json');
  return [...new Set(list)];
}
function batteryHelperDiag() {
  return batteryHelperCandidates().map(f => {
    try {
      const st = fs.statSync(f);
      let ok = false, err = null;
      try { const d = JSON.parse(fs.readFileSync(f, 'utf8')); ok = !!(d && typeof d === 'object'); }
      catch (e) { err = 'JSON rusak'; }
      return { path: f, exists: true, size: st.size,
        ageSec: Math.max(0, Math.round((Date.now() - st.mtimeMs) / 1000)), ok, err };
    } catch (e) { return { path: f, exists: false }; }
  });
}
function readBatteryHelper() {
  let best = null;
  for (const f of batteryHelperCandidates()) {
    try {
      const st = fs.statSync(f);
      const d = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (!d || typeof d !== 'object') continue;
      const ts = typeof d.ts === 'number' ? d.ts * (d.ts < 1e12 ? 1000 : 1) : st.mtimeMs;
      if (!best || ts > best.ts) best = { path: f, ts, data: d };
    } catch (e) {}
  }
  if (!best) return null;
  const ageSec = Math.max(0, Math.round((Date.now() - best.ts) / 1000));
  const d = best.data;
  const num = v => (typeof v === 'number' && isFinite(v)) ? v : null;
  const battery = d.battery && num(d.battery.percent) != null ? {
    name: 'battery-helper', percent: Math.round(d.battery.percent),
    status: String(d.battery.status || ''), plugged: num(d.battery.plugged) || 0,
    tempC: num(d.battery.tempC), voltageV: num(d.battery.voltageV),
    health: String(d.battery.health || ''), technology: String(d.battery.technology || ''),
    currentMa: num(d.battery.currentMa), viaHelper: true } : null;
  const signal = d.signal && (num(d.signal.dbm) != null || d.signal.operator) ? {
    dbm: num(d.signal.dbm), asu: num(d.signal.asu),
    operator: d.signal.operator ? String(d.signal.operator) : null,
    type: d.signal.type ? String(d.signal.type) : null } : null;
  const wifi = d.wifi && (d.wifi.ssid || num(d.wifi.rssi) != null) ? {
    ssid: d.wifi.ssid ? String(d.wifi.ssid) : null, rssi: num(d.wifi.rssi),
    linkSpeedMbps: num(d.wifi.linkSpeedMbps) } : null;
  const al = d.antilock && typeof d.antilock === 'object' ? {
    applied: !!d.antilock.applied, wakeLock: !!d.antilock.wakeLock,
    wifiSleepPolicy: num(d.antilock.wifiSleepPolicy),
    whitelistApk: !!d.antilock.whitelistApk, whitelistTermux: !!d.antilock.whitelistTermux,
    appopsApk: !!d.antilock.appopsApk,
    standbyApk: d.antilock.standbyApk ? String(d.antilock.standbyApk) : null,
    phantomMax: d.antilock.phantomMax ? String(d.antilock.phantomMax) : null,
    dozeDisableTried: !!d.antilock.dozeDisableTried,
    screen: d.antilock.screen ? String(d.antilock.screen) : null,
    errors: num(d.antilock.errors) || 0,
    lastErrors: Array.isArray(d.antilock.lastErrors) ? d.antilock.lastErrors.slice(0, 12).map(x => String(x).slice(0, 300)) : [],
    nsentered: !!d.antilock.nsentered,
    diag: d.antilock.diag ? String(d.antilock.diag).slice(0, 500) : null } : null;
  const memory = d.memory && typeof d.memory === 'object' ? sanitizeMemory(d.memory) : null;
  const lastCommand = d.lastCommand && typeof d.lastCommand === 'object' ? {
    id: String(d.lastCommand.id || ''), action: String(d.lastCommand.action || ''),
    ok: !!d.lastCommand.ok, detail: String(d.lastCommand.detail || '').slice(0, 300),
    beforeAvailableKB: num(d.lastCommand.beforeAvailableKB),
    afterAvailableKB: num(d.lastCommand.afterAvailableKB),
    ts: num(d.lastCommand.ts) } : null;
  return { path: best.path, ageSec, stale: ageSec > 60, battery, signal, wifi,
    antiLock: al, memory, lastCommand, helperPid: num(d.helperPid),
    writtenPaths: Array.isArray(d.writtenPaths) ? d.writtenPaths.slice(0, 16).map(x => String(x).slice(0, 200)) : [] };
}
function sanitizeMemory(m) {
  const num = v => (typeof v === 'number' && isFinite(v)) ? v : null;
  return {
    ramTotalKB: num(m.ramTotalKB), ramFreeKB: num(m.ramFreeKB),
    ramAvailableKB: num(m.ramAvailableKB), cachedKB: num(m.cachedKB),
    buffersKB: num(m.buffersKB), swapTotalKB: num(m.swapTotalKB),
    swapFreeKB: num(m.swapFreeKB),
    swaps: Array.isArray(m.swaps) ? m.swaps.slice(0, 8).map(s => ({
      name: String(s.name || ''), type: String(s.type || ''),
      sizeKB: num(s.sizeKB), usedKB: num(s.usedKB), priority: num(s.priority) })) : [],
    zram: Array.isArray(m.zram) ? m.zram.slice(0, 4).map(z => ({
      name: String(z.name || ''), diskSizeBytes: num(z.diskSizeBytes),
      origBytes: num(z.origBytes), comprBytes: num(z.comprBytes),
      memUsedBytes: num(z.memUsedBytes),
      algorithm: z.algorithm ? String(z.algorithm) : null })) : [],
  };
}
/* ----- Memory: RAM/swap/zram + pembersih aman ----- */
function localMemory() {
  try {
    const txt = fs.readFileSync(process.env.PANEL_MEMINFO || '/proc/meminfo', 'utf8');
    const kb = k => { const m = new RegExp('^' + k + ':\\s*(\\d+)', 'm').exec(txt);
      return m ? parseInt(m[1], 10) : null; };
    const swaps = [];
    try {
      for (const line of fs.readFileSync(process.env.PANEL_SWAPS || '/proc/swaps', 'utf8').split('\n').slice(1)) {
        const p = line.trim().split(/\s+/);
        if (p.length >= 5) swaps.push({ name: p[0], type: p[1],
          sizeKB: parseInt(p[2], 10), usedKB: parseInt(p[3], 10), priority: parseInt(p[4], 10) });
      }
    } catch (e) {}
    const zram = [];
    try {
      for (const name of fs.readdirSync(process.env.PANEL_ZRAM_DIR || '/sys/block')) {
        if (!/^zram\d+$/.test(name)) continue;
        const base = path.join(process.env.PANEL_ZRAM_DIR || '/sys/block', name);
        const rd = f => { try { return fs.readFileSync(path.join(base, f), 'utf8').trim(); } catch (e) { return ''; } };
        const mm = rd('mm_stat').split(/\s+/).map(Number);
        const algo = /\[([^\]]+)\]/.exec(rd('comp_algorithm'));
        zram.push({ name, diskSizeBytes: parseInt(rd('disksize'), 10) || null,
          origBytes: mm[0] || null, comprBytes: mm[1] || null,
          memUsedBytes: mm[2] || null, algorithm: algo ? algo[1] : null });
      }
    } catch (e) {}
    return sanitizeMemory({ ramTotalKB: kb('MemTotal'), ramFreeKB: kb('MemFree'),
      ramAvailableKB: kb('MemAvailable'), cachedKB: kb('Cached'), buffersKB: kb('Buffers'),
      swapTotalKB: kb('SwapTotal'), swapFreeKB: kb('SwapFree'), swaps, zram });
  } catch (e) { return null; }
}
function isEssentialProject(p) {
  return [PORT, 8091, 10001, 8080].includes(p.port) ||
    /relay|panel|cloudflared|nginx/i.test((p.slug || '') + ' ' + (p.name || ''));
}
function memorySettingsFile() { return path.join(PANEL_DIR, 'memory-settings.json'); }
function memorySettings() {
  const d = readJsonFile(memorySettingsFile(), {});
  return { autoClean: !!d.autoClean,
    thresholdPct: Math.min(90, Math.max(1, parseInt(d.thresholdPct, 10) || 10)),
    killSlugs: Array.isArray(d.killSlugs) ? d.killSlugs.map(String).slice(0, 20) : [] };
}
function memoryStatus() {
  const helper = readBatteryHelper();
  const local = localMemory();
  const memory = (helper && !helper.stale && helper.memory) ? helper.memory : (local || (helper && helper.memory));
  const projects = loadManifest().map(p => {
    const pid = projRunning(p);
    let rssKB = null;
    if (pid) { try { const m = /VmRSS:\s*(\d+)/.exec(fs.readFileSync('/proc/' + pid + '/status', 'utf8'));
      if (m) rssKB = parseInt(m[1], 10); } catch (e) {} }
    return { slug: p.slug, name: p.name, port: p.port || 0, enabled: !!p.enabled,
      running: !!pid, pid: pid || null, rssKB, essential: isEssentialProject(p) };
  });
  return { memory, source: helper && !helper.stale && helper.memory ? 'battery-helper (root Android)'
      : local ? 'Debian /proc (kernel HP yang sama)' : 'tidak terbaca',
    helper: helper ? { path: helper.path, ageSec: helper.ageSec, stale: helper.stale,
      pid: helper.helperPid, antiLock: helper.antiLock, lastCommand: helper.lastCommand } : null,
    projects, settings: memorySettings(),
    keepaliveRunning: !!keepalivePid(), rootMode: rootModeOn() };
}
function queueHelperCommand(action) {
  const helper = readBatteryHelper();
  if (!helper) return { error: 'battery-helper belum terdeteksi — jalankan helper anti-lock di Termux dulu (Settings → Anti-lock)' };
  if (helper.stale) return { error: 'battery-helper basi ' + helper.ageSec + ' detik — helper di Termux berhenti, jalankan lagi' };
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const targets = [path.join(path.dirname(helper.path), 'panel-command.json'),
    path.join(PANEL_DIR, 'run', 'panel-command.json')];
  for (const t of targets) {
    try { fs.mkdirSync(path.dirname(t), { recursive: true });
      fs.writeFileSync(t, JSON.stringify({ id, action, ts: Date.now() }));
      return { ok: true, id, queuedTo: t };
    } catch (e) {}
  }
  return { error: 'file perintah tidak bisa ditulis ke folder bersama helper' };
}
function cleanMemory(killSlugs) {
  const before = (localMemory() || {}).ramAvailableKB;
  const killed = [], skipped = [];
  for (const slug of (killSlugs || []).map(String).slice(0, 20)) {
    const p = loadManifest().find(x => x.slug === slug);
    if (!p) { skipped.push(slug + ' (tidak ada)'); continue; }
    if (isEssentialProject(p)) { skipped.push(slug + ' (esensial, tidak dibunuh)'); continue; }
    const was = !!projRunning(p);
    stopProject(p);
    p.enabled = false; saveManifest(loadManifest().map(x => x.slug === slug ? p : x));
    killed.push(slug + (was ? '' : ' (sudah mati)'));
  }
  const queued = queueHelperCommand('drop-caches');
  return { beforeAvailableKB: before, killed, skipped,
    dropCaches: queued.error ? { error: queued.error } : queued,
    note: 'drop_caches membuang page cache, tidak menambah RAM bebas beneran — bandingkan available sebelum/sesudah di kartu Memory.' };
}
let _lastAutoClean = 0;
setInterval(() => {
  try {
    const s = memorySettings();
    if (!s.autoClean || Date.now() - _lastAutoClean < 10 * 60 * 1000) return;
    const m = localMemory();
    if (!m || !m.ramTotalKB || m.ramAvailableKB == null) return;
    if (m.ramAvailableKB / m.ramTotalKB * 100 < s.thresholdPct) {
      _lastAutoClean = Date.now();
      cleanMemory(s.killSlugs);
    }
  } catch (e) {}
}, 60000).unref();
function parseSuPhone(batt, tel, wifi) {
  const grab = (txt, re) => { const m = re.exec(txt || ''); return m ? m[1] : null; };
  const level = grab(batt, /level:\s*(\d+)/);
  const statusCode = grab(batt, /status:\s*(\d+)/);
  const plugged = grab(batt, /plugged:\s*(\d+)/);
  const temp = grab(batt, /temperature:\s*(-?\d+)/);
  const volt = grab(batt, /voltage:\s*(\d+)/);
  const health = grab(batt, /health:\s*(\d+)/);
  const tech = grab(batt, /technology:\s*(\S+)/);
  let dbm = grab(tel, /mSignalStrength=.*?(-?\d+)\s*dBm/) || grab(tel, /SignalStrength.*?(-?\d+)\s*dBm/)
    || grab(tel, /rsrp[=:\s]+(-?\d+)/i) || grab(tel, /dbm[=:\s]+(-?\d+)/i);
  if (dbm != null) { const v = parseInt(dbm, 10); if (v > -20 || v < -140) dbm = null; }
  const asu = grab(tel, /asu[=:\s]+(\d+)/i);
  const operator = grab(tel, /mOperatorAlphaLong=([^\s,]+)/) || grab(tel, /operator[=:\s]+([A-Za-z0-9 ._-]+)/i);
  const netType = grab(tel, /\b(LTE|NR|5G|WCDMA|HSPA|EDGE|GPRS|CDMA|EVDO)\b/);
  const ssid = grab(wifi, /SSID:\s*"?([^",\n]+)/) || grab(wifi, /Wifi is connected to "([^"]+)"/);
  const rssi = grab(wifi, /RSSI:\s*(-?\d+)/) || grab(wifi, /rssi[=:\s]+(-?\d+)/i);
  const linkSpeed = grab(wifi, /Link speed:\s*(\d+)/) || grab(wifi, /linkSpeed[=:\s]+(\d+)/i);
  const statusMap = { 1: 'Unknown', 2: 'Charging', 3: 'Discharging', 4: 'Not charging', 5: 'Full' };
  const healthMap = { 1: 'Unknown', 2: 'Good', 3: 'Overheat', 4: 'Dead', 5: 'Over voltage', 6: 'Failure', 7: 'Cold' };
  return {
    battery: level != null ? { name: 'android-root', percent: parseInt(level, 10),
      status: statusMap[statusCode] || '', plugged: plugged ? parseInt(plugged, 10) : 0,
      tempC: temp ? parseInt(temp, 10) / 10 : null,
      voltageV: volt ? Math.round(parseInt(volt, 10) / 10) / 100 : null,
      health: healthMap[health] || '', technology: tech || '', currentMa: null, viaRoot: true } : null,
    signal: (dbm || asu || operator) ? { dbm: dbm ? parseInt(dbm, 10) : null,
      asu: asu ? parseInt(asu, 10) : null, operator: operator ? operator.trim() : null, type: netType || null } : null,
    wifi: (ssid || rssi) ? { ssid: ssid && !/unknown/i.test(ssid) ? ssid.trim() : null,
      rssi: rssi ? parseInt(rssi, 10) : null, linkSpeedMbps: linkSpeed ? parseInt(linkSpeed, 10) : null } : null,
  };
}
let suGrant = { at: 0, ok: null, su: null, detail: '' };
async function suPhoneFresh() {
  const candidates = findAndroidSu();
  if (!candidates.length) { suGrant = { at: Date.now(), ok: false, su: null, detail: 'su Android tidak terjangkau dari Debian (/system tidak ter-bind ke proot). uid=0 di Debian itu root proot palsu, bukan root Android. Pakai battery-helper.sh dari Termux.' }; return null; }
  for (const su of candidates) {
    const cmd = 'dumpsys battery; echo __AVPS_TEL__; dumpsys telephony.registry 2>/dev/null | grep -iE "signal|operator|rsrp|asu" | head -60; echo __AVPS_WIFI__; cmd wifi status 2>/dev/null | head -20; dumpsys wifi 2>/dev/null | grep -iE "SSID|RSSI|Link speed" | head -10';
    const r = await execP(su, ['-c', cmd], 10000);
    if (/dumpsys:.*not found|command not found/.test(r.out) || !/level:\s*\d+/.test(r.out)) continue;
    const parts = r.out.split(/__AVPS_TEL__|__AVPS_WIFI__/);
    suGrant = { at: Date.now(), ok: true, su, detail: 'root Android via ' + su + ' (dumpsys terbukti jalan)' };
    return parseSuPhone(parts[0] || '', parts[1] || '', parts[2] || '');
  }
  suGrant = { at: Date.now(), ok: false, su: candidates[0], detail: 'su Android ada tapi dumpsys tidak jalan / grant ditolak — Allow di Magisk/KernelSU lalu tes lagi, atau pakai battery-helper.sh' };
  return null;
}
async function rootTest() {
  const androidSuList = findAndroidSu();
  const debianSuList = findDebianSu();
  const mounts = mountVisible();
  const dumpsys = dumpsysPaths();
  const helper = readBatteryHelper();
  const tries = [];
  for (const su of androidSuList.slice(0, 4)) {
    const r = await execP(su, ['-c', 'id; dumpsys battery | grep -E "level|status|temperature|voltage"'], 8000);
    const dumpsysOk = /level:\s*\d+/.test(r.out) && !/not found/.test(r.out);
    tries.push({ su, kind: 'android', ok: dumpsysOk,
      output: redactSecrets(r.out.trim().slice(0, 600)) || (r.err ? String(r.err.message || r.err) : '(kosong)') });
    if (dumpsysOk) break;
  }
  const phone = tries.some(t => t.ok) ? await suPhoneFresh().catch(() => null)
    : (helper ? { battery: helper.battery, signal: helper.signal, wifi: helper.wifi } : null);
  const lines = [];
  if (tries.some(t => t.ok)) lines.push('✅ Root Android terjangkau dari panel: dumpsys jalan, baterai/sinyal dibaca langsung.');
  else if (helper && !helper.stale) lines.push('✅ Baterai/sinyal jalan lewat battery-helper (' + helper.path + ', umur ' + helper.ageSec + ' detik).');
  else if (helper && helper.stale) lines.push('⚠️ File battery-helper ada tapi basi (' + helper.ageSec + ' detik, ' + helper.path + ') — helper di Termux berhenti, jalankan lagi.');
  else lines.push('❌ Root Android TIDAK terjangkau dari Debian. ' +
    (debianSuList.length ? 'su yang ketemu (' + debianSuList.join(', ') + ') itu su Debian di dalam proot — uid=0 di sana root palsu, bukan root Android, dan dumpsys Android tidak ada. ' : '') +
    'Penyebabnya /system Android tidak ter-bind ke proot AndroidVPS, jadi panel tidak bisa menyentuh Android langsung walau HP root.');
  lines.push('Mount terlihat dari Debian: ' + Object.entries(mounts).map(([k, v]) => k + (v ? ' ✓' : ' ✗')).join(' · '));
  lines.push('su Android: ' + (androidSuList.length ? androidSuList.join(', ') : 'tidak ada') +
    ' · dumpsys: ' + (dumpsys.length ? dumpsys.join(', ') : 'tidak ada') +
    ' · su Debian (proot): ' + (debianSuList.length ? debianSuList.join(', ') : 'tidak ada'));
  if (!tries.some(t => t.ok) && !(helper && !helper.stale)) {
    lines.push('Jalur yang jalan: jalankan battery-helper.sh sekali di Termux sebagai root (panduan di bawah kartu ini). Helper menulis baterai/sinyal tiap 15 detik ke /sdcard/AndroidVPS/battery.json, panel membacanya realtime.');
  }
  return { verdict: lines.join('\n'), candidates: androidSuList, debianSu: debianSuList,
    dumpsys, mounts, tries, phone, rootMode: rootModeOn(),
    helper: helper ? { path: helper.path, ageSec: helper.ageSec, stale: helper.stale } : null,
    helperCandidates: batteryHelperCandidates(),
    note: lines[0] };
}

function readEnvFile(dir) {
  const out = {};
  try { for (const line of fs.readFileSync(path.join(dir, '.env'), 'utf8').split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  } } catch (e) {}
  return out;
}
function supervisorPrograms() {
  const out = [];
  for (const dir of ['/etc/supervisor/conf.d', '/root/.avps/workers']) {
    try { for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.conf')) continue;
      try { const txt = fs.readFileSync(path.join(dir, f), 'utf8');
        const name = (/\[program:([^\]]+)\]/.exec(txt) || [])[1] || f.replace(/\.conf$/, '');
        const cmd = (/^command\s*=\s*(.+)$/m.exec(txt) || [])[1] || '';
        out.push({ name, command: cmd.trim(), file: path.join(dir, f) });
      } catch (e) {}
    } } catch (e) {}
  }
  return out;
}
async function tunnelFull() {
  const managed = await tunnelStatus();
  let log = '';
  try { log = redactSecrets(await tailFile(tunnelLogFile(), 60)); } catch (e) {}
  const connections = (log.match(/Registered tunnel connection[^\n]*/g) || []).length;
  const lastError = (log.split('\n').filter(l => /error|failed|terminated/i.test(l)).pop() || '').slice(0, 300);
  let localRoutes = [];
  try { localRoutes = readJsonFile(tunnelRoutesFile(), []); } catch (e) {}
  return { managed, running: managed.running, external: managed.external, connections,
    lastError, routes: localRoutes, detectedRoutes: tunnelRoutes(), log };
}
async function listProjects() { return projectList(false); }
/* Runtime install/uninstall (allowlist, perintah meniru APK) */
const RUNTIME_JOBS = new Map();
function runtimeScript(id, version, action) {
  const v = String(version || '');
  if (!/^[0-9.]*$/.test(v)) return null;
  const head = '#!/bin/bash\nset -x\nexport DEBIAN_FRONTEND=noninteractive\nprintf "#!/bin/sh\\nexit 101\\n" > /usr/sbin/policy-rc.d; chmod +x /usr/sbin/policy-rc.d\n';
  const aptPrep = 'apt-get update && apt-get install -y --no-install-recommends sudo curl wget ca-certificates gnupg xz-utils tar unzip zip git procps nano less\n';
  const phpPkgs = 'php' + v + '-fpm php' + v + '-cli php' + v + '-sqlite3 php' + v + '-mysql php' + v + '-pgsql php' + v + '-curl php' + v + '-mbstring php' + v + '-xml php' + v + '-zip php' + v + '-gd php' + v + '-intl php' + v + '-bcmath';
  const S = {
    php: { install: aptPrep + 'if [ ! -f /etc/apt/sources.list.d/sury-php.list ]; then curl -fsSL https://packages.sury.org/php/apt.gpg -o /usr/share/keyrings/sury-php.gpg && echo "deb [signed-by=/usr/share/keyrings/sury-php.gpg] https://packages.sury.org/php/ bookworm main" > /etc/apt/sources.list.d/sury-php.list && apt-get update; fi\napt-get install -y --no-install-recommends ' + phpPkgs + '\nmkdir -p /run/php\nsed -i "s|^listen = .*|listen = /run/php/php' + v + '-fpm.sock|" /etc/php/' + v + '/fpm/pool.d/www.conf 2>/dev/null || true\nln -sf /run/php/php' + v + '-fpm.sock /run/php/php-fpm.sock\ncommand -v composer >/dev/null || (curl -fsSL https://getcomposer.org/installer -o /tmp/composer-setup.php && php /tmp/composer-setup.php --install-dir=/usr/local/bin --filename=composer || true)\n',
      uninstall: 'apt-get purge -y ' + phpPkgs + ' && apt-get autoremove -y\nrm -f /run/php/php' + v + '-fpm.sock\n',
      def: 'ln -sf /run/php/php' + v + '-fpm.sock /run/php/php-fpm.sock; ln -sf /usr/bin/php' + v + ' /usr/local/bin/php; php -v | head -1\n' },
    node: { install: 'export NVM_DIR=/root/.nvm\n[ -s "$NVM_DIR/nvm.sh" ] || curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash\n. "$NVM_DIR/nvm.sh" && nvm install "' + v + '" && (command -v pm2 >/dev/null || (nvm alias default "' + v + '" && npm install -g pm2))\n',
      uninstall: 'export NVM_DIR=/root/.nvm; . "$NVM_DIR/nvm.sh" && nvm uninstall "' + v + '"\n',
      def: 'export NVM_DIR=/root/.nvm; . "$NVM_DIR/nvm.sh" && nvm alias default "' + v + '"\n' },
    go: { install: 'mkdir -p /root/.gvm/versions/go' + v + '\ncurl -fL https://go.dev/dl/go' + v + '.linux-arm64.tar.gz -o /tmp/go.tgz && tar -xzf /tmp/go.tgz -C /root/.gvm/versions/go' + v + ' --strip-components=1 && ln -sfn /root/.gvm/versions/go' + v + ' /root/.gvm/current && /root/.gvm/versions/go' + v + '/bin/go version\n',
      uninstall: 'rm -rf /root/.gvm/versions/go' + v + '\n',
      def: 'ln -sfn /root/.gvm/versions/go' + v + ' /root/.gvm/current; ln -sf /root/.gvm/versions/go' + v + '/bin/go /usr/local/bin/go; ln -sf /root/.gvm/versions/go' + v + '/bin/gofmt /usr/local/bin/gofmt; go version\n' },
    python: { install: '[ -x /root/.local/bin/uv ] || curl -LsSf https://astral.sh/uv/install.sh | sh\n/root/.local/bin/uv python install "' + v + '"\n',
      uninstall: '/root/.local/bin/uv python uninstall "' + v + '"\n', def: '' },
    caddy: { install: 'curl -fL https://github.com/caddyserver/caddy/releases/download/v2.10.0/caddy_2.10.0_linux_arm64.tar.gz -o /tmp/caddy.tgz && tar -xzf /tmp/caddy.tgz -C /tmp caddy && install -m755 /tmp/caddy /usr/local/bin/caddy && mkdir -p /etc/caddy/conf.d && [ -f /etc/caddy/Caddyfile ] || printf ":8080 {\\n root * /var/www/html\\n encode gzip\\n php_fastcgi unix//run/php/php-fpm.sock\\n file_server\\n import /etc/caddy/conf.d/*.caddy\\n}\\n" > /etc/caddy/Caddyfile; caddy version\n',
      uninstall: 'rm -f /usr/local/bin/caddy\n', def: '' },
    mariadb: { install: aptPrep + 'apt-get install -y --no-install-recommends mariadb-server\nmkdir -p /run/mysqld /root/.avps\nprintf "[mysqld]\\nbind-address=127.0.0.1\\ninnodb_use_native_aio=0\\nskip-name-resolve\\n" > /etc/mysql/mariadb.conf.d/99-androidvps.cnf\n[ -d /var/lib/mysql/mysql ] || mariadb-install-db --user=root --datadir=/var/lib/mysql --skip-test-db\necho "MariaDB terpasang. Admin .avps/mariadb.cnf dibuat aplikasi saat bootstrap; panel pakai root lokal bila cnf belum ada."\n',
      uninstall: 'apt-get purge -y mariadb-server mariadb-server-core mariadb-client mariadb-client-core mariadb-common galera-4; echo "data /var/lib/mysql dipertahankan"\n', def: '' },
    postgresql: { install: aptPrep + 'apt-get install -y --no-install-recommends postgresql\necho "PostgreSQL terpasang. Cluster/kredensial avps dibuat aplikasi; cek /root/.avps/postgres.cnf"\n',
      uninstall: 'apt-get purge -y postgresql postgresql-common; echo "data dipertahankan"\n', def: '' },
    openssh: { install: aptPrep + 'apt-get install -y --no-install-recommends openssh-server\nmkdir -p /run/sshd /root/.ssh; chmod 700 /root/.ssh; ssh-keygen -A\n',
      uninstall: 'apt-get purge -y openssh-server && apt-get autoremove -y\n', def: '' },
    supervisor: { install: aptPrep + 'apt-get install -y --no-install-recommends supervisor\nmkdir -p /etc/supervisor/conf.d /var/log/supervisor\n[ -f /etc/supervisor/supervisord.conf ] || printf "[unix_http_server]\\nfile=/run/supervisor.sock\\nchmod=0700\\n[supervisord]\\nlogfile=/var/log/supervisor/supervisord.log\\npidfile=/run/supervisord.pid\\n[rpcinterface:supervisor]\\nsupervisor.rpcinterface_factory=supervisor.rpcinterface:make_main_rpcinterface\\n[supervisorctl]\\nserverurl=unix:///run/supervisor.sock\\n[include]\\nfiles=/etc/supervisor/conf.d/*.conf\\n" > /etc/supervisor/supervisord.conf\n',
      uninstall: 'apt-get purge -y supervisor && apt-get autoremove -y\n', def: '' },
    cron: { install: 'apt-get update && apt-get install -y --no-install-recommends cron\n',
      uninstall: 'apt-get purge -y cron\n', def: '' },
  };
  const entry = S[id]; if (!entry) return null;
  const body = action === 'install' ? entry.install : action === 'uninstall' ? entry.uninstall : entry.def;
  if (!body) return null;
  return head + body + 'echo __AVPS_DONE__\n';
}
function startRuntimeJob(id, version, action) {
  for (const j of RUNTIME_JOBS.values()) if (j.running) return { error: 'operasi runtime lain masih jalan: ' + j.label };
  const script = runtimeScript(id, version, action);
  if (!script) return { error: 'runtime/aksi tidak dikenal' };
  fs.mkdirSync(path.join(PANEL_DIR, 'logs'), { recursive: true });
  const logFile = path.join(PANEL_DIR, 'logs', 'runtime-' + id + '.log');
  fs.writeFileSync(logFile, '=== ' + action + ' ' + id + ' ' + (version || '') + ' ' + new Date().toISOString() + ' ===\n');
  const fd = fs.openSync(logFile, 'a');
  const child = spawn('/bin/bash', ['-c', script], { detached: true, stdio: ['ignore', fd, fd],
    env: Object.assign({}, process.env, { HOME: '/root', DEBIAN_FRONTEND: 'noninteractive' }) });
  fs.closeSync(fd);
  const job = { id, version, action, label: action + ' ' + id + ' ' + (version || ''), pid: child.pid,
    running: true, logFile, startedAt: Date.now() };
  RUNTIME_JOBS.set(id + ':' + action, job);
  child.on('exit', code => { job.running = false; job.exitCode = code; _cache.delete('runtimes'); });
  child.unref();
  return { ok: true, job: { label: job.label, pid: job.pid } };
}
const SVC2 = [
  { id: 'nginx', name: 'nginx', detail: 'Web server · port 8080', port: 8080, proc: /nginx/, bins: ['/usr/sbin/nginx'],
    logFiles: ['/var/log/nginx/error.log', '/var/log/nginx/access.log'],
    configFiles: ['/etc/nginx/nginx.conf', '/etc/nginx/conf.d/avps-default.conf'] },
  { id: 'caddy', name: 'Caddy', detail: 'Web server · port 8080', port: 8080, proc: /caddy/, bins: ['/usr/local/bin/caddy'],
    logFiles: [], configFiles: ['/etc/caddy/Caddyfile'] },
  { id: 'php-fpm', name: 'PHP-FPM', detail: 'FastCGI · /run/php/php-fpm.sock', port: 0, proc: /php-fpm/, bins: [], binGlob: 'php-fpm',
    logFiles: ['/var/log/php-fpm.log'], configFiles: [] },
  { id: 'node', name: 'Node.js', detail: 'Demo app · port 3000', port: 3000, proc: /node .*server\.js/, bins: [],
    logFiles: [], configFiles: ['/root/app/server.js'] },
  { id: 'mariadb', name: 'MariaDB', detail: 'SQL · port 3306', port: 3306, proc: /mariadbd|mysqld/, bins: ['/usr/sbin/mariadbd', '/usr/sbin/mysqld'],
    logFiles: ['/var/log/mysql/error.log'], configFiles: ['/etc/mysql/mariadb.conf.d/99-androidvps.cnf', '/etc/mysql/my.cnf'] },
  { id: 'postgresql', name: 'PostgreSQL', detail: 'SQL · port 5432', port: 5432, proc: /postgres/, bins: ['/usr/lib/postgresql'],
    logFiles: [], configFiles: [] },
  { id: 'supervisord', name: 'Supervisor', detail: 'Workers', port: 0, proc: /supervisord/, bins: ['/usr/bin/supervisord'],
    logFiles: ['/var/log/supervisor/supervisord.log'], configFiles: ['/etc/supervisor/supervisord.conf'] },
  { id: 'cron', name: 'Cron', detail: 'Scheduled jobs', port: 0, proc: /(^|\/)cron( |$)/, bins: ['/usr/sbin/cron'],
    logFiles: [], configFiles: [] },
  { id: 'ssh', name: 'OpenSSH', detail: 'Remote shell · port 2222', port: 2222, proc: /sshd/, bins: ['/usr/sbin/sshd'],
    logFiles: ['/var/log/auth.log'], configFiles: ['/etc/ssh/sshd_config'] },
  { id: 'tunnel', name: 'Cloudflare Tunnel', detail: 'Connector · token', port: 0, proc: /cloudflared/, bins: [],
    logFiles: [], configFiles: ['/root/.cloudflared/config.yml'] },
  { id: 'panel', name: 'Panel web', detail: 'Panel ini · port ' + PORT, port: PORT, proc: null, bins: [],
    logFiles: [], configFiles: [] },
];
async function svcList2() {
  return cached('services', 10000, async () => {
    const ps = (await run('ps aux 2>/dev/null')).out;
    const items = [];
    for (const d of SVC2) {
      const procUp = d.id === 'panel' ? true : (d.proc ? d.proc.test(ps) : false);
      const open = d.port ? await new Promise(resolve => {
        const s = net.connect({ host: '127.0.0.1', port: d.port, timeout: 350 });
        s.on('connect', () => { s.destroy(); resolve(true); });
        s.on('timeout', () => { s.destroy(); resolve(false); });
        s.on('error', () => resolve(false));
      }) : false;
      let installed = procUp || open;
      for (const b of d.bins) if (fs.existsSync(b)) installed = true;
      if (d.binGlob) { try { if (fs.readdirSync('/usr/sbin').some(f => f.startsWith(d.binGlob))) installed = true; } catch (e) {} }
      const up = procUp || open;
      items.push({ id: d.id, name: d.name, detail: d.detail, port: d.port, up, installed,
        status: up ? 'Running' : (installed ? 'Stopped' : 'Not installed'),
        message: up ? 'Process is up' : (installed ? 'Stopped' : 'Not installed'),
        actions: installed ? ['start', 'stop', 'restart', 'logs', 'config'] : [] });
    }
    return items;
  });
}
async function svcAction2(id, action) {
  const initMap = { mariadb: 'mariadb', postgresql: 'postgresql', ssh: 'ssh', cron: 'cron', supervisor: 'supervisor', supervisord: 'supervisor' };
  if (id === 'panel' && action === 'restart') { setTimeout(() => process.exit(0), 300); return { ok: true, output: 'Panel restart…' }; }
  if (id === 'nginx') {
    const cmd = action === 'stop' ? 'nginx -s stop 2>&1; echo stopped'
      : action === 'start' ? 'nginx -t 2>&1 && nginx 2>&1 && echo "nginx started"'
      : 'nginx -t 2>&1 && (nginx -s reload 2>&1 || nginx 2>&1) && echo "nginx reload OK"';
    const r = await run(cmd, { timeout: 20000, shell: '/bin/bash' }); _cache.delete('services');
    return { ok: !r.err, output: r.out.trim() || 'OK' };
  }
  if (id === 'caddy') {
    const cmd = action === 'stop' ? 'caddy stop 2>&1; echo stopped'
      : 'caddy validate --config /etc/caddy/Caddyfile 2>&1 && (caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 || nohup caddy run --config /etc/caddy/Caddyfile --adapter caddyfile >/var/log/caddy.log 2>&1 &) && echo OK';
    const r = await run(cmd, { timeout: 20000, shell: '/bin/bash' }); _cache.delete('services');
    return { ok: !r.err, output: r.out.trim() || 'OK' };
  }
  if (id === 'php-fpm') {
    const cmd = 'for s in /etc/init.d/php*-fpm; do [ -e "$s" ] && service "$(basename "$s")" ' + (action === 'stop' ? 'stop' : 'restart') + '; done; echo selesai';
    const r = await run(cmd, { timeout: 30000, shell: '/bin/bash' }); _cache.delete('services');
    return { ok: !r.err, output: r.out.trim() || 'OK' };
  }
  if (id === 'tunnel') {
    const r = action === 'stop' ? stopTunnel() : startTunnel(); _cache.delete('services');
    return r.error ? { error: r.error } : { ok: true, output: r.note || 'cloudflared ' + action };
  }
  const init = initMap[id];
  if (init) {
    if (!fs.existsSync('/etc/init.d/' + init)) {
      if (id === 'supervisord' && action !== 'stop') {
        const r = await run('supervisord -c /etc/supervisor/supervisord.conf 2>&1; supervisorctl update 2>&1; echo OK', { timeout: 20000, shell: '/bin/bash' });
        _cache.delete('services'); return { ok: !r.err, output: r.out.trim() || 'OK' };
      }
      if (id === 'cron' && action !== 'stop') {
        const r = await run('nohup /usr/sbin/cron -f >/dev/null 2>&1 & echo "cron started"', { timeout: 10000, shell: '/bin/bash' });
        _cache.delete('services'); return { ok: true, output: r.out.trim() };
      }
      return { error: 'Script init ' + init + ' tidak ada di proot — start/stop dari aplikasi AndroidVPS.' };
    }
    const r = await run('service ' + init + ' ' + action + ' 2>&1; echo "exit $?"', { timeout: 40000, shell: '/bin/bash' });
    _cache.delete('services');
    return { ok: !r.err, output: r.out.trim() || 'OK' };
  }
  return { error: 'Aksi tidak tersedia di panel untuk service ini.' };
}

const LOGIN_HTML = `<!doctype html><html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 100 100%27%3E%3Crect width=%27100%27 height=%27100%27 rx=%2722%27 fill=%27%23E3A455%27/%3E%3C/svg%3E"><title>AndroidVPS Panel — Login</title>
<style>
*{box-sizing:border-box}body{background:#0B0C0E;color:#F2F4F7;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px}
.card{width:min(92vw,380px);background:#1B1E22;border:0;border-radius:20px;padding:24px;box-shadow:0 24px 60px rgba(0,0,0,.5)}
.logo{display:flex;align-items:center;gap:12px;margin-bottom:22px}
.logo .mark{width:44px;height:44px;border-radius:12px;background:#E3A455;color:#1A1207;display:flex;align-items:center;justify-content:center;flex:none}
.logo h1{font-size:21px;margin:0;letter-spacing:-.02em}.logo p{margin:2px 0 0;color:#A7AFB8;font-size:13px}
label{display:block;font-size:13px;color:#A7AFB8;margin-bottom:8px}
input{width:100%;background:#141619;border:1px solid #2C3137;color:#F2F4F7;padding:14px 16px;min-height:56px;border-radius:10px;font-size:16px;line-height:24px;outline:none;caret-color:#E3A455}
input:focus{border-color:#E3A455;box-shadow:inset 0 0 0 1px #E3A455}
button{width:100%;margin-top:16px;background:#E3A455;border:0;color:#1A1207;font-weight:500;min-height:52px;padding:14px;border-radius:12px;font-size:14px;line-height:18px;cursor:pointer}
button:hover{filter:brightness(1.07)}
.err{color:#F06A6A;min-height:20px;margin-top:12px;font-size:14px;text-align:center}
.foot{margin-top:18px;color:#A7AFB8;font-size:12px;text-align:center;line-height:1.5}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#77C98B;margin-right:6px}
</style></head><body>
<form class="card" method="POST" action="/login">
<div class="logo"><div class="mark"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></svg></div>
<div><h1>AndroidVPS Panel</h1><p><span class="dot"></span>Server Debian di HP kamu</p></div></div>
<label for="token">Token panel</label>
<input id="token" type="password" name="token" placeholder="Token dari terminal HP" autocomplete="current-password" autofocus>
<button type="submit">Masuk</button><div class="err">__ERR__</div>
<div class="foot">Panel web v1.4.6<br>Token ada di terminal AndroidVPS:<br><code>cat ~/panel/.panel-token</code></div>
</form></body></html>`;

const APP_HTML = `<!doctype html><html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 100 100%27%3E%3Crect width=%27100%27 height=%27100%27 rx=%2722%27 fill=%27%23E3A455%27/%3E%3C/svg%3E"><title>AndroidVPS Panel</title>
<style>
*{box-sizing:border-box}
:root{--ink:#0B0C0E;--surface:#141619;--raised:#1B1E22;--line:#2C3137;--text:#F2F4F7;--sub:#A7AFB8;--accent:#E3A455;--accent-ink:#1A1207;--ok:#77C98B;--danger:#F06A6A}
body{background:var(--ink);color:var(--text);font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;display:flex;min-height:100vh}
aside{width:232px;flex:none;background:#0E0F11;border-right:1px solid var(--line);padding:20px 14px;display:flex;flex-direction:column;gap:4px;position:sticky;top:0;height:100vh}
.brand{display:flex;align-items:center;gap:11px;padding:2px 8px 18px}
.brand .mark{width:38px;height:38px;border-radius:11px;background:var(--accent);color:var(--accent-ink);display:flex;align-items:center;justify-content:center;flex:none}
.brand b{font-size:16px;letter-spacing:-.02em;display:block}.brand span{font-size:12px;color:var(--sub)}
nav{display:flex;flex-direction:column;gap:4px;opacity:1;visibility:visible}
aside,main{opacity:1;visibility:visible}
nav button{display:flex;align-items:center;gap:11px;background:none;border:0;color:var(--sub);padding:11px 12px;border-radius:12px;cursor:pointer;font-size:14.5px;text-align:left;width:100%}
nav button svg{flex:none}nav button:hover{background:var(--raised);color:var(--text)}
nav button.on{background:rgba(227,164,85,.14);color:var(--accent);font-weight:600}
.sidefoot{margin-top:auto;padding:12px 8px 0;border-top:1px solid var(--line);color:var(--sub);font-size:12.5px;line-height:1.6}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--ok);margin-right:7px;box-shadow:0 0 0 3px rgba(119,201,139,.15)}
.dot.down{background:var(--danger);box-shadow:0 0 0 3px rgba(240,106,106,.15)}
main{flex:1;padding:26px 28px 60px;max-width:1180px;margin:0 auto;width:100%;min-width:0}
.pagehead{display:flex;align-items:flex-end;gap:14px;flex-wrap:wrap;margin-bottom:20px}
.pagehead h2{font-size:26px;margin:0;letter-spacing:-.02em}.pagehead p{margin:4px 0 0;color:var(--sub);font-size:14px}
.spacer{flex:1}.hide{display:none!important}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(225px,1fr));gap:14px}
.card{background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:18px}
.card .lbl{color:var(--sub);font-size:12.5px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;margin-bottom:8px;display:flex;align-items:center;gap:7px}
.card .val{font-size:24px;font-weight:700;letter-spacing:-.02em;line-height:1.15;word-break:break-word}
.card .sub{color:var(--sub);font-size:13px;margin-top:6px;line-height:1.5}
.bar{height:8px;background:var(--raised);border-radius:99px;margin-top:12px;overflow:hidden}
.bar i{display:block;height:100%;background:var(--accent);border-radius:99px;transition:width .5s}
.bar i.hot{background:var(--danger)}
.hero{display:flex;gap:16px;align-items:center;flex-wrap:wrap;margin-bottom:14px}
.hero .big{font-size:21px;font-weight:700}.hero .sub{color:var(--sub);font-size:13.5px;margin-top:3px}
.badge{display:inline-flex;align-items:center;gap:6px;padding:4px 11px;border-radius:99px;font-size:12.5px;font-weight:600;background:rgba(119,201,139,.13);color:var(--ok)}
.badge.down{background:rgba(240,106,106,.13);color:var(--danger)}
.badge.warn{background:rgba(227,164,85,.15);color:var(--accent)}
h3.sec{font-size:16px;margin:26px 0 12px}
table{width:100%;border-collapse:collapse;font-size:14px}
th{color:var(--sub);font-size:12px;text-transform:uppercase;letter-spacing:.04em;text-align:left;padding:10px 12px;border-bottom:1px solid var(--line)}
td{padding:11px 12px;border-bottom:1px solid #20242a;vertical-align:middle}
tr:last-child td{border-bottom:0}
.tblwrap{background:var(--surface);border:1px solid var(--line);border-radius:16px;overflow:auto}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px}
pre{background:#0E0F11;border:1px solid var(--line);border-radius:16px;padding:16px;overflow:auto;font-size:12.5px;line-height:1.55;white-space:pre-wrap;word-break:break-all;font-family:ui-monospace,Menlo,monospace}
.btn{background:var(--raised);border:1px solid var(--line);color:var(--text);padding:8px 14px;border-radius:10px;cursor:pointer;font-size:13.5px;display:inline-flex;align-items:center;gap:7px;text-decoration:none}
.btn:hover{border-color:var(--accent);color:var(--accent)}
.btn.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink);font-weight:700}
.btn.primary:hover{filter:brightness(1.07);color:var(--accent-ink)}
.btn.danger:hover{border-color:var(--danger);color:var(--danger)}
.btn.sm{padding:5px 10px;font-size:12.5px;border-radius:8px;margin:1px}
.row{display:flex;gap:9px;flex-wrap:wrap;align-items:center;margin:12px 0}
input,textarea{background:var(--raised);border:1px solid var(--line);color:var(--text);border-radius:11px;padding:10px 13px;font-size:14.5px;outline:none}
input:focus,textarea:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(227,164,85,.16)}
textarea{width:100%;min-height:48vh;font-family:ui-monospace,Menlo,monospace;font-size:13px;line-height:1.55}
.muted{color:var(--sub);font-size:13.5px;line-height:1.6}
a{color:var(--accent);text-decoration:none;cursor:pointer}a:hover{text-decoration:underline}
.crumbs{display:flex;gap:5px;flex-wrap:wrap;align-items:center}
.crumbs button{background:var(--raised);border:1px solid var(--line);color:var(--text);padding:6px 11px;border-radius:99px;cursor:pointer;font-size:13px}
.crumbs button:hover{border-color:var(--accent);color:var(--accent)}
.ficon{display:inline-flex;vertical-align:-4px;margin-right:9px;color:var(--accent)}
.ficon.file{color:var(--sub)}
#termOut{min-height:340px;margin:0;background:#000;border-color:#1c1f23;color:#d6deeb}
.termhead{display:flex;align-items:baseline;gap:12px;margin-bottom:14px;flex-wrap:wrap}
.termhead h2{font-size:26px;margin:0;letter-spacing:-.02em}
.termhead .sub2{color:var(--accent);font-weight:600;font-size:14px}
.keys{display:flex;gap:7px;flex-wrap:wrap;margin-top:10px}
.keys button{background:var(--raised);border:1px solid var(--line);color:var(--text);padding:9px 13px;border-radius:10px;cursor:pointer;font-size:13px;font-family:ui-monospace,Menlo,monospace}
.keys button:hover{border-color:var(--accent);color:var(--accent)}
.keys button.send{background:var(--accent);color:var(--accent-ink);border-color:var(--accent);font-weight:700}
.prompt{color:var(--accent);font-family:ui-monospace,Menlo,monospace;font-size:13px}
.empty{padding:26px;text-align:center;color:var(--sub);font-size:14px;line-height:1.6}
.svc{display:flex;gap:14px;align-items:center;flex-wrap:wrap}
.svc .ic{width:42px;height:42px;border-radius:12px;background:var(--raised);display:flex;align-items:center;justify-content:center;color:var(--accent);flex:none}
.svc b{font-size:15.5px}.svc .sub{color:var(--sub);font-size:13px;margin-top:2px}
canvas#spark{width:100%;height:64px;display:block;margin-top:10px}

/* ===== v1.2 animasi (transform+opacity saja, ringan) ===== */
@keyframes fadeUp{from{transform:translateY(10px)}to{transform:none}}
@keyframes pageIn{from{transform:translateY(6px)}to{transform:none}}
@keyframes pulseDot{0%,100%{box-shadow:0 0 0 3px rgba(119,201,139,.15)}50%{box-shadow:0 0 0 6px rgba(119,201,139,.05)}}
@keyframes shimmer{from{background-position:200% 0}to{background-position:-200% 0}}
@keyframes spin{to{transform:rotate(360deg)}}
@keyframes toastIn{from{transform:translateY(14px)}to{transform:none}}
@keyframes modalIn{from{transform:scale(.96) translateY(8px)}to{transform:none}}
@keyframes termIn{from{transform:translateY(4px)}to{transform:none}}
main>*{animation:pageIn .28s ease both}
.fadeup{animation:fadeUp .35s ease both}
.card{transition:transform .18s ease,border-color .18s ease}
.card:hover{transform:translateY(-2px);border-color:#3a4048}
nav button{transition:background .15s ease,color .15s ease,transform .15s ease}
nav button:hover{transform:translateX(2px)}
.btn{transition:transform .15s ease,border-color .15s ease,color .15s ease,filter .15s ease}
.btn:hover{transform:translateY(-1px)}
.btn:active{transform:translateY(0) scale(.98)}
.bar i{transition:width .7s cubic-bezier(.22,1,.36,1)}
.dot{animation:pulseDot 2.2s ease-in-out infinite}
.dot.down{animation:none}
#termOut{animation:termIn .25s ease both}
.tabs{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:18px;background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:6px;width:fit-content;max-width:100%}
.tabs button{background:none;border:0;color:var(--sub);padding:9px 16px;border-radius:10px;cursor:pointer;font-size:14px;transition:background .15s ease,color .15s ease}
.tabs button.on{background:rgba(227,164,85,.16);color:var(--accent);font-weight:700}
.tabs button:hover{color:var(--text)}
.skel .skline{height:14px;border-radius:7px;margin:10px 0;background:linear-gradient(90deg,var(--raised) 25%,#262b31 50%,var(--raised) 75%);background-size:200% 100%;animation:shimmer 1.3s linear infinite}
.skline.w40{width:40%}.skline.w60{width:60%}.skline.w80{width:80%}
button.loading{pointer-events:none;opacity:.75}
button.loading::after{content:"";width:13px;height:13px;margin-left:8px;border-radius:50%;border:2px solid currentColor;border-top-color:transparent;display:inline-block;vertical-align:-2px;animation:spin .7s linear infinite}
#toast{position:fixed;left:50%;bottom:96px;transform:translateX(-50%);background:var(--raised);color:var(--text);border:1px solid var(--line);border-radius:12px;padding:12px 18px;font-size:14px;z-index:60;opacity:0;pointer-events:none;max-width:92vw;text-align:center;box-shadow:0 16px 40px rgba(0,0,0,.45)}
#toast.show{opacity:1;animation:toastIn .25s ease both}
#toast.bad{border-color:var(--danger);color:var(--danger)}
.modalwrap{position:fixed;inset:0;background:rgba(0,0,0,.62);z-index:50;display:flex;align-items:center;justify-content:center;padding:18px;animation:termIn .18s ease both}
.modal{width:min(94vw,520px);max-height:90vh;overflow:auto;animation:modalIn .22s cubic-bezier(.22,1,.36,1) both}
.modal select{width:100%}
@media(min-width:821px){#toast{bottom:28px}}
@media(prefers-reduced-motion:reduce){
 *,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}
}
#errBanner{display:none;position:fixed;left:16px;right:16px;bottom:16px;z-index:90;background:#2a1214;border:1px solid var(--danger);color:#ffb4b4;border-radius:12px;padding:12px 16px;box-shadow:0 16px 40px rgba(0,0,0,.5);font-size:13.5px;line-height:1.55;word-break:break-word}
#errBanner.show{display:block}
.kv{display:grid;grid-template-columns:170px 1fr;gap:10px 16px;font-size:14.5px}
.kv dt{color:var(--sub)}.kv dd{margin:0;word-break:break-word}
@media(max-width:820px){
 body{flex-direction:column}
 aside{width:100%;height:auto;position:fixed;bottom:0;top:auto;left:0;right:0;z-index:20;border-right:0;border-top:1px solid var(--line);padding:8px 6px calc(8px + env(safe-area-inset-bottom))}
 .brand,.sidefoot{display:none}
 nav{flex-direction:row;overflow-x:auto;gap:2px}
 nav button{flex-direction:column;gap:3px;padding:7px 9px;font-size:10.5px;flex:1;min-width:58px;align-items:center}
 main{padding:18px 14px 110px}
 .kv{grid-template-columns:120px 1fr}
}
.eyebrow{font-size:12px;letter-spacing:.14em;color:var(--sub);font-weight:700;margin-bottom:6px}
.sechead{display:flex;align-items:center;margin:26px 0 12px}.sechead h3{font-size:13px;letter-spacing:.08em;margin:0;color:var(--sub)}
.svcrow{display:flex;align-items:center;gap:12px;padding:12px 0;border-bottom:1px solid #20242a}.svcrow:last-child{border-bottom:0}
.svcrow .sub{color:var(--sub);font-size:13px}
.oktxt{color:var(--ok)}.errtxt{color:var(--danger)}
.chip{display:inline-flex;padding:6px 11px;border-radius:8px;background:var(--raised);border:1px solid var(--line);font-size:13px}
.btn.big{padding:13px 20px;border-radius:12px;font-size:15px}
.card.click{cursor:pointer}.sysgrid{grid-template-columns:repeat(auto-fit,minmax(180px,1fr))}
select{background:var(--raised);border:1px solid var(--line);color:var(--text);border-radius:11px;padding:10px 13px}

/* ===== v1.4.0 design system persis APK (Compose Material3) =====
   Token Color.kt: Ink #0B0C0E Surface #141619 SurfaceRaised #1B1E22 Line #2C3137
   TextPrimary #F2F4F7 TextSecondary #A7AFB8 Accent #E3A455 AccentInk #1A1207
   Success #77C98B Danger #F06A6A. Shapes: 6/8/12/16/20. Panel radius14 pad16.
   PrimaryButton h52 r12. ChoiceChip r8 pad8/12. Segmented r10 pad4 item r8 h48.
   Input OutlinedTextField r10 container SurfaceRaised/Surface focus Accent.
   Dialog AlertDialog container SurfaceRaised r20, Cancel TextSecondary, Create Accent.
   Switch checked track Accent thumb AccentInk, unchecked track SurfaceRaised thumb TextSecondary.
   Nav indicator Accent, selected icon AccentInk, label Accent, unselected TextSecondary. */
:root{--ink:#0B0C0E;--surface:#141619;--raised:#1B1E22;--line:#2C3137;--text:#F2F4F7;--sub:#A7AFB8;--accent:#E3A455;--accent-ink:#1A1207;--ok:#77C98B;--danger:#F06A6A;
--accent12:rgba(227,164,85,.12);--ok12:rgba(119,201,139,.12);--danger12:rgba(240,106,106,.12);--line70:rgba(44,49,55,.7)}
html{scrollbar-color:#2C3137 #0B0C0E}
body{font-family:Roboto,system-ui,-apple-system,"Segoe UI",sans-serif;font-size:14px;line-height:20px;-webkit-tap-highlight-color:transparent}
::-webkit-scrollbar{width:10px;height:10px}::-webkit-scrollbar-thumb{background:#2C3137;border-radius:99px;border:2px solid #0B0C0E}::-webkit-scrollbar-track{background:transparent}
::selection{background:rgba(227,164,85,.35)}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
/* sidebar = NavigationBar vertikal */
aside{background:var(--ink);border-right:1px solid var(--line);width:248px;padding:16px 12px}
.brand{padding:4px 12px 16px}.brand b{font-size:16px;line-height:22px;font-weight:500;letter-spacing:0}
.brand span{font-size:12px;line-height:16px;letter-spacing:.2px}
nav{gap:2px}
nav button{gap:12px;padding:10px 16px;border-radius:999px;font-size:14px;line-height:18px;font-weight:500;color:var(--sub);transition:background .15s,color .15s}
nav button svg{width:24px;height:24px}
nav button:hover{background:rgba(227,164,85,.08);color:var(--text);transform:none}
nav button:active{background:rgba(227,164,85,.16)}
nav button.on{background:var(--accent);color:var(--accent-ink);font-weight:500}
.sidefoot{border-top:1px solid var(--line);font-size:12px;line-height:16px;letter-spacing:.2px;padding:12px 12px 0}
main{padding:16px 20px 24px;max-width:1080px}
.pagehead{margin-bottom:14px;align-items:center}
.pagehead h2,.termhead h2{font-size:24px;line-height:30px;font-weight:600;letter-spacing:-.2px}
.pagehead p{font-size:14px;line-height:20px;margin-top:4px}
.eyebrow{font-size:12px;line-height:16px;font-weight:500;letter-spacing:.2px;margin-bottom:6px}
.sechead{margin:18px 0 12px}.sechead h3{font-size:12px;line-height:16px;font-weight:500;letter-spacing:.2px;color:var(--sub)}
.sechead a{font-size:14px;line-height:18px;font-weight:500;color:var(--accent);padding:6px 8px;border-radius:999px}
.sechead a:hover{background:var(--accent12);text-decoration:none}
h3.sec{font-size:12px;line-height:16px;font-weight:500;letter-spacing:.2px;text-transform:uppercase;color:var(--sub);margin:18px 0 12px}
/* Panel card APK */
.card{background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:16px;transition:none}
.card:hover{transform:none;border-color:var(--line)}
.card .lbl,.lbl{font-size:12px;line-height:16px;font-weight:500;letter-spacing:.2px;text-transform:uppercase;color:var(--sub);margin-bottom:3px}
.card .val{font-size:16px;line-height:22px;font-weight:500;letter-spacing:0}
.card .sub,.sub{font-size:14px;line-height:20px;color:var(--sub);margin-top:4px}
.muted{font-size:14px;line-height:20px;color:var(--sub)}
.grid{gap:12px}
.hero .big{font-size:20px;line-height:26px;font-weight:600}
.svc b{font-size:16px;line-height:22px;font-weight:500}
.svc .sub{font-size:14px;line-height:20px}
.svc .ic{background:var(--raised);border-radius:12px}
.svcrow{padding:12px 0;border-bottom:1px solid var(--line70)}
/* StatusPill + StatusDot APK */
.badge{padding:5px 10px;gap:6px;font-size:12px;line-height:16px;font-weight:500;letter-spacing:.2px;background:var(--ok12);color:var(--ok)}
.badge.down{background:var(--danger12);color:var(--danger)}
.badge.warn{background:var(--accent12);color:var(--accent)}
.dot{width:8px;height:8px;box-shadow:none;animation:none;margin-right:0}
.badge .dot{width:6px;height:6px}
.dot.down{background:var(--danger);box-shadow:none}
/* Buttons: TextButton / filled / outlined Material3 */
.btn{position:relative;overflow:hidden;background:transparent;border:1px solid transparent;color:var(--accent);
 padding:10px 12px;min-height:40px;border-radius:999px;font-size:14px;line-height:18px;font-weight:500;
 display:inline-flex;align-items:center;justify-content:center;gap:8px;transition:background .15s,color .15s}
.btn:hover{background:var(--accent12);color:var(--accent);transform:none;border-color:transparent}
.btn:active{background:rgba(227,164,85,.2);transform:none}
.btn.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink);font-weight:500;padding:10px 24px}
.btn.primary:hover{background:var(--accent);filter:brightness(1.06);color:var(--accent-ink)}
.btn.primary:active{filter:brightness(.94)}
.btn.big{min-height:52px;border-radius:12px;padding:14px 24px;font-size:14px;line-height:18px}
.btn.danger{color:var(--danger);background:transparent;border-color:transparent}
.btn.danger:hover{background:var(--danger12);color:var(--danger);border-color:transparent}
.btn.sm{padding:6px 10px;min-height:32px;font-size:12px;line-height:16px;letter-spacing:.2px;margin:0}
.btn:disabled,.btn[disabled]{background:var(--surface);border-color:transparent;color:var(--sub);opacity:.7;pointer-events:none}
.btn.primary:disabled{background:var(--surface);color:var(--sub)}
a.btn{text-decoration:none}
/* ChoiceChip APK persis */
.choicechip{background:var(--surface);border:1px solid var(--line);color:var(--text);border-radius:8px;
 padding:8px 12px;font-size:12px;line-height:16px;font-weight:500;letter-spacing:.2px;cursor:pointer;transition:background .15s,border-color .15s,color .15s}
.choicechip:hover{border-color:var(--accent)}
.choicechip.sel{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}
.choicechip:disabled{color:rgba(167,175,184,.45);cursor:default}
.chiprow{display:flex;flex-wrap:wrap;gap:8px;margin:6px 0 12px}
.chip{display:inline-flex;align-items:center;padding:4px 10px;border-radius:999px;background:var(--accent12);border:0;color:var(--accent);font-size:12px;line-height:16px;font-weight:500;letter-spacing:.2px}
/* SegmentedRow APK persis */
.tabs{display:flex;gap:0;width:100%;max-width:720px;background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:4px;margin-bottom:14px}
.tabs button{flex:1;min-height:48px;background:transparent;border:0;color:var(--sub);padding:10px 8px;border-radius:8px;
 font-size:14px;line-height:18px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;transition:background .15s,color .15s}
.tabs button:hover{color:var(--text);background:rgba(227,164,85,.08)}
.tabs button.on{background:var(--accent);color:var(--accent-ink);font-weight:500}
/* OutlinedTextField APK */
input,select,textarea{background:var(--raised);border:1px solid var(--line);color:var(--text);border-radius:10px;
 padding:14px 16px;min-height:56px;font-size:16px;line-height:24px;outline:none;caret-color:var(--accent);transition:border-color .15s}
input::placeholder,textarea::placeholder{color:rgba(167,175,184,.7)}
input:focus,select:focus,textarea:focus{border-color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent)}
textarea{font-size:13px;line-height:19px}
select{appearance:none;background-image:linear-gradient(45deg,transparent 50%,var(--sub) 50%),linear-gradient(135deg,var(--sub) 50%,transparent 50%);background-position:calc(100% - 20px) 55%,calc(100% - 14px) 55%;background-size:6px 6px;background-repeat:no-repeat;padding-right:40px}
input[type=number]{-moz-appearance:textfield}
input[type=checkbox]{appearance:none;-webkit-appearance:none;width:18px;height:18px;min-height:18px;padding:0;margin:0 8px 0 0;
 border:2px solid var(--sub);border-radius:2px;background:transparent;vertical-align:-3px;cursor:pointer;position:relative;flex:none}
input[type=checkbox]:checked{background:var(--accent);border-color:var(--accent)}
input[type=checkbox]:checked::after{content:"✓";position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:var(--accent-ink);font-size:13px;font-weight:700;line-height:1}
/* Switch Material3 + warna APK */
.switchrow{display:flex;align-items:center;gap:12px}
.switchrow .grow{flex:1;min-width:0}
.switch{position:relative;display:inline-block;width:52px;height:32px;flex:none;cursor:pointer}
.switch input{position:absolute;opacity:0;width:100%;height:100%;min-height:0;margin:0;cursor:pointer}
.switch .track{position:absolute;inset:0;border-radius:999px;background:var(--raised);border:2px solid var(--line);transition:background .18s,border-color .18s;pointer-events:none}
.switch .track::after{content:"";position:absolute;top:50%;left:6px;width:16px;height:16px;border-radius:50%;
 background:var(--sub);transform:translateY(-50%);transition:left .18s,width .18s,height .18s,background .18s}
.switch input:checked + .track{background:var(--accent);border-color:var(--accent)}
.switch input:checked + .track::after{left:24px;width:24px;height:24px;background:var(--accent-ink)}
.switch input:focus-visible + .track{outline:2px solid var(--accent);outline-offset:2px}
.switch input:disabled{cursor:default}
.switch input:disabled + .track{opacity:.45}
/* AlertDialog APK */
.modalwrap{background:rgba(0,0,0,.6);padding:20px}
.modal{width:min(94vw,560px);max-height:88vh;background:var(--raised);border:0;border-radius:20px;padding:24px;box-shadow:0 24px 60px rgba(0,0,0,.55)}
.modal.card{background:var(--raised)}
.modal h3{font-size:20px;line-height:26px;font-weight:600;margin:0 0 12px}
.modal input,.modal select,.modal textarea{background:var(--surface)}
.modal .row{justify-content:flex-end;gap:4px}
.modal .row .btn{background:transparent;border-color:transparent;color:var(--sub);padding:10px 12px}
.modal .row .btn:hover{background:rgba(167,175,184,.1);color:var(--text)}
.modal .row .btn.primary{background:transparent;color:var(--accent)}
.modal .row .btn.primary:hover{background:var(--accent12);color:var(--accent)}
.modal .row .btn.danger{background:transparent;color:var(--danger)}
.modal .row .btn.danger:hover{background:var(--danger12);color:var(--danger)}
.modal .lbl{margin-top:4px}
.modal p.muted{margin:0 0 4px}
/* tabel, log, progress, toast, skeleton */
.tblwrap{background:var(--surface);border:1px solid var(--line);border-radius:14px}
th{font-size:12px;line-height:16px;font-weight:500;letter-spacing:.2px;padding:12px 16px;border-bottom:1px solid var(--line)}
td{font-size:14px;line-height:20px;padding:12px 16px;border-bottom:1px solid var(--line70)}
pre{background:var(--ink);border:1px solid var(--line);border-radius:12px;padding:16px;font-size:12px;line-height:16px;color:var(--sub)}
#termOut{background:#000;color:var(--text);font-size:13px;line-height:19px;border-radius:14px}
.bar{height:4px;background:rgba(167,175,184,.15);margin-top:10px}
.bar i{background:var(--accent)}
#toast{background:var(--raised);border:1px solid var(--line);border-radius:8px;padding:14px 16px;font-size:14px;line-height:20px;box-shadow:0 12px 32px rgba(0,0,0,.5)}
#toast.bad{border-color:var(--danger);color:var(--danger)}
.skel .skline{background:linear-gradient(90deg,var(--raised) 25%,#23272d 50%,var(--raised) 75%);background-size:200% 100%}
.keys button{background:transparent;border:1px solid var(--line);color:var(--text);padding:8px 12px;border-radius:8px;font-size:12px;line-height:16px;font-weight:500}
.keys button:hover{border-color:var(--accent);color:var(--accent)}
.keys button.send{background:var(--accent);color:var(--accent-ink);border-color:var(--accent)}
.crumbs button{background:var(--surface);border:1px solid var(--line);color:var(--text);padding:8px 12px;border-radius:8px;font-size:12px;line-height:16px;font-weight:500}
.crumbs button:hover{border-color:var(--accent);color:var(--accent)}
.empty{padding:16px;font-size:14px;line-height:20px;color:var(--sub)}
.kv{font-size:14px;line-height:20px;gap:8px 16px}
.row{gap:8px}
@media(max-width:820px){
 aside{width:100%;background:var(--ink);border-top:1px solid var(--line);padding:6px 4px calc(6px + env(safe-area-inset-bottom))}
 nav{gap:0}
 nav button{flex:1 1 0;flex-direction:column;gap:4px;padding:6px 2px;font-size:12px;line-height:16px;letter-spacing:.2px;border-radius:0;min-width:0;overflow:hidden}
 nav button svg{width:24px;height:24px;padding:4px 0;border-radius:999px;box-sizing:content-box;max-width:100%}
 nav button:hover{background:transparent}
 nav button.on{background:transparent;color:var(--accent)}
 nav button.on svg{background:var(--accent);color:var(--accent-ink);padding:4px 16px}
 main{padding:16px 20px 110px}
 .tabs button{font-size:12px;padding:10px 4px}
 .modal{padding:24px}
}
</style></head><body>
<aside>
<div class="brand"><div class="mark"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></svg></div>
<div><b>AndroidVPS</b><span>Panel web v1.4.6</span></div></div>
<nav id="nav"><button data-v="dash" class="on" onclick="go('dash')"><svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z"/></svg>Home</button><button data-v="services" class="" onclick="go('services')"><svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></svg>Services</button><button data-v="projects" class="" onclick="go('projects')"><svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>Projects</button><button data-v="files" class="" onclick="go('files')"><svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>File</button><button data-v="term" class="" onclick="go('term')"><svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/></svg>Terminal</button><button data-v="tunnel" class="" onclick="go('tunnel')"><svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19a4.5 4.5 0 0 0 .4-9A7 7 0 0 0 4.3 12 4 4 0 0 0 6 19z"/></svg>Tunnel</button><button data-v="settings" class="" onclick="go('settings')"><svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19 12a7 7 0 0 0-.1-1.2l2-1.5-2-3.4-2.3 1a7 7 0 0 0-2-1.2L14.2 3h-4l-.4 2.7a7 7 0 0 0-2 1.2l-2.3-1-2 3.4 2 1.5A7 7 0 0 0 5 12c0 .4 0 .8.1 1.2l-2 1.5 2 3.4 2.3-1a7 7 0 0 0 2 1.2l.4 2.7h4l.4-2.7a7 7 0 0 0 2-1.2l2.3 1 2-3.4-2-1.5c.1-.4.1-.8.1-1.2z"/></svg>Settings</button></nav>
<div class="sidefoot"><span class="dot" id="sideDot"></span><span id="sideStat">Menghubungkan…</span><br><span id="sideHost"></span></div>
</aside>
<div id="errBanner"></div><main id="main"><div class="pagehead"><div><h2>Dashboard</h2><p>Monitoring server Debian di HP kamu</p></div></div><div class="card empty">Memuat dashboard…<br><span class="muted">Kalau tulisan ini tidak berubah lebih dari 10 detik, screenshot halaman ini dan kirim ke Muse.</span></div></main><noscript><div style="position:fixed;inset:auto 16px 16px 16px;background:#3a1515;border:1px solid #F06A6A;color:#ffd7d7;border-radius:12px;padding:14px 16px;z-index:99">JavaScript mati di browser ini, panel butuh JavaScript. Menu di kiri tetap terlihat; nyalakan JavaScript lalu refresh.</div></noscript>
<script>
window.addEventListener('error',function(e){try{var b=document.getElementById('errBanner');if(b){b.className='show';b.textContent='Error panel: '+((e&&e.message)||'tidak diketahui')+' — screenshot tulisan ini dan kirim ke Muse.'}}catch(_){}});
window.addEventListener('unhandledrejection',function(e){try{var b=document.getElementById('errBanner');if(b){b.className='show';b.textContent='Error panel: '+((e&&e.reason&&(e.reason.message||e.reason))||'tidak diketahui')+' — screenshot tulisan ini dan kirim ke Muse.'}}catch(_){}});
const ICONS={
dash:'<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z"/></svg>',
services:'<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></svg>',
projects:'<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
files:'<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>',
term:'<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/></svg>',
tunnel:'<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19a4.5 4.5 0 0 0 .4-9A7 7 0 0 0 4.3 12 4 4 0 0 0 6 19z"/></svg>',
settings:'<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19 12a7 7 0 0 0-.1-1.2l2-1.5-2-3.4-2.3 1a7 7 0 0 0-2-1.2L14.2 3h-4l-.4 2.7a7 7 0 0 0-2 1.2l-2.3-1-2 3.4 2 1.5A7 7 0 0 0 5 12c0 .4 0 .8.1 1.2l-2 1.5 2 3.4 2.3-1a7 7 0 0 0 2 1.2l.4 2.7h4l.4-2.7a7 7 0 0 0 2-1.2l2.3 1 2-3.4-2-1.5c.1-.4.1-.8.1-1.2z"/></svg>'};
const MENUS=[['dash','Dashboard'],['services','Services'],['projects','Projects'],['files','File'],['term','Terminal'],['tunnel','Tunnel'],['settings','Settings']];
let cur='/root',editPath='',view='dash',loadHist=[];
const $=id=>document.getElementById(id);
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function fmt(n){if(!n&&n!==0)return'—';if(n<1024)return n+' B';const u=['KB','MB','GB','TB'];let i=-1;do{n/=1024;i++}while(n>=1024&&i<3);return n.toFixed(1)+' '+u[i]}
function pct(used,total){return total?Math.min(100,Math.round(used/total*100)):0}
function bar(p){return '<div class="bar"><i class="'+(p>=90?'hot':'')+'" style="width:'+p+'%"></i></div>'}
function head(t,sub){return '<div class="pagehead"><div><h2>'+t+'</h2><p>'+sub+'</p></div><div class="spacer"></div><span class="badge"><span class="dot" style="margin:0"></span>Panel online</span></div>'}
function renderNav(){document.querySelectorAll('#nav button').forEach(b=>b.classList.toggle('on',b.dataset.v===view))}
function go(v){view=v;try{history.replaceState(null,'','#'+v)}catch(e){}renderNav();try{$('main').innerHTML='<div class="card empty">Memuat…</div>'}catch(e){}const fn={dash:vDash,services:vServices,projects:vProjects,files:vFiles,term:vTerm,tunnel:vTunnel,settings:vSettings}[v]||vDash;Promise.resolve().then(fn).catch(err=>{console.error(err);$('main').innerHTML=head('Ada error','Halaman ini gagal dimuat, menu lain tetap bisa dibuka')+'<div class="card"><div class="lbl">Error</div><div class="sub mono">'+esc(err&&err.message||err)+'</div>'+'<div class="row"><button class="btn primary" onclick="go(\\''+v+'\\')">Coba lagi</button>'+'<button class="btn" onclick="location.reload()">Refresh panel</button></div></div>'})}
async function api(p,opt){opt=opt||{};const tmo=opt.timeout||8000;delete opt.timeout;const ctl=('AbortController' in window)?new AbortController():null;const to=ctl?setTimeout(()=>ctl.abort(),tmo):null;try{const r=await fetch(p,Object.assign({},opt,ctl?{signal:ctl.signal}:{}));if(r.status===401){location.href='/login';throw new Error('Sesi habis, login lagi')}return await r.json()}catch(e){if(e&&e.name==='AbortError')throw new Error('Server tidak menjawab '+Math.round(tmo/1000)+' detik ('+p+')');throw e}finally{if(to)clearTimeout(to)}}


const ANSI_FG={30:'#4b5563',31:'#f87171',32:'#77C98B',33:'#E3A455',34:'#60a5fa',35:'#c084fc',36:'#22d3ee',37:'#F2F4F7',90:'#9ca3af',91:'#fca5a5',92:'#86efac',93:'#fcd34d',94:'#93c5fd',95:'#d8b4fe',96:'#67e8f9',97:'#ffffff'};
const ANSI_BG={40:'#374151',41:'#7f1d1d',42:'#14532d',43:'#713f12',44:'#1e3a8a',45:'#581c87',46:'#164e63',47:'#e5e7eb',100:'#4b5563',101:'#991b1b',102:'#166534',103:'#854d0e',104:'#1d4ed8',105:'#7e22ce',106:'#155e75',107:'#f9fafb'};
function ansiHtml(raw){
 let out='',fg=null,bg=null,bold=false,open=false;
 const style=()=>{const p=[];if(fg)p.push('color:'+fg);if(bg)p.push('background:'+bg);if(bold)p.push('font-weight:700');return p.join(';')};
 const parts=String(raw).split(/(\\x1b\\[[0-9;?]*[A-Za-z]|\\x1b\\][^\\x07]*\\x07|\\x1b[()][0-9A-B])/);
 for(const part of parts){
  const m=/^\\x1b\\[([0-9;?]*)m$/.exec(part);
  if(m){
   if(open){out+='</span>';open=false}
   const codes=(m[1]===''?[0]:m[1].split(';').map(x=>parseInt(x||'0',10)));
   for(let i=0;i<codes.length;i++){const c=codes[i];
    if(c===0){fg=null;bg=null;bold=false}
    else if(c===1)bold=true;
    else if(c===22)bold=false;
    else if(c===39)fg=null;
    else if(c===49)bg=null;
    else if(ANSI_FG[c])fg=ANSI_FG[c];
    else if(ANSI_BG[c])bg=ANSI_BG[c];
    else if((c===38||c===48)&&codes[i+1]===5){i+=2}
    else if((c===38||c===48)&&codes[i+1]===2){const r=codes[i+2]||0,g=codes[i+3]||0,b=codes[i+4]||0;
      if(c===38)fg='rgb('+r+','+g+','+b+')';else bg='rgb('+r+','+g+','+b+')';i+=4}
   }
   const st=style();if(st){out+='<span style="'+st+'">';open=true}
  }else if(part.startsWith('\\x1b')){
   /* buang escape non-SGR: cursor, OSC, charset */
  }else{
   out+=esc(part);
  }
 }
 if(open)out+='</span>';
 return out;
}
let termHist=[],termHistIdx=-1,termFont=13,termAbort=null;

/* ---------- Dashboard ---------- */
async function vDash(){
 $('main').innerHTML=head('Dashboard','Monitoring server Debian di HP kamu')+
 '<div class="card hero" id="hero"><div><div class="big">Memuat status…</div></div></div>'+
 '<div class="grid" id="cards"></div>'+
 '<h3 class="sec">Load CPU</h3><div class="card"><div class="lbl">Riwayat load 1 menit (polling panel)</div><canvas id="spark" width="900" height="64"></canvas><div class="sub muted" id="sparkLbl"></div></div>'+
 '<h3 class="sec">Health check HTTP lokal</h3><div class="tblwrap" id="health"><div class="empty">Memeriksa…</div></div>'+
 '<h3 class="sec">Proses teratas</h3><div class="tblwrap" id="procs"><div class="empty">Memuat…</div></div>'+
 '<h3 class="sec">Port listen</h3><div class="tblwrap" id="ports"><div class="empty">Memuat…</div></div>';
 dash();
}
async function dash(){
 let s;try{s=await api('/api/stats')}catch(e){if(view==='dash'&&$('hero'))$('hero').innerHTML='<div><div class="big">Gagal memuat status</div><div class="sub">'+esc(e.message||e)+'</div><div class="row"><button class="btn primary" onclick="dash()">Coba lagi</button><button class="btn" onclick="location.reload()">Refresh panel</button></div></div>';return}
 if(view!=='dash')return;
 $('sideStat').textContent='Server jalan';$('sideHost').textContent=s.hostname+' · '+s.platform;
 const load1=parseFloat(s.load)||0;loadHist.push(load1);if(loadHist.length>60)loadHist.shift();
 $('hero').innerHTML='<span class="dot" style="width:12px;height:12px"></span><div><div class="big">Server jalan</div><div class="sub">'+esc(s.hostname)+' · '+esc(s.platform)+' · '+s.cpus+' core · panel jalan '+esc(s.panelUptime)+'</div></div><div class="spacer"></div><span class="badge">RAM panel '+fmt(s.panelRss)+'</span>';
 const ramUsed=s.memTotal-s.memAvail,ramP=pct(ramUsed,s.memTotal);
 const swapUsed=s.swapTotal-s.swapFree,swapP=pct(swapUsed,s.swapTotal);
 const df=String(s.disk||'').split(/\\s+/);const diskP=parseInt((df[4]||'').replace('%',''))||0;
 const card=(l,v,sub,extra)=>'<div class="card"><div class="lbl">'+l+'</div><div class="val">'+v+'</div><div class="sub">'+sub+'</div>'+(extra||'')+'</div>';
 $('cards').innerHTML=
  card('Load CPU',esc(s.load),s.cpus+' core · 1 / 5 / 15 menit')+
  card('RAM',fmt(s.memAvail)+' bebas','terpakai '+fmt(ramUsed)+' dari '+fmt(s.memTotal)+' ('+ramP+'%)',bar(ramP))+
  card('Swap',s.swapTotal?fmt(s.swapFree)+' bebas':'Tidak ada',s.swapTotal?'terpakai '+fmt(swapUsed)+' dari '+fmt(s.swapTotal)+' ('+swapP+'%)':'swap tidak terdeteksi',s.swapTotal?bar(swapP):'')+
  card('Disk /',(df[3]||'—')+' bebas','terpakai '+(df[2]||'—')+' dari '+(df[1]||'—')+' ('+diskP+'%)',bar(diskP))+
  card('Panel jalan',esc(s.panelUptime),'RAM panel '+fmt(s.panelRss))+
  card('Waktu server',esc(String(s.time||'—').split(' ').slice(0,5).join(' ')),esc(s.time||''));
 drawSpark(s.cpus);
 let h={items:[]};try{h=await api('/api/health')}catch(e){if(view==='dash'&&$('health'))$('health').innerHTML='<div class="empty">Health check gagal: '+esc(e.message||e)+'</div>'}if(view!=='dash')return;
 $('health').innerHTML='<table><tr><th>Layanan</th><th>Alamat</th><th>Status</th><th>Latency</th></tr>'+
  (h.items||[]).map(x=>'<tr><td><b>'+esc(x.name)+'</b></td><td class="mono">'+esc(x.url)+'</td><td>'+(x.code?'<span class="badge">HTTP '+x.code+'</span>':'<span class="badge down">Tidak merespons</span>')+'</td><td>'+(x.ms!=null?x.ms+' ms':'—')+'</td></tr>').join('')+'</table>';
 $('procs').innerHTML=procTable(s.procs);
 $('ports').innerHTML=portTable(s.ports);
}
function drawSpark(cpus){
 const c=$('spark');if(!c)return;const x=c.getContext('2d');const W=c.width,H=c.height;
 x.clearRect(0,0,W,H);const max=Math.max(cpus,Math.max.apply(null,loadHist.concat([1])));
 x.strokeStyle='#2C3137';x.beginPath();x.moveTo(0,H-1);x.lineTo(W,H-1);x.stroke();
 if(loadHist.length<2){$('sparkLbl').textContent='Mengumpulkan data… refresh tiap 15 detik.';return}
 x.strokeStyle='#E3A455';x.lineWidth=2.5;x.beginPath();
 loadHist.forEach((v,i)=>{const px=i/(59)*W,py=H-4-(v/max)*(H-12);i?x.lineTo(px,py):x.moveTo(px,py)});
 x.stroke();x.lineTo((loadHist.length-1)/59*W,H);x.lineTo(0,H);x.closePath();
 x.fillStyle='rgba(227,164,85,.14)';x.fill();
 $('sparkLbl').textContent='Load sekarang '+loadHist[loadHist.length-1].toFixed(2)+' dari '+cpus+' core · '+loadHist.length+' titik data';
}
function procTable(txt){
 const lines=(txt||'').split('\\n').filter(Boolean);if(lines.length<2)return '<div class="empty">Daftar proses tidak terbaca di proot.</div>';
 const rows=lines.slice(1).map(l=>{const p=l.trim().split(/\\s+/);
  return '<tr><td class="mono">'+esc(p[1]||'')+'</td><td>'+esc(p[2]||'')+'%</td><td>'+esc(p[3]||'')+'%</td><td class="mono">'+esc(p.slice(10).join(' '))+'</td></tr>'}).join('');
 return '<table><tr><th>PID</th><th>CPU</th><th>RAM</th><th>Perintah</th></tr>'+rows+'</table>';
}
function portTable(txt){
 const lines=(txt||'').split('\\n').filter(Boolean);
 if(lines.length<2)return '<div class="empty">Port listen tidak terbaca (<span class="mono">ss</span> terbatas di proot).<br>Cek layanan lewat menu Services.</div>';
 const rows=lines.slice(1).map(l=>{const p=l.trim().split(/\\s+/);
  return '<tr><td><span class="badge">'+esc(p[0]||'')+'</span></td><td class="mono">'+esc(p[3]||'')+'</td><td class="mono">'+esc(p.slice(5).join(' '))+'</td></tr>'}).join('');
 return '<table><tr><th>Status</th><th>Alamat lokal</th><th>Proses</th></tr>'+rows+'</table>';
}

/* ---------- Services ---------- */
async function vServices(){
 $('main').innerHTML=head('Services','Layanan yang terdeteksi di Debian')+'<div id="svcList"><div class="card empty">Memeriksa layanan…</div></div>'+
 '<p class="muted" style="margin-top:16px">Install stack/runtime, database manager, dan jadwal cron dikelola dari <b>aplikasi AndroidVPS</b> — panel web hanya memantau + aksi aman yang perintahnya jelas di proot.</p><pre id="svcOut" class="hide"></pre>';
 const d=await api('/api/services');if(view!=='services')return;
 $('svcList').innerHTML='<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(320px,1fr))">'+d.items.map(s=>
  '<div class="card svc"><div class="ic">'+ICONS.services+'</div><div style="flex:1;min-width:150px"><b>'+esc(s.name)+'</b>'+
  '<div class="sub">'+(s.port?'port '+s.port+' · ':'')+esc(s.detail)+'</div></div>'+
  (s.up?'<span class="badge"><span class="dot" style="margin:0"></span>Jalan</span>':(s.installed?'<span class="badge down">Mati</span>':'<span class="badge warn">Tidak terpasang</span>'))+
  '<div style="width:100%">'+(s.actions.length?s.actions.map(a=>'<button class="btn sm" onclick="svcAct(\\''+s.id+'\\',\\''+a+'\\',\\''+esc(s.name)+'\\')">'+a+'</button>').join(''):
   '<span class="muted">Aksi tidak tersedia di panel — pakai aplikasi.</span>')+'</div></div>').join('')+'</div>';
}
async function svcAct(id,action,name){
 if(!confirm(action+' '+name+'?'))return;
 const out=$('svcOut');out.classList.remove('hide');out.textContent='Menjalankan '+action+' '+name+'…';
 const d=await api('/api/service/action',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,action})});
 out.textContent=d.error||d.output||'Selesai.';setTimeout(vServices,1200);
}

/* ---------- Projects ---------- */
async function vProjects(){
 $('main').innerHTML=head('Projects','Proyek yang terdeteksi di folder umum')+'<div id="projList"><div class="card empty">Memindai folder proyek…</div></div>'+
 '<p class="muted" style="margin-top:16px">Buat/edit proyek, vhost, dan health check per proyek dikelola dari <b>aplikasi AndroidVPS</b>. Di panel kamu bisa buka foldernya di File manager atau terminal.</p>';
 const d=await api('/api/projects');if(view!=='projects')return;
 if(!d.items.length){$('projList').innerHTML='<div class="card empty">Belum ada proyek terdeteksi di ~/ , /var/www/html, atau folder projects.</div>';return}
 $('projList').innerHTML='<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(320px,1fr))">'+d.items.map(p=>
  '<div class="card"><div class="lbl">'+esc(p.type)+(p.port?' · port '+p.port:'')+'</div><div class="val" style="font-size:19px">'+esc(p.name)+'</div>'+
  '<div class="sub mono">'+esc(p.path)+'</div><div class="row" style="margin-bottom:0">'+
  '<button class="btn sm" onclick="openInFiles(\\''+esc(p.path)+'\\')">Buka di File</button>'+
  '<button class="btn sm" onclick="openInTerm(\\''+esc(p.path)+'\\')">Terminal di sini</button></div></div>').join('')+'</div>';
}
function openInFiles(p){cur=p;go('files')}
async function openInTerm(p){go('term');await api('/api/exec',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cmd:'cd '+p})});
 const d=await api('/api/stats');$('cwdLbl').textContent=d.cwd+' $';$('cmd').focus()}

/* ---------- File ---------- */
function vFiles(){
 $('main').innerHTML=head('File','File manager Debian — root access, hati-hati')+
 '<div class="card" style="padding:14px 16px"><div class="crumbs" id="crumbs"></div>'+
 '<div class="row" style="margin-bottom:0"><input id="curPath" style="flex:1;min-width:200px" value="'+esc(cur)+'">'+
 '<button class="btn" onclick="list($(\\'curPath\\').value)">Buka</button>'+
 '<button class="btn" onclick="mkdir()">+ Folder</button>'+
 '<label class="btn" style="cursor:pointer">Upload<input type="file" id="upFile" class="hide" onchange="upload(this)"></label>'+
 '<span class="muted" id="upStat"></span></div></div>'+
 '<div class="tblwrap" style="margin-top:14px"><table><thead><tr><th>Nama</th><th>Ukuran</th><th>Diubah</th><th>Aksi</th></tr></thead><tbody id="fileRows"></tbody></table></div>'+
 '<div id="editor" class="hide card" style="margin-top:14px"><div class="lbl">Edit file</div><h3 class="mono" id="editName" style="margin:0 0 12px;font-size:14px"></h3><textarea id="editBody"></textarea>'+
 '<div class="row" style="margin-bottom:0"><button class="btn primary" onclick="save()">Simpan</button>'+
 '<button class="btn" onclick="$(\\'editor\\').classList.add(\\'hide\\')">Tutup</button><span class="muted" id="saveStat"></span></div></div>'+
 '<pre id="tailOut" class="hide" style="margin-top:14px"></pre>';
 list(cur);
}
function crumbs(p){
 const parts=p.split('/').filter(Boolean);let acc='';
 let h='<button onclick="list(\\'/\\')">/</button>';
 for(const part of parts){acc+='/'+part;h+='<span class="muted">›</span><button onclick="list(\\''+acc+'\\')">'+esc(part)+'</button>'}
 $('crumbs').innerHTML=h;
}
async function list(p){
 const d=await api('/api/files?path='+encodeURIComponent(p));
 if(d.error){alert(d.error);return}
 cur=d.path;if($('curPath'))$('curPath').value=cur;crumbs(cur);
 const fi='<span class="ficon"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg></span>';
 const di='<span class="ficon file"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg></span>';
 $('fileRows').innerHTML=d.items.map(f=>'<tr><td>'+(f.dir?fi+'<a onclick="list(\\''+esc(f.path)+'\\')"><b>'+esc(f.name)+'</b></a>':di+esc(f.name))+'</td><td>'+(f.dir?'—':fmt(f.size))+'</td><td class="muted">'+esc(f.mtime)+'</td><td>'+
 (f.dir?'':'<button class="btn sm" onclick="edit(\\''+esc(f.path)+'\\')">Edit</button><button class="btn sm" onclick="tail(\\''+esc(f.path)+'\\')">Tail</button><a class="btn sm" href="/api/download?path='+encodeURIComponent(f.path)+'">Unduh</a>')+
 '<button class="btn sm" onclick="rename(\\''+esc(f.path)+'\\')">Rename</button><button class="btn sm danger" onclick="del(\\''+esc(f.path)+'\\')">Hapus</button></td></tr>').join('')
 ||'<tr><td colspan="4"><div class="empty">Folder kosong.</div></td></tr>';
}
async function edit(p){const d=await api('/api/file?path='+encodeURIComponent(p));
 if(d.error){alert(d.error);return}editPath=p;$('editName').textContent=p;
 $('editBody').value=d.content;$('editor').classList.remove('hide');$('editor').scrollIntoView({behavior:'smooth'})}
async function save(){const d=await api('/api/file/save',{method:'POST',headers:{'Content-Type':'application/json'},
 body:JSON.stringify({path:editPath,content:$('editBody').value})});
 $('saveStat').textContent=d.error||'Tersimpan.';list(cur)}
async function tail(p){const d=await api('/api/tail?path='+encodeURIComponent(p));
 const el=$('tailOut');el.classList.remove('hide');el.innerHTML=ansiHtml(d.error||d.content||'');el.scrollIntoView({behavior:'smooth'})}
async function mkdir(){const n=prompt('Nama folder baru di '+cur);if(!n)return;
 const d=await api('/api/mkdir',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path:cur+'/'+n})});
 if(d.error)alert(d.error);list(cur)}
async function rename(p){const n=prompt('Nama baru:',p.split('/').pop());if(!n)return;
 const d=await api('/api/rename',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({from:p,to:p.replace(/[^/]+$/,n)})});
 if(d.error)alert(d.error);list(cur)}
async function del(p){if(!confirm('Hapus permanen '+p+' ?'))return;
 const d=await api('/api/delete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path:p})});
 if(d.error)alert(d.error);list(cur)}
async function upload(inp){const f=inp.files[0];if(!f)return;const st=$('upStat');st.textContent='Upload '+f.name+'…';
 const r=await fetch('/api/upload?path='+encodeURIComponent(cur)+'&name='+encodeURIComponent(f.name),{method:'POST',body:f});
 const d=await r.json();st.textContent=d.error||('Upload selesai: '+f.name);inp.value='';list(cur)}

/* ---------- Terminal ---------- */
function vTerm(){
 $('main').innerHTML='<div class="termhead"><h2>Terminal</h2><span class="sub2">Debian · bash</span><div class="spacer"></div><span class="badge"><span class="dot" style="margin:0"></span>Panel online</span></div>'+
 '<div class="card" style="padding:14px;background:#050607"><pre id="termOut" style="font-size:'+termFont+'px"></pre>'+
 '<div class="row" style="margin-bottom:0"><span class="prompt" id="cwdLbl" style="color:#77C98B">/root $</span>'+
 '<input id="cmd" style="flex:1;min-width:200px" placeholder="Type a command" autocomplete="off" onkeydown="termKey(event)">'+
 '<button class="btn primary" onclick="execCmd()">Kirim</button></div>'+
 '<div class="keys">'+
 '<button onclick="termExtra(\\'esc\\')">Esc</button><button onclick="termExtra(\\'tab\\')">Tab</button>'+
 '<button onclick="termExtra(\\'ctrll\\')">Ctrl L</button><button onclick="termExtra(\\'ctrlz\\')">Ctrl Z</button>'+
 '<button onclick="termExtra(\\'ctrld\\')">Ctrl D</button><button onclick="termExtra(\\'ctrlc\\')">Ctrl C</button>'+
 '<button onclick="termExtra(\\'up\\')">↑</button><button onclick="termExtra(\\'down\\')">↓</button>'+
 '<button onclick="termFontCh(-1)">A-</button><button onclick="termFontCh(1)">A+</button>'+
 '</div></div>'+
 '<p class="muted" style="margin-top:14px">Command runner, bukan PTY penuh: warna ANSI dirender, cd persisten, timeout 30 detik. Program interaktif (nano, top) pakai terminal aplikasi AndroidVPS atau SSH. Ctrl Z/D tidak bisa menghentikan proses di mode ini.</p>';
 


api('/api/stats').then(s=>{if($('cwdLbl'))$('cwdLbl').textContent=s.cwd+' $'});
 setTimeout(()=>$('cmd')&&$('cmd').focus(),50);
}
function termPrint(html){const out=$('termOut');out.innerHTML+=html;out.scrollTop=out.scrollHeight}
function termFontCh(d){termFont=Math.min(20,Math.max(10,termFont+d));const o=$('termOut');if(o)o.style.fontSize=termFont+'px'}
function termExtra(k){
 const inp=$('cmd');
 if(k==='ctrll'){$('termOut').innerHTML='';return}
 if(k==='ctrlc'){
   if(termAbort){termAbort.abort();termPrint(ansiHtml('\\x1b[31m^C perintah dibatalkan\\x1b[0m\\n'))}
   else{inp.value='';termPrint('^C\\n')}
   return;
 }
 if(k==='ctrlz'||k==='ctrld'){termPrint(ansiHtml('\\x1b[33mCtrl '+(k==='ctrlz'?'Z':'D')+' tidak tersedia di command runner (bukan PTY).\\x1b[0m\\n'));return}
 if(k==='esc'){inp.value='';return}
 if(k==='up'||k==='down'){
   if(!termHist.length)return;
   termHistIdx=k==='up'?Math.max(0,termHistIdx-1):Math.min(termHist.length,termHistIdx+1);
   inp.value=termHist[termHistIdx]||'';return;
 }
 if(k==='tab'){
   const v=inp.value;const known=['ls ','cd ','cat ','tail ','systemctl ','service ','nginx ','node ','npm ','git ','curl ','df ','free ','ps ','mkdir ','rm ','cp ','mv ','chmod ','chown ','apt ','ping ','ss ','netstat '];
   const hit=known.filter(x=>x.startsWith(v)&&x!==v);
   if(hit.length===1)inp.value=hit[0];
   else if(hit.length>1)termPrint(esc(hit.join('  '))+'\\n');
   inp.focus();return;
 }
}
function termKey(e){
 if(e.key==='Enter'){execCmd();return}
 if(e.key==='ArrowUp'){e.preventDefault();termExtra('up');return}
 if(e.key==='ArrowDown'){e.preventDefault();termExtra('down');return}
 if(e.key==='Tab'){e.preventDefault();termExtra('tab');return}
 if(e.key==='Escape'){termExtra('esc');return}
 if(e.ctrlKey&&e.key.toLowerCase()==='l'){e.preventDefault();termExtra('ctrll');return}
 if(e.ctrlKey&&e.key.toLowerCase()==='c'&&!window.getSelection().toString()){e.preventDefault();termExtra('ctrlc');return}
}
async function execCmd(){
 const inp=$('cmd');const cmd=inp.value.trim();if(!cmd)return;inp.value='';
 termHist.push(cmd);termHistIdx=termHist.length;
 termPrint('<span style="color:#77C98B">'+esc($('cwdLbl').textContent)+'</span> '+esc(cmd)+'\\n');
 termAbort=new AbortController();
 try{
  const r=await fetch('/api/exec',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cmd}),signal:termAbort.signal});
  const d=await r.json();
  termPrint(ansiHtml((d.output||d.error||'')+'\\n'));
  $('cwdLbl').textContent=(d.cwd||'')+' $';
 }catch(e){ if(e.name!=='AbortError')termPrint(ansiHtml('\\x1b[31m'+e.message+'\\x1b[0m\\n')); }
 termAbort=null;
}

/* ---------- Tunnel ---------- */
async function vTunnel(){
 $('main').innerHTML=head('Tunnel','Cloudflare Tunnel dari aplikasi AndroidVPS')+'<div id="tunBox"><div class="card empty">Memeriksa cloudflared…</div></div>';
 const d=await api('/api/tunnel');if(view!=='tunnel')return;
 $('tunBox').innerHTML=
 '<div class="card hero"><span class="dot'+(d.up?'':' down')+'" style="width:12px;height:12px"></span><div><div class="big">cloudflared '+(d.up?'jalan':'tidak jalan')+'</div>'+
 '<div class="sub">'+esc(d.detail)+'</div></div><div class="spacer"></div>'+
 (d.up?'<span class="badge">Terhubung</span>':'<span class="badge down">Mati</span>')+'</div>'+
 '<div class="grid"><div class="card"><div class="lbl">Route panel ini</div><div class="val" style="font-size:18px">hostname kamu → localhost:8091</div>'+
 '<div class="sub">Di aplikasi AndroidVPS → Tunnel, tambah route hostname (mis. panel.domainkamu) ke <span class="mono">http://localhost:8091</span>, lalu buka hostname itu dari browser PC.</div></div>'+
 '<div class="card"><div class="lbl">Alamat panel lokal</div><div class="val mono" style="font-size:17px" id="localAddr">'+esc(location.origin)+'</div>'+
 '<div class="sub">Alamat yang sedang kamu pakai sekarang.</div><div class="row" style="margin-bottom:0"><button class="btn sm" onclick="copyAddr()">Salin alamat</button><span class="muted" id="copyStat"></span></div></div></div>'+
 '<p class="muted" style="margin-top:16px">Token tunnel dan edit route Cloudflare dikelola dari <b>aplikasi AndroidVPS</b> — panel web tidak menampilkan token apa pun.</p>';
}
function copyAddr(){navigator.clipboard&&navigator.clipboard.writeText(location.origin);$('copyStat').textContent='Tersalin.'}

/* ---------- Settings ---------- */
async function vSettings(){
 $('main').innerHTML=head('Settings','Token, info panel, dan aksi panel')+
 '<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(320px,1fr))">'+
 '<div class="card"><div class="lbl">Ganti token panel</div>'+
 '<label class="muted">Token lama</label><input id="oldTok" type="password" style="width:100%;margin:6px 0 12px">'+
 '<label class="muted">Token baru (min. 8 karakter)</label><input id="newTok" type="password" style="width:100%;margin:6px 0 14px">'+
 '<button class="btn primary" onclick="changeToken()">Simpan token baru</button><div class="muted" id="tokStat" style="margin-top:10px"></div></div>'+
 '<div class="card"><div class="lbl">Info</div><dl class="kv" id="infoKv"><dt>Memuat…</dt><dd></dd></dl></div>'+
 '<div class="card"><div class="lbl">Panel</div><div class="sub" style="margin-bottom:14px">Restart panel untuk menerapkan token baru. Panel jalan lagi otomatis lewat watchdog start.sh.</div>'+
 '<div class="row" style="margin:0"><button class="btn" onclick="panelAct(\\'restart\\')">Restart panel</button>'+
 '<button class="btn danger" onclick="panelAct(\\'stop\\')">Stop panel</button></div><div class="muted" id="panelStat" style="margin-top:10px"></div></div>'+
 '<div class="card"><div class="lbl">Di aplikasi AndroidVPS</div><div class="sub">Install stack/runtime, backup, battery/Wi-Fi lock, update APK, dan database manager hanya bisa dari aplikasi — panel web tidak punya kontrol Android.</div>'+
 '<form method="POST" action="/logout" style="margin-top:14px"><button class="btn">Keluar dari panel</button></form></div></div>';
 const d=await api('/api/settings/info');if(view!=='settings')return;
 $('infoKv').innerHTML='<dt>Versi panel</dt><dd>'+esc(d.panelVersion)+'</dd><dt>Node</dt><dd>'+esc(d.node)+'</dd>'+
 '<dt>Sistem</dt><dd>'+esc(d.os)+'</dd><dt>Port panel</dt><dd>'+d.port+'</dd><dt>Panel jalan</dt><dd>'+esc(d.uptime)+'</dd><dt>RAM panel</dt><dd>'+fmt(d.rss)+'</dd>';
}
async function changeToken(){
 const d=await api('/api/settings/token',{method:'POST',headers:{'Content-Type':'application/json'},
 body:JSON.stringify({old:$('oldTok').value,new:$('newTok').value})});
 $('tokStat').textContent=d.error||'Token baru tersimpan. Restart panel supaya berlaku, lalu login pakai token baru.';
}
async function panelAct(a){
 if(!confirm((a==='restart'?'Restart':'Stop')+' panel sekarang?'))return;
 $('panelStat').textContent='Mengirim perintah…';
 try{await api('/api/panel/'+a,{method:'POST'})}catch(e){}
 $('panelStat').textContent=a==='restart'?'Panel restart, tunggu beberapa detik lalu refresh halaman.':'Panel dimatikan. Watchdog start.sh bisa menyalakannya lagi; stop permanen pakai bash ~/panel/stop.sh di terminal aplikasi.';
}

/* ===== v1.2 UI: tabs services, projects CRUD, settings lengkap, animasi ===== */
function switchHtml(id,label){return '<label class="switch" aria-label="'+esc(label||id)+'"><input type="checkbox" id="'+id+'"><span class="track"></span></label>'}
function toast(msg, bad){
  let t=$('toast'); if(!t){t=document.createElement('div');t.id='toast';document.body.appendChild(t)}
  t.textContent=msg; t.className='show'+(bad?' bad':'');
  clearTimeout(t._h); t._h=setTimeout(()=>{t.className=''},3200);
}
function modal(html){
  closeModal();
  const m=document.createElement('div'); m.id='modalWrap'; m.className='modalwrap';
  m.innerHTML='<div class="modal card">'+html+'</div>';
  m.addEventListener('click',e=>{if(e.target===m)closeModal()});
  document.body.appendChild(m);
  const inp=m.querySelector('input,textarea,select'); if(inp)inp.focus();
}
function closeModal(){const m=$('modalWrap'); if(m)m.remove()}
function showLog(title,text){modal('<h3 style="margin:0 0 10px">'+esc(title||'Log')+'</h3><pre>'+ansiHtml(text||'(log kosong)')+'</pre><div class="row" style="margin-bottom:0"><button class="btn" onclick="closeModal()">Tutup</button></div>')}
function typedConfirm(title, name, btnLabel, onOk){
  modal('<h3 style="margin:0 0 10px">'+esc(title)+'</h3><p class="muted">Ketik <b>'+esc(name)+'</b> untuk konfirmasi. Aksi ini tidak bisa dibatalkan.</p>'+
  '<input id="tcIn" style="width:100%" placeholder="'+esc(name)+'"><div class="row" style="margin-bottom:0">'+
  '<button class="btn danger" id="tcOk">'+esc(btnLabel)+'</button><button class="btn" onclick="closeModal()">Batal</button></div>');
  $('tcOk').onclick=()=>{ if($('tcIn').value!==name){toast('Nama tidak cocok',true);return} closeModal(); onOk(); };
}
function skel(n){let h='';for(let i=0;i<(n||3);i++)h+='<div class="card skel"><div class="skline w40"></div><div class="skline w80"></div><div class="skline w60"></div></div>';return '<div class="grid">'+h+'</div>'}
function tabsHtml(tabs, active, fn){
  return '<div class="tabs">'+tabs.map(t=>'<button class="'+(t[0]===active?'on':'')+'" onclick="'+fn+'(this.dataset.t)" data-t="'+t[0]+'">'+t[1]+'</button>').join('')+'</div>';
}
async function post(p, body){return api(p,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})})}
function spinBtn(btn, on){ if(!btn)return; btn.disabled=!!on; btn.classList.toggle('loading',!!on); }

/* ---------- Dashboard ringkasan ---------- */
const _vDashOrig=vDash;
vDash=async function(){
  await _vDashOrig();
  const sec=document.createElement('div'); sec.id='sumSec';
  sec.innerHTML='<h3 class="sec">Ringkasan</h3>'+skel(4);
  const main=$('main'); main.insertBefore(sec, main.children[3]||null);
  try{
    const s=await api('/api/summary'); if(view!=='dash')return;
    const card=(l,v,sub)=>'<div class="card fadeup"><div class="lbl">'+l+'</div><div class="val" style="font-size:20px">'+v+'</div><div class="sub">'+sub+'</div></div>';
    sec.innerHTML='<h3 class="sec">Ringkasan</h3><div class="grid">'+
      card('Services',s.servicesUp+' / '+s.servicesTotal+' jalan', s.servicesDown.length?'mati: '+esc(s.servicesDown.join(', ')):'semua yang terpasang jalan')+
      card('Projects',s.projectsRunning+' jalan',s.projects+' project terdaftar/terdeteksi')+
      card('Schedules',s.schedules+' job aktif','cron panel + aplikasi')+
      card('Tunnel',s.tunnelUp?'cloudflared jalan':'cloudflared mati',s.tunnelUp?'route publik bisa jalan':'nyalakan dari aplikasi')+
      '</div>'+
      (s.topDisk.length?'<h3 class="sec">Disk project terbesar</h3><div class="tblwrap"><table><tr><th>Project</th><th>Ukuran</th></tr>'+
        s.topDisk.map(x=>'<tr><td><b>'+esc(x.name)+'</b></td><td>'+fmt(x.disk)+'</td></tr>').join('')+'</table></div>':'')+
      (s.panelLog?'<h3 class="sec">Log panel terakhir</h3><pre>'+ansiHtml(s.panelLog)+'</pre>':'');
  }catch(e){ sec.innerHTML=''; }
};

/* ---------- Services tabs ---------- */
let svcTab='services';
function svcTabGo(t){svcTab=t;vServices()}
vServices=async function(){
  $('main').innerHTML=head('Services','Layanan, database, jadwal, dan runtime di Debian')+
    tabsHtml([['services','Services'],['databases','Databases'],['schedules','Schedules'],['runtimes','Runtimes']],svcTab,'svcTabGo')+
    '<div id="svcBody">'+skel(4)+'</div><pre id="svcOut" class="hide"></pre>';
  ({services:svcMain,databases:svcDatabases,schedules:svcSchedules,runtimes:svcRuntimes}[svcTab])();
};
async function svcMain(){
  const d=await api('/api/services'); if(view!=='services'||svcTab!=='services')return;
  $('svcBody').innerHTML='<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(320px,1fr))">'+d.items.map((s,i)=>
    '<div class="card svc fadeup" style="animation-delay:'+(i*40)+'ms"><div class="ic">'+ICONS.services+'</div><div style="flex:1;min-width:150px"><b>'+esc(s.name)+'</b>'+
    '<div class="sub">'+(s.port?'port '+s.port+' · ':'')+esc(s.detail)+'</div></div>'+
    (s.up?'<span class="badge"><span class="dot" style="margin:0"></span>Jalan</span>':(s.installed?'<span class="badge down">Mati</span>':'<span class="badge warn">Tidak terpasang</span>'))+
    '<div style="width:100%">'+(s.actions.length?s.actions.map(a=>'<button class="btn sm" data-id="'+s.id+'" data-a="'+a+'" data-n="'+esc(s.name)+'" onclick="svcAct2(this)">'+a+'</button>').join(''):
     '<span class="muted">Aksi tidak tersedia di panel — pakai aplikasi.</span>')+'</div></div>').join('')+'</div>'+
    '<p class="muted" style="margin-top:16px">Start/stop stack penuh + supervisor dikelola aplikasi AndroidVPS (foreground service). Panel: pantau + aksi aman per layanan.</p>';
}
async function svcAct2(btn){
  if(!confirm(btn.dataset.a+' '+btn.dataset.n+'?'))return;
  spinBtn(btn,true);
  const out=$('svcOut'); out.classList.remove('hide'); out.textContent='Menjalankan…';
  const d=await post('/api/service/action',{id:btn.dataset.id,action:btn.dataset.a});
  out.textContent=d.error||d.output||'Selesai.'; toast(d.error||'Selesai',!!d.error);
  setTimeout(vServices,1200);
}
async function svcDatabases(){
  const d=await api('/api/databases'); if(view!=='services'||(svcTab!=='databases'&&svcTab13!=='databases'))return;
  const block=(key,title,port)=>{
    const e=d[key];
    if(!e.installed)return '<div class="card fadeup"><div class="lbl">'+title+'</div><div class="sub">Tidak terpasang. Install dari aplikasi: Services → Runtimes.</div></div>';
    return '<div class="card fadeup"><div class="lbl">'+title+' · port '+port+'</div>'+
      (e.up?'<span class="badge"><span class="dot" style="margin:0"></span>Jalan</span>':'<span class="badge down">Tidak merespons</span>')+
      (e.error?'<div class="sub">'+esc(e.error)+'</div>':'')+
      '<h4 style="margin:16px 0 8px">Database</h4>'+
      (e.databases.length?e.databases.map(n=>'<div class="row" style="margin:6px 0"><span class="mono" style="flex:1">'+esc(n)+'</span>'+
        '<button class="btn sm" onclick="dbDetail(\\''+key+'\\',\\''+esc(n)+'\\')">Detail</button><button class="btn sm danger" data-e="'+key+'" data-n="'+esc(n)+'" onclick="dbDrop(this)">Drop</button></div>').join('')
        :'<div class="muted">Belum ada database aplikasi.</div>')+
      '<h4 style="margin:16px 0 8px">User</h4><div class="muted mono">'+(e.users.length?esc(e.users.join(', ')):'—')+'</div>'+
      '<div class="row" style="margin-bottom:0"><input id="dbNew-'+key+'" placeholder="nama database baru" style="flex:1;min-width:160px">'+
      '<button class="btn primary" data-e="'+key+'" onclick="dbCreate(this)">Buat database + user</button></div>'+
      '<div class="muted" id="dbStat-'+key+'" style="margin-top:10px"></div></div>';
  };
  $('svcBody').innerHTML='<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(340px,1fr))">'+
    block('mariadb','MariaDB',3306)+block('postgresql','PostgreSQL',5432)+'</div>'+
    '<p class="muted" style="margin-top:16px">Password user baru digenerate dan ditampilkan <b>sekali</b> di sini, tidak disimpan panel. Kredensial admin dibaca dari file config lokal aplikasi, tidak pernah ditampilkan.</p>';
}
async function dbCreate(btn){
  const engine=btn.dataset.e, name=$('dbNew-'+engine).value.trim();
  if(!name){toast('Isi nama database dulu',true);return}
  if(!confirm('Buat database + user "'+name+'" di '+engine+'?'))return;
  spinBtn(btn,true);
  const d=await post('/api/databases/create',{engine,name});
  spinBtn(btn,false);
  if(d.error){toast(d.error,true);return}
  modal('<h3 style="margin:0 0 10px">Database dibuat</h3><p class="muted">Simpan sekarang, password tidak ditampilkan lagi:</p>'+
    '<pre>'+esc(d.url)+'</pre><div class="row" style="margin-bottom:0">'+
    '<button class="btn primary" onclick="navigator.clipboard&&navigator.clipboard.writeText(this.dataset.u);toast(\\'URL tersalin\\')" data-u="'+esc(d.url)+'">Salin connection URL</button>'+
    '<button class="btn" onclick="closeModal();vServices()">Tutup</button></div>');
}
function dbDrop(btn){
  const engine=btn.dataset.e, name=btn.dataset.n;
  typedConfirm('Drop database '+name+' di '+engine+'?', name, 'Drop permanen', async()=>{
    const d=await post('/api/databases/drop',{engine,name,confirm:name});
    toast(d.error||'Database di-drop',!!d.error); vServices();
  });
}
const CRON_PRESETS=[['Tiap menit','* * * * *'],['Tiap 5 menit','*/5 * * * *'],['Tiap jam','0 * * * *'],
  ['Harian 03:00','0 3 * * *'],['Senin 03:00','0 3 * * 1'],['Tanggal 1 03:00','0 3 1 * *']];
async function svcSchedules(){
  const d=await api('/api/schedules'); if(view!=='services'||(svcTab!=='schedules'&&svcTab13!=='schedules'))return;
  const jobCard=j=>'<div class="card fadeup" style="margin-bottom:12px"><div class="svc"><div style="flex:1;min-width:200px"><b>'+esc(j.name)+'</b>'+
    '<div class="sub mono">'+esc(j.schedule)+' · '+esc(j.cwd||'/root')+'</div><div class="sub mono">'+esc(j.command)+'</div></div>'+
    (j.enabled?'<span class="badge"><span class="dot" style="margin:0"></span>Aktif</span>':'<span class="badge warn">Pause</span>')+'</div>'+
    '<div class="row" style="margin-bottom:0">'+
    '<button class="btn sm" data-id="'+j.id+'" onclick="schedRun(this)">Run now</button>'+
    '<button class="btn sm" data-id="'+j.id+'" onclick="schedLog(this)">Log</button>'+
    '<label class="switch" aria-label="Job aktif"><input type="checkbox" data-id="'+j.id+'" '+(j.enabled?'checked':'')+' onchange="schedToggle(this)"><span class="track"></span></label>'+
    '<button class="btn sm" data-id="'+j.id+'" onclick="schedEdit(this)">Edit</button>'+
    '<button class="btn sm danger" data-id="'+j.id+'" data-n="'+esc(j.name)+'" onclick="schedDel(this)">Hapus</button></div></div>';
  window._schedJobs=d.items;
  $('svcBody').innerHTML=
    (d.cronInstalled?'':'<div class="card" style="margin-bottom:12px"><span class="badge warn">cron belum terpasang</span><div class="sub">Job tersimpan di panel; install cron dari aplikasi (Services → Schedules, job pertama) supaya jalan terjadwal. Run now tetap bisa.</div></div>')+
    '<div class="row" style="margin-top:0"><button class="btn primary" onclick="schedForm()">+ Job baru</button></div>'+
    (d.items.length?d.items.map(jobCard).join(''):'<div class="card empty">Belum ada job panel.</div>')+
    (d.apkJobs.length?'<h3 class="sec">Job dari aplikasi (read-only di panel)</h3><div class="tblwrap"><table><tr><th>File</th><th>Jadwal</th></tr>'+
      d.apkJobs.map(j=>'<tr><td class="mono">'+esc(j.name)+'</td><td class="mono">'+esc(j.schedule)+'</td></tr>').join('')+'</table></div>':'')+
    '<pre id="schedOut" class="hide" style="margin-top:14px"></pre>';
}
function schedForm(job){
  job=job||{};
  modal('<h3 style="margin:0 0 14px">'+(job.id?'Edit job':'Job baru')+'</h3>'+
  '<label class="muted">Nama</label><input id="scName" style="width:100%;margin:6px 0 12px" value="'+esc(job.name||'')+'">'+
  '<label class="muted">Preset</label><div class="row">'+CRON_PRESETS.map(p=>'<button class="btn sm" data-s="'+p[1]+'" onclick="document.getElementById(\\'scSched\\').value=this.dataset.s">'+p[0]+'</button>').join('')+'</div>'+
  '<label class="muted">Jadwal cron (menit jam tanggal bulan weekday)</label><input id="scSched" class="mono" style="width:100%;margin:6px 0 12px" value="'+esc(job.schedule||'0 3 * * *')+'">'+
  '<label class="muted">Command</label><input id="scCmd" class="mono" style="width:100%;margin:6px 0 12px" value="'+esc(job.command||'')+'" placeholder="php artisan schedule:run">'+
  '<label class="muted">Folder kerja</label><input id="scCwd" class="mono" style="width:100%;margin:6px 0 14px" value="'+esc(job.cwd||'/root')+'">'+
  '<div class="row" style="margin-bottom:0"><button class="btn primary" id="scSave">Simpan</button>'+
  '<button class="btn" onclick="closeModal()">Batal</button></div>');
  $('scSave').onclick=async()=>{
    const d=await post('/api/schedules/save',{id:job.id||'',name:$('scName').value,schedule:$('scSched').value,
      command:$('scCmd').value,cwd:$('scCwd').value,enabled:job.enabled!==false});
    if(d.error){toast(d.error,true);return}
    closeModal(); toast('Job tersimpan'+(d.sync&&d.sync.note?' — '+d.sync.note:'')); vServices();
  };
}
function schedEdit(btn){schedForm((window._schedJobs||[]).find(j=>j.id===btn.dataset.id))}
async function schedToggle(btn){
  const j=(window._schedJobs||[]).find(x=>x.id===btn.dataset.id); if(!j)return;
  btn.disabled=true;
  const d=await post('/api/schedules/save',Object.assign({},j,{enabled:btn.checked}));
  toast(d.error||(j.enabled?'Job di-pause':'Job aktif lagi'),!!d.error); vServices();
}
async function schedRun(btn){
  spinBtn(btn,true);
  const d=await post('/api/schedules/run',{id:btn.dataset.id});
  spinBtn(btn,false);
  const out=$('schedOut'); out.classList.remove('hide');
  out.innerHTML=ansiHtml(d.error||d.output||'(tidak ada output)'); out.scrollIntoView({behavior:'smooth'});
}
async function schedLog(btn){
  const d=await api('/api/schedules/log?id='+encodeURIComponent(btn.dataset.id));
  const out=$('schedOut'); out.classList.remove('hide'); out.innerHTML=ansiHtml(d.content||'');
  out.scrollIntoView({behavior:'smooth'});
}
function schedDel(btn){
  if(!confirm('Hapus job "'+btn.dataset.n+'"?'))return;
  post('/api/schedules/delete',{id:btn.dataset.id}).then(d=>{toast(d.error||'Job dihapus',!!d.error);vServices()});
}
async function svcRuntimes(){
  const d=await api('/api/runtimes'); if(view!=='services'||svcTab!=='runtimes')return;
  $('svcBody').innerHTML='<div class="tblwrap fadeup"><table><tr><th>Runtime</th><th>Versi</th><th>Path</th><th>Status</th></tr>'+
    d.items.map(r=>'<tr><td><b>'+esc(r.name)+'</b></td><td class="mono">'+esc(r.version||'—')+'</td><td class="mono muted">'+esc(r.path||'')+'</td>'+
    '<td>'+(r.installed?'<span class="badge">Terpasang</span>':'<span class="badge warn">Belum</span>')+'</td></tr>').join('')+'</table></div>'+
    '<p class="muted" style="margin-top:16px">Install/hapus/ganti default runtime (PHP 8.1–8.6, Node 18–24, Go, Python, Caddy, MariaDB, PostgreSQL, OpenSSH, Supervisor) dari <b>aplikasi</b>: Services → Runtimes. Panel menampilkan yang benar-benar terdeteksi di Debian.</p>';
}

/* ---------- Projects CRUD ---------- */
let projCache=[];
vProjects=async function(){
  $('main').innerHTML=head('Projects','Buat, jalanin, dan kelola project dari panel')+
    '<div class="row" style="margin-top:0"><button class="btn primary" onclick="projForm()">+ Project baru</button>'+
    '<a class="btn" href="/api/projects/manifest">Export manifest</a>'+
    '<label class="btn" style="cursor:pointer">Import manifest<input type="file" accept=".json" class="hide" onchange="projImport(this)"></label>'+
    '<span class="muted" id="projStat"></span></div><div id="projList">'+skel(4)+'</div>';
  const d=await api('/api/projects/list'); if(view!=='projects')return;
  projCache=d.items; window._nextPort=d.nextPort;
  if(!d.items.length){$('projList').innerHTML='<div class="card empty">Belum ada project. Tap <b>+ Project baru</b>.</div>';return}
  $('projList').innerHTML='<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(340px,1fr))">'+d.items.map((p,i)=>{
    const health=p.health?(p.health.code?'<span class="badge">HTTP '+p.health.code+' · '+p.health.ms+' ms</span>':'<span class="badge down">Port tidak merespons</span>'):'';
    return '<div class="card fadeup" style="animation-delay:'+(i*40)+'ms"><div class="lbl">'+esc(p.runtime)+' · '+esc(p.mode)+(p.port?' · port '+p.port:'')+
    (p.source==='detected'?' · terdeteksi':'')+'</div>'+
    '<div class="val" style="font-size:19px">'+esc(p.name)+'</div><div class="sub mono">'+esc(p.path)+'</div>'+
    '<div class="row" style="margin:10px 0 0">'+(p.running?'<span class="badge"><span class="dot" style="margin:0"></span>Jalan · PID '+p.pid+'</span>':'<span class="badge down">Berhenti</span>')+health+
    (p.disk!=null?'<span class="badge warn">'+fmt(p.disk)+'</span>':'')+'</div>'+
    '<div class="row" style="margin-bottom:0">'+
    (p.source==='detected'
      ? '<button class="btn sm primary" data-p="'+esc(p.path)+'" onclick="projAdopt(this)">Adopsi ke panel</button>'
      : (p.running
        ? '<button class="btn sm" data-id="'+p.id+'" data-a="restart" onclick="projAct(this)">Restart</button><button class="btn sm danger" data-id="'+p.id+'" data-a="stop" onclick="projAct(this)">Stop</button>'
        : '<button class="btn sm primary" data-id="'+p.id+'" data-a="start" onclick="projAct(this)">Start</button>')+
        '<button class="btn sm" data-id="'+p.id+'" onclick="projEdit(this)">Edit</button>'+
        '<button class="btn sm" data-slug="'+esc(p.slug)+'" onclick="projLog(this)">Log</button>'+
        ((p.runtime==='static'||p.runtime==='php')?'<button class="btn sm" data-id="'+p.id+'" onclick="projVhost(this)">Vhost</button>':'')+
        '<button class="btn sm danger" data-id="'+p.id+'" onclick="projDel(this)">Hapus</button>')+
    '<button class="btn sm" data-p="'+esc(p.path)+'" onclick="openInFiles(this.dataset.p)">File</button>'+
    '<button class="btn sm" data-p="'+esc(p.path)+'" onclick="openInTerm(this.dataset.p)">Terminal</button>'+
    '</div></div>'}).join('')+'</div><pre id="projOut" class="hide" style="margin-top:14px"></pre>'+
    '<p class="muted" style="margin-top:16px">Manifest panel format field-nya sama dengan APK, tapi file APK ada di app storage (tidak terjangkau dari Debian) — project aplikasi muncul sebagai "terdeteksi" dan bisa diadopsi. Vhost ditulis ke ~/panel/vhosts, dan ke /etc/nginx/conf.d bila nginx ada.</p>';
};
function pjChips(items,sel,fn){
  return '<div class="chiprow">'+items.map(function(it){
    const v=typeof it==='string'?it:it[0],label=typeof it==='string'?it:it[1];
    return '<button type="button" class="choicechip'+(sel===v?' sel':'')+'" onclick="'+fn+'(\\''+v+'\\')">'+esc(label)+'</button>'}).join('')+'</div>';
}
function pjModes(rt){return rt==='php'?[['site','Site'],['direct','Direct']]:rt==='static'?[['site','Site']]:
  rt==='node'?[['direct','Direct'],['pm2','PM2']]:rt==='worker'?[['supervisor','Supervisor']]:[['direct','Direct']]}
function pjDefaultMode(rt){return rt==='php'||rt==='static'?'site':rt==='worker'?'supervisor':'direct'}
function pjDefaultCmd(rt,mode){return rt==='node'?'node server.js':rt==='python'?'python3 app.py':rt==='go'?'go run .':
  rt==='php'&&mode==='direct'?'php -S 0.0.0.0:{port} -t {webroot}':''}
async function projForm(p){
  const isEdit=!!(p&&p.id);
  const fd=window._pjFormData||await api('/api/projects/form-data').catch(function(){return{nextPort:8081,versions:{},pm2:false,sharedReady:false}});
  window._pjFormData=fd;
  window._pj={id:isEdit?p.id:null,name:isEdit?p.name:'',runtime:isEdit?p.runtime:'php',
    storage:isEdit?(p.storage||'internal'):'internal',version:isEdit?(p.version||''):'',
    mode:isEdit?(p.mode||pjDefaultMode(p.runtime)):pjDefaultMode('php'),
    port:isEdit?(p.port||''):fd.nextPort,webRoot:isEdit?(p.webRoot||'.'):'public',
    command:isEdit?(p.command||''):'',gitUrl:'',error:'',suggestion:0};
  pjRender();
}
function pjSet(k,v){const st=window._pj;st[k]=v;st.error='';
  if(k==='runtime'){st.mode=pjDefaultMode(v);st.webRoot=v==='php'?'public':'.';st.command='';
    const vers=(window._pjFormData.versions||{})[v]||[];st.version=vers[vers.length-1]||''}
  pjRender()}
function pjUseSuggestion(){window._pj.port=window._pj.suggestion;window._pj.error='';pjRender()}
function pjRender(){
  const st=window._pj,fd=window._pjFormData,isEdit=!!st.id;
  const rtLabels={php:'PHP',go:'Go',static:'Static',worker:'Worker',node:'Node.js',python:'Python'};
  const vers=(fd.versions||{})[st.runtime]||[];
  const needsVersion=st.runtime!=='static'&&st.runtime!=='worker';
  const modes=pjModes(st.runtime);
  let h='<h3 style="margin:0 0 14px">'+(isEdit?'Edit project':'New project')+'</h3>';
  h+='<div class="lbl">NAME</div><input id="pjName" style="width:100%;margin:6px 0 12px" placeholder="my-laravel-app" value="'+esc(st.name)+'">';
  h+='<div class="lbl">RUNTIME</div>';
  if(isEdit)h+='<div style="margin:6px 0 4px"><b>'+esc(rtLabels[st.runtime]||st.runtime)+'</b> <span class="muted mono">'+esc((projCache.find(function(x){return x.id===st.id})||{}).path||'')+'</span></div>'+
    '<p class="muted">Runtime and folder cannot change. Create a new project for a different runtime.</p>';
  else h+=pjChips(Object.keys(rtLabels).map(function(k){return[k,rtLabels[k]]}),st.runtime,'pjSetRt');
  h+='<div class="lbl">LOCATION</div>';
  if(isEdit)h+='<div style="margin:6px 0 12px">'+esc(st.storage==='shared'?'Shared storage':'App storage')+'</div>';
  else{h+=pjChips([['internal','App storage'],['shared','Shared storage']],st.storage,'pjSetStorage');
    h+='<p class="muted">'+(st.storage==='shared'
      ?'Files live in /mnt/projects/&lt;folder&gt;. Visible to file managers, ADB, and Git clients on the phone.'+
       (fd.sharedReady?'':' <span class="errtxt">Allow all-files access so Debian can read and write the shared folder (di aplikasi).</span>')
      :'Files live inside Debian at /root/projects/&lt;folder&gt;.')+'</p>'}
  if(needsVersion){h+='<div class="lbl">VERSION</div>';
    if(!vers.length)h+='<p class="errtxt">No '+esc(rtLabels[st.runtime])+' version installed. Add one in Services → Runtimes.</p>';
    else h+=pjChips(vers,st.version,'pjSetVersion');
    if(st.runtime==='php'&&st.mode==='site')h+='<p class="muted">Site mode uses the default PHP-FPM version; change it in Runtimes.</p>'}
  if(modes.length>1){h+='<div class="lbl">PROCESS MODE</div>'+pjChips(modes,st.mode,'pjSetMode');
    if(st.mode==='pm2'&&!fd.pm2)h+='<p class="errtxt">PM2 is installed with a Node version from Runtimes. Use Direct for now.</p>'}
  if(st.mode!=='supervisor'){
    h+='<div class="lbl">PORT</div><input id="pjPort" type="number" style="width:100%;margin:6px 0 6px" placeholder="8081" value="'+esc(st.port)+'">'+
    '<p class="muted">Ports 1024–65535. 8080, 3000, 2222, 3306 and 5432 are reserved. Changing it restarts the project. Kosong = port bebas berikutnya otomatis.</p>'}
  if(st.mode!=='supervisor'){
    h+='<div class="lbl">WEB ROOT</div><input id="pjWeb" class="mono" style="width:100%;margin:6px 0 6px" placeholder="'+(st.runtime==='php'?'public':'.')+'" value="'+esc(st.webRoot)+'">'+
    '<p class="muted">'+(st.runtime==='php'&&st.mode==='site'?'Use public for Laravel. The PHP socket is shared with the default PHP version.':'Use . for the project root, or a subfolder such as dist.')+'</p>'}
  if(st.mode!=='site'){
    h+='<div class="lbl">START COMMAND</div><input id="pjCmd" class="mono" style="width:100%;margin:6px 0 6px" placeholder="'+esc(pjDefaultCmd(st.runtime,st.mode))+'" value="'+esc(st.command)+'">'+
    '<p class="muted">'+(st.runtime==='worker'?'Required. Runs under supervisor with restart, process-group stop and log files.'
      :'Supports {port}, {host} and {webroot}. Examples: npm run dev, pnpm run dev, node server.js, php artisan serve --port={port}.')+'</p>'}
  if(!isEdit)h+='<div class="lbl">GIT URL (OPTIONAL)</div><input id="pjGit" class="mono" style="width:100%;margin:6px 0 6px" placeholder="https://github.com/user/repo.git" value="'+esc(st.gitUrl)+'">'+
    '<p class="muted">When set, the app clones into the selected project folder instead of writing a starter app. Runtime/command terdeteksi dari package.json/composer.json/go.mod/requirements.txt.</p>';
  if(st.error)h+='<div class="card" style="border-color:var(--danger,#e5534b);margin:10px 0"><span class="errtxt">'+esc(st.error)+'</span>'+
    (st.suggestion?'<div class="row" style="margin:8px 0 0"><button class="btn sm primary" onclick="pjUseSuggestion()">Pakai port '+st.suggestion+'</button></div>':'')+'</div>';
  h+='<div class="row" style="margin-bottom:0"><button class="btn" onclick="closeModal()">Cancel</button>'+
     '<button class="btn primary" id="pjSave">'+(isEdit?'Save':'Create')+'</button></div>';
  modal(h);
  const grab=function(){st.name=$('pjName').value;
    if($('pjPort'))st.port=$('pjPort').value;if($('pjWeb'))st.webRoot=$('pjWeb').value;
    if($('pjCmd'))st.command=$('pjCmd').value;if($('pjGit'))st.gitUrl=$('pjGit').value};
  window._pjGrab=grab;
  $('pjSave').onclick=async function(ev){grab();spinBtn(ev.target,true);
    const body={name:st.name,runtime:st.runtime,version:st.version,mode:st.mode,storage:st.storage,
      port:st.port?parseInt(st.port,10):0,webRoot:st.webRoot,command:st.command,gitUrl:st.gitUrl};
    let d;
    if(isEdit){body.id=st.id;d=await post('/api/projects/update',body)}
    else d=await post('/api/projects/create',body);
    spinBtn(ev.target,false);
    if(d.error){st.error=d.error;st.suggestion=d.suggestion||0;pjRender();return}
    closeModal();toast(isEdit?'Project diperbarui':'Project dibuat'+(d.note?' — '+d.note:''));vProjects()};
}
function pjSetRt(v){window._pjGrab&&window._pjGrab();pjSet('runtime',v)}
function pjSetStorage(v){window._pjGrab&&window._pjGrab();pjSet('storage',v)}
function pjSetVersion(v){window._pjGrab&&window._pjGrab();pjSet('version',v)}
function pjSetMode(v){window._pjGrab&&window._pjGrab();pjSet('mode',v)}
function projEdit(btn){projForm(projCache.find(p=>p.id===btn.dataset.id))}
async function projAdopt(btn){
  const d=await post('/api/projects/adopt',{path:btn.dataset.p});
  toast(d.error||'Project diadopsi, port '+d.project.port,!!d.error); vProjects();
}
async function projAct(btn){
  const p=projCache.find(x=>x.id===btn.dataset.id);
  if(btn.dataset.a==='stop'&&!confirm('Stop project '+p.name+'?'))return;
  spinBtn(btn,true);
  const d=await post('/api/projects/action',{id:btn.dataset.id,action:btn.dataset.a});
  toast(d.error||('Project '+btn.dataset.a+(d.note?' — '+d.note:'')),!!d.error);
  setTimeout(vProjects,900);
}
async function projLog(btn){
  const d=await api('/api/projects/log?slug='+encodeURIComponent(btn.dataset.slug));
  const out=$('projOut'); out.classList.remove('hide'); out.innerHTML=ansiHtml(d.content||'');
  out.scrollIntoView({behavior:'smooth'});
}
async function projVhost(btn){
  const d=await post('/api/projects/action',{id:btn.dataset.id,action:'vhost'});
  modal('<h3 style="margin:0 0 10px">Vhost nginx</h3><pre>'+esc(d.content||d.error||'')+'</pre>'+
    '<div class="row" style="margin-bottom:0"><button class="btn" onclick="closeModal()">Tutup</button></div>');
}
function projDel(btn){
  const p=projCache.find(x=>x.id===btn.dataset.id);
  modal('<h3 style="margin:0 0 10px">Hapus project '+esc(p.name)+'?</h3>'+
  '<label class="muted" style="display:block;margin-bottom:12px"><input type="checkbox" id="pjDelFolder"> Sekalian hapus folder '+esc(p.path)+' (permanen)</label>'+
  '<p class="muted">Ketik <b>'+esc(p.name)+'</b> untuk konfirmasi:</p><input id="pjDelName" style="width:100%">'+
  '<div class="row" style="margin-bottom:0"><button class="btn danger" id="pjDelOk">Hapus</button>'+
  '<button class="btn" onclick="closeModal()">Batal</button></div>');
  $('pjDelOk').onclick=async()=>{
    const d=await post('/api/projects/delete',{id:p.id,confirm:$('pjDelName').value,deleteFolder:$('pjDelFolder').checked});
    if(d.error){toast(d.error,true);return}
    closeModal(); toast('Project dihapus — '+d.note); vProjects();
  };
}
async function projImport(inp){
  const f=inp.files[0]; if(!f)return;
  const text=await f.text();
  if(!confirm('Import manifest mengganti daftar project panel. Lanjut?'))return;
  const d=await post('/api/projects/import',{text});
  toast(d.error||('Import '+d.count+' project selesai'),!!d.error); vProjects();
}

/* ---------- Tunnel routes ---------- */
const _vTunnelOrig=vTunnel;
vTunnel=async function(){
  await _vTunnelOrig();
  const box=$('tunBox'); if(!box)return;
  const d=await api('/api/tunnel/routes'); if(view!=='tunnel')return;
  const sec=document.createElement('div');
  sec.innerHTML='<h3 class="sec">Route lokal terdeteksi</h3>'+
    (d.items.length?'<div class="tblwrap fadeup"><table><tr><th>Hostname / vhost</th><th>Service</th><th>Sumber</th></tr>'+
      d.items.map(r=>'<tr><td class="mono">'+esc(r.hostname)+'</td><td class="mono">'+esc(r.service)+'</td><td class="muted mono">'+esc(r.source)+'</td></tr>').join('')+'</table></div>'
      :'<div class="card empty">Belum ada route lokal terbaca (config.yml / vhost avps-*). Route token-mode dikelola Cloudflare, edit dari aplikasi.</div>')+
    '<div class="card fadeup" style="margin-top:14px"><div class="lbl">Tes route</div>'+
    '<div class="row" style="margin:0"><input id="tunHost" placeholder="panel.domainkamu" style="flex:1;min-width:180px">'+
    '<input id="tunPort" type="number" placeholder="8091" style="width:110px">'+
    '<button class="btn primary" onclick="tunTest(this)">Tes lokal + publik</button></div>'+
    '<div class="muted" id="tunTestOut" style="margin-top:10px"></div></div>';
  box.appendChild(sec);
};
async function tunTest(btn){
  spinBtn(btn,true);
  const d=await post('/api/tunnel/test',{hostname:$('tunHost').value.trim(),port:parseInt($('tunPort').value,10)||0});
  spinBtn(btn,false);
  $('tunTestOut').textContent=
    (d.local?'Lokal: '+(d.local.code?'HTTP '+d.local.code+' · '+d.local.ms+' ms':'tidak merespons'):'')+
    (d.public?' · Publik: '+(d.public.code?'HTTP '+d.public.code:'tidak merespons (DNS/tunnel belum jalan)'):'');
}

/* ---------- File extras ---------- */
const _vFilesOrig=vFiles;
vFiles=function(){
  _vFilesOrig();
  const card=document.querySelector('#main .card');
  if(card){
    const row=document.createElement('div'); row.className='row'; row.style.marginBottom='0';
    row.innerHTML='<input id="fileQ" placeholder="Cari file di folder ini…" style="flex:1;min-width:180px">'+
      '<button class="btn" onclick="fileSearch()">Cari</button>'+
      '<button class="btn" onclick="fileNew()">+ File</button><span class="muted" id="searchStat"></span>';
    card.appendChild(row);
  }
};
async function fileSearch(){
  const q=$('fileQ').value.trim(); if(!q)return;
  $('searchStat').textContent='Mencari…';
  const d=await api('/api/files/search?path='+encodeURIComponent(cur)+'&q='+encodeURIComponent(q));
  $('searchStat').textContent=d.error||(d.items.length+' hasil');
  if(d.error)return;
  $('fileRows').innerHTML=d.items.map(f=>'<tr><td>'+(f.dir?'<a onclick="list(this.dataset.p)" data-p="'+esc(f.path)+'"><b>'+esc(f.name)+'</b></a>':esc(f.name))+
    '<div class="muted mono" style="font-size:11.5px">'+esc(f.path)+'</div></td><td>'+(f.dir?'—':fmt(f.size))+'</td><td class="muted">'+esc(f.mtime)+'</td>'+
    '<td><button class="btn sm" data-p="'+esc(f.path)+'" onclick="fileProps(this)">Properti</button></td></tr>').join('')
    ||'<tr><td colspan="4"><div class="empty">Tidak ketemu.</div></td></tr>';
}
async function fileNew(){
  const n=prompt('Nama file baru di '+cur); if(!n)return;
  const d=await post('/api/files/new',{path:cur+'/'+n});
  toast(d.error||'File dibuat',!!d.error); list(cur);
}
async function fileProps(btn){
  const p=btn.dataset.p;
  const d=await api('/api/files/props?path='+encodeURIComponent(p));
  if(d.error){toast(d.error,true);return}
  modal('<h3 style="margin:0 0 12px">Properti</h3><dl class="kv">'+
    '<dt>Path</dt><dd class="mono">'+esc(d.path)+'</dd><dt>Tipe</dt><dd>'+(d.dir?'Folder':'File')+'</dd>'+
    '<dt>Ukuran</dt><dd>'+fmt(d.disk!=null?d.disk:d.size)+'</dd><dt>Izin</dt><dd class="mono">'+esc(d.mode)+'</dd>'+
    '<dt>Diubah</dt><dd>'+esc(d.mtime)+'</dd></dl>'+
    '<div class="row"><input id="chmodIn" class="mono" value="'+esc(d.mode)+'" style="width:110px">'+
    '<button class="btn" id="chmodBtn">Chmod</button>'+
    '<button class="btn" id="compressBtn">Kompres .tar.gz</button>'+
    ((/\\.(tar\\.gz|tgz|zip)$/i.test(p))?'<button class="btn" id="extractBtn">Ekstrak di sini</button>':'')+
    '<button class="btn" onclick="closeModal()">Tutup</button></div>');
  $('chmodBtn').onclick=async()=>{
    const r=await post('/api/files/chmod',{path:p,mode:$('chmodIn').value.trim()});
    toast(r.error||'Izin diubah',!!r.error); if(!r.error)closeModal();
  };
  $('compressBtn').onclick=async ev=>{
    spinBtn(ev.target,true);
    const r=await post('/api/files/compress',{path:p});
    toast(r.error||('Arsip dibuat: '+r.dest+' ('+fmt(r.size)+')'),!!r.error);
    if(!r.error){closeModal();list(cur)}
  };
  const ex=$('extractBtn');
  if(ex)ex.onclick=async()=>{
    if(!confirm('Ekstrak '+p+' ke folder ini? File sama nama ditimpa.'))return;
    spinBtn(ex,true);
    const r=await post('/api/files/extract',{path:p});
    toast(r.error||'Ekstrak selesai ke '+r.dest,!!r.error);
    if(!r.error){closeModal();list(cur)}
  };
}
/* tambah tombol Properti di listing biasa */
const _listOrig=list;
list=async function(p){
  await _listOrig(p);
  document.querySelectorAll('#fileRows tr').forEach(tr=>{
    const td=tr.children[3]; if(!td||td.querySelector('[data-props]'))return;
    const btn=document.createElement('button'); btn.className='btn sm'; btn.textContent='Properti';
    btn.dataset.props='1';
    const nameEl=tr.children[0]; const nm=nameEl.textContent.trim();
    btn.onclick=()=>fileProps({dataset:{p:(cur==='/'?'':cur)+'/'+nm}});
    td.appendChild(btn);
  });
};

/* ---------- Terminal extras ---------- */
try{ termHist=JSON.parse(localStorage.getItem('avps-term-hist')||'[]'); termHistIdx=termHist.length; }catch(e){}
const _execOrig=execCmd;
execCmd=async function(){
  await _execOrig();
  try{ localStorage.setItem('avps-term-hist',JSON.stringify(termHist.slice(-100))); }catch(e){}
};
const _vTermOrig=vTerm;
vTerm=function(){
  _vTermOrig();
  const keys=document.querySelector('.keys');
  if(keys){
    const b1=document.createElement('button'); b1.textContent='Salin output';
    b1.onclick=()=>{navigator.clipboard&&navigator.clipboard.writeText($('termOut').innerText);toast('Output tersalin')};
    const b2=document.createElement('button'); b2.textContent='Clear';
    b2.onclick=()=>{$('termOut').innerHTML=''};
    keys.appendChild(b1); keys.appendChild(b2);
  }
};

/* ---------- Settings lengkap ---------- */
vSettings=async function(){
  $('main').innerHTML=head('Settings','Token, backup, log, update, SSH, dan info panel')+
  '<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(340px,1fr))">'+
  '<div class="card fadeup"><div class="lbl">Ganti token panel</div>'+
  '<label class="muted">Token lama</label><input id="oldTok" type="password" style="width:100%;margin:6px 0 12px">'+
  '<label class="muted">Token baru (min. 8 karakter)</label><input id="newTok" type="password" style="width:100%;margin:6px 0 14px">'+
  '<button class="btn primary" onclick="changeToken()">Simpan token baru</button><div class="muted" id="tokStat" style="margin-top:10px"></div></div>'+
  '<div class="card fadeup"><div class="lbl">Info sistem</div><dl class="kv" id="infoKv"><dt>Memuat…</dt><dd></dd></dl></div>'+
  '<div class="card fadeup"><div class="lbl">Backup & restore panel</div>'+
  '<div class="sub">Arsip folder panel + manifest project/jadwal (token tidak ikut). Restore hanya manifest/jadwal/vhost/job, path traversal ditolak.</div>'+
  '<div class="row" style="margin-bottom:0"><a class="btn primary" href="/api/settings/backup">Download backup</a>'+
  '<label class="btn" style="cursor:pointer">Restore…<input type="file" accept=".gz,.tgz" class="hide" onchange="panelRestore(this)"></label></div>'+
  '<div class="muted" id="backupStat" style="margin-top:10px"></div></div>'+
  '<div class="card fadeup"><div class="lbl">Log & diagnostik</div>'+
  '<div class="row" style="margin:0"><button class="btn" onclick="panelLogs(this)">Lihat panel.log</button>'+
  '<a class="btn" href="/api/settings/diagnostics">Export diagnostik</a></div>'+
  '<pre id="panelLogOut" class="hide" style="margin-top:12px"></pre></div>'+
  '<div class="card fadeup"><div class="lbl">Update panel</div><div class="sub" id="updStat">Cek versi terbaru di GitHub rqzaa/androidvps-panel.</div>'+
  '<div class="row" style="margin-bottom:0"><button class="btn" onclick="updCheck(this)">Cek update</button>'+
  '<button class="btn primary hide" id="updBtn" onclick="updRun(this)">Update sekarang</button></div></div>'+
  '<div class="card fadeup"><div class="lbl">SSH server</div><div id="sshBox" class="sub">Memeriksa…</div>'+
  '<div class="row" style="margin-bottom:0"><input id="sshKey" class="mono" placeholder="ssh-ed25519 AAAA… komentar" style="flex:1;min-width:200px">'+
  '<button class="btn" onclick="sshAddKey(this)">Tambah public key</button></div></div>'+
  '<div class="card fadeup"><div class="lbl">Panel</div><div class="sub" style="margin-bottom:14px">Restart untuk menerapkan token/update. Watchdog start.sh menyalakan lagi.</div>'+
  '<div class="row" style="margin:0"><button class="btn" onclick="panelAct(\\'restart\\')">Restart panel</button>'+
  '<button class="btn danger" onclick="panelAct(\\'stop\\')">Stop panel</button></div><div class="muted" id="panelStat" style="margin-top:10px"></div></div>'+
  '<div class="card fadeup"><div class="lbl">Di aplikasi AndroidVPS</div><div class="sub">Install Debian/stack/runtime, battery/Wi-Fi lock, foreground service, web server nginx/Caddy switch, MCP server, edit token/route Cloudflare, update APK, hapus Debian — kontrol Android murni, tidak bisa dari panel web.</div>'+
  '<form method="POST" action="/logout" style="margin-top:14px"><button class="btn">Keluar dari panel</button></form></div></div>';
  const d=await api('/api/settings/info'); if(view!=='settings')return;
  $('infoKv').innerHTML='<dt>Versi panel</dt><dd>'+esc(d.panelVersion)+'</dd><dt>Node</dt><dd>'+esc(d.node)+'</dd>'+
   '<dt>Sistem</dt><dd>'+esc(d.os)+'</dd><dt>Port panel</dt><dd>'+d.port+'</dd><dt>Panel jalan</dt><dd>'+esc(d.uptime)+'</dd><dt>RAM panel</dt><dd>'+fmt(d.rss)+'</dd>';
  const s=await api('/api/settings/ssh'); if(view!=='settings')return;
  $('sshBox').innerHTML=s.installed
    ? 'OpenSSH terpasang · port '+s.port+' · password auth: '+esc(s.passwordAuth)+' · '+s.authorizedKeys+' public key terdaftar. Nyalakan/matikan sshd dari aplikasi (Settings → Remote access).'
    : 'OpenSSH belum terpasang. Install dari aplikasi: Services → Runtimes.';
};
async function panelRestore(inp){
  const f=inp.files[0]; if(!f)return;
  if(!confirm('Restore '+f.name+'? Manifest/jadwal panel ditimpa isi arsip.'))return;
  $('backupStat').textContent='Restore berjalan…';
  const r=await fetch('/api/settings/restore',{method:'POST',body:f});
  const d=await r.json();
  $('backupStat').textContent=d.error||('Restore selesai: '+d.restored+' file. '+d.note);
  toast(d.error||'Restore selesai',!!d.error); inp.value='';
}
async function panelLogs(btn){
  spinBtn(btn,true);
  const d=await api('/api/settings/logs'); spinBtn(btn,false);
  const out=$('panelLogOut'); out.classList.remove('hide'); out.innerHTML=ansiHtml(d.content||'');
}
async function updCheck(btn){
  spinBtn(btn,true);
  const d=await api('/api/settings/update-check'); spinBtn(btn,false);
  $('updStat').textContent=d.ok
    ? (d.updateAvailable?'Ada update: '+d.current+' → '+d.latest+'. Update menjalankan git pull + install, panel restart.'
      :'Sudah versi terbaru ('+d.current+').')
    : d.note;
  if(d.ok&&d.updateAvailable)$('updBtn').classList.remove('hide');
}
async function updRun(btn){
  if(!confirm('Update panel sekarang? Panel restart beberapa detik.'))return;
  spinBtn(btn,true);
  try{
    const d=await post('/api/settings/update',{});
    $('updStat').textContent=d.error||(d.output+' — '+d.note+' Refresh halaman sebentar lagi.');
    toast(d.error||'Update berjalan',!!d.error);
  }catch(e){ $('updStat').textContent='Panel restart untuk update, refresh halaman sebentar lagi.'; }
}
async function sshAddKey(btn){
  const key=$('sshKey').value.trim(); if(!key)return;
  spinBtn(btn,true);
  const d=await post('/api/settings/ssh/key',{key}); spinBtn(btn,false);
  toast(d.error||'Public key ditambahkan',!!d.error);
  if(!d.error){$('sshKey').value='';vSettings()}
}


/* ---------- Tunnel lengkap: token connector + cloudflared panel ---------- */
vTunnel=async function(){
  $('main').innerHTML=head('Tunnel','Cloudflare Tunnel: token connector, cloudflared, dan route')+
    '<div id="tunBox">'+skel(3)+'</div>';
  const d=await api('/api/tunnel/full'); if(view!=='tunnel')return;
  window._tunRoutes=d.routes||[];
  $('tunBox').innerHTML=
  '<div class="card hero fadeup"><span class="dot'+(d.running?'':' down')+'" style="width:12px;height:12px"></span><div>'+
    '<div class="big">cloudflared '+(d.running?'jalan':'tidak jalan')+'</div><div class="sub">'+
    (d.managedPid?'dikelola panel · PID '+d.managedPid:d.external?'jalan dari aplikasi AndroidVPS':'belum ada proses cloudflared')+
    (d.version?' · '+esc(d.version):'')+'</div></div><div class="spacer"></div>'+
    (d.running?'<span class="badge">Terhubung</span>':'<span class="badge down">Mati</span>')+'</div>'+
  '<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(340px,1fr))">'+
  '<div class="card fadeup"><div class="lbl">Token connector</div>'+
    (d.tokenSaved
      ? '<span class="badge"><span class="dot" style="margin:0"></span>Token tersimpan</span><div class="sub">Isi token tidak pernah ditampilkan lagi. File 0600 di panel, tidak ikut backup.</div>'
      : '<span class="badge warn">Belum ada token</span><div class="sub">Ambil di Cloudflare Zero Trust → Networks → Tunnels → Install connector, salin token setelah --token.</div>')+
    '<input id="tunToken" type="password" placeholder="'+(d.tokenSaved?'Token baru untuk mengganti':'Tempel token connector')+'" style="width:100%;margin:12px 0">'+
    '<div class="row" style="margin-bottom:0"><button class="btn primary" onclick="tunSaveToken(this)">'+(d.tokenSaved?'Ganti token':'Simpan token')+'</button>'+
    (d.tokenSaved?'<button class="btn danger" onclick="tunDelToken()">Hapus token</button>':'')+'</div>'+
    '<div class="muted" id="tunTokStat" style="margin-top:10px"></div></div>'+
  '<div class="card fadeup"><div class="lbl">cloudflared</div>'+
    (d.binary
      ? '<div class="sub mono">'+esc(d.binary)+'</div><div class="sub">'+esc(d.version||'')+'</div>'
      : '<div class="sub">Binary belum ada di Debian. Install resmi dari GitHub cloudflare/cloudflared ('+esc(d.arch)+') ke ~/panel/bin.</div>')+
    '<div class="row" style="margin-bottom:0">'+
    (d.binary?'':'<button class="btn primary" onclick="tunInstall(this)">Install cloudflared</button>')+
    '<button class="btn" onclick="tunAct(this,\\'start\\')">Start</button>'+
    '<button class="btn" onclick="tunAct(this,\\'restart\\')">Restart</button>'+
    '<button class="btn danger" onclick="tunAct(this,\\'stop\\')">Stop</button>'+
    '<button class="btn" onclick="tunLog(this)">Log</button></div>'+
    '<div class="muted" id="tunActStat" style="margin-top:10px"></div></div></div>'+
  '<pre id="tunLogOut" class="hide" style="margin-top:14px"></pre>'+
  '<h3 class="sec">Route hostname → port (daftar lokal panel)</h3>'+
  '<div class="card fadeup"><div class="row" style="margin-top:0">'+
    '<input id="rtHost" placeholder="panel.domainkamu" style="flex:1;min-width:200px">'+
    '<input id="rtPort" type="number" placeholder="8091" style="width:110px">'+
    '<button class="btn primary" onclick="tunRouteSave(this)">Tambah route</button></div>'+
    ((d.routes&&d.routes.length)
      ? '<table><tr><th>Hostname</th><th>Service lokal</th><th></th></tr>'+d.routes.map(r=>
        '<tr><td class="mono">'+esc(r.hostname)+'</td><td class="mono">http://127.0.0.1:'+r.port+'</td>'+
        '<td><button class="btn sm" data-h="'+esc(r.hostname)+'" data-p="'+r.port+'" onclick="tunTestRoute(this)">Tes</button>'+
        '<button class="btn sm danger" data-h="'+esc(r.hostname)+'" onclick="tunRouteDel(this)">Hapus</button></td></tr>').join('')+'</table>'
      : '<div class="empty">Belum ada route lokal. Contoh: panel.domainkamu → 8091.</div>')+
    '<div class="muted" id="rtStat" style="margin-top:10px"></div></div>'+
  '<p class="muted" style="margin-top:14px">Jujur: daftar di atas adalah catatan/config lokal panel. Route publik yang benar-benar aktif diatur Cloudflare — buat hostname yang sama di dashboard Zero Trust (atau aplikasi AndroidVPS dengan API token) mengarah ke <span class="mono">http://localhost:&lt;port&gt;</span>. Panel tidak menyimpan API token Cloudflare.</p>'+
  ((d.localRoutes&&d.localRoutes.length)
    ? '<h3 class="sec">Route lokal terdeteksi (config/vhost)</h3><div class="tblwrap fadeup"><table><tr><th>Hostname / vhost</th><th>Service</th><th>Sumber</th></tr>'+
      d.localRoutes.map(r=>'<tr><td class="mono">'+esc(r.hostname)+'</td><td class="mono">'+esc(r.service)+'</td><td class="muted mono">'+esc(r.source)+'</td></tr>').join('')+'</table></div>'
    : '');
};
async function tunSaveToken(btn){
  const inp=$('tunTok')||$('tunToken');
  const token=inp?inp.value.trim():'';
  if(!token){toast('Tempel token dulu',true);return}
  spinBtn(btn,true);
  let d; try{d=await post('/api/tunnel/token',{token})}catch(e){d={error:e.message}}
  spinBtn(btn,false);
  if(inp){inp.value='';inp.type='password'}
  toast(d.error||'Token tersimpan. Tap Start tunnel.',!!d.error);
  if(!d.error)vTunnel();
}
function tunDelToken(){
  if(!confirm('Hapus token connector? cloudflared panel dimatikan.'))return;
  post('/api/tunnel/token/delete',{}).then(d=>{toast(d.error||'Token dihapus',!!d.error);vTunnel()});
}
async function tunInstall(btn){
  if(!confirm('Download cloudflared resmi dari GitHub ke ~/panel/bin?'))return;
  spinBtn(btn,true); const _st=$('tunActStat'); if(_st)_st.textContent='Download cloudflared…';
  const d=await post('/api/tunnel/install',{}); spinBtn(btn,false);
  toast(d.error||('cloudflared terpasang: '+d.version),!!d.error);
  if(!d.error)vTunnel(); else {const _s2=$('tunActStat'); if(_s2)_s2.textContent=d.error}
}
async function tunAct(btn,action){
  if(action==='stop'&&!confirm('Stop cloudflared panel? Route publik panel putus.'))return;
  spinBtn(btn,true);
  const d=await post('/api/tunnel/action',{action}); spinBtn(btn,false);
  toast(d.error||('cloudflared '+action+(d.pid?' · PID '+d.pid:'')),!!d.error);
  setTimeout(vTunnel,900);
}
async function tunLog(btn){
  spinBtn(btn,true);
  let d; try{d=await api('/api/tunnel/log')}catch(e){d={content:e.message}}
  spinBtn(btn,false);
  const out=$('tunLogOut');
  if(out){out.classList.remove('hide');out.innerHTML=ansiHtml(d.content||'No output yet.');out.scrollIntoView({behavior:'smooth'})}
  else showLog('cloudflared log',d.content||'No output yet.');
}
async function tunRouteSave(btn){
  spinBtn(btn,true);
  const d=await post('/api/tunnel/routes/save',{hostname:($('rtHost')||{}).value?$('rtHost').value.trim():'',port:parseInt(($('rtPort')||{}).value,10)||0});
  spinBtn(btn,false);
  toast(d.error||'Route lokal tersimpan — jangan lupa buat hostname sama di dashboard Cloudflare',!!d.error);
  if(!d.error)vTunnel();
}
function tunRouteDel(btn){
  if(!confirm('Hapus route lokal '+btn.dataset.h+'?'))return;
  post('/api/tunnel/routes/delete',{hostname:btn.dataset.h}).then(d=>{toast(d.error||'Route dihapus',!!d.error);vTunnel()});
}
async function tunTestRoute(btn){
  spinBtn(btn,true);
  let d; try{d=await post('/api/tunnel/test',{hostname:btn.dataset.h,port:parseInt(btn.dataset.p,10)})}catch(e){d={local:null,public:null}}
  spinBtn(btn,false);
  const _msg=btn.dataset.h+' — lokal: '+(d.local&&d.local.code?'HTTP '+d.local.code+' · '+d.local.ms+' ms':'tidak merespons')+
    ' · publik: '+(d.public&&d.public.code?'HTTP '+d.public.code:'tidak merespons (route Cloudflare/DNS belum aktif)');
  const _rs=$('rtStat'); if(_rs)_rs.textContent=_msg; toast(_msg,false);
}


/* ---------- Status HP + keepalive ---------- */
function battIcon(pct, charging){
  const col=pct==null?'var(--sub)':pct>50?'#77C98B':pct>=20?'#E3A455':'#F06A6A';
  const w=pct==null?0:Math.max(2,Math.round(22*pct/100));
  return '<svg width="34" height="18" viewBox="0 0 34 18" fill="none"><rect x="1" y="2" width="27" height="14" rx="4" stroke="'+col+'" stroke-width="1.6"/>'+
    '<rect x="3.5" y="4.5" width="'+w+'" height="9" rx="2" fill="'+col+'"/>'+
    '<rect x="30" y="6" width="3" height="6" rx="1.5" fill="'+col+'"/>'+
    (charging?'<path d="M16 3 L11 10 h4 L13 15 L20 8 h-4 z" fill="#0B0C0E"/>':'')+'</svg>';
}
async function loadPhone(){
  let d; try{d=await api('/api/phone')}catch(e){return}
  const side=$('sideBatt');
  if(side)side.innerHTML=d.battery?battIcon(d.battery.percent,/charg/i.test(d.battery.status)&&!/discharg/i.test(d.battery.status))+' '+d.battery.percent+'%':'';
  const box=$('phoneBox'); if(box&&view==='dash')box.innerHTML=phoneCards(d);
}
const _vDash2=vDash;
vDash=async function(){
  await _vDash2();
  const sec=document.createElement('div'); sec.id='phoneBox';
  sec.innerHTML='<h3 class="sec">Status HP</h3>'+skel(3);
  const main=$('main'); const sum=$('sumSec');
  if(sum&&sum.nextSibling)main.insertBefore(sec,sum.nextSibling); else main.appendChild(sec);
  loadPhone();
};
setInterval(()=>{if(view==='dash'&&!document.hidden)loadPhone()},60000);
/* sidebar footer baterai */
(function(){
  const foot=document.querySelector('.sidefoot');
  if(foot){const s=document.createElement('div');s.id='sideBatt';s.style.cssText='display:flex;align-items:center;gap:7px;margin-top:6px';foot.appendChild(s);loadPhone();}
})();
const _vSettings2=vSettings;
vSettings=async function(){
  await _vSettings2();
  const grid=document.querySelector('#main .grid'); if(!grid)return;
  const cardEl=document.createElement('div'); cardEl.className='card fadeup';
  cardEl.innerHTML='<div class="switchrow"><div class="grow"><b>Keepalive anti-stop</b><div class="sub" id="kaStat">Memeriksa…</div></div>'+switchHtml('kaSwitch','Keepalive anti-stop')+'</div>'+
    '<div class="sub" style="margin-top:12px">Script di Debian cek panel + cloudflared + nginx + project enabled (relay) tiap 15 detik, restart yang mati. '+
    '<b>Tidak bisa</b> melawan Android yang membunuh aplikasi saat layar lock. Wajib di HP:<br>'+
    '1. Aplikasi AndroidVPS → <b>Settings → Battery optimization → Request exemption</b> (Unrestricted)<br>'+
    '2. Matikan battery saver vendor (Xiaomi/Samsung/Oppo/Vivo) + izinkan autostart/background<br>'+
    '3. Colok charger. Foreground service + wake lock + Wi-Fi lock bawaan aplikasi aktif otomatis saat server start.</div>';
  grid.appendChild(cardEl);
  const refresh=async()=>{
    const d=await api('/api/settings/keepalive');
    $('kaStat').textContent=d.running?'Keepalive jalan · PID '+d.pid:(d.installed?'Keepalive mati.':'keepalive.sh belum terpasang, update panel.');
    const sw=$('kaSwitch'); if(sw){sw.checked=!!d.running;sw.disabled=!d.installed}
  };
  refresh();
  $('kaSwitch').onchange=async ev=>{const on=ev.target.checked;
    if(!on&&!confirm('Matikan keepalive?')){ev.target.checked=true;return}
    ev.target.disabled=true;const d=await post('/api/settings/keepalive',{on:on});ev.target.disabled=false;
    toast(d.error||(on?'Keepalive nyala':'Keepalive mati'),!!d.error);refresh()};
};


/* ---------- Realtime SSE + mode root ---------- */
let liveES=null, liveBackoff=1000, lastSyncMtime=null;
function liveDot(on){
  let el=$('liveDot');
  if(!el){
    const foot=document.querySelector('.sidefoot'); if(!foot)return;
    el=document.createElement('div'); el.id='liveDot';
    el.style.cssText='display:flex;align-items:center;gap:7px;margin-top:6px';
    foot.appendChild(el);
  }
  el.innerHTML='<span class="dot'+(on?'':' down')+'" style="margin:0"></span>'+(on?'Live':'Offline');
}
function startLive(){
  if(liveES||document.hidden)return;
  liveES=new EventSource('/api/events');
  liveES.addEventListener('stats',e=>{
    liveBackoff=1000; liveDot(true);
    try{
      const d=JSON.parse(e.data);
      const ss=$('sideStat');
      if(ss)ss.textContent='Load '+d.load[0]+' · RAM '+fmt(d.ramTotal-d.ramUsed)+' bebas';
      if(view==='dash'&&d.phone){
        const side=$('sideBatt');
        if(side&&d.phone.battery)side.innerHTML=battIcon(d.phone.battery.percent,/charg/i.test(d.phone.battery.status)&&!/discharg/i.test(d.phone.battery.status))+' '+d.phone.battery.percent+'%';
        const box=$('phoneBox'); if(box)box.innerHTML=phoneCards(d.phone);
      }
    }catch(err){}
  });
  liveES.addEventListener('status',e=>{
    try{
      const d=JSON.parse(e.data);
      if(d.sync&&d.sync.mtime){
        if(lastSyncMtime&&(d.sync.fingerprint||d.sync.mtime)!==lastSyncMtime&&(view==='projects'||view==='services'||view==='tunnel')){
          toast('State APK berubah, memuat ulang'); go(view);
        }
        lastSyncMtime=d.sync.fingerprint||d.sync.mtime;
      }
    }catch(err){}
  });
  liveES.onerror=()=>{
    liveDot(false);
    if(liveES){liveES.close();liveES=null}
    setTimeout(startLive,liveBackoff);
    liveBackoff=Math.min(15000,liveBackoff*2);
  };
}
document.addEventListener('visibilitychange',()=>{
  if(document.hidden){if(liveES){liveES.close();liveES=null}liveDot(false)}
  else startLive();
});
startLive();
/* log streaming: modal log refresh 1 detik selama terbuka */
const _showLog=showLog;
showLog=function(title,text,refetch){
  _showLog(title,text);
  if(!refetch)return;
  const iv=setInterval(async()=>{
    const box=document.querySelector('.modal pre');
    if(!box){clearInterval(iv);return}
    try{const d=await refetch(); box.textContent=d.log||d.text||box.textContent; box.scrollTop=box.scrollHeight}catch(e){}
  },1000);
};
/* toggle mode root di Settings */
const _vSettings3=vSettings;
vSettings=async function(){
  await _vSettings3();
  const grid=document.querySelector('#main .grid'); if(!grid)return;
  const c=document.createElement('div'); c.className='card fadeup';
  c.innerHTML='<div class="switchrow"><div class="grow"><b>Mode root (opsional)</b><div class="sub" id="rmStat">Memeriksa…</div></div>'+switchHtml('rmSwitch','Mode root')+'</div>'+
    '<div class="sub" style="margin-top:12px">Hanya untuk HP root. Bila aktif + su terdeteksi, keepalive menjalankan (tercatat di log): '+
    'kernel wake lock, wifi_sleep_policy=2, whitelist doze + appops background + standby active AndroidVPS+Termux, phantom killer off, doze/battery saver off, svc wifi enable (layar tidak dinyalakan). '+
    'Prompt Magisk bisa muncul sekali: pilih Allow + ingat. DenyList tidak perlu. Battery Unrestricted tetap wajib. '+
    'Alternatif tanpa root: Developer options → Stay awake while charging.</div>';
  grid.appendChild(c);
  const refresh=async()=>{
    const d=await api('/api/settings/rootmode');
    $('rmStat').textContent=(d.on?'Mode root aktif':'Mode root mati')+' · '+(d.suDetected?'su Android terdeteksi':'su Android tidak terdeteksi dari Debian');
    const sw=$('rmSwitch'); if(sw)sw.checked=!!d.on;
  };
  refresh();
  $('rmSwitch').onchange=async ev=>{const on=ev.target.checked;
    if(on&&!confirm('Aktifkan mode root? Keepalive akan menjalankan perintah root tercatat di log.')){ev.target.checked=false;return}
    ev.target.disabled=true;const d=await post('/api/settings/rootmode',{on:on});ev.target.disabled=false;
    toast(d.error||(on?'Mode root aktif':'Mode root mati'),!!d.error);refresh()};
};

/* ===== v1.4.0 UI rombak samain APK (label Inggris, kartu Panel, pill, segmented) ===== */
function pill(status){const c=status==='Running'?'':status==='Starting'?'warn':status==='Error'?'down':'warn';
 return '<span class="badge '+c+'"><span class="dot'+(status==='Running'?'':' down')+'" style="margin:0"></span>'+esc(status)+'</span>'}
function secHead(t,act){return '<div class="sechead"><h3>'+t+'</h3><div class="spacer"></div>'+(act||'')+'</div>'}
function phoneCards(d){
 const b=d.battery,charging=b&&/charg/i.test(b.status)&&!/discharg/i.test(b.status);
 const card=function(l,v,sub){return '<div class="card fadeup"><div class="lbl">'+l+'</div><div class="val" style="font-size:20px">'+v+'</div><div class="sub">'+sub+'</div></div>'};
 const sig=d.signal,wifi=d.wifi;
 return '<div class="grid">'+
  card('Battery',b?battIcon(b.percent,charging)+' '+b.percent+'%':'—',
   b?esc(b.status||'')+(b.tempC!=null?' · '+b.tempC+'°C':'')+(b.voltageV?' · '+b.voltageV+' V':'')+(b.viaHelper?' · via battery-helper'+(d.helper?' ('+d.helper.ageSec+' dtk'+(d.helper.stale?', BASI — helper berhenti':'')+' · '+esc(d.helper.path)+')':''):b.viaRoot?' · via root':'')
    :'tidak terbaca dari Debian — jalankan battery-helper.sh di Termux (panduan Settings → ROOT / STATUS HP)')+
  card('Signal',sig&&sig.dbm!=null?sig.dbm+' dBm':(sig&&sig.operator?esc(sig.operator):(d.wireless?esc(d.wireless.levelDbm)+' dBm':'—')),
   sig?esc([sig.operator,sig.type,sig.asu!=null?'ASU '+sig.asu:''].filter(Boolean).join(' · ')||'via root')
    :(d.wireless?'Wi-Fi link quality '+esc(d.wireless.linkQuality):'tidak terbaca dari Debian'))+
  card('Wi-Fi / Network',wifi&&wifi.ssid?esc(wifi.ssid):(d.ifaces.length?esc(d.ifaces[0].ip):'—'),
   (wifi&&wifi.rssi!=null?'RSSI '+wifi.rssi+' dBm'+(wifi.linkSpeedMbps?' · '+wifi.linkSpeedMbps+' Mbps':'')+' · ':'')+
   (d.ifaces.map(function(x){return esc(x.name)+' '+esc(x.ip)}).join(' · ')||'no IPv4 interface'))+
  card('Network rate',d.throughput?'↓ '+d.throughput.downKBs+' KB/s':'—',
   d.throughput?'↑ '+d.throughput.upKBs+' KB/s · total ↓ '+fmt(d.throughput.totalRx)+' ↑ '+fmt(d.throughput.totalTx):'menghitung…')+
  card('Ping 1.1.1.1',d.pingMs!=null?d.pingMs+' ms':'—','TCP 443, maks tiap 30 detik')+
  card('CPU temp',d.cpuTempC!=null?d.cpuTempC+'°C':'—',d.cpuTempC!=null?'thermal zone Debian':'tidak terbaca dari Debian')+
  card('Anti-lock',d.antiLock?(d.antiLock.wakeLock?'Wake lock aktif':'Wake lock TIDAK aktif'):'Helper belum jalan',
   d.antiLock?('layar '+esc(d.antiLock.screen||'?')+' · whitelist '+(d.antiLock.whitelistApk?'✓':'✗')+
     ' · phantom '+(d.antiLock.phantomMax==='2147483647'?'off':'?')+
     (d.helper?' · heartbeat '+d.helper.ageSec+' dtk'+(d.helper.stale?' BASI':''):''))
    :'layar lock bisa membunuh server — Settings → Anti-lock')+
  card('Memory',d.memory&&d.memory.ramAvailableKB!=null?fmt(d.memory.ramAvailableKB*1024)+' available':'—',
   d.memory?('RAM '+fmt((d.memory.ramTotalKB||0)*1024)+' · swap/zram terpakai '+
     fmt(Math.max(0,(d.memory.swapTotalKB||0)-(d.memory.swapFreeKB||0))*1024)+' / '+fmt((d.memory.swapTotalKB||0)*1024))
    :'tidak terbaca')+
  '</div>';
}
async function serverAct(action,btn){
 if(action==='stop'&&!confirm('Stop server? Project + tunnel panel dimatikan, panel web tetap jalan.'))return;
 spinBtn(btn,true);const d=await post('/api/server/action',{action});spinBtn(btn,false);
 toast(d.error||(action==='start'?'Server starting…':'Server stopped'),!!d.error);
 if(d.output)showLog('Server '+action,d.output);
 setTimeout(function(){go('dash')},900);
}
vDash=async function(){
 $('main').innerHTML='<div class="eyebrow">ANDROIDVPS</div><div class="pagehead"><div><h2 id="homeTitle">Server</h2><p id="homeSub">Debian is serving on this network.</p></div><div class="spacer"></div><span id="homePill"></span></div>'+
 '<div class="card" id="sysPanel"><div class="sechead"><h3>System</h3><div class="spacer"></div><span class="muted" id="sysMeta">memuat…</span></div><div id="sysGrid">'+skel(2)+'</div>'+
 '<canvas id="spark" width="900" height="64"></canvas><div class="sub muted" id="sparkLbl">CPU · last 60s</div></div>'+
 '<div class="row"><button class="btn primary big" onclick="serverAct(\\'start\\',this)">▶ Start server</button><button class="btn big" onclick="serverAct(\\'stop\\',this)">■ Stop server</button><span id="lanUrl"></span></div>'+
 secHead('SERVICES','<a onclick="go(\\'services\\')">Manage</a>')+'<div class="card" id="homeSvc"><div class="empty">Memuat…</div></div>'+
 '<div class="card click" onclick="go(\\'tunnel\\')" id="homeTun" style="margin-top:14px"><div class="svc"><div class="ic">'+ICONS.tunnel+'</div><div style="flex:1"><b>Cloudflare Tunnel</b><div class="sub" id="homeTunSub">Memuat…</div></div><span id="homeTunPill"></span></div></div>'+
 secHead('STATUS HP')+'<div id="phoneBox">'+skel(3)+'</div>'+
 secHead('ACTIVITY')+'<div class="card"><pre id="actLog" style="border:0;padding:0;background:none">Memuat…</pre></div>';
 dash13();
};
async function dash13(){
 let s;try{s=await api('/api/stats')}catch(e){if($('sysGrid'))$('sysGrid').innerHTML='<div class="empty">Gagal memuat status: '+esc(e.message)+'</div>';return}
 if(view!=='dash')return;
 const load1=parseFloat(s.load)||0;loadHist.push(load1);if(loadHist.length>60)loadHist.shift();
 const ramUsed=s.memTotal-s.memAvail,ramP=pct(ramUsed,s.memTotal);
 const df=String(s.disk||'').split(/\\s+/),diskP=parseInt((df[4]||'').replace('%',''))||0;
 const cpuPct=Math.min(100,Math.round(load1/Math.max(1,s.cpus)*100));
 $('sysMeta').textContent=s.cpus+' cores · panel '+s.panelUptime;
 $('sysGrid').innerHTML='<div class="grid sysgrid">'+
  '<div><div class="lbl">CPU</div><div class="val">'+cpuPct+'%</div><div class="sub">load '+esc(s.load)+'</div>'+bar(cpuPct)+'</div>'+
  '<div><div class="lbl">RAM</div><div class="val" style="font-size:19px">'+fmt(ramUsed)+' / '+fmt(s.memTotal)+'</div><div class="sub">'+ramP+'% terpakai</div>'+bar(ramP)+'</div>'+
  '<div><div class="lbl">Storage</div><div class="val" style="font-size:19px">'+esc(df[2]||'—')+' / '+esc(df[1]||'—')+'</div><div class="sub">'+diskP+'% · bebas '+esc(df[3]||'—')+'</div>'+bar(diskP)+'</div>'+
  '<div><div class="lbl">Network</div><div class="val" style="font-size:19px" id="netRate">—</div><div class="sub" id="netTotal">↓ — ↑ —</div></div></div>';
 drawSpark(s.cpus);
 try{const d=await api('/api/services/list');if(view!=='dash')return;
  const up=d.items.filter(function(x){return x.up}).length;
  $('homeTitle').textContent=up?'Server running':'Server stopped';
  $('homeSub').textContent=up?'Debian is serving on this network.':'A Debian server, on this phone.';
  $('homePill').innerHTML=pill(up?'Running':'Stopped');
  $('homeSvc').innerHTML=d.items.filter(function(x){return x.installed}).map(function(x){
   return '<div class="svcrow"><span class="dot'+(x.up?'':' down')+'"></span><div style="flex:1"><b>'+esc(x.name)+'</b><div class="sub">'+esc(x.detail)+'</div></div><span class="'+(x.up?'oktxt':'muted')+'">'+esc(x.status)+'</span></div>'}).join('')
   ||'<div class="empty">Install the stack to add nginx, PHP, Node.js and MariaDB.</div>';
 }catch(e){}
 try{const t=await api('/api/tunnel/full');if(view!=='dash')return;
  $('homeTunSub').textContent=!t.managed.tokenSaved?'Paste a tunnel token to publish this server.'
   :t.running?'Connected'+(t.connections?' · '+t.connections+' connection(s)':''):'Token saved. Start the server to connect.';
  $('homeTunPill').innerHTML=pill(!t.managed.tokenSaved?'Stopped':t.running?'Running':'Stopped');
 }catch(e){}
 try{const ph=await api('/api/phone');if(view!=='dash')return;
  $('phoneBox').innerHTML=phoneCards(ph);
  if(ph.throughput&&$('netRate')){$('netRate').textContent='↓ '+ph.throughput.downKBs+' KB/s ↑ '+ph.throughput.upKBs+' KB/s';
   $('netTotal').textContent='↓ '+fmt(ph.throughput.totalRx)+' ↑ '+fmt(ph.throughput.totalTx)}
  const ip=ph.ifaces&&ph.ifaces[0]&&ph.ifaces[0].ip;
  if(ip&&$('lanUrl'))$('lanUrl').innerHTML='<a class="btn" href="http://'+esc(ip)+':8080" target="_blank">http://'+esc(ip)+':8080</a>';
 }catch(e){}
 try{const a=await api('/api/activity');if(view==='dash'&&$('actLog'))
  $('actLog').textContent=(a.log||'Ready.')+'\\n(sejak panel start '+a.startedAt+')'}catch(e){}
}
/* Services segmented APK */
let svcTab13='processes';
function svcTabGo13(t){svcTab13=t;vServices()}
vServices=async function(){
 $('main').innerHTML=head('Services','Supervised processes, runtimes, databases and schedules.')+
 tabsHtml([['processes','Processes'],['runtimes','Runtimes'],['databases','Databases'],['schedules','Schedules']],svcTab13,'svcTabGo13')+
 '<div id="svcBody">'+skel(3)+'</div>';
 if(svcTab13==='processes')svcProcesses();
 else if(svcTab13==='runtimes')svcRuntimes13();
 else if(svcTab13==='databases')svcDatabases();
 else svcSchedules();
};
async function svcProcesses(){
 const d=await api('/api/services/list');if(view!=='services'||svcTab13!=='processes')return;
 const items=d.items.filter(function(x){return x.installed||x.id==='panel'});
 $('svcBody').innerHTML=items.length?items.map(function(s){
  return '<div class="card fadeup" style="margin-bottom:12px"><div class="svc"><span class="dot'+(s.up?'':' down')+'" style="width:10px;height:10px"></span>'+
  '<div style="flex:1;min-width:160px"><b>'+esc(s.name)+'</b><div class="sub">'+esc(s.detail)+'</div></div>'+pill(s.status)+'</div>'+
  '<div class="sub" style="margin-top:8px">'+esc(s.message)+'</div>'+
  '<div class="row" style="margin-bottom:0"><span class="muted">'+(s.up?'Process is up':'Stopped')+'</span><div class="spacer"></div>'+
  '<button class="btn sm" onclick="svcDetail(\\''+s.id+'\\')">Logs / Detail</button>'+
  (s.up?'<button class="btn sm danger" onclick="svcAct13(this)" data-id="'+s.id+'" data-a="stop">■ Stop</button>'
       :'<button class="btn sm primary" onclick="svcAct13(this)" data-id="'+s.id+'" data-a="start">▶ Start</button>')+
  '<button class="btn sm" onclick="svcAct13(this)" data-id="'+s.id+'" data-a="restart">Restart</button></div></div>'}).join('')
  :'<div class="card empty">No services installed. Install the stack from Home.</div>';
}
async function svcAct13(btn){
 if(btn.dataset.a==='stop'&&!confirm('Stop service ini?'))return;
 spinBtn(btn,true);const d=await post('/api/service/action2',{id:btn.dataset.id,action:btn.dataset.a});
 spinBtn(btn,false);toast(d.error||d.output||'OK',!!d.error);setTimeout(vServices,800);
}
async function svcDetail(id){
 modal('<h3 style="margin:0 0 10px">Memuat…</h3>');
 const d=await api('/api/service/detail?id='+encodeURIComponent(id));
 if(d.error){toast(d.error,true);closeModal();return}
 modal('<h3 style="margin:0 0 4px">'+esc(d.item.name)+' '+pill(d.item.status)+'</h3><div class="sub muted">'+esc(d.item.detail)+' · '+esc(d.item.message)+'</div>'+
  (d.supervisor&&d.supervisor.length?'<div class="lbl" style="margin-top:14px">Workers</div>'+d.supervisor.map(function(w){return '<div class="mono sub">'+esc(w.name)+' — '+esc(w.command)+'</div>'}).join(''):'')+
  '<div class="lbl" style="margin-top:14px">Logs'+(d.logFile?' · '+esc(d.logFile):'')+'</div><pre>'+ansiHtml(d.log)+'</pre>'+
  (d.configs.length?'<div class="lbl" style="margin-top:14px">Config</div>'+d.configs.map(function(c){
    return '<div class="row"><span class="mono" style="flex:1">'+esc(c)+'</span><button class="btn sm" onclick="svcConfig(\\''+esc(c)+'\\')">Edit</button></div>'}).join(''):'')+
  '<div class="row" style="margin-bottom:0"><button class="btn" onclick="svcDetail(\\''+id+'\\')">Refresh log</button><button class="btn" onclick="closeModal()">Close</button></div>');
}
async function svcConfig(file){
 const d=await api('/api/service/config?path='+encodeURIComponent(file));
 if(d.error){toast(d.error,true);return}
 modal('<h3 style="margin:0 0 10px">Edit config</h3><div class="mono sub">'+esc(file)+'</div>'+
  '<textarea id="cfgBody" style="min-height:44vh;margin-top:10px">'+esc(d.content)+'</textarea>'+
  '<div class="row" style="margin-bottom:0"><button class="btn primary" id="cfgSave">Save</button><button class="btn" onclick="closeModal()">Cancel</button></div>');
 $('cfgSave').onclick=async function(){const r=await post('/api/service/config',{path:file,content:$('cfgBody').value});
  toast(r.error||r.note,!!r.error);if(!r.error)closeModal()};
}
async function svcRuntimes13(){
 let d;try{d=await api('/api/runtimes/catalog',{timeout:20000})}catch(e){if(view==='services'&&svcTab13==='runtimes'&&$('svcBody'))$('svcBody').innerHTML='<div class="card empty">Katalog runtime gagal dimuat: '+esc(e.message)+'<div class="row" style="justify-content:center"><button class="btn primary" onclick="svcRuntimes13()">Coba lagi</button></div></div>';return}if(view!=='services'||svcTab13!=='runtimes')return;
 const installed={};(d.items||[]).forEach(function(x){installed[x.name.toLowerCase()]=x});
 function isInst(cat,ver){
  return (d.items||[]).some(function(x){const n=x.name.toLowerCase();
   if(cat==='php')return n==='php '+ver&&x.installed;
   if(cat==='node')return n.indexOf('node')===0&&x.version.indexOf(ver)===1||n==='node '+ver;
   if(cat==='go')return n.indexOf('go')===0&&x.version.indexOf(ver)>=0;
   if(cat==='python')return n==='python'&&x.version.indexOf(ver)===0;
   return n.indexOf(cat)===0&&x.installed});
 }
 $('svcBody').innerHTML=d.catalog.map(function(c){
  const any=c.versions.some(function(v){return isInst(c.id,v)});
  return '<div class="card fadeup" style="margin-bottom:12px"><div class="svc"><b style="flex:1">'+esc(c.label)+'</b>'+
   (any?'<span class="badge">installed</span>':'<span class="muted">not installed</span>')+'</div>'+
   (!any?'<div class="sub">'+esc(c.desc)+'</div>':'')+
   '<div class="row" style="margin-bottom:0">'+c.versions.map(function(v){
     const inst=isInst(c.id,v);
     return '<span class="chip">'+esc(c.label+(v?' '+v:''))+(inst?' ✓':'')+'</span>'+
      (inst?((c.id==='php'||c.id==='node'||c.id==='go')?'<button class="btn sm" onclick="rtAct(this)" data-id="'+c.id+'" data-v="'+v+'" data-a="default">Set default</button>':'')+
            '<button class="btn sm danger" onclick="rtAct(this)" data-id="'+c.id+'" data-v="'+v+'" data-a="uninstall">Remove</button>'
           :'<button class="btn sm primary" onclick="rtAct(this)" data-id="'+c.id+'" data-v="'+v+'" data-a="install">Install'+(v?' '+v:'')+'</button>');
   }).join('')+
   '<button class="btn sm" onclick="rtLog(\\''+c.id+'\\')">Log</button></div></div>'}).join('')+
  '<p class="muted">Install/remove jalan di Debian dengan perintah yang sama seperti APK, log streaming di tombol Log. Satu operasi sekali jalan.</p>';
}
async function rtAct(btn){
 const a=btn.dataset.a;
 let confirmTxt='';
 if(a==='uninstall'){confirmTxt=prompt('Uninstall '+btn.dataset.id+' '+btn.dataset.v+'? Ketik HAPUS');if(confirmTxt!=='HAPUS')return}
 if(a==='install'&&!confirm('Install '+btn.dataset.id+' '+btn.dataset.v+'? Butuh internet, bisa beberapa menit.'))return;
 spinBtn(btn,true);
 const d=await post('/api/runtimes/action',{id:btn.dataset.id,version:btn.dataset.v,action:a,confirm:confirmTxt});
 spinBtn(btn,false);toast(d.error||('Working… '+(d.job?d.job.label:'')),!!d.error);
 if(!d.error)rtLog(btn.dataset.id,true);
}
async function rtLog(id,live){
 const show=async function(){const d=await api('/api/runtimes/log?id='+id);
  showLog('Runtime log · '+id,(d.jobs.length?d.jobs.map(function(j){return j.label+(j.running?' · Working…':' · exit '+j.exitCode)}).join('\\n')+'\\n':'')+d.log);
  return d};
 const d=await show();
 if(live||d.jobs.some(function(j){return j.running})){
  const iv=setInterval(async function(){if(!document.querySelector('.modal pre')){clearInterval(iv);return}
   const x=await show();if(!x.jobs.some(function(j){return j.running})){clearInterval(iv);toast('Operasi runtime selesai');vServices()}},3000);
 }
}
/* Projects kartu APK + detail */
vProjects=async function(){
 $('main').innerHTML='<div class="pagehead"><div><h2>Projects</h2><p id="projSub">Sites, apps and workers with their own port and runtime.</p></div><div class="spacer"></div>'+
 '<button class="btn primary" onclick="projForm(null)">＋ New</button> '+
 '<a class="btn" href="/api/projects/manifest">Export</a> '+
 '<label class="btn" style="cursor:pointer">Import<input type="file" class="hide" accept=".json" onchange="projImport(this)"></label></div>'+
 '<div id="syncBar" class="sub" style="margin-bottom:12px">Sync APK: memeriksa folder project…</div><div id="projBody">'+skel(3)+'</div>';
 const d=await api('/api/projects/list');if(view!=='projects')return;
 projCache=d.items||[];
 if(d.sync&&$('syncBar'))$('syncBar').innerHTML='Sync APK · terakhir '+new Date(d.sync.lastSyncAt||Date.now()).toLocaleTimeString()+' · '+d.sync.projectsTotal+' project ('+d.sync.projectsFromApk+' dari folder APK)'+(d.sync.imported?' · '+d.sync.imported+' baru diimpor':'')+'<br><span class="muted">Folder /root/projects + config vhost/supervisor terbaca realtime. Manifest APK terkunci storage Android — Export di sini, Import manifest di aplikasi.</span>';
 const totalDisk=projCache.reduce(function(a,p){return a+(p.disk||0)},0);
 if(totalDisk)$('projSub').textContent='Sites, apps and workers · '+fmt(totalDisk)+' on disk.';
 $('projBody').innerHTML=projCache.length?projCache.map(function(p){
  const status=p.running?'Running':(p.enabled?'Stopped':'Stopped');
  return '<div class="card fadeup" style="margin-bottom:12px"><div class="svc"><span class="dot'+(p.running?'':' down')+'" style="width:10px;height:10px"></span>'+
   '<div style="flex:1;min-width:170px"><b>'+esc(p.name)+'</b>'+(p.source==='apk'?' <span class="badge">APK</span>':p.source==='folder'?' <span class="badge warn">folder</span>':' <span class="badge">panel</span>')+'<div class="sub">'+esc(p.runtime)+(p.version?' '+esc(p.version):'')+' · '+esc(p.mode||'direct')+(p.port?' · :'+p.port:'')+(p.storage==='shared'?' · shared':'')+'</div></div>'+pill(status)+'</div>'+
   '<div class="mono sub">'+esc(p.path)+'</div>'+
   (p.command?'<div class="mono sub">'+esc(p.command)+'</div>':'')+
   (p.webRoot&&p.webRoot!=='.'?'<div class="sub">web root: '+esc(p.webRoot)+'</div>':'')+
   '<div class="sub">'+(p.disk!=null?fmt(p.disk)+' on disk · ':'')+(p.health?(p.health.code?'<span class="oktxt">Healthy · HTTP '+p.health.code+' · '+p.health.ms+' ms</span>':'<span class="errtxt">No response on port '+p.port+'</span>'):'')+
   (p.domain?' · '+esc(p.domain):'')+'</div>'+
   '<div class="row" style="margin-bottom:0">'+
   (p.running?'<button class="btn sm danger" onclick="projAct(this)" data-id="'+esc(p.id)+'" data-a="stop">Stop</button>'
             :'<button class="btn sm primary" onclick="projAct(this)" data-id="'+esc(p.id)+'" data-a="start">Start</button>')+
   '<button class="btn sm" onclick="projAct(this)" data-id="'+esc(p.id)+'" data-a="restart">Restart</button>'+
   '<button class="btn sm" onclick="projDetail(\\''+esc(p.id)+'\\')">Detail / Logs</button>'+
   '<button class="btn sm" onclick="openInTerm(\\''+esc(p.path)+'\\')">Terminal</button>'+
   (p.source==='panel'?'<button class="btn sm" onclick="projEdit(this)" data-id="'+esc(p.id)+'">Edit</button>'+
     '<button class="btn sm danger" onclick="projDel(this)" data-id="'+esc(p.id)+'">Remove</button>'
    :'<button class="btn sm primary" onclick="projAdopt(this)" data-p="'+esc(p.path)+'">Adopt</button>')+
   '</div></div>'}).join('')
  :'<div class="card empty"><b>No projects yet</b><br>Create a PHP site, a Node app, a static page or a queue worker. Each project gets its own port and generated server config.<br><a onclick="projForm(null)">Create the first project</a></div>';
};
let projDetailTab='overview',projDetailId='';
async function projDetail(id,tab){
 projDetailId=id;projDetailTab=tab||'overview';
 modal('<h3 style="margin:0">Memuat project…</h3>');
 const d=await api('/api/projects/detail?id='+encodeURIComponent(id));
 if(d.error){toast(d.error,true);closeModal();return}
 const p=d.project;
 let body='';
 if(projDetailTab==='overview'){
  body='<dl class="kv"><dt>Runtime</dt><dd>'+esc(p.runtime)+(p.version?' '+esc(p.version):'')+'</dd><dt>Mode</dt><dd>'+esc(p.mode||'direct')+'</dd>'+
  '<dt>Port</dt><dd>'+(p.port||'—')+'</dd><dt>Path</dt><dd class="mono">'+esc(p.path)+'</dd>'+
  '<dt>Command</dt><dd class="mono">'+esc(p.command||'(default)')+'</dd><dt>Web root</dt><dd>'+esc(p.webRoot||'.')+'</dd>'+
  '<dt>Health</dt><dd>'+(p.health?(p.health.code?'Healthy · HTTP '+p.health.code+' · '+p.health.ms+' ms':'No response on port '+p.port):'—')+'</dd>'+
  '<dt>Domain</dt><dd>'+esc(p.domain||'—')+'</dd></dl>'+
  (d.git?'<div class="lbl" style="margin-top:14px">Git</div><pre>'+esc(d.git)+'</pre><div class="row"><button class="btn sm primary" onclick="projGit(\\'pull\\')">Git pull</button><button class="btn sm" onclick="projGit(\\'status\\')">Git status</button></div>':'')+
  '<div class="row"><button class="btn sm" onclick="openInFiles(\\''+esc(p.path)+'\\');closeModal()">Files</button>'+
  '<button class="btn sm" onclick="openInTerm(\\''+esc(p.path)+'\\');closeModal()">Terminal</button>'+
  '<button class="btn sm" onclick="projVhostById(\\''+esc(p.id)+'\\')">Vhost</button></div>';
 }else if(projDetailTab==='logs'){
  body='<pre id="projLogPre">'+ansiHtml(d.log)+'</pre><div class="row"><button class="btn sm" onclick="projDetail(projDetailId,\\'logs\\')">Refresh</button><span class="muted">auto-refresh 3 detik selama modal terbuka</span></div>';
 }else if(projDetailTab==='env'){
  const keys=Object.keys(d.env||{});
  body='<p class="muted">.env di folder project'+(d.envExists?'':' (belum ada, akan dibuat)')+'. Restart project supaya berlaku.</p>'+
   '<div id="envRows">'+(keys.length?keys.map(function(k){return envRow(k,d.env[k])}).join(''):envRow('',''))+'</div>'+
   '<div class="row"><button class="btn sm" onclick="document.getElementById(\\'envRows\\').insertAdjacentHTML(\\'beforeend\\',envRow(\\'\\',\\'\\'))">＋ Tambah variabel</button>'+
   '<button class="btn sm primary" onclick="projEnvSave(\\''+esc(p.id)+'\\')">Save .env</button></div>';
 }else if(projDetailTab==='domain'){
  body='<p class="muted">Hostname publik project ini. Route lokal tersimpan di panel; route publik tetap Apply routes di Tunnel/Cloudflare.</p>'+
   '<input id="domIn" style="width:100%" placeholder="app.example.com" value="'+esc(p.domain||'')+'">'+
   '<div class="row"><button class="btn primary" onclick="projDomainSave(\\''+esc(p.id)+'\\')">Save domain</button></div>'+
   (d.routes.length?'<div class="sub">Route lokal: '+d.routes.map(function(r){return esc(r.hostname)+' → '+r.port}).join(', ')+'</div>':'');
 }else{
  body='<p class="muted">Settings project: nama, port, command, web root, version.</p><div class="row">'+
   (p.source==='panel'?'<button class="btn primary" onclick="closeModal();projEditById(\\''+esc(p.id)+'\\')">Edit project</button>'
                     :'<button class="btn primary" onclick="projAdoptPath(\\''+esc(p.path)+'\\')">Adopt project</button>')+
   '<button class="btn" onclick="projActById(\\''+esc(p.id)+'\\',\\'restart\\')">Restart</button></div>';
 }
 modal('<h3 style="margin:0 0 4px">'+esc(p.name)+' '+pill(p.running?'Running':'Stopped')+'</h3>'+
  '<div class="sub muted">'+esc(p.runtime)+' · :'+(p.port||'—')+' · '+esc(p.path)+'</div>'+
  tabsHtml([['overview','Overview'],['logs','Logs'],['env','Env'],['domain','Domain'],['settings','Settings']],projDetailTab,'projDetailTabGo')+
  body+'<div class="row" style="margin-bottom:0"><button class="btn" onclick="closeModal()">Close</button></div>');
 if(projDetailTab==='logs'){
  const iv=setInterval(async function(){const el=$('projLogPre');if(!el){clearInterval(iv);return}
   try{const x=await api('/api/projects/detail?id='+encodeURIComponent(projDetailId));
    el.innerHTML=ansiHtml(x.log);el.scrollTop=el.scrollHeight}catch(e){}},3000);
 }
}
function projDetailTabGo(t){projDetail(projDetailId,t)}
function envRow(k,v){return '<div class="row envrow"><input class="envk" placeholder="KEY" value="'+esc(k)+'" style="flex:1;min-width:110px"><input class="envv" placeholder="value" value="'+esc(v)+'" style="flex:2;min-width:140px"><button class="btn sm danger" onclick="this.parentNode.remove()">×</button></div>'}
async function projEnvSave(id){
 const env={};document.querySelectorAll('.envrow').forEach(function(r){
  const k=r.querySelector('.envk').value.trim();if(k)env[k]=r.querySelector('.envv').value});
 const d=await post('/api/projects/env',{id:id,env:env});toast(d.error||d.note,!!d.error);
}
async function projDomainSave(id){
 const d=await post('/api/projects/domain',{id:id,hostname:$('domIn').value.trim()});
 toast(d.error||d.note,!!d.error);if(!d.error)vProjects();
}
async function projGit(action){
 const d=await post('/api/projects/git',{id:projDetailId,action:action});
 showLog('Git '+action,d.error||d.output||'OK');
}
function projEditById(id){const p=projCache.find(function(x){return x.id===id});if(p)projForm(p)}
async function projActById(id,a){const d=await post('/api/projects/action',{id:id,action:a});toast(d.error||'OK',!!d.error);closeModal();vProjects()}
async function projVhostById(id){const d=await post('/api/projects/action',{id:id,action:'vhost'});showLog('Vhost',d.error||d.vhost||d.output||'OK')}
async function projAdoptPath(path){const d=await post('/api/projects/adopt',{path:path});toast(d.error||'Project diadopsi',!!d.error);closeModal();vProjects()}
/* Tunnel APK */
vTunnel=async function(){
 $('main').innerHTML=head('Cloudflare Tunnel','Publish this phone without opening a port on your router.')+'<div id="tunBody">'+skel(3)+'</div>';
 const d=await api('/api/tunnel/full');if(view!=='tunnel')return;
 window._tunRoutes=d.routes||[];
 $('tunBody').innerHTML=
 '<div class="card fadeup"><div class="lbl">Connector token</div>'+
 '<div class="sub">Cloudflare Zero Trust → Networks → Tunnels → your tunnel → Install connector. Copy the token after --token.</div>'+
 '<div class="row"><input id="tunTok" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" style="flex:1;min-width:200px" placeholder="'+(d.managed.tokenSaved?'token tersimpan (tersembunyi)':'eyJhIjoi…')+'">'+
 '<button class="btn" onclick="var i=$(\\'tunTok\\');i.type=i.type===\\'password\\'?\\'text\\':\\'password\\'">Show/Hide</button>'+
 '<button class="btn primary" onclick="tunSaveToken(this)">Save token</button>'+
 (d.managed.tokenSaved?'<button class="btn danger" onclick="tunDelToken()">Delete</button>':'')+'</div><div class="muted" id="tunTokStat" style="margin-top:8px"></div></div>'+
 '<div class="card fadeup" style="margin-top:14px"><div class="svc"><span class="dot'+(d.running?'':' down')+'" style="width:10px;height:10px"></span>'+
 '<div style="flex:1"><b>Connector</b><div class="sub">'+(!d.managed.tokenSaved?'No connector token saved':d.running?'Connected'+(d.connections?' · '+d.connections+' connection(s)':'')+(d.external?' · dari aplikasi':' · panel-managed'):'Not started')+
 (d.managed.version?' · '+esc(d.managed.version):'')+'</div></div>'+pill(d.running?'Running':'Stopped')+'</div>'+
 (d.lastError?'<div class="sub errtxt">'+esc(d.lastError)+'</div>':'')+
 '<div class="row" style="margin-bottom:0">'+
 (d.managed.binary?'':'<button class="btn primary" onclick="tunInstall(this)">Install cloudflared</button>')+
 (d.running&&!d.external?'<button class="btn danger" onclick="tunAct(this,\\'stop\\')">Stop tunnel</button>'
  :'<button class="btn primary" onclick="tunAct(this,\\'start\\')">Start tunnel</button>')+
 '<button class="btn" onclick="tunAct(this,\\'restart\\')">Restart</button>'+
 '<button class="btn" onclick="tunLog(this)">Logs</button></div><div class="muted" id="tunActStat" style="margin-top:8px"></div></div>'+
 secHead('PUBLIC ROUTES')+
 '<div class="card fadeup"><div class="sub">Route lokal panel (hostname → port). Apply ke Cloudflare butuh API token — dari aplikasi AndroidVPS → Tunnel, atau dashboard Cloudflare. Panel tidak menyimpan API token.</div>'+
 '<div class="row"><input id="rtHost" placeholder="app.example.com" style="flex:1;min-width:170px"><input id="rtPort" type="number" placeholder="8091" style="width:110px">'+
 '<button class="btn primary" onclick="tunRouteSave(this)">Add</button></div><div class="muted" id="rtStat" style="margin:8px 0"></div>'+
 ((d.routes&&d.routes.length)?d.routes.map(function(r){
   return '<div class="svcrow"><div style="flex:1"><b>'+esc(r.hostname)+'</b><div class="sub">→ 127.0.0.1:'+r.port+(r.project?' · '+esc(r.project):'')+'</div></div>'+
   '<button class="btn sm" onclick="tunTestRoute(this)" data-h="'+esc(r.hostname)+'" data-p="'+r.port+'">Test</button>'+
   '<button class="btn sm danger" onclick="tunRouteDel(this)" data-h="'+esc(r.hostname)+'">Remove</button></div>'}).join('')
  :'<div class="empty">No routes yet. Add app.example.com → 8080 to publish a project.</div>')+
 ((d.detectedRoutes&&d.detectedRoutes.length)?'<div class="lbl" style="margin-top:14px">Terdeteksi dari config/vhost</div>'+
   d.detectedRoutes.map(function(r){return '<div class="sub mono">'+esc(r.hostname)+' → '+esc(r.service)+'</div>'}).join(''):'')+
 '</div>'+
 secHead('ROUTE LOG')+'<div class="card"><pre id="tunLogOut" style="border:0;padding:0;background:none">'+ansiHtml((d.log||'No output yet.').split('\\n').slice(-20).join('\\n'))+'</pre></div>';
};
/* Settings APK sections */
const _vSettings13=vSettings;
vSettings=async function(){
 await _vSettings13();
 const main=$('main');if(!main||view!=='settings')return;
 const extra=document.createElement('div');
 extra.innerHTML=secHead('DEVICE')+
 '<div class="card"><b>Battery optimization</b><div class="sub">Di aplikasi AndroidVPS → Settings → Battery optimization → Request exemption. Android tidak akan membekukan server saat layar mati. Panel web tidak bisa meminta izin ini.</div>'+
 '<div class="sub" style="margin-top:10px">Phantom process killer (Android 12+):</div><pre>adb shell device_config put activity_manager max_phantom_processes 2147483647</pre></div>'+
 secHead('ANTI-LOCK')+
 '<div class="card"><b>Anti-lock layar mati</b><div class="sub" id="antiLockStat">Memeriksa helper…</div>'+
 '<div class="sub" style="margin-top:8px">Satu code di Termux (helper lama otomatis diganti):<br>'+
 '<span class="mono">cd ~/androidvps-panel &amp;&amp; git pull &amp;&amp; su -c "sh $PWD/battery-helper.sh"</span><br>'+
 'Helper root menerapkan kernel wake lock (CPU tidak suspend), wifi_sleep_policy=2, doze whitelist + appops background + standby active untuk AndroidVPS+Termux, phantom killer off, battery saver/doze off — diterapkan ulang tiap menit, hasilnya diverifikasi di status di atas. Keepalive panel restart panel/cloudflared/nginx/project enabled (relay) yang mati tiap 15 detik.<br>'+
 '<b>Batas jujur:</b> custom ROM/vendor freezer agresif masih bisa membunuh aplikasi. Opsi terakhir: Developer options → Stay awake while charging + brightness minimum.</div>'+
 '<div class="row"><button class="btn" onclick="antiLockLoad()">Refresh status</button></div></div>'+
 secHead('MEMORY')+
 '<div class="card"><b>RAM / swap / zram</b><div class="sub" id="memStat">Memeriksa…</div>'+
 '<div id="memProjects" style="margin-top:10px"></div>'+
 '<div class="sub" style="margin-top:8px">Centang project non-esensial yang boleh dibunuh saat bersih-bersih. Panel/relay/cloudflared/nginx tidak pernah dibunuh. Drop caches hanya via root helper dan jujur: itu membuang page cache, tidak menambah RAM bebas beneran — available sebelum/sesudah ditampilkan.</div>'+
 '<div class="row"><button class="btn primary" onclick="memClean(this)">Bersihkan RAM</button>'+
 '<button class="btn danger" onclick="memResetSwap(this)">Reset swap/zram</button>'+
 '<button class="btn" onclick="memLoad()">Refresh</button></div>'+
 '<div class="sub" id="memResult"></div>'+
 '<div class="switchrow" style="margin-top:12px"><div class="grow"><b>Auto-clean</b><div class="sub">Bila RAM available di bawah threshold: drop caches via helper + bunuh project tercentang. Cek tiap menit, maks sekali 10 menit.</div></div>'+switchHtml('memAutoSwitch','Auto-clean')+'</div>'+
 '<div class="row"><label class="sub">Threshold available %</label><input id="memThreshold" type="number" min="1" max="90" style="width:90px">'+
 '<button class="btn" onclick="memSaveSettings(this)">Simpan auto-clean</button></div></div>'+
 secHead('ROOT / STATUS HP')+
 '<div class="card"><b>Tes akses root</b><div class="sub">Cek root Android terjangkau dari Debian untuk baterai/sinyal. Catatan: uid=0 di Debian itu root proot palsu — yang dihitung hanya su Android + dumpsys yang terbukti jalan.</div>'+
 '<div class="row"><button class="btn primary" id="rootTestBtn">Tes akses root</button></div><div id="rootTestOut" class="hide"></div>'+
 '<div class="lbl" style="margin-top:14px">Anti-lock + baterai/sinyal/memory via battery-helper (jalur yang jalan di proot)</div>'+
 '<div class="sub">Panel di dalam proot tidak bisa menyentuh Android langsung. Helper kecil ini jalan di sisi Android sebagai root, menulis baterai/sinyal tiap 15 detik ke <span class="mono">/sdcard/AndroidVPS/battery.json</span>, panel membacanya realtime.</div>'+
 '<div class="sub" style="margin-top:8px">1. Install <b>Termux</b> (F-Droid), buka, lalu:<br><span class="mono">pkg install -y git</span><br>'+
 '2. Ambil helper:<br><span class="mono">git clone https://github.com/rqzaa/androidvps-panel.git</span><br>'+
 '3. Jalankan sebagai root:<br><span class="mono">cd ~/androidvps-panel &amp;&amp; su -c "sh $PWD/battery-helper.sh"</span><br>'+'Prompt <b>Magisk</b> muncul: tap <b>Allow</b> + centang ingat pilihan. Kalau prompt tidak muncul, buka aplikasi <b>Magisk → Superuser</b>, beri izin root ke <b>Termux</b>, lalu ulangi langkah 3.<br>'+
 'Biarkan Termux jalan (jangan swipe-kill). Status HP di Home langsung terisi; umur data tampil di kartu Battery, basi &gt;60 detik ditandai.</div></div>'+
 secHead('REMOTE ACCESS')+'<div class="card"><b>SSH keys</b><div id="sshKeys" class="sub">Memuat…</div></div>'+
 secHead('WEB SERVER')+'<div class="card"><div class="sub">nginx · Installed with the stack. Listens on port 8080.<br>Caddy · install dari Services → Runtimes, switch web server dari aplikasi.</div></div>'+
 secHead('UPDATES')+'<div class="card"><div class="sub">Panel web v1.4.6 · update panel dari kartu Update di atas. Update APK dari aplikasi (GitHub release + installer sistem).</div></div>'+
 secHead('ABOUT')+'<div class="card"><div class="sub">AndroidVPS Panel web v1.4.6 — rombak menyamai APK. Debian runs under proot. Fitur Android murni (battery exemption, foreground service, wake/Wi-Fi lock, install Debian/APK) tetap di aplikasi.</div></div>';
 main.appendChild(extra);
 antiLockLoad();memLoad();
 const btn=$('rootTestBtn');
 if(btn)btn.onclick=async function(){spinBtn(btn,true);let d;try{d=await post('/api/settings/root-test',{})}catch(e){d={verdict:'Tes gagal: '+e.message}}
  spinBtn(btn,false);const out=$('rootTestOut');out.classList.remove('hide');
  out.innerHTML='<pre style="white-space:pre-wrap">'+esc(d.verdict||d.note||'tidak ada hasil')+'</pre>'+
   '<details><summary class="muted" style="cursor:pointer">Detail teknis (JSON)</summary><pre>'+esc(JSON.stringify(d,null,2).slice(0,4000))+'</pre></details>'};
 try{const d=await api('/api/settings/ssh/keys');const box=$('sshKeys');if(box)
  box.innerHTML=d.keys.length?d.keys.map(function(k,i){
   return '<div class="row"><span class="mono" style="flex:1">'+esc(k.type)+' '+esc(k.preview)+' '+esc(k.comment)+'</span>'+
   '<button class="btn sm danger" onclick="sshKeyDel('+i+')">Delete</button></div>'}).join('')
   :'Belum ada public key. Tambah dari kartu SSH di atas.'}catch(e){}
};
async function sshKeyDel(i){
 if(!confirm('Hapus SSH key ini?'))return;
 const d=await post('/api/settings/ssh/keys/delete',{index:i});
 toast(d.error||'Key dihapus',!!d.error);vSettings();
}
/* Anti-lock + Memory UI */
function yn(v){return v?'✓':'✗'}
async function antiLockLoad(){
 const box=$('antiLockStat');if(!box)return;
 try{const d=await api('/api/settings/antilock');const a=d.antiLock;
  box.innerHTML=!d.helperDetected?'❌ Helper belum terdeteksi. Jalankan satu code di bawah di Termux.':
   (d.helperStale?'⚠️ Helper BASI '+d.helperAgeSec+' detik — Termux/helper berhenti, jalankan lagi.':
    '✅ Helper jalan · heartbeat '+d.helperAgeSec+' detik lalu'+(d.helperPid?' · PID '+d.helperPid:''))+
   (a?'<br>Wake lock kernel '+yn(a.wakeLock)+' · wifi_sleep_policy '+(a.wifiSleepPolicy==null?'?':a.wifiSleepPolicy)+
    ' · whitelist APK '+yn(a.whitelistApk)+' Termux '+yn(a.whitelistTermux)+
    ' · appops background '+yn(a.appopsApk)+' · standby '+esc(a.standbyApk||'?')+
    '<br>Phantom max '+esc(a.phantomMax||'?')+(a.phantomMax==='2147483647'?' (killer off)':'')+
    ' · layar '+esc(a.screen||'?')+' · error apply '+a.errors+
    ' · namespace init '+yn(a.nsentered)+
    ((a.lastErrors&&a.lastErrors.length)?'<br><span class="errtxt">'+a.lastErrors.map(esc).join('<br>')+'</span>':'')+
    (a.diag?'<br><span class="sub">diagnosis: '+esc(a.diag)+'</span>':''):'<br>Helper versi lama, belum lapor anti-lock — update + jalankan ulang helper.')+
   '<br>Keepalive panel '+(d.keepaliveRunning?'jalan ✓':'MATI ✗ — nyalakan Keepalive anti-stop di atas')+
   (d.helperDiag?'<br><span class="sub">Path battery.json dicek: '+d.helperDiag.map(function(x){
     return esc(x.path)+(x.exists?' ✓ '+x.ageSec+' dtk'+(x.ok?'':' JSON rusak'):' ✗')}).join(' · ')+'</span>':'')+
   '<br>Battery helper: '+(d.battery?d.battery.percent+'% '+esc(d.battery.status||''):'—')+
   ' · Signal: '+(d.signal?esc([d.signal.dbm!=null?d.signal.dbm+' dBm':'',d.signal.operator,d.signal.type].filter(Boolean).join(' · ')||'—'):'—');
 }catch(e){box.textContent='Gagal memuat status anti-lock: '+e.message}
}
function memCheckedSlugs(){
 return Array.prototype.slice.call(document.querySelectorAll('.memKill:checked')).map(function(x){return x.value});
}
async function memLoad(){
 const box=$('memStat');if(!box)return;
 try{const d=await api('/api/memory');const m=d.memory;
  if(!m){box.textContent='Memory tidak terbaca.';return}
  const usedKB=(m.ramTotalKB||0)-(m.ramAvailableKB||0);
  const swapUsed=Math.max(0,(m.swapTotalKB||0)-(m.swapFreeKB||0));
  box.innerHTML='Sumber: '+esc(d.source)+'<br>'+
   'RAM total '+fmt((m.ramTotalKB||0)*1024)+' · available <b>'+fmt((m.ramAvailableKB||0)*1024)+'</b>'+
   ' · free '+fmt((m.ramFreeKB||0)*1024)+' · cache '+fmt((m.cachedKB||0)*1024)+
   ' · terpakai (total-available) '+fmt(usedKB*1024)+'<br>'+
   'Swap/zram total '+fmt((m.swapTotalKB||0)*1024)+' · terpakai '+fmt(swapUsed*1024)+
   ' · free '+fmt((m.swapFreeKB||0)*1024)+
   (m.swaps&&m.swaps.length?'<br>'+m.swaps.map(function(s){return esc(s.name)+' '+fmt((s.usedKB||0)*1024)+' / '+fmt((s.sizeKB||0)*1024)}).join(' · '):'')+
   (m.zram&&m.zram.length?'<br>'+m.zram.map(function(z){return esc(z.name)+' disk '+fmt(z.diskSizeBytes||0)+
     (z.algorithm?' · '+esc(z.algorithm):'')+(z.origBytes?' · data asli '+fmt(z.origBytes)+' → kompres '+fmt(z.comprBytes||0):'')}).join(' · '):'');
  const pj=$('memProjects');
  if(pj)pj.innerHTML=d.projects.length?d.projects.map(function(p){
    const checked=d.settings.killSlugs.indexOf(p.slug)>=0;
    return '<label class="switchrow" style="padding:6px 0"><input type="checkbox" class="memKill" value="'+esc(p.slug)+'"'+
     (checked?' checked':'')+(p.essential?' disabled':'')+'><span class="grow"><b>'+esc(p.name)+'</b> <span class="sub">'+
     (p.port?':'+p.port+' · ':'')+(p.running?'Running':'Stopped')+(p.rssKB?' · RSS '+fmt(p.rssKB*1024):'')+
     (p.essential?' · ESENSIAL, tidak dibunuh':'')+'</span></span></label>'}).join('')
   :'<div class="sub">Belum ada project.</div>';
  const sw=$('memAutoSwitch');if(sw)sw.checked=!!d.settings.autoClean;
  const th=$('memThreshold');if(th)th.value=d.settings.thresholdPct;
  const lc=d.helper&&d.helper.lastCommand;
  const res=$('memResult');
  if(res&&lc)res.innerHTML='Perintah helper terakhir: '+esc(lc.action)+' '+(lc.ok?'✓':'✗')+' '+esc(lc.detail)+
   (lc.beforeAvailableKB!=null?' · available '+fmt(lc.beforeAvailableKB*1024)+' → '+fmt((lc.afterAvailableKB||0)*1024):'');
 }catch(e){box.textContent='Gagal memuat memory: '+e.message}
}
async function memClean(btn){
 const slugs=memCheckedSlugs();
 if(slugs.length&&!confirm('Bunuh project tercentang ('+slugs.join(', ')+') + drop caches via root helper?'))return;
 spinBtn(btn,true);
 try{const d=await post('/api/memory/clean',{killSlugs:slugs});
  $('memResult').innerHTML='Available sebelum: <b>'+fmt((d.beforeAvailableKB||0)*1024)+'</b>'+
   (d.killed&&d.killed.length?'<br>Dibunuh: '+esc(d.killed.join(', ')):'')+
   (d.skipped&&d.skipped.length?'<br>Dilewati: '+esc(d.skipped.join(', ')):'')+
   '<br>Drop caches: '+(d.dropCaches&&d.dropCaches.error?'✗ '+esc(d.dropCaches.error):'terkirim ke helper, hasil tampil di Refresh')+
   '<br>'+esc(d.note||'');
  setTimeout(memLoad,4000);setTimeout(memLoad,12000);
 }catch(e){toast(e.message,true)}
 spinBtn(btn,false);
}
async function memResetSwap(btn){
 if(!confirm('Reset swap/zram? Swapoff memindahkan isi swap ke RAM — bila RAM penuh bisa OOM-kill. Helper menolak bila available < swap terpakai + 256MB. Lanjut?'))return;
 spinBtn(btn,true);
 try{const d=await post('/api/memory/reset-swap',{confirm:true});
  toast(d.error||'Reset swap terkirim ke helper, hasil tampil di Refresh',!!d.error);
  setTimeout(memLoad,5000);setTimeout(memLoad,15000);
 }catch(e){toast(e.message,true)}
 spinBtn(btn,false);
}
async function memSaveSettings(btn){
 spinBtn(btn,true);
 try{const d=await post('/api/memory/settings',{autoClean:$('memAutoSwitch').checked,
   thresholdPct:parseInt($('memThreshold').value,10)||10,killSlugs:memCheckedSlugs()});
  toast(d.error||'Auto-clean tersimpan',!!d.error);memLoad();
 }catch(e){toast(e.message,true)}
 spinBtn(btn,false);
}
/* Databases detail tombol */
const _svcDatabases13=svcDatabases;
svcDatabases=async function(){
 await _svcDatabases13();
 document.querySelectorAll('#svcBody .card').forEach(function(){});
};
async function dbDetail(engine,name){
 const d=await api('/api/databases/detail?engine='+engine+'&name='+encodeURIComponent(name));
 if(d.error){toast(d.error,true);return}
 modal('<h3 style="margin:0 0 10px">'+esc(name)+'</h3><div class="sub muted">'+esc(engine)+' · size '+esc(d.sizeMB||'—')+'</div>'+
  (d.tables.length?'<table><tr><th>Table</th><th>Size</th></tr>'+d.tables.map(function(t){
   return '<tr><td class="mono">'+esc(t.name)+'</td><td>'+esc(t.sizeKB)+'</td></tr>'}).join('')+'</table>'
   :'<div class="empty">No tables yet.</div>')+
  '<div class="row" style="margin-bottom:0"><button class="btn" onclick="closeModal()">Close</button></div>');
}

api('/api/stats').then(s=>{$('sideStat').textContent='Server jalan';$('sideHost').textContent=s.hostname+' · '+s.platform}).catch(()=>{});
try{renderNav();go((location.hash||'#dash').slice(1) in {dash:1,services:1,projects:1,files:1,term:1,tunnel:1,settings:1}?(location.hash||'#dash').slice(1):'dash')}catch(err){console.error(err);$('main').innerHTML='<div class="card"><div class="lbl">Panel gagal start</div><div class="sub mono">'+esc(err&&err.message||err)+'</div><div class="row"><button class="btn primary" onclick="location.reload()">Refresh panel</button></div></div>'}
setInterval(()=>{if(view==='dash'&&!document.hidden)dash13()},30000);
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
      const cd = /^cd(?:\s+("[^"]*"|'[^']*'|[^\s;&|]+))?\s*(?:(&&|;)\s*([\s\S]+))?$/.exec(cmd);
      if (cd) {
        const arg = cd[1] ? cd[1].replace(/^["']|["']$/g, '') : '';
        const dest = arg ? path.resolve(termCwd, arg.replace(/^~(?=\/|$)/, os.homedir())) : os.homedir();
        let cdErr = '';
        try { if (!(await fs.promises.stat(dest)).isDirectory()) throw new Error('bukan folder: ' + arg); termCwd = dest; }
        catch (e) { cdErr = 'cd: ' + (e.code === 'ENOENT' ? 'folder tidak ada: ' + arg : e.message); }
        if (!cd[3]) return json(res, 200, { output: cdErr, cwd: termCwd });
        if (cdErr && cd[2] === '&&') return json(res, 200, { output: cdErr, cwd: termCwd });
        const r2 = await run(cd[3], { cwd: termCwd, timeout: 30000, shell: '/bin/bash', env: Object.assign({}, process.env, { TERM: 'xterm-256color' }) });
        const code2 = r2.err && typeof r2.err.code === 'number' ? '\n[exit ' + r2.err.code + ']' : '';
        return json(res, 200, { output: (cdErr ? cdErr + '\n' : '') + r2.out + code2, cwd: termCwd });
      }
      const r = await run(cmd, { cwd: termCwd, timeout: 30000, shell: '/bin/bash', env: Object.assign({}, process.env, { TERM: 'xterm-256color' }) });
      const code = r.err && typeof r.err.code === 'number' ? '\n[exit ' + r.err.code + ']' : '';
      return json(res, 200, { output: r.out + code, cwd: termCwd });
    }
    /* ----- Services / Projects / Tunnel / Settings (paritas APK sebisa Debian) ----- */
    if (p === '/api/health') {
      const targets = [['nginx', 8080], ['Node app', 3000], ['Panel', PORT]];
      const items = [];
      for (const [name, port] of targets) {
        const t0 = Date.now();
        const code = await new Promise(resolve => {
          const rq = http.get({ host: '127.0.0.1', port, path: '/', timeout: 1500 }, rs => { rs.resume(); resolve(rs.statusCode); });
          rq.on('timeout', () => { rq.destroy(); resolve(0); });
          rq.on('error', () => resolve(0));
        });
        items.push({ name, url: 'http://127.0.0.1:' + port + '/', code, ms: code ? Date.now() - t0 : null });
      }
      return json(res, 200, { items });
    }
    const SVC_DEFS = [
      { id: 'nginx', name: 'nginx', port: 8080, proc: /nginx/, bins: ['/usr/sbin/nginx'], actions: ['reload', 'test'] },
      { id: 'php-fpm', name: 'PHP-FPM', port: 0, proc: /php-fpm/, bins: [], binGlob: '/usr/sbin/php-fpm', actions: ['restart'] },
      { id: 'node', name: 'Node app', port: 3000, proc: /node .*server\.js/, bins: [], actions: [] },
      { id: 'mariadb', name: 'MariaDB', port: 3306, proc: /mariadbd|mysqld/, bins: ['/usr/sbin/mariadbd', '/usr/sbin/mysqld'], init: 'mariadb', actions: ['restart'] },
      { id: 'postgresql', name: 'PostgreSQL', port: 5432, proc: /postgres/, bins: ['/usr/lib/postgresql'], init: 'postgresql', actions: ['restart'] },
      { id: 'sshd', name: 'OpenSSH', port: 2222, proc: /sshd/, bins: ['/usr/sbin/sshd'], init: 'ssh', actions: ['restart'] },
      { id: 'cloudflared', name: 'Cloudflare Tunnel', port: 0, proc: /cloudflared/, bins: [], actions: [] },
      { id: 'panel', name: 'Panel web ini', port: PORT, proc: null, bins: [], actions: ['restart'] }
    ];
    function portOpen(port) {
      if (!port) return Promise.resolve(false);
      return new Promise(resolve => {
        const s = net.connect({ host: '127.0.0.1', port, timeout: 400 });
        s.on('connect', () => { s.destroy(); resolve(true); });
        s.on('timeout', () => { s.destroy(); resolve(false); });
        s.on('error', () => resolve(false));
      });
    }
    async function svcList() {
      const ps = (await run('ps aux 2>/dev/null')).out;
      const items = [];
      for (const d of SVC_DEFS) {
        const procUp = d.id === 'panel' ? true : (d.proc ? d.proc.test(ps) : false);
        const open = await portOpen(d.port);
        let installed = procUp || open;
        for (const b of d.bins) if (fs.existsSync(b)) installed = true;
        if (d.binGlob) { try { if (fs.readdirSync('/usr/sbin').some(f => f.startsWith('php-fpm'))) installed = true; } catch (e) {} }
        const actions = [];
        if (installed) for (const a of d.actions) {
          if (a === 'restart' && d.init && !fs.existsSync('/etc/init.d/' + d.init)) continue;
          if (a === 'restart' && d.id === 'php-fpm' && !fs.existsSync('/etc/init.d') ) continue;
          actions.push(a);
        }
        items.push({ id: d.id, name: d.name, port: d.port, up: procUp || open, installed,
          detail: procUp ? 'proses terdeteksi' : (open ? 'port merespons' : (installed ? 'terpasang, tidak jalan' : 'tidak terdeteksi di Debian')),
          actions });
      }
      return items;
    }
    if (p === '/api/services') return json(res, 200, { items: await svcList2() });
    if (p === '/api/service/action' && req.method === 'POST') {
      const d = await readJson(req);
      const def = SVC_DEFS.find(x => x.id === d.id);
      if (!def || !def.actions.includes(d.action)) return json(res, 400, { error: 'aksi tidak tersedia di panel, pakai aplikasi' });
      let cmd = null;
      if (def.id === 'nginx' && d.action === 'reload') cmd = 'nginx -t 2>&1 && nginx -s reload 2>&1 && echo "nginx reload OK"';
      if (def.id === 'nginx' && d.action === 'test') cmd = 'nginx -t 2>&1';
      if (def.id === 'php-fpm' && d.action === 'restart') cmd = 'for s in /etc/init.d/php*-fpm; do [ -e "$s" ] && service "$(basename "$s")" restart; done; echo selesai';
      if (def.init && d.action === 'restart') {
        if (!fs.existsSync('/etc/init.d/' + def.init)) return json(res, 200, { output: 'Script init ' + def.init + ' tidak ada di proot — restart dari aplikasi AndroidVPS.' });
        cmd = 'service ' + def.init + ' restart 2>&1; echo "exit $?"';
      }
      if (def.id === 'panel' && d.action === 'restart') {
        json(res, 200, { output: 'Panel restart… watchdog start.sh menyalakan lagi dalam beberapa detik.' });
        setTimeout(() => process.exit(0), 300);
        return;
      }
      if (!cmd) return json(res, 400, { error: 'aksi tidak tersedia di panel, pakai aplikasi' });
      const r = await run(cmd, { timeout: 30000, shell: '/bin/bash' });
      return json(res, 200, { output: r.out.trim() || '(tidak ada output)' });
    }
    if (p === '/api/projects') {
      const roots = ['/root', '/var/www/html', '/root/projects', '/var/www', '/home'];
      const seen = new Set(); const items = [];
      const check = dir => {
        if (seen.has(dir)) return; seen.add(dir);
        let type = null, port = null;
        try {
          if (fs.existsSync(path.join(dir, 'package.json'))) {
            type = 'Node';
            const txt = fs.readFileSync(path.join(dir, 'package.json'), 'utf8');
            const m = /PORT[=":\s]+(\d{2,5})/.exec(txt); if (m) port = parseInt(m[1], 10);
            for (const f of ['server.js', 'index.js', 'app.js']) {
              const fp = path.join(dir, f);
              if (!port && fs.existsSync(fp)) {
                const m2 = /(?:listen\(|PORT\s*\|\|\s*|port\s*[:=]\s*)(\d{2,5})/.exec(fs.readFileSync(fp, 'utf8').slice(0, 65536));
                if (m2) port = parseInt(m2[1], 10);
              }
            }
          } else if (fs.existsSync(path.join(dir, 'composer.json'))) type = 'PHP (Composer)';
          else if (fs.existsSync(path.join(dir, 'index.php'))) type = 'PHP';
          else if (fs.existsSync(path.join(dir, 'index.html'))) type = 'Static / HTML';
          else if (fs.existsSync(path.join(dir, 'requirements.txt')) || fs.existsSync(path.join(dir, 'main.py'))) type = 'Python';
          else if (fs.existsSync(path.join(dir, 'go.mod'))) type = 'Go';
        } catch (e) { /* abaikan */ }
        if (type) items.push({ name: path.basename(dir) || dir, path: dir, type, port });
      };
      for (const root of roots) {
        check(root);
        try {
          for (const name of fs.readdirSync(root)) {
            if (name.startsWith('.') || name === 'node_modules' || name === 'panel') continue;
            const full = path.join(root, name);
            try { if (fs.statSync(full).isDirectory()) check(full); } catch (e) {}
          }
        } catch (e) { /* folder tidak ada */ }
      }
      items.sort((a, b) => a.path.localeCompare(b.path));
      return json(res, 200, { items });
    }
    if (p === '/api/tunnel') {
      const ps = (await run('ps aux 2>/dev/null | grep [c]loudflared')).out.trim();
      const up = !!ps;
      let detail = 'Proses cloudflared tidak terdeteksi. Nyalakan tunnel dari aplikasi AndroidVPS.';
      if (up) {
        const line = ps.split('\n')[0].trim().split(/\s+/);
        detail = 'PID ' + (line[1] || '?') + ' · mulai ' + (line[8] || '?') + ' · token tidak ditampilkan di panel.';
      }
      return json(res, 200, { up, detail });
    }
    if (p === '/api/settings/info') {
      let osName = os.platform() + ' ' + os.arch();
      try { const m = /PRETTY_NAME="([^"]+)"/.exec(fs.readFileSync('/etc/os-release', 'utf8')); if (m) osName = m[1] + ' ' + os.arch(); } catch (e) {}
      const up = Math.floor((Date.now() - START) / 1000);
      return json(res, 200, { panelVersion: PANEL_VERSION, node: process.version, os: osName, port: PORT,
        uptime: Math.floor(up / 3600) + 'j ' + Math.floor(up % 3600 / 60) + 'm ' + (up % 60) + 'd', rss: process.memoryUsage().rss });
    }
    if (p === '/api/settings/token' && req.method === 'POST') {
      const d = await readJson(req);
      const a = Buffer.from(String(d.old || '')), b = Buffer.from(TOKEN);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return json(res, 401, { error: 'Token lama salah.' });
      const nw = String(d.new || '');
      if (nw.length < 8) return json(res, 400, { error: 'Token baru minimal 8 karakter.' });
      if (process.env.PANEL_TOKEN) return json(res, 400, { error: 'Token diatur lewat env PANEL_TOKEN, file token tidak dipakai. Ubah env di start.sh.' });
      fs.writeFileSync(path.join(__dirname, '.panel-token'), nw + '\n', { mode: 0o600 });
      return json(res, 200, { ok: true, note: 'restart panel supaya berlaku' });
    }
    if ((p === '/api/panel/restart' || p === '/api/panel/stop') && req.method === 'POST') {
      json(res, 200, { ok: true });
      setTimeout(() => process.exit(0), 300);
      return;
    }
    /* ----- v1.2 routes ----- */
    if (p === '/api/summary') {
      const [svcs, projs] = await Promise.all([svcList2(), projectList(false)]);
      const tun = await run('ps aux 2>/dev/null | grep [c]loudflared');
      const panelLog = panelLogSinceStart(20).log;
      return json(res, 200, {
        servicesUp: svcs.filter(s => s.up).length, servicesTotal: svcs.length,
        servicesDown: svcs.filter(s => s.installed && !s.up).map(s => s.name),
        projects: projs.length, projectsRunning: projs.filter(x => x.running).length,
        schedules: loadSchedules().filter(j => j.enabled).length + apkCronJobs().length,
        tunnelUp: !!tun.out.trim(),
        topDisk: projs.filter(x => x.disk).sort((a, b) => b.disk - a.disk).slice(0, 5)
          .map(x => ({ name: x.name, disk: x.disk })),
        panelLog
      });
    }
    if (p === '/api/databases') return json(res, 200, await cached('databases', 15000, databasesInfo));
    if (p === '/api/databases/create' && req.method === 'POST') {
      const d = await readJson(req);
      const name = String(d.name || ''), engine = d.engine;
      if (!DB_NAME_RE.test(name)) return json(res, 400, { error: 'nama database hanya huruf/angka/underscore, maks 64' });
      const password = crypto.randomBytes(12).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 16);
      if (engine === 'mariadb') {
        const sql = 'CREATE DATABASE `' + name + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; ' +
          "CREATE USER '" + name + "'@'localhost' IDENTIFIED BY '" + password + "'; " +
          'GRANT ALL PRIVILEGES ON `' + name + '`.* TO \'' + name + '\'@\'localhost\'; FLUSH PRIVILEGES;';
        const r = await mariaQuery(sql);
        if (r.err) return json(res, 500, { error: 'gagal: ' + r.out.trim().slice(0, 300) });
        return json(res, 200, { ok: true, user: name, password,
          url: 'mysql://' + name + ':' + password + '@127.0.0.1:3306/' + name });
      }
      if (engine === 'postgresql') {
        const r1 = await pgQuery("CREATE USER " + name + " WITH PASSWORD '" + password + "';");
        if (r1.err) return json(res, 500, { error: 'gagal buat user: ' + r1.out.trim().slice(0, 300) });
        const r2 = await pgQuery('CREATE DATABASE ' + name + ' OWNER ' + name + ';');
        if (r2.err) return json(res, 500, { error: 'gagal buat database: ' + r2.out.trim().slice(0, 300) });
        return json(res, 200, { ok: true, user: name, password,
          url: 'postgresql://' + name + ':' + password + '@127.0.0.1:5432/' + name });
      }
      return json(res, 400, { error: 'engine tidak dikenal' });
    }
    if (p === '/api/databases/drop' && req.method === 'POST') {
      const d = await readJson(req);
      const name = String(d.name || '');
      if (!DB_NAME_RE.test(name)) return json(res, 400, { error: 'nama tidak valid' });
      if (d.confirm !== name) return json(res, 400, { error: 'konfirmasi ketik nama database tidak cocok' });
      if (['mysql', 'information_schema', 'performance_schema', 'sys', 'postgres', 'template0', 'template1'].includes(name))
        return json(res, 400, { error: 'database sistem tidak boleh dihapus' });
      if (d.engine === 'mariadb') {
        const r = await mariaQuery('DROP DATABASE IF EXISTS `' + name + "`; DROP USER IF EXISTS '" + name + "'@'localhost';");
        if (r.err) return json(res, 500, { error: 'gagal: ' + r.out.trim().slice(0, 300) });
        return json(res, 200, { ok: true });
      }
      if (d.engine === 'postgresql') {
        const r = await pgQuery('DROP DATABASE IF EXISTS ' + name + ';');
        if (r.err) return json(res, 500, { error: 'gagal: ' + r.out.trim().slice(0, 300) });
        await pgQuery('DROP USER IF EXISTS ' + name + ';');
        return json(res, 200, { ok: true });
      }
      return json(res, 400, { error: 'engine tidak dikenal' });
    }
    if (p === '/api/schedules') {
      const jobs = loadSchedules();
      return json(res, 200, { items: jobs, apkJobs: apkCronJobs(),
        cronInstalled: fs.existsSync('/usr/sbin/cron') || !!process.env.PANEL_CRON_DIR });
    }
    if (p === '/api/schedules/save' && req.method === 'POST') {
      const d = await readJson(req);
      const name = String(d.name || '').trim().slice(0, 80);
      const schedule = String(d.schedule || '').trim();
      const command = String(d.command || '').trim();
      if (!name || !command) return json(res, 400, { error: 'nama dan command wajib' });
      if (!validCron(schedule)) return json(res, 400, { error: 'format cron tidak valid (5 field: menit jam tanggal bulan weekday)' });
      const jobs = loadSchedules();
      let job = d.id ? jobs.find(j => j.id === d.id) : null;
      if (job) Object.assign(job, { name, schedule, command, cwd: String(d.cwd || '/root'), enabled: d.enabled !== false });
      else { job = { id: crypto.randomBytes(4).toString('hex'), name, schedule, command,
        cwd: String(d.cwd || '/root'), enabled: d.enabled !== false }; jobs.push(job); }
      writeJsonFile(schedFile(), jobs);
      const sync = syncCronFiles(jobs);
      return json(res, 200, { ok: true, job, sync });
    }
    if (p === '/api/schedules/delete' && req.method === 'POST') {
      const d = await readJson(req);
      const jobs = loadSchedules().filter(j => j.id !== d.id);
      writeJsonFile(schedFile(), jobs);
      return json(res, 200, { ok: true, sync: syncCronFiles(jobs) });
    }
    if (p === '/api/schedules/run' && req.method === 'POST') {
      const d = await readJson(req);
      const job = loadSchedules().find(j => j.id === d.id);
      if (!job) return json(res, 404, { error: 'job tidak ditemukan' });
      fs.mkdirSync(path.join(PANEL_DIR, 'logs', 'jobs'), { recursive: true });
      const r = await run(job.command, { cwd: fs.existsSync(job.cwd || '/root') ? job.cwd : '/root',
        timeout: 60000, shell: '/bin/bash' });
      const stamp = '== run now ' + new Date().toISOString() + '\n' + r.out + '\n';
      fs.appendFileSync(path.join(PANEL_DIR, 'logs', 'jobs', job.id + '.log'), stamp);
      return json(res, 200, { ok: true, output: r.out.slice(0, 8000) });
    }
    if (p === '/api/schedules/log') {
      const id = String(u.searchParams.get('id') || '').replace(/[^A-Za-z0-9_-]/g, '');
      try { return json(res, 200, { content: await tailFile(path.join(PANEL_DIR, 'logs', 'jobs', id + '.log'), 80) }); }
      catch (e) { return json(res, 200, { content: '(belum ada log)' }); }
    }
    if (p === '/api/runtimes') { const swr = await runtimesSWR(); return json(res, 200, { items: swr.items, stale: swr.stale, note: swr.note || '' }); }

    if (p === '/api/projects/form-data') {
      const swr = await runtimesSWR();
      const vers = { php: [], node: [], python: [], go: [] };
      for (const it of swr.items || []) {
        if (!it.installed) continue;
        const m = /^(PHP|Node|Go)\s+(.+)$/.exec(it.name);
        if (m) vers[m[1].toLowerCase()].push(m[2].replace(/^v/, ''));
        else if (it.name === 'Python' && it.version) vers.python.push(it.version);
        else if (it.name === 'Node' && it.version) vers.node.push(it.version.replace(/^v/, ''));
        else if (it.name === 'PHP' && it.version) vers.php.push(it.version);
        else if (it.name === 'Go' && it.version) vers.go.push(it.version);
      }
      return json(res, 200, { nextPort: await nextFreePort(loadManifest()), versions: vers,
        pm2: fs.existsSync('/root/.nvm') || (swr.items || []).some(i => i.name === 'PM2' && i.installed),
        sharedReady: fs.existsSync('/mnt/projects') });
    }
    if (p === '/api/projects/list') return json(res, 200, { items: await projectList(true),
      sync: syncState(), nextPort: await nextFreePort(loadManifest()) });
    if (p === '/api/projects/create' && req.method === 'POST') {
      const d = await readJson(req);
      const name = String(d.name || '').trim();
      if (!name) return json(res, 400, { error: 'Give the project a name.' });
      if (name.length > 48) return json(res, 400, { error: 'Keep the name under 48 characters.' });
      let runtime = ['php', 'static', 'node', 'python', 'go', 'worker'].includes(d.runtime) ? d.runtime : 'php';
      const mode = normalizeProjectMode(runtime, String(d.mode || ''));
      const storage = d.storage === 'shared' ? 'shared' : 'internal';
      const manifest = loadManifest();
      const slug = uniqueSlug(name, manifest);
      const webRoot = sanitizeWebRoot(d.webRoot, runtime);
      if (webRoot === null) return json(res, 400, { error: 'Web root must stay inside the project.' });
      let port = mode === 'supervisor' ? 0 : (parseInt(d.port, 10) || await nextFreePort(manifest));
      if (mode !== 'supervisor') {
        const bad = await validateProjectPort(port, manifest, null);
        if (bad) return json(res, 400, bad);
      }
      let command = String(d.command || '').trim() || defaultCommand(runtime, port);
      if (mode !== 'site' && !command) return json(res, 400, { error: 'Add a start command for this project.' });
      const root = storage === 'shared' ? '/mnt/projects' : PROJECTS_ROOT;
      if (storage === 'shared' && !fs.existsSync('/mnt/projects'))
        return json(res, 400, { error: 'Shared storage belum terpasang di Debian (/mnt/projects tidak ada). Izinkan all-files access di aplikasi, atau pilih App storage.' });
      const dir = path.join(root, slug);
      const gitUrl = String(d.gitUrl || '').trim();
      let note = '';
      if (gitUrl) {
        if (!/^(https?:\/\/|git@|file:\/\/)/.test(gitUrl)) return json(res, 400, { error: 'Git URL tidak valid' });
        fs.mkdirSync(root, { recursive: true });
        const r = await run('git clone --depth 1 -- ' + shQ(gitUrl) + ' ' + shQ(dir) + ' 2>&1',
          { timeout: 180000, shell: '/bin/bash' });
        if (r.err) {
          try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
          note = 'Clone failed. The folder is ready for manual files. (' + r.out.trim().slice(-200) + ')';
        } else {
          note = 'Clone finished.';
          const det = detectClonedProject(dir);
          if (!d.command && det.command) command = det.command;
          if (det.runtime !== runtime) note += ' Runtime terdeteksi dari repo: ' + det.runtime + ' (form: ' + runtime + '), command disesuaikan.';
          if (det.note) note += ' ' + det.note + '.';
          var detected = det;
        }
      } else starterFiles(dir, runtime, name);
      const proj = { id: crypto.randomBytes(4).toString('hex'),
        name, slug, runtime, version: String(d.version || ''), path: dir,
        webRoot: (typeof detected !== 'undefined' && detected && runtime === 'php') ? detected.webRoot : webRoot,
        command: mode === 'site' ? (String(d.command || '').trim()) : command, port,
        mode, enabled: false, gitUrl, createdAt: Date.now(), storage };
      const cfg = generateProjectConfig(proj);
      manifest.push(proj); saveManifest(manifest);
      return json(res, 200, { ok: true, project: proj,
        note: [note, 'config: ' + cfg.join(', '), 'port ' + (port || '—') + ', Start dari kartu project'].filter(Boolean).join(' · ') });
    }
    if (p === '/api/projects/update' && req.method === 'POST') {
      const d = await readJson(req);
      const manifest = loadManifest();
      const proj = manifest.find(x => x.id === d.id);
      if (!proj) return json(res, 404, { error: 'project tidak ada di manifest panel (adopsi dulu)' });
      const wasRunning = !!projRunning(proj);
      if (wasRunning) stopProject(proj);
      if (d.name) proj.name = String(d.name).trim().slice(0, 80);
      if (d.mode != null) proj.mode = normalizeProjectMode(proj.runtime, String(d.mode));
      if (proj.mode === 'supervisor') proj.port = 0;
      else if (d.port != null && proj.runtime !== 'worker') {
        const port = parseInt(d.port, 10) || await nextFreePort(manifest);
        if (port !== proj.port || !projRunning(proj)) {
          const bad = await validateProjectPort(port, manifest, proj.id);
          if (bad) return json(res, 400, bad);
        }
        proj.port = port;
      }
      if (d.command != null) proj.command = String(d.command);
      if (d.webRoot != null) { const wr = sanitizeWebRoot(d.webRoot, proj.runtime);
        if (wr === null) return json(res, 400, { error: 'Web root must stay inside the project.' }); proj.webRoot = wr; }
      if (d.version != null) proj.version = String(d.version);
      generateProjectConfig(proj);
      saveManifest(manifest);
      let note = '';
      if (wasRunning) { const r = await startProject(proj); note = r.error || 'project dinyalakan ulang dengan setting baru'; }
      return json(res, 200, { ok: true, project: proj, note });
    }
    if (p === '/api/projects/adopt' && req.method === 'POST') {
      const d = await readJson(req);
      const dir = normPath(d.path);
      if (!fs.existsSync(dir)) return json(res, 404, { error: 'folder tidak ada' });
      const manifest = loadManifest();
      if (manifest.some(x => x.path === dir)) return json(res, 400, { error: 'sudah ada di manifest' });
      const det = enrichProjectFolder(dir, path.basename(dir), path.dirname(dir));
      const proj = Object.assign({}, det, { id: crypto.randomBytes(8).toString('hex'),
        port: det.port || (det.runtime === 'worker' ? 0 : await nextFreePort(manifest)),
        importedAt: Date.now() });
      manifest.push(proj); saveManifest(manifest);
      return json(res, 200, { ok: true, project: proj });
    }
    if (p === '/api/projects/action' && req.method === 'POST') {
      const d = await readJson(req);
      const manifest = loadManifest();
      const proj = manifest.find(x => x.id === d.id);
      if (!proj) return json(res, 404, { error: 'project tidak ada di manifest panel (adopsi dulu)' });
      if (d.action === 'start') {
        const r = await startProject(proj);
        if (!r.error) { proj.enabled = true; saveManifest(manifest); }
        return json(res, r.error ? 500 : 200, r);
      }
      if (d.action === 'stop') { const r = stopProject(proj); proj.enabled = false; saveManifest(manifest); return json(res, 200, r); }
      if (d.action === 'restart') {
        stopProject(proj); await new Promise(r => setTimeout(r, 600));
        const r = await startProject(proj); proj.enabled = true; saveManifest(manifest);
        return json(res, r.error ? 500 : 200, r);
      }
      if (d.action === 'vhost') return json(res, 200, { content: vhostText(proj) });
      return json(res, 400, { error: 'aksi tidak dikenal' });
    }
    if (p === '/api/projects/delete' && req.method === 'POST') {
      const d = await readJson(req);
      const manifest = loadManifest();
      const proj = manifest.find(x => x.id === d.id);
      if (!proj) return json(res, 404, { error: 'project tidak ditemukan' });
      if (d.confirm !== proj.name) return json(res, 400, { error: 'konfirmasi ketik nama project tidak cocok' });
      stopProject(proj);
      saveManifest(manifest.filter(x => x.id !== proj.id));
      let note = 'dilepas dari daftar, folder tetap ada';
      if (d.deleteFolder) {
        const root = path.resolve(PROJECTS_ROOT);
        if (!path.resolve(proj.path).startsWith(root + path.sep))
          return json(res, 400, { error: 'folder di luar ' + PROJECTS_ROOT + ', tidak dihapus dari panel' });
        await fs.promises.rm(proj.path, { recursive: true, force: true });
        note = 'folder project dihapus';
      }
      return json(res, 200, { ok: true, note });
    }
    if (p === '/api/projects/log') {
      const slug = slugify(u.searchParams.get('slug') || '');
      try { return json(res, 200, { content: await tailFile(projLogFile(slug), 200) }); }
      catch (e) {
        try { return json(res, 200, { content: await tailFile('/root/.avps/logs/' + slug + '.log', 200) }); }
        catch (e2) { return json(res, 200, { content: '(belum ada log project ini)' }); }
      }
    }
    if (p === '/api/projects/manifest') {
      res.writeHead(200, { 'Content-Type': 'application/json',
        'Content-Disposition': 'attachment; filename="androidvps-projects-manifest.json"' });
      return res.end(JSON.stringify(scanApkProjects(loadManifest()).map(apkManifestEntry), null, 2));
    }
    if (p === '/api/projects/import' && req.method === 'POST') {
      const d = await readJson(req);
      let imported; try { imported = JSON.parse(String(d.text || '')); } catch (e) { return json(res, 400, { error: 'JSON tidak valid' }); }
      if (!Array.isArray(imported) || !imported.length) return json(res, 400, { error: 'manifest kosong / bukan array' });
      for (const x of imported) {
        if (!x.name || !x.slug || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(x.slug))
          return json(res, 400, { error: 'manifest punya project tanpa nama/folder valid' });
        x.path = x.path && (x.path.startsWith(PROJECTS_ROOT + '/') || x.path.startsWith('/mnt/projects/'))
          ? x.path : path.join(PROJECTS_ROOT, x.slug);
        x.id = x.id || crypto.randomBytes(8).toString('hex');
      }
      const ports = imported.filter(x => x.mode !== 'supervisor').map(x => x.port);
      if (ports.some(x => x < 1024 || x > 65535 || RESERVED_PORTS.includes(x)))
        return json(res, 400, { error: 'manifest punya port invalid/reserved' });
      if (new Set(ports).size !== ports.length) return json(res, 400, { error: 'dua project pakai port sama' });
      saveManifest(imported);
      for (const x of imported) { try { generateProjectConfig(x); } catch(e){} }
      return json(res, 200, { ok: true, count: imported.length });
    }

    if (p === '/api/tunnel/routes') return json(res, 200, { items: tunnelRoutes() });
    if (p === '/api/tunnel/test' && req.method === 'POST') {
      const d = await readJson(req);
      const port = parseInt(d.port, 10);
      const out = { local: null, public: null };
      if (port) out.local = await httpProbe(port, 2000);
      const host = String(d.hostname || '').trim();
      if (/^[a-z0-9.-]+$/i.test(host)) {
        out.public = await new Promise(resolve => {
          const rq = https.get({ host, path: '/', timeout: 3500 }, rs => { rs.resume(); resolve({ code: rs.statusCode }); });
          rq.on('timeout', () => { rq.destroy(); resolve({ code: 0 }); });
          rq.on('error', () => resolve({ code: 0 }));
        });
      }
      return json(res, 200, out);
    }

    if (p === '/api/files/search') {
      const dir = normPath(u.searchParams.get('path'));
      const q = String(u.searchParams.get('q') || '').toLowerCase();
      if (!q) return json(res, 400, { error: 'kata cari kosong' });
      const r = await run('find ' + shQ(dir) + ' -maxdepth 4 -iname ' + shQ('*' + q + '*') +
        ' -not -path "*/node_modules/*" 2>/dev/null | head -100', { timeout: 15000, shell: '/bin/bash' });
      const items = [];
      for (const line of r.out.split('\n').filter(Boolean)) {
        try { const st = fs.statSync(line); items.push({ name: path.basename(line), path: line,
          dir: st.isDirectory(), size: st.size, mtime: st.mtime.toISOString().slice(0, 16).replace('T', ' ') }); } catch (e) {}
      }
      return json(res, 200, { items });
    }
    if (p === '/api/files/props') {
      const file = normPath(u.searchParams.get('path'));
      const st = await fs.promises.stat(file);
      return json(res, 200, { path: file, dir: st.isDirectory(), size: st.size,
        mode: '0' + (st.mode & 0o777).toString(8), mtime: st.mtime.toISOString(),
        disk: st.isDirectory() ? await duBytes(file) : null });
    }
    if (p === '/api/files/chmod' && req.method === 'POST') {
      const d = await readJson(req);
      if (!/^0?[0-7]{3}$/.test(String(d.mode || ''))) return json(res, 400, { error: 'mode harus oktal, mis. 755' });
      await fs.promises.chmod(normPath(d.path), parseInt(d.mode, 8));
      return json(res, 200, { ok: true });
    }
    if (p === '/api/files/new' && req.method === 'POST') {
      const d = await readJson(req);
      const file = normPath(d.path);
      if (fs.existsSync(file)) return json(res, 400, { error: 'file sudah ada' });
      await fs.promises.writeFile(file, '');
      return json(res, 200, { ok: true });
    }
    if (p === '/api/files/compress' && req.method === 'POST') {
      const d = await readJson(req);
      const target = normPath(d.path);
      const parent = path.dirname(target), base = path.basename(target);
      const dest = path.join(parent, base + '.tar.gz');
      const r = await run('tar -czf ' + shQ(dest) + ' --exclude=node_modules --exclude=vendor --exclude=.git -C ' +
        shQ(parent) + ' ' + shQ(base) + ' 2>&1', { timeout: 120000, shell: '/bin/bash' });
      if (r.err) return json(res, 500, { error: 'kompres gagal: ' + r.out.trim().slice(-300) });
      const st = await fs.promises.stat(dest);
      return json(res, 200, { ok: true, dest, size: st.size });
    }
    if (p === '/api/files/extract' && req.method === 'POST') {
      const d = await readJson(req);
      const archive = normPath(d.path);
      const destDir = normPath(d.dest || path.dirname(archive));
      const isZip = /\.zip$/i.test(archive);
      const listCmd = isZip ? 'unzip -Z1 ' + shQ(archive) : 'tar -tzf ' + shQ(archive);
      const lr = await run(listCmd + ' 2>&1 | head -2000', { timeout: 30000, shell: '/bin/bash' });
      if (lr.err) return json(res, 500, { error: 'arsip tidak terbaca: ' + lr.out.trim().slice(-300) });
      for (const entry of lr.out.split('\n').filter(Boolean)) {
        if (entry.startsWith('/') || entry.split('/').includes('..'))
          return json(res, 400, { error: 'arsip ditolak: entri path traversal ' + entry });
      }
      fs.mkdirSync(destDir, { recursive: true });
      const cmd = isZip ? 'unzip -o ' + shQ(archive) + ' -d ' + shQ(destDir)
        : 'tar -xzf ' + shQ(archive) + ' -C ' + shQ(destDir);
      const r = await run(cmd + ' 2>&1 | tail -5', { timeout: 120000, shell: '/bin/bash' });
      if (r.err) return json(res, 500, { error: 'ekstrak gagal: ' + r.out.trim().slice(-300) });
      return json(res, 200, { ok: true, dest: destDir });
    }

    if (p === '/api/settings/backup') {
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      res.writeHead(200, { 'Content-Type': 'application/gzip',
        'Content-Disposition': 'attachment; filename="androidvps-panel-backup-' + stamp + '.tar.gz"' });
      const tar = spawn('tar', ['-czf', '-', '--exclude=.panel-token', '--exclude=.tunnel-token', '--exclude=panel.log',
        '--exclude=logs', '--exclude=run', '-C', path.dirname(PANEL_DIR), path.basename(PANEL_DIR)]);
      tar.stdout.pipe(res);
      tar.on('error', () => { try { res.end(); } catch (e) {} });
      return;
    }
    if (p === '/api/settings/restore' && req.method === 'POST') {
      const tmp = path.join(PANEL_DIR, '.restore-upload.tar.gz');
      let n = 0; const ws = fs.createWriteStream(tmp);
      await new Promise((resolve, reject) => {
        req.on('data', c => { n += c.length; if (n > MAX_UPLOAD) { ws.destroy(); reject(new Error('arsip >100MB')); req.destroy(); } });
        req.pipe(ws); ws.on('finish', resolve); ws.on('error', reject);
      }).catch(e => { throw e; });
      const lr = await run('tar -tzf ' + shQ(tmp) + ' 2>&1 | head -2000', { timeout: 30000, shell: '/bin/bash' });
      if (lr.err) { fs.unlink(tmp, () => {}); return json(res, 400, { error: 'arsip tidak terbaca' }); }
      const allowed = /(^|\/)(projects\.json|schedules\.json|start\.sh|stop\.sh)$|(^|\/)vhosts\/[^/]+\.conf$|(^|\/)jobs\/[^/]+\.sh$/;
      const entries = lr.out.split('\n').filter(Boolean);
      for (const entry of entries) {
        if (entry.startsWith('/') || entry.split('/').includes('..')) {
          fs.unlink(tmp, () => {});
          return json(res, 400, { error: 'restore ditolak: entri path traversal ' + entry });
        }
      }
      const staging = path.join(PANEL_DIR, '.restore-staging');
      await fs.promises.rm(staging, { recursive: true, force: true });
      fs.mkdirSync(staging, { recursive: true });
      const xr = await run('tar -xzf ' + shQ(tmp) + ' -C ' + shQ(staging) + ' 2>&1', { timeout: 60000, shell: '/bin/bash' });
      fs.unlink(tmp, () => {});
      if (xr.err) return json(res, 500, { error: 'ekstrak restore gagal' });
      let restored = 0;
      const walk = dir => {
        for (const name of fs.readdirSync(dir)) {
          const full = path.join(dir, name);
          if (fs.statSync(full).isDirectory()) walk(full);
          else if (allowed.test(full.slice(staging.length))) {
            const rel = full.slice(staging.length).replace(/^\//, '');
            const parts = rel.split('/');
            const destRel = parts.length > 1 && parts[0] !== 'vhosts' && parts[0] !== 'jobs'
              ? parts.slice(1).join('/') : rel;
            const dest = path.join(PANEL_DIR, destRel);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(full, dest); restored++;
          }
        }
      };
      walk(staging);
      await fs.promises.rm(staging, { recursive: true, force: true });
      return json(res, 200, { ok: true, restored,
        note: 'hanya manifest/jadwal/vhost/job yang direstore; token + server.js tidak disentuh' });
    }
    if (p === '/api/settings/logs') {
      try { return json(res, 200, { content: redactSecrets(await tailFile(path.join(PANEL_DIR, 'panel.log'), 200)) }); }
      catch (e) { return json(res, 200, { content: '(panel.log belum ada)' }); }
    }
    if (p === '/api/settings/diagnostics') {
      const s = await stats(); const svcs = await svcList();
      let log = ''; try { log = redactSecrets(await tailFile(path.join(PANEL_DIR, 'panel.log'), 100)); } catch (e) {}
      const text = 'AndroidVPS Panel diagnostics ' + new Date().toISOString() + '\npanel ' + PANEL_VERSION +
        ' node ' + process.version + '\n' + JSON.stringify(s, null, 2) + '\nservices:\n' +
        svcs.map(x => x.name + ': ' + (x.up ? 'jalan' : x.installed ? 'mati' : 'tidak terpasang')).join('\n') +
        '\npanel.log (100 baris terakhir):\n' + log + '\n';
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="androidvps-panel-diagnostics.txt"' });
      return res.end(text);
    }
    if (p === '/api/settings/update-check') {
      const remote = await new Promise(resolve => {
        const rq = https.get({ host: 'raw.githubusercontent.com',
          path: '/rqzaa/androidvps-panel/main/server.js', timeout: 8000,
          headers: { 'User-Agent': 'androidvps-panel' } }, rs => {
          let data = ''; rs.on('data', c => { if (data.length < 200000) data += c; });
          rs.on('end', () => resolve(data));
        });
        rq.on('timeout', () => { rq.destroy(); resolve(''); });
        rq.on('error', () => resolve(''));
      });
      const m = /PANEL_VERSION = '([\d.]+)'/.exec(remote);
      if (!m) return json(res, 200, { ok: false, current: PANEL_VERSION,
        note: 'tidak bisa cek GitHub (offline / repo belum terjangkau)' });
      return json(res, 200, { ok: true, current: PANEL_VERSION, latest: m[1],
        updateAvailable: m[1] !== PANEL_VERSION,
        command: 'cd ~/androidvps-panel && git pull && bash install.sh' });
    }
    if (p === '/api/settings/update' && req.method === 'POST') {
      const repoDir = process.env.PANEL_REPO_DIR || path.join(os.homedir(), 'androidvps-panel');
      if (!fs.existsSync(path.join(repoDir, '.git')))
        return json(res, 400, { error: 'folder repo ~/androidvps-panel tidak ada, update manual: git clone/pull lalu bash install.sh' });
      const r = await run('git -C ' + shQ(repoDir) + ' pull --ff-only 2>&1 | tail -5',
        { timeout: 90000, shell: '/bin/bash' });
      if (r.err) return json(res, 500, { error: 'git pull gagal: ' + r.out.trim().slice(-400) });
      json(res, 200, { ok: true, output: r.out.trim(), note: 'install + restart panel…' });
      setTimeout(() => {
        const child = spawn('/bin/bash', ['-c', 'sleep 1; bash ' + shQ(path.join(repoDir, 'install.sh'))],
          { detached: true, stdio: 'ignore' });
        child.unref(); process.exit(0);
      }, 400);
      return;
    }
    if (p === '/api/settings/ssh') {
      let port = 2222, passwordAuth = 'tidak terbaca';
      try {
        const cfg = fs.readFileSync('/etc/ssh/sshd_config', 'utf8');
        const pm = /^\s*Port\s+(\d+)/m.exec(cfg); if (pm) port = parseInt(pm[1], 10);
        const am = /^\s*PasswordAuthentication\s+(\w+)/m.exec(cfg); if (am) passwordAuth = am[1];
      } catch (e) {}
      let keys = 0;
      try { keys = fs.readFileSync('/root/.ssh/authorized_keys', 'utf8').split('\n').filter(l => l.trim()).length; } catch (e) {}
      return json(res, 200, { installed: fs.existsSync('/usr/sbin/sshd'), port, passwordAuth, authorizedKeys: keys });
    }
    if (p === '/api/settings/ssh/key' && req.method === 'POST') {
      const d = await readJson(req);
      const key = String(d.key || '').trim();
      if (!/^(ssh-(rsa|ed25519|ecdsa)|ecdsa-sha2-nistp\d+|sk-ssh-ed25519@openssh\.com)\s+[A-Za-z0-9+/=]+/.test(key))
        return json(res, 400, { error: 'format public key tidak valid' });
      fs.mkdirSync('/root/.ssh', { recursive: true, mode: 0o700 });
      fs.appendFileSync('/root/.ssh/authorized_keys', key + '\n', { mode: 0o600 });
      return json(res, 200, { ok: true });
    }
    if (p === '/api/tunnel/full') {
      const tf = await tunnelFull();
      return json(res, 200, Object.assign({}, tf.managed, tf));
    }
    if (p === '/api/tunnel/token' && req.method === 'POST') {
      const d = await readJson(req);
      const token = String(d.token || '').trim();
      if (token.length < 20 || /\s/.test(token)) return json(res, 400, { error: 'token connector tidak valid (terlalu pendek / ada spasi)' });
      fs.mkdirSync(PANEL_DIR, { recursive: true });
      fs.writeFileSync(tunnelTokenFile(), token + '\n', { mode: 0o600 }); try { fs.chmodSync(tunnelTokenFile(), 0o600); } catch (e) {}
      _cache.delete('tunnel-status'); return json(res, 200, { ok: true, tokenSaved: true });
    }
    if (p === '/api/tunnel/token/delete' && req.method === 'POST') {
      stopTunnel();
      try { fs.unlinkSync(tunnelTokenFile()); } catch (e) {}
      _cache.delete('tunnel-status'); return json(res, 200, { ok: true, tokenSaved: false });
    }
    if (p === '/api/tunnel/install' && req.method === 'POST') {
      const r = await installCloudflared();
      return json(res, r.error ? 500 : 200, r);
    }
    if (p === '/api/tunnel/action' && req.method === 'POST') {
      const d = await readJson(req);
      _cache.delete('tunnel-status'); if (d.action === 'start') { const r = startTunnel(); return json(res, r.error ? 400 : 200, r); }
      if (d.action === 'stop') return json(res, 200, stopTunnel());
      if (d.action === 'restart') {
        stopTunnel(); await new Promise(r => setTimeout(r, 800));
        const r = startTunnel(); return json(res, r.error ? 400 : 200, r);
      }
      return json(res, 400, { error: 'aksi tidak dikenal' });
    }
    if (p === '/api/tunnel/log') {
      try { return json(res, 200, { content: redactSecrets(await tailFile(tunnelLogFile(), 120)) }); }
      catch (e) { return json(res, 200, { content: '(belum ada log cloudflared panel)' }); }
    }
    if (p === '/api/tunnel/routes/save' && req.method === 'POST') {
      const d = await readJson(req);
      const hostname = String(d.hostname || '').trim().toLowerCase();
      const port = parseInt(d.port, 10);
      if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(hostname) || !hostname.includes('.'))
        return json(res, 400, { error: 'hostname tidak valid' });
      if (!port || port < 1024 || port > 65535) return json(res, 400, { error: 'port 1024-65535' });
      if ([3306, 5432, 2019].includes(port)) return json(res, 400, { error: 'port database/admin tidak boleh dipublikasikan' });
      const routes = readJsonFile(tunnelRoutesFile(), []).filter(r => r.hostname !== hostname);
      routes.push({ hostname, port });
      writeJsonFile(tunnelRoutesFile(), routes);
      return json(res, 200, { ok: true, routes });
    }
    if (p === '/api/tunnel/routes/delete' && req.method === 'POST') {
      const d = await readJson(req);
      const routes = readJsonFile(tunnelRoutesFile(), []).filter(r => r.hostname !== d.hostname);
      writeJsonFile(tunnelRoutesFile(), routes);
      return json(res, 200, { ok: true, routes });
    }
    if (p === '/api/phone') return json(res, 200, await phoneStatus());
    if (p === '/api/settings/antilock' && req.method === 'GET') {
      const helper = readBatteryHelper();
      return json(res, 200, {
        helperDetected: !!helper, helperStale: helper ? helper.stale : null,
        helperAgeSec: helper ? helper.ageSec : null, helperPath: helper ? helper.path : null,
        helperPid: helper ? helper.helperPid : null,
        antiLock: helper ? helper.antiLock : null,
        helperDiag: batteryHelperDiag(),
        battery: helper ? helper.battery : null, signal: helper ? helper.signal : null,
        keepaliveRunning: !!keepalivePid(), rootMode: rootModeOn(),
        command: 'cd ~/androidvps-panel && git pull && su -c "sh $PWD/battery-helper.sh"' });
    }
    if (p === '/api/memory' && req.method === 'GET') return json(res, 200, memoryStatus());
    if (p === '/api/memory/clean' && req.method === 'POST') {
      const d = await readJson(req);
      return json(res, 200, Object.assign({ ok: true }, cleanMemory(d.killSlugs || [])));
    }
    if (p === '/api/memory/reset-swap' && req.method === 'POST') {
      const d = await readJson(req);
      if (!d.confirm) return json(res, 400, { error: 'reset swap/zram butuh konfirmasi: swapoff memindahkan isi swap ke RAM, bisa OOM bila RAM penuh (helper menolak bila available kurang)' });
      const q = queueHelperCommand('reset-swap');
      return json(res, q.error ? 400 : 200, q);
    }
    if (p === '/api/memory/settings' && req.method === 'POST') {
      const d = await readJson(req);
      const s = { autoClean: !!d.autoClean,
        thresholdPct: Math.min(90, Math.max(1, parseInt(d.thresholdPct, 10) || 10)),
        killSlugs: Array.isArray(d.killSlugs) ? d.killSlugs.map(String).slice(0, 20) : [] };
      writeJsonFile(memorySettingsFile(), s);
      return json(res, 200, { ok: true, settings: s });
    }
    if (p === '/api/settings/keepalive' && req.method === 'GET') {
      return json(res, 200, { running: !!keepalivePid(), pid: keepalivePid() || null,
        installed: fs.existsSync(path.join(PANEL_DIR, 'keepalive.sh')) });
    }
    if (p === '/api/settings/keepalive' && req.method === 'POST') {
      const d = await readJson(req);
      if (d.on) {
        if (keepalivePid()) return json(res, 200, { ok: true, running: true });
        const script = path.join(PANEL_DIR, 'keepalive.sh');
        if (!fs.existsSync(script)) return json(res, 400, { error: 'keepalive.sh belum ada, update panel dulu (git pull + install.sh)' });
        const child = spawn('/bin/bash', [script], { detached: true, stdio: 'ignore',
          env: Object.assign({}, process.env, { PANEL_DIR, PANEL_PORT: String(PORT) }) });
        child.unref();
        return json(res, 200, { ok: true, running: true, pid: child.pid });
      }
      const pid = keepalivePid();
      if (pid) { try { process.kill(pid, 'SIGTERM'); } catch (e) {} }
      return json(res, 200, { ok: true, running: false });
    }
    if (p === '/api/sync') return json(res, 200, syncState());
    if (p === '/api/settings/rootmode' && req.method === 'GET') {
      return json(res, 200, { on: rootModeOn(), suDetected: !!androidSu(), package: APK_PACKAGE });
    }
    if (p === '/api/settings/rootmode' && req.method === 'POST') {
      const d = await readJson(req);
      const flag = path.join(PANEL_DIR, '.root-mode');
      if (d.on) fs.writeFileSync(flag, 'on\n', { mode: 0o600 }); else { try { fs.unlinkSync(flag); } catch (e) {} }
      suCache = { at: 0, data: null }; phoneCache = { at: 0, data: null };
      const kaPid = keepalivePid();
      if (kaPid) { try { process.kill(kaPid, 'SIGTERM'); } catch (e) {}
        setTimeout(() => { try { const c = spawn('/bin/bash', [path.join(PANEL_DIR, 'keepalive.sh')],
          { detached: true, stdio: 'ignore', env: Object.assign({}, process.env, { PANEL_DIR, PANEL_PORT: String(PORT) }) }); c.unref(); } catch (e) {} }, 700); }
      return json(res, 200, { ok: true, on: rootModeOn(), suDetected: !!androidSu(), keepaliveRestarted: !!kaPid });
    }
    /* ----- v1.4.0 routes ----- */
    if (p === '/api/server/action' && req.method === 'POST') {
      const d = await readJson(req); const out = [];
      const projs = loadManifest();
      if (d.action === 'start') {
        out.push('nginx: ' + ((await svcAction2('nginx', 'start')).output || 'OK'));
        for (const pr of projs.filter(x => x.enabled)) { const r = await startProject(pr); out.push(pr.name + ': ' + (r.error || 'started')); }
        if (fs.existsSync(tunnelTokenFile())) { const r = startTunnel(); out.push('tunnel: ' + (r.error || 'started')); }
      } else if (d.action === 'stop') {
        for (const pr of projs) { stopProject(pr); out.push(pr.name + ': stopped'); }
        stopTunnel(); out.push('tunnel: stopped (panel tetap jalan)');
      } else return json(res, 400, { error: 'aksi tidak dikenal' });
      _cache.delete('services');
      return json(res, 200, { ok: true, output: out.join('\n') });
    }
    if (p === '/api/services/list') return json(res, 200, { items: await svcList2() });
    if (p === '/api/service/detail') {
      const def = SVC2.find(x => x.id === u.searchParams.get('id'));
      if (!def) return json(res, 404, { error: 'service tidak dikenal' });
      const item = (await svcList2()).find(x => x.id === def.id);
      let log = '';
      const logFile = def.id === 'tunnel' ? tunnelLogFile() : def.id === 'panel' ? path.join(PANEL_DIR, 'panel.log')
        : def.logFiles.find(f => fs.existsSync(f));
      if (logFile) { try { log = def.id === 'panel' ? panelLogSinceStart(60).log : redactSecrets(await tailFile(logFile, 60)); } catch (e) {} }
      const configs = def.configFiles.filter(f => fs.existsSync(f));
      if (def.id === 'php-fpm') { try { for (const v of fs.readdirSync('/etc/php')) { const f = '/etc/php/' + v + '/fpm/php.ini'; if (fs.existsSync(f)) configs.push(f); } } catch (e) {} }
      return json(res, 200, { item, log: log || 'No output yet.', logFile: logFile || null, configs,
        supervisor: def.id === 'supervisord' ? supervisorPrograms() : undefined });
    }
    if (p === '/api/service/action2' && req.method === 'POST') {
      const d = await readJson(req);
      if (!['start', 'stop', 'restart'].includes(d.action)) return json(res, 400, { error: 'aksi tidak dikenal' });
      return json(res, 200, await svcAction2(d.id, d.action));
    }
    if (p === '/api/service/config' && req.method === 'GET') {
      const file = normPath(u.searchParams.get('path'));
      const allowed = SVC2.flatMap(x => x.configFiles).concat(['/etc/php']);
      if (!allowed.some(a => file === a || file.startsWith(a + '/'))) return json(res, 403, { error: 'file config tidak di allowlist' });
      try { return json(res, 200, { path: file, content: fs.readFileSync(file, 'utf8').slice(0, MAX_EDIT) }); }
      catch (e) { return json(res, 404, { error: e.message }); }
    }
    if (p === '/api/service/config' && req.method === 'POST') {
      const d = await readJson(req); const file = normPath(d.path);
      const allowed = SVC2.flatMap(x => x.configFiles).concat(['/etc/php']);
      if (!allowed.some(a => file === a || file.startsWith(a + '/'))) return json(res, 403, { error: 'file config tidak di allowlist' });
      try { fs.copyFileSync(file, file + '.bak-panel'); } catch (e) {}
      fs.writeFileSync(file, String(d.content || ''));
      let note = 'tersimpan, backup .bak-panel dibuat';
      if (file.includes('nginx')) { const r = await run('nginx -t 2>&1', { timeout: 15000, shell: '/bin/bash' }); note += '; nginx -t: ' + r.out.trim().slice(0, 300); }
      if (file.includes('Caddyfile')) { const r = await run('caddy validate --config /etc/caddy/Caddyfile 2>&1', { timeout: 15000, shell: '/bin/bash' }); note += '; caddy validate: ' + r.out.trim().slice(0, 300); }
      return json(res, 200, { ok: true, note });
    }
    if (p === '/api/projects/detail') {
      const id = u.searchParams.get('id');
      const items = await projectList(false);
      const pr = items.find(x => x.id === id || x.slug === id);
      if (!pr) return json(res, 404, { error: 'project tidak ditemukan' });
      let log = '';
      try { log = await tailFile(projLogFile(pr.slug), 80); } catch (e) {
        try { log = await tailFile('/root/.avps/logs/' + pr.slug + '.log', 80); } catch (e2) {} }
      let git = null;
      if (fs.existsSync(path.join(pr.path, '.git'))) {
        const r = await run('git -C ' + shQ(pr.path) + ' status --porcelain=v1 -b 2>&1 | head -20; git -C ' + shQ(pr.path) + ' log -1 --oneline 2>&1', { timeout: 15000, shell: '/bin/bash' });
        git = r.out.trim();
      }
      const routes = readJsonFile(tunnelRoutesFile(), []).filter(r => r.port === pr.port);
      return json(res, 200, { project: pr, log: log || 'No output yet.', env: readEnvFile(pr.path),
        envExists: fs.existsSync(path.join(pr.path, '.env')), git, routes,
        disk: cachePeek('du:' + pr.slug) });
    }
    if (p === '/api/projects/env' && req.method === 'POST') {
      const d = await readJson(req);
      const pr = loadManifest().find(x => x.id === d.id);
      if (!pr) return json(res, 404, { error: 'project panel tidak ditemukan (adopt dulu)' });
      const lines = [];
      for (const [k, v] of Object.entries(d.env || {})) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) return json(res, 400, { error: 'nama env tidak valid: ' + k });
        lines.push(k + '=' + String(v).replace(/\n/g, ' '));
      }
      const file = path.join(pr.path, '.env');
      try { fs.copyFileSync(file, file + '.bak-panel'); } catch (e) {}
      fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
      return json(res, 200, { ok: true, note: '.env tersimpan (0600), restart project supaya berlaku' });
    }
    if (p === '/api/projects/git' && req.method === 'POST') {
      const d = await readJson(req);
      const pr = loadManifest().find(x => x.id === d.id) || (await projectList(false)).find(x => x.id === d.id);
      if (!pr) return json(res, 404, { error: 'project tidak ditemukan' });
      if (!fs.existsSync(path.join(pr.path, '.git'))) return json(res, 400, { error: 'bukan repo git' });
      const cmd = d.action === 'pull' ? 'git -C ' + shQ(pr.path) + ' pull --ff-only 2>&1'
        : 'git -C ' + shQ(pr.path) + ' status -b --porcelain 2>&1 | head -40; git -C ' + shQ(pr.path) + ' log -3 --oneline 2>&1';
      const r = await run(cmd, { timeout: 120000, shell: '/bin/bash' });
      return json(res, 200, { ok: !r.err, output: r.out.trim().slice(0, 4000) });
    }
    if (p === '/api/projects/domain' && req.method === 'POST') {
      const d = await readJson(req);
      const list = loadManifest(); const pr = list.find(x => x.id === d.id);
      if (!pr) return json(res, 404, { error: 'project panel tidak ditemukan (adopt dulu)' });
      const host = String(d.hostname || '').trim().toLowerCase();
      if (host && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) return json(res, 400, { error: 'hostname tidak valid' });
      pr.domain = host; saveManifest(list);
      let routes = readJsonFile(tunnelRoutesFile(), []).filter(r => r.port !== pr.port);
      if (host) routes.push({ hostname: host, port: pr.port, service: 'http://127.0.0.1:' + pr.port, project: pr.slug });
      writeJsonFile(tunnelRoutesFile(), routes);
      return json(res, 200, { ok: true, note: host ? 'domain tersimpan + route lokal ' + host + ' → ' + pr.port + '. Route publik tetap Apply di Cloudflare/aplikasi.' : 'domain dihapus' });
    }
    if (p === '/api/databases/detail') {
      const engine = u.searchParams.get('engine'), name = u.searchParams.get('name') || '';
      if (!DB_NAME_RE.test(name)) return json(res, 400, { error: 'nama database tidak valid' });
      if (engine === 'mariadb') {
        const t = await mariaQuery("SELECT table_name, ROUND((data_length+index_length)/1024) FROM information_schema.tables WHERE table_schema='" + name + "' ORDER BY table_name;");
        const s = await mariaQuery("SELECT ROUND(SUM(data_length+index_length)/1024/1024,2) FROM information_schema.tables WHERE table_schema='" + name + "';");
        return json(res, 200, { engine, name, sizeMB: s.out.trim(), tables: t.out.split('\n').filter(Boolean).map(l => { const a = l.split('\t'); return { name: a[0], sizeKB: a[1] || '' }; }) });
      }
      const t = await pgQuery("SELECT tablename, pg_size_pretty(pg_total_relation_size(quote_ident(tablename))) FROM pg_tables WHERE schemaname='public';");
      const s = await pgQuery("SELECT pg_size_pretty(pg_database_size('" + name + "'));");
      return json(res, 200, { engine, name, sizeMB: s.out.trim(), tables: t.out.split('\n').filter(Boolean).map(l => { const a = l.split('|'); return { name: a[0], sizeKB: a[1] || '' }; }) });
    }
    if (p === '/api/runtimes/catalog') {
      const swr = await runtimesSWR();
      const items = swr.items;
      const jobs = [...RUNTIME_JOBS.values()].map(j => ({ label: j.label, running: j.running, exitCode: j.exitCode ?? null }));
      return json(res, 200, { items, jobs, stale: swr.stale, cacheAgeSec: swr.cacheAgeSec, note: swr.note || '',
        catalog: [
          { id: 'php', label: 'PHP', versions: ['8.1', '8.2', '8.3', '8.4', '8.5', '8.6'], desc: 'Install several PHP versions side by side from the Sury repository. The default one runs PHP-FPM.' },
          { id: 'node', label: 'Node.js', versions: ['18', '20', '22', '24'], desc: "Node versions come from nvm. The stack's Node 22 at /usr/local/bin/node keeps running the demo app." },
          { id: 'go', label: 'Go', versions: ['1.22.12', '1.23.6', '1.24.4'], desc: 'Official Go arm64 tarballs, kept in a GVM-style directory.' },
          { id: 'python', label: 'Python', versions: ['3.10', '3.11', '3.12', '3.13'], desc: 'Optional. Uses uv with python-build-standalone; projects pick their own interpreter.' },
          { id: 'caddy', label: 'Caddy', versions: ['2.10.0'], desc: 'A second web server. Switch to it in Settings; nginx stays installed.' },
          { id: 'mariadb', label: 'MariaDB', versions: [''], desc: 'MySQL-compatible database, bound to 127.0.0.1. Experimental under proot.' },
          { id: 'postgresql', label: 'PostgreSQL', versions: [''], desc: 'Supervised SQL on 127.0.0.1:5432. Credentials are in /root/.avps/postgres.cnf.' },
          { id: 'openssh', label: 'OpenSSH', versions: [''], desc: 'OpenSSH server for remote shell access. Enable and set the port in Settings.' },
          { id: 'supervisor', label: 'Supervisor', versions: [''], desc: 'Runs Laravel queue workers and other long-lived commands for projects.' },
          { id: 'cron', label: 'Cron', versions: [''], desc: 'Scheduled jobs inside Debian.' },
        ] });
    }
    if (p === '/api/runtimes/action' && req.method === 'POST') {
      const d = await readJson(req);
      if (!['install', 'uninstall', 'default'].includes(d.action)) return json(res, 400, { error: 'aksi tidak dikenal' });
      if (d.action === 'uninstall' && d.confirm !== 'HAPUS') return json(res, 400, { error: 'ketik HAPUS untuk uninstall' });
      return json(res, 200, startRuntimeJob(String(d.id || ''), String(d.version || ''), d.action));
    }
    if (p === '/api/runtimes/log') {
      const id = (u.searchParams.get('id') || '').replace(/[^a-z]/g, '');
      let log = '';
      try { log = await tailFile(path.join(PANEL_DIR, 'logs', 'runtime-' + id + '.log'), 80); } catch (e) {}
      const jobs = [...RUNTIME_JOBS.values()].filter(j => j.id === id)
        .map(j => ({ label: j.label, running: j.running, exitCode: j.exitCode ?? null }));
      return json(res, 200, { log: log || 'No output yet.', jobs });
    }
    if (p === '/api/settings/root-test' && req.method === 'POST') return json(res, 200, await rootTest());
    if (p === '/api/settings/ssh/keys' && req.method === 'GET') {
      const file = '/root/.ssh/authorized_keys'; const keys = [];
      try { for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        const t = line.trim(); if (!t || t.startsWith('#')) continue;
        const parts = t.split(/\s+/);
        keys.push({ type: parts[0], comment: parts.slice(2).join(' '), preview: (parts[1] || '').slice(0, 16) + '…' });
      } } catch (e) {}
      return json(res, 200, { keys });
    }
    if (p === '/api/settings/ssh/keys/delete' && req.method === 'POST') {
      const d = await readJson(req); const file = '/root/.ssh/authorized_keys';
      try {
        const lines = fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim());
        const kept = lines.filter((l, i) => i !== d.index);
        fs.copyFileSync(file, file + '.bak-panel');
        fs.writeFileSync(file, kept.join('\n') + (kept.length ? '\n' : ''), { mode: 0o600 });
        return json(res, 200, { ok: true, keys: kept.length });
      } catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (p === '/api/activity') return json(res, 200, panelLogSinceStart(30));
    if (p === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
        Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      sseClients.add(res);
      liveStats().then(d => sseSend(res, 'stats', d)).catch(() => {});
      try { sseSend(res, 'status', await liveStatus()); } catch (e) {}
      req.on('close', () => { sseClients.delete(res); });
      return;
    }
    return json(res, 404, { error: 'tidak ditemukan' });
  } catch (e) {
    if (!res.writableEnded) json(res, 500, { error: e.message });
  }
});

let _sseTick = 0;
setInterval(async () => {
  if (!sseClients.size) return;
  _sseTick++;
  try { const d = await liveStats(); for (const c of sseClients) sseSend(c, 'stats', d); } catch (e) {}
  if (_sseTick % 3 === 0) { try { const d = await liveStatus(); for (const c of sseClients) sseSend(c, 'status', d); } catch (e) {} }
  if (_sseTick % 3 === 0) for (const c of sseClients) { try { c.write(': heartbeat\n\n'); } catch (e) {} }
}, 5000);
server.on('error', e => {
  console.error('Panel gagal listen port ' + PORT + ': ' + e.code + ' — panel lama mungkin masih jalan. Matikan proses lama (bash ~/panel/stop.sh) lalu install lagi.');
  process.exit(2);
});
server.listen(PORT, '0.0.0.0', () => {
  console.log('=== panel v' + PANEL_VERSION + ' start ' + new Date().toISOString() + ' port ' + PORT + ' ===');
  console.log('AndroidVPS Panel jalan di http://127.0.0.1:' + PORT);
});
