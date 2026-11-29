# Notely — fully offline (run `node`, no wifi)

A self-contained copy of the Notely web app plus its study content, served from your own
machine. No internet, no account, no Vercel, no Convex.

```
cd ~/notely-offline-web
node server.js
```

Then open **http://localhost:8080/seed**, click **Load content** (once per browser), and
browse. After that everything works with the network unplugged.

> Use `127.0.0.1:8080` instead of `localhost:8080` if your browser is fussy about localhost.

---

# Auth — everything, in one place

Everything below is **live session material for your own account**. Anyone holding it is
signed in as you. Keep this file off GitHub, out of chats and out of screenshots. Signing out
on notely.pk invalidates the refresh token; deleting this file alone does not.

## 1. Who it authenticates

| | |
|---|---|
| Account | Hussain hussain |
| Email | `hussainnaveed1230@gmail.com` |
| Plan | Free · Class 11, FBISE · member since June 2026 |
| Convex user id (`sub`) | `n579n5xxcm8r3asrzef7hq44vn88zv0s` |
| Auth provider | Convex Auth, deployment `perceptive-anteater-640` |
| Issuer (`iss`) | `https://perceptive-anteater-640.convex.site` |
| API host | `https://perceptive-anteater-640.convex.cloud` |

## 2. The cookies the site uses

| cookie | what it is | flags |
|---|---|---|
| `__Host-__convexAuthJWT` | RS256 JWT, ~1 h lifetime — this is what `/api/*` checks | `Secure; HttpOnly; Path=/`, host-only |
| `__Host-__convexAuthRefreshToken` | `<token>\|<userId>`, longer lived; exchanged for a new JWT | `Secure; HttpOnly; Path=/`, host-only |
| `notely-sidebar-mode` | UI state (`learn`) | not auth |
| `notely-sidebar-collapsed` | UI state (`0`) | not auth |
| `ph_phc_aI53…_posthog` | PostHog analytics identity: device `019edf51-92ee-77cb-91c5-34c953be5f3c`, distinct_id `n579n5xxcm8r3asrzef7hq44vn88zv0s` | not auth |

## 3. The token values (captured 2026-11-29 13:21 PKT)

JWT (`__Host-__convexAuthJWT`):

```
eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJuNTc5bjV4eGNtOHIzYXNyemVmN2hxNDR2bjg4enYwc3xwNTc1eDhwcTJyMTR3a2M3Z2RoajVkYW1wZDhrNG52ZyIsImlhdCI6MTc5NTk0MDUwNiwiaXNzIjoiaHR0cHM6Ly9wZXJjZXB0aXZlLWFudGVhdGVyLTY0MC5jb252ZXguc2l0ZSIsImF1ZCI6ImNvbnZleCIsImV4cCI6MTc5NTk0NDEwNn0.A6SQZcebI6N79LPCHKGBJTFZNxMnsRLAD6W4w3y8zUFo-_iBkE6RJiXgqqaaNZpAQYgEoDfweU7aKBHE4absn9Ql2RuWnbXM5Yw6U2o0ZIQrXCX6QoUY7mkROULJ2aaTDRMZEullUyGV3rwokjq6Okjo5LgoXA49BBid2JgJjGU6PDQAY0M5Icevl4wig3mxEZ8fzE0dEl7PR8asQiC147zTnC1Ous7ztMcGjW1JIkTHzUdEKIRhnnfMPG72R2hwM3v0DYxcebCnU0FFBSC8ARz3ERrSs7ty19pBMc4dcuQymb3QVnD1q7Y8dgQtxn5akIyqnBt2dsOY-lHYJtxVeQ
```

Decoded claims:

```json
{
  "sub": "n579n5xxcm8r3asrzef7hq44vn88zv0s|p575x8pq2r14wkc7gdhj5dampd8k4nvg",
  "iat": 1795940506,
  "iss": "https://perceptive-anteater-640.convex.site",
  "aud": "convex",
  "exp": 1795944106
}
```

`iat` = 2026-11-29 13:21:46 PKT · `exp` = 2026-11-29 14:21:46 PKT — **expired**; kept as a
record, not as a working credential.

