#!/usr/bin/env node
/**
 * patch-app.mjs — idempotently patches the Next.js static bundle for 100% offline/local use:
 *   1. Unlocks real deck/quiz UI on topic pages (`!1===h?` -> `!1?`).
 *   2. Replaces ConvexReactClient sync engine in 1495-*.js with a local HTTP-backed stub
 *      so no cloud WebSocket opens and useQuery/mutation read cleanly from /_convex/api/*.
 *   3. Keeps offline cached student authenticated even when /api/version is 200 OK (5160-*.js).
 *   4. Disables the "Notely is temporarily unavailable" watchdog overlay (2685-*.js, (lite)/layout).
 *   5. Routes Convex endpoints to same-origin `/_convex` and PostHog to `/_posthog/`.
 *
 * Idempotent: backs up pristine originals to backup/ before first modification.
 */
import fs from 'node:fs';
import path from 'node:path';

const CHUNK_DIR = path.join(import.meta.dirname, 'web', '_next', 'static', 'chunks');
const BAK_DIR = path.join(import.meta.dirname, 'backup');

fs.mkdirSync(BAK_DIR, { recursive: true });

function walkJs(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkJs(p));
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

function ensureBackup(absPath) {
  const rel = path.relative(CHUNK_DIR, absPath);
  const bak = path.join(BAK_DIR, rel);
  if (!fs.existsSync(bak)) {
    fs.mkdirSync(path.dirname(bak), { recursive: true });
    fs.copyFileSync(absPath, bak);
  }
}

const OFFLINE_SYNC =
  'this.cachedSync=(()=>{let e=this.address.replace(/\\/+$/,""),t=new Map,i=[],r=(e,t)=>e+":"+JSON.stringify(t??{});return{setAuth(){},clearAuth(){},setAdminAuth(){},addOnTransitionHandler(e){return i.push(e),()=>{let t=i.indexOf(e);t>=0&&i.splice(t,1)}},subscribe:(s,o)=>{let n=r(s,o);if(!t.has(n)){t.set(n,void 0);let r=a=>{t.set(n,a);let s={timestamp:0,reflectedMutations:[],queries:[{token:n,modification:{kind:"Updated",result:a}}],paginatedQueries:[]};for(let e of i)try{e(s)}catch{}};fetch(e+"/api/query",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({path:String(s),args:o??{}})}).then(e=>e.ok?e.json():null).then(e=>r(e&&"success"===e.status?e.value:null)).catch(()=>r(null))}return{queryToken:n,unsubscribe(){}}},localQueryResult:(e,i)=>t.get(r(e,i)),localQueryResultByToken:e=>t.get(e),localQueryLogs:()=>[],queryJournal:()=>{},mutation:(t,i)=>fetch(e+"/api/mutation",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({path:String(t),args:i??{}})}).then(e=>e.ok?e.json():null).then(e=>e&&void 0!==e.value?e.value:null).catch(()=>null),action:(t,i)=>fetch(e+"/api/action",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({path:String(t),args:i??{}})}).then(e=>e.ok?e.json():null).then(e=>e&&void 0!==e.value?e.value:null).catch(()=>null),connectionState:()=>({isWebSocketConnected:!0,hasEverConnected:!0,connectionRetries:0,hasInflightRequests:!1,inflightMutations:0,inflightActions:0,timeOfOldestInflightRequest:void 0}),subscribeToConnectionState:()=>()=>{},close:()=>Promise.resolve()}})()';

const LOCAL_CONVEX_EXPR = '(("undefined"!=typeof location?location.origin:"http://localhost:3000")+"/_convex")';

const rules = [
  {
    name: 'unlock-topic-quiz',
    match: () => true,
    needle: '!1===h?',
    replacement: '!1?',
  },
  {
    name: 'convex-url-to-local',
    match: () => true,
    needle: '"https://perceptive-anteater-640.convex.cloud"',
    replacement: LOCAL_CONVEX_EXPR,
  },
  {
    name: 'posthog-to-local',
    match: () => true,
    needle: '"https://z.notely.pk/"',
    replacement: '"/_posthog/"',
  },
  {
    name: 'gtag-to-local',
    match: () => true,
    needle: '"https://www.googletagmanager.com/gtag/js?id="',
    replacement: '"/_posthog/gtag.js?id="',
  },
  {
    name: 'offline-convex-sync',
    match: (rel) => rel.startsWith('1495-'),
    needle: 'this.cachedSync=new s.sd(this.address,()=>{},this.options)',
    replacement: OFFLINE_SYNC,
  },
  {
    name: 'keep-cached-auth-online',
    match: (rel) => rel.startsWith('5160-'),
    needle: 'if(!w&&t||t&&(n||v&&void 0===p)||t&&!n&&!v&&!E)return{...b(t.user,t.actionCount,!1),fromCache:!0};',
    replacement: 'if(t)return{...b(t.user,t.actionCount,!1),fromCache:!0};',
  },
  {
    name: 'disable-unavailable-overlay-app',
    match: (rel) => rel.startsWith('2685-'),
    needle: '},[t,S,j]),t&&(y||b))?(0,r.jsx)("div",{className:"fixed inset-0 z-[110]',
    replacement: '},[t,S,j]),!1&&(y||b))?(0,r.jsx)("div",{className:"fixed inset-0 z-[110]',
  },
  {
    name: 'disable-unavailable-overlay-lite',
    match: (rel) => rel.replace(/\\/g, '/') === 'app/(lite)/layout-a640be7472202059.js',
    needle: '},[t,N,b]),t&&(m||p))?(0,n.jsx)("div",{className:"fixed inset-0 z-[110]',
    replacement: '},[t,N,b]),!1&&(m||p))?(0,n.jsx)("div",{className:"fixed inset-0 z-[110]',
  },
];

let touched = 0;
for (const abs of walkJs(CHUNK_DIR)) {
  const rel = path.relative(CHUNK_DIR, abs);
  let src = fs.readFileSync(abs, 'utf8');
  let changed = false;

  for (const rule of rules) {
    if (!rule.match(rel)) continue;
    const count = src.split(rule.needle).length - 1;
    if (count > 0) {
      ensureBackup(abs);
      src = src.split(rule.needle).join(rule.replacement);
      console.log(`[${rule.name}] ${rel}: ${count} occurrence(s)`);
      changed = true;
    }
  }

  if (changed) {
    fs.writeFileSync(abs, src);
    touched++;
  }
}

console.log(`done — ${touched} file(s) patched, originals preserved in ${path.relative(process.cwd(), BAK_DIR) || '.'}/`);