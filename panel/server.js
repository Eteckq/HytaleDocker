// Hytale admin panel — zero dependency Node server that supervises the Hytale server process.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const DIR = process.env.HYTALE_DIR || '/hytale';
const PORT = Number(process.env.PANEL_PORT || 8080);
const PASSWORD = process.env.PANEL_PASSWORD || 'changeme';
const DOWNLOADER = process.env.DOWNLOADER || '/install/hytale-downloader-linux-amd64';
const PATCHLINE = process.env.PATCHLINE || 'release';
const JAVA_OPTS = (process.env.JAVA_OPTS || '-Xms2G -Xmx6G').split(/\s+/).filter(Boolean);
const SERVER_ARGS = (process.env.SERVER_ARGS || '').split(/\s+/).filter(Boolean);
const AUTO_START = process.env.AUTO_START !== 'false';
const AUTO_UPDATE = process.env.AUTO_UPDATE === 'true';
const CHECK_INTERVAL_H = Number(process.env.UPDATE_CHECK_HOURS || 6);

const P = {
  jar: path.join(DIR, 'Server', 'HytaleServer.jar'),
  assets: path.join(DIR, 'Assets.zip'),
  version: path.join(DIR, '.installed-version'),
  mods: path.join(DIR, 'mods'),
  disabled: path.join(DIR, 'mods-disabled'),
  backups: path.join(DIR, 'backups'),
  config: path.join(DIR, 'config.json'),
  creds: path.join(DIR, '.hytale-downloader-credentials.json'),
  dl: path.join(DIR, '.download'),
};
for (const d of [P.mods, P.disabled, P.backups]) fs.mkdirSync(d, { recursive: true });

// ---------- state & logs ----------
const state = { status: 'stopped', busy: null, latest: null, lastCheck: null, startedAt: null, players: new Set() };
let proc = null;
const LOG_MAX = 3000;
const logs = [];
const clients = new Set();
let seq = 0;