Refresh token (`__Host-__convexAuthRefreshToken`, exactly as sent in the Cookie header):

```
p17dp92ydk3p8gmwzegeas37458k5fr7%7Cp575x8pq2r14wkc7gdhj5dampd8k4nvg
```

(`%7C` is the pipe between the token and the user id.)

Refresh attempt on 2026-11-29 ~15:55 PKT, both encodings, with the payload the site itself
sends:

```bash
curl -s -X POST 'https://www.notely.pk/api/auth' \
  -H 'content-type: text/plain;charset=UTF-8' -H 'origin: https://www.notely.pk' \
  --data-raw '{"action":"auth:signIn","args":{"refreshToken":"p17dp92ydk3p8gmwzegeas37458k5fr7%7Cp575x8pq2r14wkc7gdhj5dampd8k4nvg"}}'
# -> {"tokens":null}      (rejected — the refresh window had lapsed too)
```

The whole pair is spent. A fresh one has to come from the browser — next section.

## 4. How to get a fresh cookie (30 seconds)

1. Sign in at https://www.notely.pk and open `/me`.
2. F12 → **Application** → *Storage* → **Cookies** → `https://www.notely.pk`.
3. Copy `__Host-__convexAuthJWT` **and** `__Host-__convexAuthRefreshToken`.

or without DevTools panels: F12 → **Network** → click any `api` request → *Headers* →
**Request Headers** → copy the whole `cookie:` line.

Paste it into `cookie.txt` in this folder — one line, nothing else, no quotes:

```
notely-sidebar-mode=learn; notely-sidebar-collapsed=0; __Host-__convexAuthJWT=eyJ…; __Host-__convexAuthRefreshToken=p17…%7Cp575…
```

`cookie.txt` is only read by `fetch-content.mjs`; it is never published or bundled.

## 5. Which endpoints need it

| endpoint | auth | without it |
|---|---|---|
| `GET /api/offline/taxonomy` | no | 200 (public index) |
| `GET /api/offline/manifest?subject=<slug>` | **yes** | `401 {"error":"Unauthorized"}` |
| `GET /api/offline/pack/<chapterId>/<version>` | **yes** | 401 |
| `GET /api/storage/<id>?proxy=1` | **yes** | 401 |
| `GET /api/sidebar/data` | yes (empty body otherwise) | 200 with no subjects |
| `GET /api/version` | no | 200 `{"version":"e78e46d4…"}` |
| `POST /api/auth` | this *is* auth | `{"tokens":null}` for a bad payload |

Verified 2026-11-29 while the JWT was valid: **115/115** download requests returned 200
(5 manifests, 68 packs, 42 media) — `../notely-offline-diag/evidence/replicate_report.json`.

## 6. Working curl recipes

```bash
# public index of everything
curl -s 'https://www.notely.pk/api/offline/taxonomy' | head -c 300

# chapter list for one subject
curl -s -H "Cookie: $(cat cookie.txt)" \
  'https://www.notely.pk/api/offline/manifest?subject=biology-11'

# one chapter pack
curl -s -H "Cookie: $(cat cookie.txt)" \
  'https://www.notely.pk/api/offline/pack/<chapterId>/<version>' -o pack.json

# one image, through the proxy the app uses
curl -s -H "Cookie: $(cat cookie.txt)" \
  'https://www.notely.pk/api/storage/<storageId>?proxy=1' -o image.webp
```

`POST /api/auth` takes a JSON body but a `text/plain` content type (that is what the site
sends): `{"action":"auth:signIn","args":{"refreshToken":"<token>|<userId>"}}` →
`{"tokens":{"token":"…","refreshToken":"…"}}` on success.

## 7. Auth state the app keeps on the device

| where | key / store | what |
|---|---|---|
| Cookie | `__Host-__convexAuthJWT`, `__Host-__convexAuthRefreshToken` | the session itself |
| localStorage | `notely-offline-auth-cache` | `{user, actionCount, cachedAt}` — signed-in shell replayed offline |
| IndexedDB `notely-offline` | store `downloads` | per-subject job state (`status`, `error`, `errorCode`) |
| IndexedDB `notely-offline` | store `outbox`, `lease` | practice answers made offline, replayed later |

