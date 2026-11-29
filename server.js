#!/usr/bin/env node
/**
 * Notely offline server — zero dependencies.
 *   node server.js            -> http://localhost:8080
 *   node server.js 3000       -> pick a port
 *
 * Serves:
 *   web/                         the app itself (every file the service worker installs)
 *   data/taxonomy.json           /api/offline/taxonomy
 *   data/manifest_<subject>.json /api/offline/manifest?subject=...
 *   data/packs/<ver>.json        /api/offline/pack/<chapterId>/<version>
 *   data/media/<file>            /api/storage/<id>?proxy=1  and  /content/assets/<path>
 * plus small stubs for the few remaining endpoints the UI pings.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');

const ROOT = __dirname;
const WEB = path.join(ROOT, 'web');
const DATA = path.join(ROOT, 'data');
const PORT = Number(process.argv[2] || process.env.PORT || 8080);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff': 'font/woff',
  '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf', '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4', '.map': 'application/json; charset=utf-8',
};

// ---- index the content once -------------------------------------------------
const packsByVersion = new Map();   // version -> file path
const packsByChapter = new Map();   // chapterId -> {file,version}
const manifests = new Map();        // subjectSlug -> parsed manifest
const mediaByName = new Map();      // filename -> file path

function indexData() {
  const packsDir = path.join(DATA, 'packs');
  if (fs.existsSync(packsDir)) {
    for (const f of fs.readdirSync(packsDir)) {
      if (!f.endsWith('.json')) continue;
      const p = path.join(packsDir, f);
      try {
        const j = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (j && j.version) packsByVersion.set(j.version, p);
        if (j && j.chapter && j.chapter.chapterId) packsByChapter.set(j.chapter.chapterId, { file: p, version: j.version });
      } catch (e) { console.warn('bad pack', f, e.message); }
    }
  }
  for (const f of fs.readdirSync(DATA)) {
    if (f.startsWith('manifest_') && f.endsWith('.json')) {
      try { manifests.set(f.slice(9, -5), JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8'))); }
      catch (e) { console.warn('bad manifest', f, e.message); }
    }
  }
  const mediaDir = path.join(DATA, 'media');
  if (fs.existsSync(mediaDir)) {
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p); else mediaByName.set(decodeURIComponent(e.name), p);
      }
    };
    walk(mediaDir);
  }
  console.log(`indexed: ${packsByChapter.size} packs, ${manifests.size} manifests, ${mediaByName.size} media files`);
}

// ---- helpers ----------------------------------------------------------------
function send(res, code, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  res.writeHead(code, { 'content-length': buf.length, 'cache-control': 'no-store', ...headers });
  res.end(buf);
}
function sendJson(res, code, obj, headers = {}) {
  send(res, code, JSON.stringify(obj), { 'content-type': 'application/json; charset=utf-8', ...headers });
}
// saved media files are named by id (no extension) -> sniff the bytes
function sniff(buf) {
  if (buf.length > 8) {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp';
    if (buf.slice(0, 3).toString() === 'GIF') return 'image/gif';
    if (buf.slice(4, 8).toString() === 'ftyp') return 'video/mp4';
    const head = buf.slice(0, 400).toString('utf8').trim().toLowerCase();
    if (head.startsWith('<?xml') || head.startsWith('<svg') || head.includes('<svg')) return 'image/svg+xml';
    if (head.startsWith('<!doctype html') || head.startsWith('<html')) return 'text/html; charset=utf-8';
    if (head.startsWith('{') || head.startsWith('[')) return 'application/json; charset=utf-8';
    if (head.startsWith('wOF2')) return 'font/woff2';
    if (head.startsWith('wOFF')) return 'font/woff';
  }
  const ext = path.extname(file_hint || '').toLowerCase();
  return MIME[ext] || 'application/octet-stream';
}
let file_hint = '';

function sendFile(res, file, extraHeaders = {}) {
  if (!file || !fs.existsSync(file)) return send(res, 404, 'not found', { 'content-type': 'text/plain' });
  const body = fs.readFileSync(file);
  file_hint = file;
  // extensionless = a saved media blob or a Next.js route -> sniff, else HTML
  const ext = path.extname(file).toLowerCase();
  const ct = MIME[ext] || sniff(body);
  send(res, 200, body, { 'content-type': ct, ...extraHeaders });
}
function webFile(pathname) {
  let p = pathname.split('?')[0];
  const candidates = [];
  try { candidates.push(decodeURIComponent(p)); } catch {}
  candidates.push(p);                       // saved route groups keep their %5B...%5D names
  for (const cand of candidates) {
    let q = cand.endsWith('/') ? cand + 'index.html' : cand;
    const abs = path.join(WEB, q.replace(/^\/+/, ''));
    if (!abs.startsWith(WEB)) continue;
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return abs;
  }
  return null;                       // caller decides the fallback
}

// ---- the offline shell behaves like the service worker's navigation fallback --
function shellHtml() {
  return webFile('/offline-shell') || webFile('/me') || webFile('/index.html');
}

const server = http.createServer((req, res) => {
  const u = url.parse(req.url, true);
  const p = u.pathname;

  // --- API --------------------------------------------------------------
  if (p === '/api/offline/taxonomy') {
    const f = path.join(DATA, 'taxonomy.json');
    if (!fs.existsSync(f)) return sendJson(res, 503, { error: 'taxonomy missing' });
    const body = fs.readFileSync(f);
    const etag = '"' + require('crypto').createHash('md5').update(body).digest('hex') + '"';
    if (req.headers['if-none-match'] === etag) return send(res, 304, '', { etag });
    return send(res, 200, body, { 'content-type': 'application/json; charset=utf-8', etag });
  }

  if (p === '/api/offline/manifest') {
    const slug = String(u.query.subject || '');
    const m = manifests.get(slug);
    if (!m) return sendJson(res, 404, { error: 'no manifest for ' + slug });
    return sendJson(res, 200, m);
  }

  if (p.startsWith('/api/offline/pack/')) {
    const parts = p.split('/').filter(Boolean);          // api offline pack <chapterId> <version>
    const chapterId = parts[3], version = parts[4];
    let hit = version && packsByVersion.get(version);
    if (!hit && chapterId && packsByChapter.has(chapterId)) hit = packsByChapter.get(chapterId).file;
    if (!hit) return sendJson(res, 404, { error: 'pack not downloaded locally' });
    return sendFile(res, hit, { 'content-type': 'application/json; charset=utf-8' });
  }

  if (p.startsWith('/api/storage/') || p.startsWith('/content/assets/')) {
    const name = decodeURIComponent(path.basename(p));
    const f = mediaByName.get(name);
    if (!f) return sendJson(res, 404, { error: 'media not downloaded locally: ' + name });
    const size = fs.statSync(f).size;
    return sendFile(res, f, { 'x-notely-bytes': String(size) });
  }

  if (p === '/api/offline/index') {
    return sendJson(res, 200, {
      subjects: [...manifests.keys()],
      packs: [...packsByChapter.entries()].map(([chapterId, v]) => ({ chapterId, version: v.version })),
      media: mediaByName.size,
    });
  }

  if (p === '/api/version') {
    // The app's connectivity probe only counts a NETWORK failure as offline, so drop the
    // socket instead of answering. Offline mode = local notes, local practice, cached auth.
    return req.destroy();
  }
  if (p === '/api/sidebar/data') {
    const f = path.join(DATA, 'sidebar.json');
    if (fs.existsSync(f)) return sendFile(res, f);
    return sendJson(res, 200, { subjects: [], contributorApplicationStatus: null });
  }
  if (p === '/api/action-count') return sendJson(res, 200, { userId: 'offline', remaining: 9999 });
  if (p.startsWith('/api/')) return sendJson(res, 200, { ok: true, offline: true });

  // --- seeding page -----------------------------------------------------
  if (p === '/seed' || p === '/seed/') return sendFile(res, path.join(ROOT, 'seed.html'));

  // third-party scripts that would otherwise be served the shell HTML
  if (p.startsWith('/_vercel/') || p.startsWith('/array/')) return send(res, 200, '/* offline: analytics disabled */', { 'content-type': 'application/javascript; charset=utf-8' });

  // --- app files --------------------------------------------------------
  if (p === '/sw.js') return send(res, 404, 'no service worker in offline mode', { 'content-type': 'text/plain' });
  const f = webFile(p);
  if (f) return sendFile(res, f);

  // --- any other app route: serve the shell, the client router takes over --
  const sh = shellHtml();
  if (sh) return sendFile(res, sh);
  return send(res, 404, 'not found');
});

indexData();
server.listen(PORT, () => {
  console.log(`\n  Notely offline  ->  http://localhost:${PORT}/me`);
  console.log(`  content: ${path.join(DATA)}   app: ${WEB}\n`);
});