function log(line, src = 'panel') {
  line = String(line).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/^\[m/, '');
  const entry = { id: ++seq, t: Date.now(), src, line };
  logs.push(entry);
  process.stdout.write(`[${src}] ${line}\n`);
  if (logs.length > LOG_MAX) logs.shift();
  const data = `data: ${JSON.stringify(entry)}\n\n`;
  for (const res of clients) res.write(data);
  trackPlayers(line);
}
function broadcastStatus() {
  const data = `event: status\ndata: ${JSON.stringify(statusPayload())}\n\n`;
  for (const res of clients) res.write(data);
}
function setStatus(s) { state.status = s; broadcastStatus(); }
function pipeLines(stream, src) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += chunk;
    const parts = buf.split(/\r?\n/);
    buf = parts.pop();
    for (const p of parts) if (p.trim()) log(p, src);
  });
  stream.on('end', () => { if (buf.trim()) log(buf, src); });
}
function trackPlayers(line) {
  let m = line.match(/Adding player '([^'(]+?)(?: \(|')/) || line.match(/\[Universe\|P\] Adding player '([^']+)'/);
  if (m) { state.players.add(m[1].trim()); return broadcastStatus(); }
  m = line.match(/\[Universe\|P\] Removing player '([^']+)'/);
  if (m) { state.players.delete(m[1].trim()); broadcastStatus(); }
}

// ---------- downloader ----------
// Only one downloader at a time (avoids parallel OAuth prompts / credential races)
let dlLock = Promise.resolve();
function runDownloader(args, opts) {
  const p = dlLock.then(() => runDownloaderNow(args, opts));
  dlLock = p.catch(() => {});
  return p;
}
function runDownloaderNow(args, { quiet = false } = {}) {
  return new Promise((resolve) => {
    const full = ['-credentials-path', P.creds, '-patchline', PATCHLINE, '-skip-update-check', ...args];
    if (!quiet) log(`$ hytale-downloader ${args.join(' ')}`);
    const c = spawn(DOWNLOADER, full, { cwd: DIR });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { out += d; });
    // Always surface output (OAuth device codes appear here)
    pipeLines(c.stdout, 'downloader');
    pipeLines(c.stderr, 'downloader');
    c.on('error', (e) => { log(`downloader error: ${e.message}`); resolve({ code: -1, out }); });
    c.on('close', (code) => resolve({ code, out }));
  });
}
async function installedVersion() {
  try { return (await fsp.readFile(P.version, 'utf8')).trim(); } catch { return null; }
}
async function checkLatest() {
  const { code, out } = await runDownloader(['-print-version'], { quiet: true });
  const lines = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const v = lines.reverse().find((l) => /^[\w.\-]+$/.test(l) && /\d/.test(l));
  state.lastCheck = Date.now();
  if (code === 0 && v) state.latest = v;
  broadcastStatus();
  return state.latest;
}
function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { cwd: DIR, ...opts });
    pipeLines(c.stdout, cmd); pipeLines(c.stderr, cmd);
    c.on('error', reject);
    c.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited with ${code}`))));
  });
}
async function update() {
  if (state.busy) throw new Error(`busy: ${state.busy}`);
  state.busy = 'update'; broadcastStatus();
  const wasRunning = !!proc;
  try {
    const latest = await checkLatest();
    if (wasRunning) await stop();
    setStatus('updating');
    await fsp.rm(P.dl, { recursive: true, force: true });
    await fsp.mkdir(P.dl, { recursive: true });
    const zip = path.join(P.dl, 'game.zip');
    const { code } = await runDownloader(['-download-path', zip]);
    if (code !== 0 || !fs.existsSync(zip)) throw new Error('download failed (check the console: authentication may be required)');
    log('Extracting…');
    await run('unzip', ['-o', '-q', zip, '-d', DIR]);
    await fsp.rm(P.dl, { recursive: true, force: true });
    if (latest) await fsp.writeFile(P.version, latest);
    log(`Installed version ${latest || '(unknown)'}`);
  } finally {
    state.busy = null;
    setStatus('stopped');
  }
  if (wasRunning) await start();
}

// ---------- server process ----------
async function start() {
  if (proc) throw new Error('already running');
  if (!fs.existsSync(P.jar)) { log('Server files missing, installing…'); await update(); }
  const args = [...JAVA_OPTS, '-jar', P.jar, '--assets', P.assets, ...SERVER_ARGS];
  log(`$ java ${args.join(' ')}`);
  setStatus('starting');
  state.players.clear();
  proc = spawn('java', args, { cwd: DIR, stdio: ['pipe', 'pipe', 'pipe'] });
  state.startedAt = Date.now();
  pipeLines(proc.stdout, 'server'); pipeLines(proc.stderr, 'server');
  proc.stdout.on('data', (d) => { if (state.status === 'starting' && /Server Booted|Universe ready|Hytale Server Booted|listening/i.test(d)) setStatus('running'); });
  setTimeout(() => { if (proc && state.status === 'starting') setStatus('running'); }, 90_000);
  proc.on('error', (e) => log(`java error: ${e.message}`));
  proc.on('close', (code) => {
    log(`Server exited (code ${code})`);
    proc = null; state.startedAt = null; state.players.clear();
    if (state.status !== 'updating') setStatus('stopped');
  });
}
function send(cmd) {
  if (!proc) throw new Error('server not running');
  log(`> ${cmd}`, 'console');
  proc.stdin.write(cmd.replace(/^\//, '') + '\n');
}
function stop(timeoutMs = 45_000) {
  if (!proc) return Promise.resolve();
  setStatus('stopping');
  const p = proc;
  return new Promise((resolve) => {
    p.once('close', resolve);
    try { p.stdin.write('stop\n'); } catch {}
    setTimeout(() => { if (proc === p) { log('Graceful stop timed out, sending SIGTERM'); p.kill('SIGTERM'); } }, timeoutMs);
    setTimeout(() => { if (proc === p) p.kill('SIGKILL'); }, timeoutMs + 15_000);
  });
}

// ---------- mods ----------
const MOD_RE = /^[\w.\-+() ]+\.(jar|zip)$/i;
function safeName(n) {
  n = path.basename(decodeURIComponent(n || ''));
  if (!MOD_RE.test(n)) throw Object.assign(new Error('invalid mod file name (.jar/.zip)'), { status: 400 });
  return n;
}
async function listDir(dir, enabled) {
  const out = [];
  for (const name of await fsp.readdir(dir).catch(() => [])) {
    if (!MOD_RE.test(name)) continue;
    const st = await fsp.stat(path.join(dir, name));
    out.push({ name, enabled, size: st.size, mtime: st.mtimeMs });
  }
  return out;
}
async function listMods() {
  return [...(await listDir(P.mods, true)), ...(await listDir(P.disabled, false))].sort((a, b) => a.name.localeCompare(b.name));
}

// ---------- backups ----------
async function listBackups() {
  const out = [];
  for (const name of await fsp.readdir(P.backups).catch(() => [])) {
    if (!name.endsWith('.tar.gz')) continue;
    const st = await fsp.stat(path.join(P.backups, name));
    out.push({ name, size: st.size, mtime: st.mtimeMs });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}
async function createBackup() {
  if (state.busy) throw new Error(`busy: ${state.busy}`);
  state.busy = 'backup'; broadcastStatus();
  try {
    if (proc) { send('save'); await new Promise((r) => setTimeout(r, 3000)); }
    const name = `backup-${new Date().toISOString().replace(/[:.]/g, '-')}.tar.gz`;
    const items = ['universe', 'mods', 'config.json', 'permissions.json', 'whitelist.json', 'bans.json'].filter((f) => fs.existsSync(path.join(DIR, f)));
    if (!items.length) throw new Error('nothing to back up yet');
    log(`Creating ${name}…`);
    await run('tar', ['czf', path.join(P.backups, name), ...items]);
    log(`Backup ${name} done`);
    return name;
  } finally { state.busy = null; broadcastStatus(); }
}

// ---------- status ----------
function statusPayload() {
  return {
    status: state.status, busy: state.busy, pid: proc?.pid || null, startedAt: state.startedAt,
    latest: state.latest, lastCheck: state.lastCheck, patchline: PATCHLINE, players: [...state.players],
    installed: state._installed ?? null, hasFiles: fs.existsSync(P.jar),
  };
}
async function fullStatus() {
  state._installed = await installedVersion();
  const s = statusPayload();
  s.updateAvailable = !!(s.latest && s.installed && s.latest !== s.installed) || (!!s.latest && !s.installed && s.hasFiles);
  s.memory = process.memoryUsage().rss;
  return s;
}

// ---------- auth ----------
const sessions = new Set();
function authed(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)hpsid=([a-f0-9]+)/);
  return m && sessions.has(m[1]);
}

// ---------- http ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
async function readBody(req, limit = 1e6) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > limit) throw Object.assign(new Error('body too large'), { status: 413 }); chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}
const bg = (fn) => { fn().catch((e) => log(`ERROR: ${e.message}`)); };

const routes = {
  'GET /api/status': async () => fullStatus(),
  'POST /api/start': async () => { bg(start); return { ok: true }; },
  'POST /api/stop': async () => { bg(stop); return { ok: true }; },
  'POST /api/restart': async () => { bg(async () => { await stop(); await start(); }); return { ok: true }; },
  'POST /api/kill': async () => { proc?.kill('SIGKILL'); return { ok: true }; },
  'POST /api/command': async (req) => { const { cmd } = JSON.parse(await readBody(req)); send(String(cmd)); return { ok: true }; },
  'GET /api/logs': async () => logs,
  'POST /api/update/check': async () => ({ latest: await checkLatest(), installed: await installedVersion() }),
  'POST /api/update': async () => { bg(update); return { ok: true }; },
  'GET /api/mods': async () => listMods(),
  'GET /api/backups': async () => listBackups(),
  'POST /api/backups': async () => { bg(createBackup); return { ok: true }; },
  'GET /api/config': async () => ({ text: await fsp.readFile(P.config, 'utf8').catch(() => '') }),
  'PUT /api/config': async (req) => {
    const { text } = JSON.parse(await readBody(req));
    JSON.parse(text); // validate
    if (fs.existsSync(P.config)) await fsp.copyFile(P.config, P.config + '.bak');
    await fsp.writeFile(P.config, text);
    return { ok: true, restartRequired: !!proc };
  },
};

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (req.method === 'POST' && p === '/api/login') {
    const { password } = JSON.parse(await readBody(req));
    const a = Buffer.from(String(password)), b = Buffer.from(PASSWORD);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return json(res, 401, { error: 'bad password' });
    const sid = crypto.randomBytes(24).toString('hex');
    sessions.add(sid);
    res.setHeader('set-cookie', `hpsid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`);
    return json(res, 200, { ok: true });
  }

  if (p.startsWith('/api/')) {
    if (!authed(req)) return json(res, 401, { error: 'unauthorized' });
    if (req.method === 'POST' && p === '/api/logout') {
      sessions.delete((req.headers.cookie || '').match(/hpsid=([a-f0-9]+)/)?.[1]);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(`event: status\ndata: ${JSON.stringify(await fullStatus())}\n\n`);
      clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
      req.on('close', () => { clients.delete(res); clearInterval(ping); });
      return;
    }
    // mods: /api/mods/:name  (PUT upload raw body, DELETE remove, POST toggle)
    let m = p.match(/^\/api\/mods\/([^/]+)(\/toggle)?$/);
    if (m) {
      const name = safeName(m[1]);
      const on = path.join(P.mods, name), off = path.join(P.disabled, name);
      if (req.method === 'PUT') {
        const tmp = on + '.part';
        await new Promise((resolve, reject) => { const w = fs.createWriteStream(tmp); req.pipe(w); w.on('finish', resolve); w.on('error', reject); req.on('error', reject); });
        await fsp.rm(off, { force: true });
        await fsp.rename(tmp, on);
        log(`Mod installed: ${name}`);
        return json(res, 200, { ok: true, restartRequired: !!proc });
      }
      if (req.method === 'DELETE') {
        await fsp.rm(on, { force: true }); await fsp.rm(off, { force: true });
        log(`Mod removed: ${name}`);
        return json(res, 200, { ok: true, restartRequired: !!proc });
      }
      if (req.method === 'POST' && m[2]) {
        if (fs.existsSync(on)) await fsp.rename(on, off); else await fsp.rename(off, on);
        log(`Mod ${fs.existsSync(on) ? 'enabled' : 'disabled'}: ${name}`);
        return json(res, 200, { ok: true, restartRequired: !!proc });
      }
    }
    m = p.match(/^\/api\/backups\/([^/]+\.tar\.gz)$/);
    if (m) {
      const f = path.join(P.backups, path.basename(decodeURIComponent(m[1])));
      if (!fs.existsSync(f)) return json(res, 404, { error: 'not found' });
      if (req.method === 'DELETE') { await fsp.rm(f); return json(res, 200, { ok: true }); }
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/gzip', 'content-disposition': `attachment; filename="${path.basename(f)}"` });
        return fs.createReadStream(f).pipe(res);
      }
    }
    const h = routes[`${req.method} ${p}`];
    if (!h) return json(res, 404, { error: 'not found' });
    return json(res, 200, await h(req));
  }

  // static
  const file = path.join(__dirname, 'public', p === '/' ? 'index.html' : path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); return res.end('not found');
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}

http.createServer((req, res) => {
  handle(req, res).catch((e) => { if (!res.headersSent) json(res, e.status || 500, { error: e.message }); else res.end(); });
}).listen(PORT, () => log(`Panel listening on :${PORT}`));

// ---------- lifecycle ----------
async function periodicCheck() {
  try {
    await checkLatest();
    const inst = await installedVersion();
    if (AUTO_UPDATE && state.latest && inst && state.latest !== inst && !state.busy) {
      if (state.players.size) { send(`say Server update ${state.latest} in 60s`); await new Promise((r) => setTimeout(r, 60_000)); }
      await update();
    }
  } catch (e) { log(`update check failed: ${e.message}`); }
}
setInterval(periodicCheck, CHECK_INTERVAL_H * 3600_000);
(async () => {
  if (PASSWORD === 'changeme') log('WARNING: PANEL_PASSWORD is the default, set it in docker-compose / .env');
  if (AUTO_START) await start().catch((e) => log(`ERROR: ${e.message}`));
  periodicCheck();
})();
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => { log(`${sig} received, stopping server…`); await stop(30_000); process.exit(0); });
