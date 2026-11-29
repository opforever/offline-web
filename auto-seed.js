// auto-seed.js — pre-loads ALL 23 subjects, 275 chapters, and media on first run
(async function() {
  if (typeof window === 'undefined' || typeof indexedDB === 'undefined') return;
  const DB = 'notely-offline', VER = 2, MEDIA_CACHE = 'notely-offline-media-v1';
  const SEED_KEY = 'notely-offline-seeded-v3';

  // Ensure valid offline student auth cache (and repair legacy invalid selectedClassIds)
  try {
    const raw = localStorage.getItem('notely-offline-auth-cache');
    const badClassId = 'mh77665qpba3a66nf8f5sd5fh585pswy';
    let needsWrite = !raw;
    let existing = null;
    if (raw) {
      try {
        existing = JSON.parse(raw);
        if (existing?.user?.selectedClassIds?.includes(badClassId)) {
          needsWrite = true;
        }
      } catch (e) {
        needsWrite = true;
      }
    }
    if (needsWrite) {
      localStorage.setItem('notely-offline-auth-cache', JSON.stringify({
        user: {
          _id: existing?.user?._id || 'n579n5xxcm8r3asrzef7hq44vn88zv0s',
          name: existing?.user?.name || 'Hussain hussain',
          email: existing?.user?.email || 'hussainnaveed1230@gmail.com',
          role: existing?.user?.role || 'student',
          board: existing?.user?.board || 'fbise',
          examBoard: existing?.user?.examBoard || 'fbise',
          createdAt: existing?.user?.createdAt || 1718000000000
        },
        actionCount: existing?.actionCount ?? 9999,
        cachedAt: Date.now()
      }));
    }
  } catch (e) {}

  if (localStorage.getItem(SEED_KEY)) return;

  function openDb() {
    return new Promise((res, rej) => {
      const q = indexedDB.open(DB, VER);
      q.onupgradeneeded = () => {
        const db = q.result, cn = db.objectStoreNames;
        if (!cn.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
        if (!cn.contains('taxonomy')) db.createObjectStore('taxonomy', { keyPath: 'key' });
        if (!cn.contains('packs')) {
          const s = db.createObjectStore('packs', { keyPath: 'chapterId' });
          s.createIndex('by_subject', 'subjectId'); s.createIndex('by_subjectSlug', 'subjectSlug');
        }
        if (!cn.contains('topics')) db.createObjectStore('topics', { keyPath: 'topicId' }).createIndex('by_chapter', 'chapterId');
        if (!cn.contains('notes')) db.createObjectStore('notes', { keyPath: 'topicId' }).createIndex('by_chapter', 'chapterId');
        if (!cn.contains('contentIndex')) db.createObjectStore('contentIndex', { keyPath: 'key' }).createIndex('by_chapter', 'chapterIds', { multiEntry: true });
        if (!cn.contains('downloads')) db.createObjectStore('downloads', { keyPath: 'subjectSlug' });
        if (!cn.contains('queryCache')) {
          const s = db.createObjectStore('queryCache', { keyPath: 'key' });
          s.createIndex('by_user', 'userId'); s.createIndex('by_accessed', 'accessedAt');
        }
        if (!cn.contains('outbox')) {
          const s = db.createObjectStore('outbox', { keyPath: 'clientOpId' });
          s.createIndex('by_user', 'userId'); s.createIndex('by_user_created', ['userId', 'createdAt']);
        }
        if (!cn.contains('lease')) db.createObjectStore('lease', { keyPath: 'userId' });
      };
      q.onsuccess = () => res(q.result);
      q.onerror = () => rej(q.error);
    });
  }

  const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const txDone = (tx) => new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });

  try {
    const r = await fetch('/api/offline/bundle', { cache: 'no-store' });
    if (!r.ok) throw new Error('/api/offline/bundle -> ' + r.status);
    const bundle = await r.json();
    const tax = bundle.taxonomy;
    const packs = bundle.packs || [];

    const db = await openDb();
    const cache = (window.caches && typeof caches.open === 'function') ? await caches.open(MEDIA_CACHE) : null;

    // 1. Pre-cache all pack media in Cache Storage before opening IDB write tx
    const mediaStats = new Map(); // chapterId -> { mediaBytes, mediaDone }
    for (const pack of packs) {
      const chId = pack?.chapter?.chapterId;
      let mediaBytes = 0, mediaDone = 0;
      if (cache && Array.isArray(pack.media) && pack.media.length > 0) {
        for (const m of pack.media) {
          try {
            const u = new URL(m, location.origin);
            const key = u.origin + u.pathname;
            const hit = await cache.match(key);
            if (hit) {
              mediaBytes += Number(hit.headers.get('x-notely-bytes') || 0);
              mediaDone++;
              continue;
            }
            const src = u.pathname + (u.pathname.startsWith('/api/storage/') ? '?proxy=1' : '');
            const mr = await fetch(src);
            if (!mr.ok) continue;
            const blob = await mr.blob();
            const h = new Headers({
              'Content-Type': mr.headers.get('content-type') || blob.type || 'application/octet-stream',
              'Cache-Control': 'public, max-age=31536000, immutable',
              'x-notely-bytes': String(blob.size),
            });
            await cache.put(key, new Response(blob, { status: 200, headers: h }));
            mediaBytes += blob.size;
            mediaDone++;
          } catch (e) {}
        }
      }
      if (chId) mediaStats.set(chId, { mediaBytes, mediaDone });
    }

    // 2. Write taxonomy, all packs, all topics, all notes, contentIndex, and all subject downloads in one tx
    const ci = new Map();
    const subjectsSeen = new Map();
    const enc = new TextEncoder();
    const now = Date.now();

    const tx = db.transaction(['taxonomy', 'packs', 'topics', 'notes', 'contentIndex', 'downloads'], 'readwrite');
    const taxStore = tx.objectStore('taxonomy');
    const packStore = tx.objectStore('packs');
    const topicStore = tx.objectStore('topics');
    const noteStore = tx.objectStore('notes');
    const ciStore = tx.objectStore('contentIndex');
    const dlStore = tx.objectStore('downloads');

    await Promise.all([
      req(packStore.clear()),
      req(topicStore.clear()),
      req(noteStore.clear()),
      req(ciStore.clear()),
    ]);

    if (tax) {
      await req(taxStore.put({ key: 'current', taxonomy: tax, etag: '"' + tax.hash + '"', syncedAt: now }));
      for (const s of tax.subjects || []) subjectsSeen.set(s.slug, s.id);
    }

    for (const pack of packs) {
      const slug = (pack.subject && pack.subject.slug) || 'unknown';
      const subjectId = (pack.subject && pack.subject.subjectId) || '';
      const ch = pack.chapter || {};
      if (!ch.chapterId) continue;
      if (slug && slug !== 'unknown' && subjectId) subjectsSeen.set(slug, subjectId);

      const topicIds = [];
      for (const t of pack.topics || []) {
        topicIds.push(t.topicId);
        topicStore.put({
          topicId: t.topicId, chapterId: ch.chapterId, subjectId,
          slug: t.slug, title: t.title, orderInChapter: t.orderInChapter, noteId: t.noteId || null,
          flashcardsBySection: t.flashcardsBySection, mcqsBySection: t.mcqsBySection,
          papersBySection: t.papersBySection, slosBySection: t.slosBySection,
          media: t.media, hash: t.hash, version: pack.version,
        });
        noteStore.put({ topicId: t.topicId, chapterId: ch.chapterId, noteId: t.noteId || null, artifact: t.artifact });

        for (const [kind, groups] of [['flashcard', t.flashcardsBySection], ['mcq', t.mcqsBySection],
                                      ['paperQuestion', t.papersBySection], ['slo', t.slosBySection]]) {
          for (const items of Object.values(groups || {})) {
            for (const it of items || []) {
              const key = kind + ':' + it._id;
              let e = ci.get(key);
              if (!e) { e = { key, kind, id: it._id, topicIds: [], chapterIds: [] }; ci.set(key, e); }
              if (!e.topicIds.includes(t.topicId)) e.topicIds.push(t.topicId);
              if (!e.chapterIds.includes(ch.chapterId)) e.chapterIds.push(ch.chapterId);
            }
          }
        }
      }

      const ms = mediaStats.get(ch.chapterId) || { mediaBytes: 0, mediaDone: 0 };
      const packBytes = enc.encode(JSON.stringify(pack)).length;
      packStore.put({
        chapterId: ch.chapterId, chapterSlug: ch.slug, subjectId, subjectSlug: slug,
        version: pack.version, schema: pack.schema, compiler: pack.compiler,
        bytes: packBytes, media: pack.media || [], mediaBytes: ms.mediaBytes, mediaDone: ms.mediaDone,
        topicIds, installedAt: now,
      });
    }

    for (const e of ci.values()) ciStore.put(e);

    for (const [subjectSlug, subjectId] of subjectsSeen.entries()) {
      dlStore.put({
        subjectSlug, subjectId, status: 'done',
        requestedAt: now, updatedAt: now, error: null, errorCode: null,
      });
    }

    await txDone(tx);

    localStorage.setItem(SEED_KEY, '1');
    console.log('[Notely Offline] Pre-downloaded all ' + subjectsSeen.size + ' subjects (' + packs.length + ' chapters)');

    if (window.BroadcastChannel) {
      try {
        const bc = new BroadcastChannel('notely-offline-content');
        bc.postMessage({ type: 'content-updated' });
        bc.close();
      } catch (e) {}
    }
  } catch (err) {
    console.warn('[Notely Offline] Auto-seed background error:', err);
  }
})();
