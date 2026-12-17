# Merged package (douer main + XPTV + catpaw-uzn/ONE)

One `index.js` containing three finished bundles, so the CatPaw client only
needs a single `index.js.md5` address. The douer package is the main one:
its site order and layout come first in `/config`, then the XPTV sites,
then ONE一个 and 🧹 AI助手 (62 + 19 + 1 + 1 = 83 video sites; XPTV
配置页面/📺直播源 and catpaw 视频示例/Web视频示例/Cookie管家 are dropped
in mergeConfigJson because douer's 通用配置 already covers QR cookie login).

## Layout

- `vendor/douer-index.js.gz.b64`, `vendor/douer-config.js` — douer dist
  bundle (stored gzip+base64, 9 MB raw) and its config.
- `vendor/xptv-index.js`, `vendor/xptv-config.js` — fangkuia/XPTV dist.
- `vendor/catpaw-index.js`, `vendor/catpaw-config.js` — catpaw-uzn dist
  bundle (ONE spider; demo/demo_web/Cookie管家 sites dropped) and its config.
- `merged-entry.js` — runtime template: starts all three sub-bundles with
  a fake `catServerFactory` (captures each fastify handler, binds no port),
  learns which sub-bundle owns each `/spider/<seg>/` prefix from their
  `/config` site lists, then serves one real server dispatching `/config`
  (merged JSON, douer first), `/full-config` (merged unfiltered list for
  douer's 通用配置 站源管理 table, which reads it — routing it to XPTV hid
  douer's 62 sites from settings), spider prefixes by owner (unknown
  segments go to douer: sites added in 通用配置 after startup), `/website`
  (douer's 通用配置 page with injected swipe-left-to-delete on 站源管理 rows
  plus 🧹 AI助手 / 恢复已删站源 floating buttons) and `/website/*`
  exclusively to douer, `/homepage`,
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

## Merge-layer extras (/merged/*, 🧹 AI助手)

- Title cleaning: category/search/detail spider responses are proxied and
  `vod_name`/`vod_remarks`/episode names cleaned. Local rules on by
  default (ad phrases, URLs, promo brackets, quality/version tags); AI
  cleaning optional with the user's own OpenAI-compatible endpoint/model/Key
  (default Zhipu `glm-4-flash`, no Key built in), batched + cached + 2.5 s
  timeout, any failure falls back to local rules. Settings at
  `/merged/ai-settings`, also via the 🧹 AI助手 site (last in the list) or
  the floating button on 通用配置. Settings persist in `titleclean.json`
  under the host data dir; the Key is never echoed back.
- Swipe-delete: deleting a site in 通用配置 站源管理 stores its key in
  `deleted-sites.json`; `/config` and `/full-config` filter it out.
  恢复已删站源 floating button restores all. Enable toggles saved by
  douer's settings (`/website/sites/list`) are honoured for all packages.
- douer subscription routes `/t4`, `/uz`, `/index.js.md5` dispatch to douer.
- Captured sub-bundle responses parse the raw header block (fastify's
  `writeHead` headers are invisible to `res.getHeaders()`; dropping
  content-type made the client reject category JSON and render /website
  as raw text). Chunked bodies are decoded, `accept-encoding` is not
  forwarded, and title-cleaning/website injection only rewrite strict
  JSON-object / text-html payloads — everything else passes through
  byte-for-byte with its original content-type.
