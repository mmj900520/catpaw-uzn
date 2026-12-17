# Merged package (douer main + XPTV + catpaw-uzn/ONE)

One `index.js` containing three finished bundles, so the CatPaw client only
needs a single `index.js.md5` address. The douer package is the main one:
its site order and layout come first in `/config`, then the XPTV sites,
then demo/demo_web/ONE一个/Cookie管家 (62 + 21 + 4 = 87 video sites).

## Layout

- `vendor/douer-index.js.gz.b64`, `vendor/douer-config.js` — douer dist
  bundle (stored gzip+base64, 9 MB raw) and its config.
- `vendor/xptv-index.js`, `vendor/xptv-config.js` — fangkuia/XPTV dist.
- `vendor/catpaw-index.js`, `vendor/catpaw-config.js` — catpaw-uzn dist
  bundle (ONE + Cookie Butler spiders) and its config.
- `merged-entry.js` — runtime template: starts all three sub-bundles with
  a fake `catServerFactory` (captures each fastify handler, binds no port),
  learns which sub-bundle owns each `/spider/<seg>/` prefix from their
  `/config` site lists, then serves one real server dispatching `/config`
  (merged JSON, douer first), spider prefixes by owner, `/website` and
  `/website/*` to douer (exact `/website/` to XPTV config data, matching
  the URLs the two config spiders generate), `/web` and `/check` to
  catpaw, everything else to XPTV. Each sub-bundle gets its own NODE_PATH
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
