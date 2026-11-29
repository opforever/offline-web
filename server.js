#!/usr/bin/env node
/**
 * Notely offline server — zero dependencies.
 *   node server.js            -> http://0.0.0.0:3000
 *   node server.js 3000       -> pick a port
 *
 * Serves:
 *   web/                         the app itself
 *   data/taxonomy.json           /api/offline/taxonomy
 *   data/manifest_<subject>.json /api/offline/manifest?subject=... (with taxonomy fallback for all subjects)
 *   data/packs/<ver>.json        /api/offline/pack/<chapterId>/<version> (with taxonomy outline fallback)
 *   data/media/<file>            /api/storage/<id>?proxy=1  and  /content/assets/<path> (with SVG placeholder fallback)
 *   /_convex/api/*               local Convex HTTP query/mutation stub backed by data/taxonomy.json & data/packs/
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');

const ROOT = __dirname;
const WEB = path.join(ROOT, 'web');
const DATA = path.join(ROOT, 'data');
const PORT = Number(process.env.APP_PORT || process.argv[2] || 3000);
const HOST = '0.0.0.0';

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
const packsByChapter = new Map();   // chapterId -> { file, version, data }
const manifests = new Map();        // subjectSlug -> parsed manifest
const mediaByName = new Map();      // filename -> file path

let taxonomyData = null;
const subjectBySlug = new Map();
const subjectById = new Map();
const chapterById = new Map();
const chaptersBySubjectId = new Map();
const topicsByChapterId = new Map();
const topicsBySubjectId = new Map();
const topicById = new Map();

function loadTaxonomy() {
  const f = path.join(DATA, 'taxonomy.json');
  if (!fs.existsSync(f)) return;
  try {
    taxonomyData = JSON.parse(fs.readFileSync(f, 'utf8'));
    subjectBySlug.clear();
    subjectById.clear();
    chapterById.clear();
    chaptersBySubjectId.clear();
    topicsByChapterId.clear();
    topicsBySubjectId.clear();
    topicById.clear();

    for (const s of taxonomyData.subjects || []) {
      subjectBySlug.set(s.slug, s);
      subjectById.set(s.id, s);
      chaptersBySubjectId.set(s.id, []);
      topicsBySubjectId.set(s.id, []);
    }
    for (const c of taxonomyData.chapters || []) {
      chapterById.set(c.id, c);
      if (!chaptersBySubjectId.has(c.subjectId)) chaptersBySubjectId.set(c.subjectId, []);
      chaptersBySubjectId.get(c.subjectId).push(c);
      topicsByChapterId.set(c.id, []);
    }
    for (const list of chaptersBySubjectId.values()) {
      list.sort((a, b) => (a.order ?? a.chapterNumber ?? 0) - (b.order ?? b.chapterNumber ?? 0));
    }
    for (const t of taxonomyData.topics || []) {
      topicById.set(t.id, t);
      if (!topicsByChapterId.has(t.chapterId)) topicsByChapterId.set(t.chapterId, []);
      topicsByChapterId.get(t.chapterId).push(t);
      const ch = chapterById.get(t.chapterId);
      if (ch) {
        if (!topicsBySubjectId.has(ch.subjectId)) topicsBySubjectId.set(ch.subjectId, []);
        topicsBySubjectId.get(ch.subjectId).push(t);
      }
    }
    for (const list of topicsByChapterId.values()) {
      list.sort((a, b) => (a.orderInChapter ?? 0) - (b.orderInChapter ?? 0));
    }
  } catch (e) {
    console.warn('bad taxonomy.json', e.message);
  }
}

function indexData() {
  loadTaxonomy();
  const packsDir = path.join(DATA, 'packs');
  if (fs.existsSync(packsDir)) {
    for (const f of fs.readdirSync(packsDir)) {
      if (!f.endsWith('.json')) continue;
      const p = path.join(packsDir, f);
      try {
        const j = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (j && j.version) packsByVersion.set(j.version, p);
        if (j && j.chapter && j.chapter.chapterId) {
          packsByChapter.set(j.chapter.chapterId, { file: p, version: j.version, data: j });
        }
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

// ---- dynamic manifest & pack fallback from taxonomy.json --------------------
function buildManifestForSubject(slug) {
  const subject = subjectBySlug.get(slug) || subjectById.get(slug);
  const existing = manifests.get(slug);
  if (!subject && !existing) return null;

  const subjectId = subject ? subject.id : existing.subjectId;
  const subjectSlug = subject ? subject.slug : existing.subjectSlug;
  const taxChapters = chaptersBySubjectId.get(subjectId) || [];
  const existingMap = new Map((existing?.chapters || []).map(c => [c.chapterId, c]));

  const chapters = [];
  const seen = new Set();

  for (const ch of taxChapters) {
    seen.add(ch.id);
    const localPack = packsByChapter.get(ch.id);
    if (localPack) {
      const statBytes = fs.statSync(localPack.file).size;
      chapters.push({
        chapterId: ch.id,
        slug: ch.slug,
        version: localPack.version,
        bytes: statBytes,
        mediaCount: Array.isArray(localPack.data?.media) ? localPack.data.media.length : 0,
      });
    } else {
      const ex = existingMap.get(ch.id);
      const ver = ex?.version || ('local-' + ch.id);
      chapters.push({
        chapterId: ch.id,
        slug: ch.slug,
        version: ver,
        bytes: 2048,
        mediaCount: 0,
      });
    }
  }

  for (const ex of existing?.chapters || []) {
    if (!seen.has(ex.chapterId)) {
      const localPack = packsByChapter.get(ex.chapterId);
      chapters.push({
        chapterId: ex.chapterId,
        slug: ex.slug,
        version: localPack ? localPack.version : ex.version,
        bytes: localPack ? fs.statSync(localPack.file).size : 2048,
        mediaCount: localPack && Array.isArray(localPack.data?.media) ? localPack.data.media.length : 0,
      });
    }
  }

  return {
    subjectId,
    subjectSlug,
    generatedAt: existing?.generatedAt || Date.now(),
    chapters,
  };
}

function buildOutlinePack(chapterId, requestedVersion) {
  const ch = chapterById.get(chapterId);
  if (!ch) return null;
  const subj = subjectById.get(ch.subjectId);
  const topics = topicsByChapterId.get(ch.id) || [];
  const version = requestedVersion || ('local-' + ch.id);

  return {
    schema: 1,
    version,
    compiler: 'local-taxonomy-outline-v1',
    subject: {
      subjectId: subj ? subj.id : ch.subjectId,
      slug: subj ? subj.slug : 'subject',
      title: subj ? subj.title : 'Subject',
      classId: subj ? subj.classId : '',
    },
    chapter: {
      chapterId: ch.id,
      slug: ch.slug,
      title: ch.title,
      chapterNumber: ch.chapterNumber,
      order: ch.order,
    },
    topics: topics.map((t) => {
      const siblingList = topics.map((sib) => ({
        type: 'element',
        tagName: 'li',
        properties: {},
        children: [{ type: 'text', value: sib.title }],
      }));
      return {
        topicId: t.id,
        slug: t.slug,
        title: t.title,
        orderInChapter: t.orderInChapter,
        noteId: null,
        artifact: {
          v: 1,
          kind: 'hast',
          format: 'mdx',
          media: [],
          sourceHash: 'outline-' + t.id,
          compiler: 'local-taxonomy-outline-v1',
          tree: {
            type: 'root',
            children: [
              {
                type: 'element',
                tagName: 'section',
                properties: { 'data-section-id': '__intro__', 'data-section-level': '0' },
                children: [
                  {
                    type: 'element',
                    tagName: 'p',
                    properties: {},
                    children: [
                      {
                        type: 'text',
                        value: `${t.title} is part of Chapter ${ch.chapterNumber}: ${ch.title} (${subj ? subj.title : ''}).`,
                      },
                    ],
                  },
                  {
                    type: 'element',
                    tagName: 'p',
                    properties: {},
                    children: [
                      {
                        type: 'text',
                        value: 'Full textbook notes, diagrams, flashcards, and MCQs for this chapter have not been downloaded into data/packs/ yet. To pull the complete chapter pack from notely.pk, add a fresh session cookie to cookie.txt and run node fetch-content.mjs.',
                      },
                    ],
                  },
                ],
              },
              {
                type: 'element',
                tagName: 'section',
                properties: { 'data-section-id': 'chapter-outline', 'data-section-level': '1' },
                children: [
                  {
                    type: 'element',
                    tagName: 'h2',
                    properties: { id: 'chapter-outline' },
                    children: [{ type: 'text', value: `Chapter ${ch.chapterNumber} Topics` }],
                  },
                  {
                    type: 'element',
                    tagName: 'ul',
                    properties: {},
                    children: siblingList,
                  },
                ],
              },
            ],
          },
        },
        flashcardsBySection: {},
        mcqsBySection: {},
        papersBySection: {},
        slosBySection: {},
        media: [],
        hash: 'outline-' + t.id,
      };
    }),
    media: [],
  };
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
let file_hint = '';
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

function sendFile(res, file, extraHeaders = {}) {
  if (!file || !fs.existsSync(file)) return send(res, 404, 'not found', { 'content-type': 'text/plain' });
  const body = fs.readFileSync(file);
  file_hint = file;
  const ext = path.extname(file).toLowerCase();
  const ct = MIME[ext] || sniff(body);
  if (ct.includes('text/html')) {
    let html = body.toString('utf8');
    if (!html.includes('notely-offline-auth-cache') && html.includes('<head>')) {
      const authBoot = '<script>(function(){try{var k="notely-offline-auth-cache",r=localStorage.getItem(k),b="mh77665qpba3a66nf8f5sd5fh585pswy",e=null,w=!r;if(r){try{e=JSON.parse(r);if(e&&e.user&&e.user.selectedClassIds&&e.user.selectedClassIds.indexOf(b)!==-1)w=!0;}catch(x){w=!0;}}if(w)localStorage.setItem(k,JSON.stringify({user:{_id:(e&&e.user&&e.user._id)||"n579n5xxcm8r3asrzef7hq44vn88zv0s",name:(e&&e.user&&e.user.name)||"Hussain hussain",email:(e&&e.user&&e.user.email)||"hussainnaveed1230@gmail.com",role:(e&&e.user&&e.user.role)||"student",board:(e&&e.user&&e.user.board)||"fbise",examBoard:(e&&e.user&&e.user.examBoard)||"fbise",createdAt:(e&&e.user&&e.user.createdAt)||1718000000000},actionCount:(e&&e.actionCount!=null)?e.actionCount:9999,cachedAt:Date.now()}));}catch(x){}})();</script>';
      html = html.replace('<head>', '<head>' + authBoot);
    }
    if (!html.includes('/auto-seed.js') && html.includes('</body>')) {
      html = html.replace('</body>', '<script src="/auto-seed.js" defer></script></body>');
    }
    html = html
      .replace(/<link[^>]+href="https:\/\/www\.googletagmanager\.com\/gtag\/js\?id=G-DJ0ZVMF4XS"[^>]*>/g, '')
      .split('https://www.googletagmanager.com/gtag/js?id=G-DJ0ZVMF4XS').join('/_posthog/gtag.js');
    return send(res, 200, Buffer.from(html), { 'content-type': ct, ...extraHeaders });
  }
  send(res, 200, body, { 'content-type': ct, ...extraHeaders });
}

function webFile(pathname) {
  let p = pathname.split('?')[0];
  const candidates = [];
  try { candidates.push(decodeURIComponent(p)); } catch {}
  candidates.push(p);
  for (const cand of candidates) {
    let q = cand.endsWith('/') ? cand + 'index.html' : cand;
    const abs = path.join(WEB, q.replace(/^\/+/, ''));
    if (!abs.startsWith(WEB)) continue;
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return abs;
  }
  return null;
}

function shellHtml() {
  return webFile('/offline-shell') || webFile('/me') || webFile('/index.html');
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

function handleConvexQuery(fnPath, rawArgs) {
  const args = Array.isArray(rawArgs) ? (rawArgs[0] || {}) : (rawArgs || {});
  switch (fnPath) {
    case 'redirects:hasAnyRedirects':
      return false;
    case 'taxonomy:getClasses':
    case 'taxonomy:getAllClassesForOnboarding':
      return (taxonomyData?.classes || []).map(c => ({ _id: c.id, ...c }));
    case 'taxonomy:listSubjects':
      return (taxonomyData?.subjects || []).map(s => ({ _id: s.id, ...s, status: 'published' }));
    case 'taxonomy:getSubjectsByClasses':
    case 'users:getSubjectsForOnboarding': {
      const ids = new Set(args.classIds || []);
      return (taxonomyData?.subjects || [])
        .filter(s => ids.size === 0 || ids.has(s.classId))
        .map(s => ({ _id: s.id, ...s, status: 'published' }));
    }
    case 'taxonomy:getTopicsByChapter': {
      const list = topicsByChapterId.get(args.chapterId) || [];
      return list.map(t => ({ _id: t.id, ...t, status: 'published' }));
    }
    case 'taxonomy:getTopicsBySubject': {
      const list = topicsBySubjectId.get(args.subjectId) || [];
      return list.map(t => ({ _id: t.id, topicId: t.id, ...t, status: 'published' }));
    }
    case 'taxonomy:getSubjectById': {
      const subj = subjectById.get(args.id) || subjectById.get(args.subjectId);
      return subj ? { _id: subj.id, ...subj, status: 'published' } : null;
    }
    case 'subjectDisclosure:getSubjectDisclosure': {
      const subj = subjectBySlug.get(args.subjectSlug) || subjectById.get(args.subjectId);
      if (!subj) return null;
      return {
        title: subj.title,
        availabilityState: subj.availabilityState || 'live',
        availabilityNote: subj.availabilityNote || null,
      };
    }
    case 'paperQuestions:getByChapter': {
      const pack = packsByChapter.get(args.chapterId);
      if (!pack?.data?.topics) return [];
      const out = [];
      for (const t of pack.data.topics) {
        for (const arr of Object.values(t.papersBySection || {})) {
          for (const q of arr || []) out.push(q);
        }
      }
      return out;
    }
    case 'paperQuestions:getByTopic': {
      const tMeta = topicById.get(args.topicId);
      const pack = tMeta ? packsByChapter.get(tMeta.chapterId) : null;
      const tPack = pack?.data?.topics?.find(t => t.topicId === args.topicId);
      if (!tPack) return [];
      const out = [];
      for (const arr of Object.values(tPack.papersBySection || {})) {
        for (const q of arr || []) out.push(q);
      }
      return out;
    }
    case 'comments:getSectionCommentCounts':
      return { counts: {}, previews: {} };
    case 'interlinks:getPublicBacklinksForTopic':
    case 'personalContent:getAnnotationsForNote':
    case 'notes:getNoteHeadings':
    case 'mcqRounds:getTopicRounds':
    case 'paperQuestions:listPapersForSubject':
    case 'slos:getByTopic':
    case 'slos:getSloSectionLinks':
    case 'slos:getSloStudyItems':
    case 'videos:getVideosByNote':
    case 'mastery:getMasteryForTopics':
    case 'mastery/queries:getTopicMasteriesForChapter':
    case 'mastery/queries:getTopicStatusesForChapters':
    case 'paperQuestions:getUserAttemptsForQuestions':
    case 'subjectStats:getSubjectChapterUserStats':
    case 'annotations:listAnnotationsForTarget':
    case 'annotations:listAnnotationsForOwner':
    case 'bookmarks:getUserLibrary':
    case 'bookmarks:getLibraryFlashcardsForStudy':
    case 'bookmarks:getLibraryMcqsForStudy':
    case 'bookmarks:getLibraryPaperQuestionsForStudy':
    case 'chapterFeed:getChapterFeed':
    case 'exercises:listQuestionPreviewsByChapter':
    case 'dashboard:getRecentNotes':
    case 'dashboard:getHomeSuggestions':
    case 'dashboard:getFlashcardSchedule':
    case 'noteViewEvents:getTopicsWithActivity':
    case 'notifications:getMyNotifications':
    case 'notifications:getMyNotificationsPaginated':
    case 'comments:getComments':
    case 'comments:getReplies':
    case 'support:getMyThreads':
    case 'support:getThreadMessages':
    case 'promotionalTasks:getMyPromotionalTasks':
      return [];
    case 'slos:getMultiSloMastery':
    case 'outcomeProjection:getSubjectSloState':
    case 'counts:getCountsForChapters':
      return {};
    case 'pushSubscriptions:hasActiveSubscription':
      return false;
    default:
      return null;
  }
}

const server = http.createServer(async (req, res) => {
  const u = url.parse(req.url, true);
  const p = u.pathname;

  // --- API --------------------------------------------------------------
  if (p === '/auto-seed.js') {
    return sendFile(res, path.join(ROOT, 'auto-seed.js'), { 'content-type': 'application/javascript; charset=utf-8' });
  }

  if (p === '/api/offline/taxonomy') {
    const f = path.join(DATA, 'taxonomy.json');
    if (!fs.existsSync(f)) return sendJson(res, 503, { error: 'taxonomy missing' });
    const body = fs.readFileSync(f);
    const etag = '"' + crypto.createHash('md5').update(body).digest('hex') + '"';
    if (req.headers['if-none-match'] === etag) return send(res, 304, '', { etag });
    return send(res, 200, body, { 'content-type': 'application/json; charset=utf-8', etag });
  }

  if (p === '/api/offline/manifest') {
    const slug = String(u.query.subject || '');
    const m = buildManifestForSubject(slug);
    if (!m) return sendJson(res, 404, { error: 'no manifest for ' + slug });
    return sendJson(res, 200, m);
  }

  if (p.startsWith('/api/offline/pack/')) {
    const parts = p.split('/').filter(Boolean); // api offline pack <chapterId> <version>
    const chapterId = parts[3], version = parts[4];
    let hit = version && packsByVersion.get(version);
    if (!hit && chapterId && packsByChapter.has(chapterId)) {
      const entry = packsByChapter.get(chapterId);
      hit = entry.file;
    }
    if (hit && fs.existsSync(hit)) {
      const raw = fs.readFileSync(hit, 'utf8');
      if (version) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed.version !== version) {
            parsed.version = version;
            return sendJson(res, 200, parsed);
          }
        } catch {}
      }
      return send(res, 200, raw, { 'content-type': 'application/json; charset=utf-8' });
    }
    const outline = buildOutlinePack(chapterId, version);
    if (outline) return sendJson(res, 200, outline);
    return sendJson(res, 404, { error: 'chapter not found: ' + chapterId });
  }

  if (p.startsWith('/api/subject/') && p.endsWith('/chapters')) {
    const parts = p.split('/').filter(Boolean);
    const subjectParam = decodeURIComponent(parts[2] || '');
    const matched = subjectById.get(subjectParam) || subjectBySlug.get(subjectParam);
    const targetId = matched ? matched.id : subjectParam;
    const chs = chaptersBySubjectId.get(targetId) || [];
    return sendJson(res, 200, chs.map(c => ({ _id: c.id, ...c, status: 'published' })));
  }

  if (p.startsWith('/api/storage/') || p.startsWith('/content/assets/')) {
    const name = decodeURIComponent(path.basename(p));
    const f = mediaByName.get(name);
    if (f && fs.existsSync(f)) {
      const size = fs.statSync(f).size;
      return sendFile(res, f, { 'x-notely-bytes': String(size) });
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="200" viewBox="0 0 640 200"><rect width="640" height="200" rx="12" fill="#f4f1ea" stroke="#d6cfc2" stroke-width="2"/><text x="320" y="92" text-anchor="middle" font-family="system-ui,sans-serif" font-size="15" font-weight="600" fill="#4a453e">Offline Diagram Placeholder</text><text x="320" y="118" text-anchor="middle" font-family="system-ui,sans-serif" font-size="12" fill="#7c756b">Media asset (${name.replace(/[^a-zA-Z0-9._-]/g, '')}) not in local media folder</text></svg>`;
    return send(res, 200, svg, {
      'content-type': 'image/svg+xml; charset=utf-8',
      'x-notely-bytes': String(Buffer.byteLength(svg)),
      'cache-control': 'public, max-age=31536000, immutable',
    });
  }

  if (p === '/api/offline/index') {
    return sendJson(res, 200, {
      subjects: [...new Set([...manifests.keys(), ...subjectBySlug.keys()])],
      packs: [...packsByChapter.entries()].map(([chapterId, v]) => ({ chapterId, version: v.version })),
      media: mediaByName.size,
    });
  }

  if (p === '/api/offline/bundle') {
    const packs = [];
    for (const entry of packsByChapter.values()) {
      if (entry && entry.data) packs.push(entry.data);
    }
    return sendJson(res, 200, {
      taxonomy: taxonomyData,
      packs,
    });
  }

  if (p === '/api/version') {
    return sendJson(res, 200, { version: 'e78e46d430df3883dd65a5ba85fd953341f1c7c7' });
  }

  if (p === '/api/sidebar/data') {
    const f = path.join(DATA, 'sidebar.json');
    let base = { subjects: [], contributorApplicationStatus: null };
    if (fs.existsSync(f)) {
      try { base = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
    }
    const byId = new Map((base.subjects || []).map(s => [s.subjectId, s]));
    const subjects = (taxonomyData?.subjects || []).map(s => {
      const existing = byId.get(s.id) || {};
      const topicsCount = (topicsBySubjectId.get(s.id) || []).length;
      return {
        subjectId: s.id,
        dueCount: existing.dueCount ?? 0,
        masteryPercent: existing.masteryPercent ?? 0,
        topicsTotal: existing.topicsTotal ?? topicsCount,
        topicsStarted: existing.topicsStarted ?? 0,
        topicsCompleted: existing.topicsCompleted ?? 0,
      };
    });
    return sendJson(res, 200, { subjects, contributorApplicationStatus: base.contributorApplicationStatus ?? null });
  }

  if (p === '/api/action-count') return sendJson(res, 200, { userId: 'offline', remaining: 9999 });
  if (p.startsWith('/api/')) return sendJson(res, 200, { ok: true, offline: true });

  // --- local Convex HTTP stub -------------------------------------------
  if (p.startsWith('/_convex/')) {
    const bodyStr = await readBody(req);
    let body = {};
    try { body = JSON.parse(bodyStr || '{}'); } catch {}
    if (p.endsWith('/api/query_ts')) {
      return sendJson(res, 200, { ts: String(Date.now()) });
    }
    if (p.endsWith('/api/query') || p.endsWith('/api/query_at_ts')) {
      let val = handleConvexQuery(body.path, body.args);
      const argsObj = Array.isArray(body.args) ? (body.args[0] || {}) : (body.args || {});
      if (argsObj && argsObj.paginationOpts && (!val || !Array.isArray(val.page))) {
        val = { page: Array.isArray(val) ? val : [], isDone: true, continueCursor: '' };
      }
      return sendJson(res, 200, { status: 'success', value: val, logLines: [] });
    }
    if (p.endsWith('/api/mutation') || p.endsWith('/api/action')) {
      return sendJson(res, 200, { status: 'success', value: null, logLines: [] });
    }
    return sendJson(res, 200, { status: 'success', value: null });
  }

  // --- local PostHog stub -----------------------------------------------
  if (p.startsWith('/_posthog')) {
    if (p.endsWith('.js')) {
      return send(res, 200, '/* offline: analytics disabled */', { 'content-type': 'application/javascript; charset=utf-8' });
    }
    return sendJson(res, 200, { status: 1 });
  }

  // --- seeding page -----------------------------------------------------
  if (p === '/seed' || p === '/seed/') return sendFile(res, path.join(ROOT, 'seed.html'));

  // third-party scripts that would otherwise be served the shell HTML
  if (p.startsWith('/_vercel/') || p.startsWith('/array/')) {
    return send(res, 200, '/* offline: analytics disabled */', { 'content-type': 'application/javascript; charset=utf-8' });
  }

  // --- app files --------------------------------------------------------
  if (p === '/sw.js') return send(res, 200, 'self.addEventListener("install",()=>self.skipWaiting());self.addEventListener("activate",e=>e.waitUntil(self.clients.claim()));', { 'content-type': 'application/javascript; charset=utf-8' });
  const f = webFile(p);
  if (f) return sendFile(res, f);

  // --- any other app route: serve the shell, the client router takes over --
  const sh = shellHtml();
  if (sh) return sendFile(res, sh);
  return send(res, 404, 'not found');
});

indexData();
server.listen(PORT, HOST, () => {
  console.log(`\n  Notely offline  ->  http://${HOST}:${PORT}/me`);
  console.log(`  content: ${path.join(DATA)}   app: ${WEB}\n`);
});