Offline the app cannot validate a session at all — which is why this mirror disables the
`isAuthenticated` gate for practice instead of faking a login. See *Patches* below.

---

## What works offline (verified with every internet host blocked)

| | |
|---|---|
| Reading notes | full content: headings, paragraphs, tables, formulas (KaTeX), Arabic text, images |
| Flashcards | card flips, "Again / Knew it" ratings |
| MCQs | answer, instant correct/incorrect, explanation ("Why?"), Redo, Next, score |
| Past-paper questions | model answers, key points, per-section |
| Navigation | subjects → chapters → topics, contents sidebar, next/previous topic, focus mode |
| Progress | kept locally in IndexedDB (outbox), nothing to sync to when offline |

Not available offline (the app says so itself): discussion threads ("Discussion needs
internet."), sign-in/account, rewards, search over the whole library, notifications.

## Layout

```
server.js            zero-dependency HTTP server (node only, nothing to install)
seed.html            /seed — copies the content into this browser's storage
fetch-content.mjs    pulls manifests + packs + images from notely.pk (needs cookie.txt)
patch-app.mjs        re-applies the local-only practice unlock
cookie.txt           your session cookie for fetch-content.mjs (sensitive — see Auth above)
web/                 the app: 300 files, every one the service worker installs
data/
  taxonomy.json      subjects/chapters/topics index
  manifest_<subject>.json
  packs/*.json       chapter payloads (notes, flashcards, MCQs, paper questions, SLOs)
  media/             images referenced by the packs
  sidebar.json       subject list shown in the app
backup/              pristine copies of any patched bundle file
```

## How it works

The app was built to run offline behind its own service worker, so all the pieces were
already there — this just replaces the network with the filesystem:

* `web/` is served as-is (the app is a client-side bundle).
* `/api/offline/taxonomy`, `/api/offline/manifest`, `/api/offline/pack/...`,
  `/api/storage/...` are answered from `data/` instead of the real backend.
* `/api/version` is deliberately **dropped at the socket level**: the app only believes it
  is offline on a network-level failure, and that is what switches it into its own offline
  mode (local notes, local practice, cached auth).
* `/seed` writes the packs/images into IndexedDB `notely-offline` and Cache Storage
  `notely-offline-media-v1` using exactly the record shapes the app's own "Download for
  offline study" writes.

### The one patch (`patch-app.mjs`)

The topic page chooses between the real practice UI and a "Create a free account" preview
with `if (!1 === isAuthenticated)`. Offline there is no Convex session, so that is always
true. `patch-app.mjs` flips that single branch in
`web/_next/static/chunks/2220-*.js` so the real deck/quiz renders against the local data.
Originals are kept in `backup/`. Run it again after re-downloading the app files.

## Adding more content

```
# 1. put a fresh cookie in cookie.txt (see Auth), then:
node fetch-content.mjs              # every subject already listed in data/manifest_*.json
node fetch-content.mjs biology-11   # or just these
# 2. restart the server, reload /seed, click "Load content"
```

Or drop files in by hand and restart:

* `data/manifest_<subjectSlug>.json` — the chapter list for a subject
* `data/packs/<anything>.json` — one file per chapter pack (indexed by `version`)
* `data/media/<file>` — every image named in those packs (name = last path segment)

`server.js` indexes `data/` on startup and logs what it found:
`indexed: N packs, M manifests, K media files`. Missing packs are simply skipped by
`/seed`, so a partial download still works.

## Current content

| | |
|---|---|
| subjects with manifests | 6 — Biology 9, Biology 11, Chemistry 11, Computer 11, Maths 11, Physics 11 |
| chapters described | 68 |
| chapters actually downloaded | **1** (Biology 9, ch 1) |
| images downloaded | 42 |

Run `fetch-content.mjs` with a fresh cookie to fill in the other 67 chapters (~50 MB of pack
JSON + ~350 images).