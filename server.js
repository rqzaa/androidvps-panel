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
const PANEL_VERSION = '1.1.0';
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
<style>
*{box-sizing:border-box}body{background:#0B0C0E;color:#F2F4F7;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px}
.card{width:min(92vw,380px);background:#141619;border:1px solid #2C3137;border-radius:20px;padding:32px 28px;box-shadow:0 24px 60px rgba(0,0,0,.5)}
.logo{display:flex;align-items:center;gap:12px;margin-bottom:22px}
.logo .mark{width:44px;height:44px;border-radius:12px;background:#E3A455;color:#1A1207;display:flex;align-items:center;justify-content:center;flex:none}
.logo h1{font-size:21px;margin:0;letter-spacing:-.02em}.logo p{margin:2px 0 0;color:#A7AFB8;font-size:13px}
label{display:block;font-size:13px;color:#A7AFB8;margin-bottom:8px}
input{width:100%;background:#1B1E22;border:1px solid #2C3137;color:#F2F4F7;padding:13px 14px;border-radius:12px;font-size:16px;outline:none}
input:focus{border-color:#E3A455;box-shadow:0 0 0 3px rgba(227,164,85,.18)}
button{width:100%;margin-top:16px;background:#E3A455;border:0;color:#1A1207;font-weight:700;padding:13px;border-radius:12px;font-size:16px;cursor:pointer}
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
<div class="foot">Token ada di terminal AndroidVPS:<br><code>cat ~/panel/.panel-token</code></div>
</form></body></html>`;

const APP_HTML = `<!doctype html><html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>AndroidVPS Panel</title>
<style>
*{box-sizing:border-box}
:root{--ink:#0B0C0E;--surface:#141619;--raised:#1B1E22;--line:#2C3137;--text:#F2F4F7;--sub:#A7AFB8;--accent:#E3A455;--accent-ink:#1A1207;--ok:#77C98B;--danger:#F06A6A}
body{background:var(--ink);color:var(--text);font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;display:flex;min-height:100vh}
aside{width:232px;flex:none;background:#0E0F11;border-right:1px solid var(--line);padding:20px 14px;display:flex;flex-direction:column;gap:4px;position:sticky;top:0;height:100vh}
.brand{display:flex;align-items:center;gap:11px;padding:2px 8px 18px}
.brand .mark{width:38px;height:38px;border-radius:11px;background:var(--accent);color:var(--accent-ink);display:flex;align-items:center;justify-content:center;flex:none}
.brand b{font-size:16px;letter-spacing:-.02em;display:block}.brand span{font-size:12px;color:var(--sub)}
nav{display:flex;flex-direction:column;gap:4px}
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
</style></head><body>
<aside>
<div class="brand"><div class="mark"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></svg></div>
<div><b>AndroidVPS</b><span>Panel web</span></div></div>
<nav id="nav"></nav>
<div class="sidefoot"><span class="dot" id="sideDot"></span><span id="sideStat">Menghubungkan…</span><br><span id="sideHost"></span></div>
</aside>
<main id="main"></main>
<script>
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
function renderNav(){$('nav').innerHTML=MENUS.map(m=>'<button class="'+(view===m[0]?'on':'')+'" onclick="go(\\''+m[0]+'\\')">'+ICONS[m[0]]+m[1]+'</button>').join('')}
function go(v){view=v;try{history.replaceState(null,'','#'+v)}catch(e){}renderNav();({dash:vDash,services:vServices,projects:vProjects,files:vFiles,term:vTerm,tunnel:vTunnel,settings:vSettings}[v])()}
async function api(p,opt){const r=await fetch(p,opt);return r.json()}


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
 let s;try{s=await api('/api/stats')}catch(e){return}
 if(view!=='dash')return;
 $('sideStat').textContent='Server jalan';$('sideHost').textContent=s.hostname+' · '+s.platform;
 const load1=parseFloat(s.load)||0;loadHist.push(load1);if(loadHist.length>60)loadHist.shift();
 $('hero').innerHTML='<span class="dot" style="width:12px;height:12px"></span><div><div class="big">Server jalan</div><div class="sub">'+esc(s.hostname)+' · '+esc(s.platform)+' · '+s.cpus+' core · panel jalan '+esc(s.panelUptime)+'</div></div><div class="spacer"></div><span class="badge">RAM panel '+fmt(s.panelRss)+'</span>';
 const ramUsed=s.memTotal-s.memAvail,ramP=pct(ramUsed,s.memTotal);
 const swapUsed=s.swapTotal-s.swapFree,swapP=pct(swapUsed,s.swapTotal);
 const df=s.disk.split(/\\s+/);const diskP=parseInt((df[4]||'').replace('%',''))||0;
 const card=(l,v,sub,extra)=>'<div class="card"><div class="lbl">'+l+'</div><div class="val">'+v+'</div><div class="sub">'+sub+'</div>'+(extra||'')+'</div>';
 $('cards').innerHTML=
  card('Load CPU',esc(s.load),s.cpus+' core · 1 / 5 / 15 menit')+
  card('RAM',fmt(s.memAvail)+' bebas','terpakai '+fmt(ramUsed)+' dari '+fmt(s.memTotal)+' ('+ramP+'%)',bar(ramP))+
  card('Swap',s.swapTotal?fmt(s.swapFree)+' bebas':'Tidak ada',s.swapTotal?'terpakai '+fmt(swapUsed)+' dari '+fmt(s.swapTotal)+' ('+swapP+'%)':'swap tidak terdeteksi',s.swapTotal?bar(swapP):'')+
  card('Disk /',(df[3]||'—')+' bebas','terpakai '+(df[2]||'—')+' dari '+(df[1]||'—')+' ('+diskP+'%)',bar(diskP))+
  card('Panel jalan',esc(s.panelUptime),'RAM panel '+fmt(s.panelRss))+
  card('Waktu server',esc(s.time.split(' ').slice(0,5).join(' ')),esc(s.time));
 drawSpark(s.cpus);
 const h=await api('/api/health');if(view!=='dash')return;
 $('health').innerHTML='<table><tr><th>Layanan</th><th>Alamat</th><th>Status</th><th>Latency</th></tr>'+
  h.items.map(x=>'<tr><td><b>'+esc(x.name)+'</b></td><td class="mono">'+esc(x.url)+'</td><td>'+(x.code?'<span class="badge">HTTP '+x.code+'</span>':'<span class="badge down">Tidak merespons</span>')+'</td><td>'+(x.ms!=null?x.ms+' ms':'—')+'</td></tr>').join('')+'</table>';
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

api('/api/stats').then(s=>{$('sideStat').textContent='Server jalan';$('sideHost').textContent=s.hostname+' · '+s.platform}).catch(()=>{});
renderNav();go((location.hash||'#dash').slice(1) in {dash:1,services:1,projects:1,files:1,term:1,tunnel:1,settings:1}?(location.hash||'#dash').slice(1):'dash');
setInterval(()=>{if(view==='dash')dash()},15000);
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
    if (p === '/api/services') return json(res, 200, { items: await svcList() });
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
    return json(res, 404, { error: 'tidak ditemukan' });
  } catch (e) {
    if (!res.writableEnded) json(res, 500, { error: e.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('AndroidVPS Panel jalan di http://127.0.0.1:' + PORT);
  console.log('Token login: ' + TOKEN);
});
