#!/usr/bin/env node
/**
 * fetch-content.mjs — pulls the real study content from notely.pk into ./data
 *
 * Need a signed-in session: put the browser's `Cookie:` request header in ./cookie.txt
 * (one line). It expires after about an hour, so grab a fresh one if you get 401s.
 *
 *   node fetch-content.mjs              all subjects found in data/manifest_*.json
 *   node fetch-content.mjs biology-11   only these
 *
 * Writes data/manifest_<subject>.json, data/packs/<chapterId>.json and data/media/<file>,
 * then says what is still missing. Restart the server afterwards.
 */
import fs from 'node:fs';
import path from 'node:path';

const BASE = 'https://www.notely.pk';
const ROOT = import.meta.dirname;
const DATA = path.join(ROOT, 'data');
const COOKIE_FILE = path.join(ROOT, 'cookie.txt');
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';
const CONCURRENCY = 6;

if (!fs.existsSync(COOKIE_FILE)) {
  console.error('missing cookie.txt — put the Cookie: header value in it (one line)');
  process.exit(1);
}
const COOKIE = fs.readFileSync(COOKIE_FILE, 'utf8').trim();
fs.mkdirSync(path.join(DATA, 'packs'), { recursive: true });
fs.mkdirSync(path.join(DATA, 'media'), { recursive: true });

const get = async (u, { json = true } = {}) => {
  const r = await fetch(BASE + u, {
    headers: { cookie: COOKIE, 'user-agent': UA, accept: '*/*', referer: BASE + '/me' },
  });
  if (!r.ok) throw Object.assign(new Error(`${u} -> ${r.status}`), { status: r.status });
  return json ? r.json() : Buffer.from(await r.arrayBuffer());
};

const subjects = process.argv.slice(2).length
  ? process.argv.slice(2)
  : fs.readdirSync(DATA).filter((f) => f.startsWith('manifest_') && f.endsWith('.json'))
      .map((f) => f.slice(9, -5));

const saved = (rel, buf) => fs.writeFileSync(path.join(DATA, rel), buf);

async function pool(items, n, fn) {
  let i = 0;
  const out = [];
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      try { out[idx] = await fn(items[idx], idx); } catch (e) { out[idx] = { error: e.message, item: items[idx] }; }
    }
  });
  await Promise.all(workers);
  return out;
}

let packCount = 0, mediaCount = 0, failed = [];

for (const slug of subjects) {
  let man;
  try { man = await get('/api/offline/manifest?subject=' + encodeURIComponent(slug)); }
  catch (e) { console.log(`! ${slug}: ${e.message}`); failed.push(slug); continue; }
  saved(`manifest_${slug}.json`, JSON.stringify(man, null, 1));
  console.log(`${slug}: ${man.chapters.length} chapters`);

  const packs = await pool(man.chapters, CONCURRENCY, async (ch) => {
    const p = await get(`/api/offline/pack/${ch.chapterId}/${ch.version}`);
    if (p.version !== ch.version || p.chapter.chapterId !== ch.chapterId)
      throw new Error(`${ch.slug}: pack mismatch`);
    saved(path.join('packs', ch.chapterId + '.json'), JSON.stringify(p));
    return p;
  });

  const urls = new Set();
  for (const p of packs) {
    if (!p || p.error) { failed.push(`${slug}/${p && p.item ? p.item.slug : '?'}`); continue; }
    packCount++;
    for (const m of p.media || []) urls.add(m);
  }

  await pool([...urls], CONCURRENCY, async (m) => {
    const u = new URL(m, BASE);
    const name = decodeURIComponent(path.basename(u.pathname));
    const dest = path.join(DATA, 'media', name);
    if (fs.existsSync(dest) && fs.statSync(dest).size) { mediaCount++; return; }
    const buf = await get(u.pathname + (u.pathname.startsWith('/api/storage/') ? '?proxy=1' : ''), { json: false });
    saved(path.join('media', name), buf);
    mediaCount++;
  });
}

const packsOnDisk = fs.readdirSync(path.join(DATA, 'packs')).filter((f) => f.endsWith('.json')).length;
const mediaOnDisk = fs.readdirSync(path.join(DATA, 'media')).length;
console.log(`\nfetched ${packCount} packs this run — ${packsOnDisk} on disk, ${mediaCount} images this run, ${mediaOnDisk} on disk`);
if (failed.length) console.log(`failed (${failed.length}): ${failed.slice(0, 12).join(', ')}${failed.length > 12 ? '…' : ''}`);
console.log('restart the server, then reload /seed and click "Load content"');