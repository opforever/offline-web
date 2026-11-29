#!/usr/bin/env node
/**
 * patch-app.mjs — re-applies the local-only tweak to the downloaded app bundle.
 *
 * The topic page decides between the real practice UI and the "create a free account"
 * preview with `if (!1 === isAuthenticated)`. Offline there is no Convex session, so
 * isAuthenticated is always false -> previews. This flips that one branch so the real
 * deck/quiz (which reads from the seeded local database) renders instead.
 *
 * Local copy only. Nothing is uploaded, nothing on notely.pk changes.
 * Run after re-downloading the app files:  node patch-app.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const CHUNK_DIR = path.join(import.meta.dirname, 'web', '_next', 'static', 'chunks');
const BAK_DIR = path.join(import.meta.dirname, 'backup');
const NEEDLE = '!1===h?';
const REPLACEMENT = '!1?';

fs.mkdirSync(BAK_DIR, { recursive: true });
let touched = 0, already = 0;

for (const file of fs.readdirSync(CHUNK_DIR)) {
  if (!file.endsWith('.js')) continue;
  const abs = path.join(CHUNK_DIR, file);
  let src = fs.readFileSync(abs, 'utf8');
  const n = src.split(NEEDLE).length - 1;
  if (!n) continue;
  const bak = path.join(BAK_DIR, file);
  if (!fs.existsSync(bak)) fs.copyFileSync(abs, bak);           // keep the pristine original
  fs.writeFileSync(abs, src.split(NEEDLE).join(REPLACEMENT));
  console.log(`patched ${file}: ${n} occurrence(s)`);
  touched++;
}
if (!touched) console.log('nothing to patch (already patched, or the bundle changed)');
console.log(`done — ${touched} file(s) changed, originals in ${path.relative(process.cwd(), BAK_DIR) || '.'}/`);