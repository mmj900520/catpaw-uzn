# Merged package (douer main + XPTV + catpaw-uzn/ONE)

One `index.js` containing three finished bundles, so the CatPaw client only
needs a single `index.js.md5` address. The douer package is the main one:
its site order and layout come first in `/config`, then the XPTV sites,
then ONE一个 (63 + 19 + 1 = 83 video sites; XPTV
配置页面/📺直播源 and catpaw 视频示例/Web视频示例/Cookie管家 are dropped
in mergeConfigJson because douer's 通用配置 already covers QR cookie login).

## Layout

- `vendor/douer-index.js.gz.b64`, `vendor/douer-config.js` — douer dist
  bundle (woleigedouer/CatPawOpen, stored gzip+base64) and its config.
- `vendor/douer-custom-spiders.json.gz.b64` — pre-install archive of
  douer's 60 source-repository sites (see below).
- `vendor/xptv-index.js`, `vendor/xptv-config.js` — fangkuia/XPTV dist.
- `vendor/catpaw-index.js`, `vendor/catpaw-config.js` — catpaw-uzn dist
  bundle (ONE + 「盘」免扫4K spiders; demo/demo_web/Cookie管家 sites dropped) and its config.
- `merged-entry.js` — runtime template: starts all three sub-bundles with
  a fake `catServerFactory` (captures each fastify handler, binds no port),
  learns which sub-bundle owns each `/spider/<seg>/` prefix from their
  `/config` site lists, then serves one real server dispatching `/config`
  (merged JSON, douer first), `/full-config` (merged unfiltered list for
  douer's 通用配置 站源管理 table, which reads it — routing it to XPTV hid
  douer's 62 sites from settings), spider prefixes by owner (unknown
  segments go to douer: sites added in 通用配置 after startup), `/website`
  and `/website/*` exclusively to douer, served untouched (the earlier
  swipe-delete/AI助手 injection rendered as raw JS text in the device
  webview and was removed; 通用配置 must stay byte-for-byte douer's), `/homepage`,
  `/homepage/*` (CatPawPlay 首页, incl. POST `/homepage/open`) and
  `/search-suggest` to douer (its `/config` homePageUrl /
  searchSuggestionUrl; neither XPTV nor catpaw registers them), `/web` and
  `/check` to catpaw, everything else to XPTV. Each sub-bundle gets its own NODE_PATH
  subdirectory (`douer/`, `xptv/`, `catpaw/`) so db files do not clash.
  Note douer also opens a danmu port (9321) in-process, as standalone.
- `build.cjs` — embeds the vendor bundles into the template, merges the
  configs (one object passed to all three; only `color` overlaps and
  douer wins), packs the result as a gzip+base64 loader `index.js`
  (decompressed with zlib at load), writes md5 files and a flat
  `dist.zip` to `merge/out/`.
- `out/` — build output.

## Rebuild

```bash
node merge/build.cjs            # -> merge/out/
node merge/build.cjs --install  # also copy to repo root dist/ and dist.zip
```

Refresh `vendor/` first when an upstream bundle changes (see header
comment in `build.cjs`). Root `dist/` and `*.zip` are gitignored; pushing
the built files requires adding them explicitly.

## Port-0 fix (通用配置 blank page)

The outer server now starts before the sub-bundles and `FakeServer.address()`
reports the outer server's real port. Previously it reported port 0, so
douer's baseset spider built the 通用配置 webview URL as
`http://127.0.0.1:0/website` and the page opened blank. The mock Host header
used for internal `/config` captures also carries the real port so
danmu/homepage/search-suggest URLs are correct.

## Merge-layer extras (/merged/*)

- Deleted sites: `/merged/delete-site`, `/merged/restore-sites`,
  `/merged/deleted-sites` maintain `deleted-sites.json`; `/config` and
  `/full-config` filter those keys out. (The swipe-left-to-delete UI
  injection and the 🧹 AI助手 title-cleaning site/interceptor were
  removed 2026-12-17 at the user's request: on device the 通用配置 page
  rendered as raw JS text. Spider responses are now passed through
  untouched, byte-for-byte.)
- Enable toggles saved by douer's settings (`/website/sites/list`) are
  honoured for all packages.
- douer subscription routes `/t4`, `/uz`, `/index.js.md5` dispatch to douer.
- Captured sub-bundle responses parse the raw header block (fastify's
  `writeHead` headers are invisible to `res.getHeaders()`; dropping
  content-type made the client reject category JSON and render /website
  as raw text). Chunked bodies are decoded and `accept-encoding` is not
  forwarded, so captured bodies are never corrupted.

## Douer new version (source-repository model)

Upstream douer now ships only the 配置 site by default; its ~60 sites are
opt-in installs from the source repository (local JS files under
`<data>/douer/custom-spiders/`, loaded at startup), and the Apple Music
webpage / default Alist library defaults were dropped. The merge layer
pre-installs everything once on first start (seed archive fetched from
this repo's vendor copy and extracted before the douer sub-bundle starts; Apple Music + Alist defaults filled via
douer's own settings APIs only when empty), guarded by the marker file
`<data>/douer/.merged-douer-seeded-v1` so later user uninstalls/deletions
in 通用配置 are respected. Site names/order are restored to the old
layout (「荐/设/盘/直/推」prefixes; 「采」电影天堂 removed upstream,
蒙太奇/粉猪 dropped at the user's request 2026-12-18 — removed from the
seed archive and filtered via DROP_SITE_KEYS so already-seeded devices
lose them too; 81 sites total) in `layoutDouerSites`. XPTV + ONE appear
in the same 通用配置 站源管理 toggle list as douer sites via
`/full-config`. `/website` baseline is now the new douer page
(450,658 bytes locally), still served untouched.
