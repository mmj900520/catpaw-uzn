# Merged package (XPTV + catpaw-uzn/ONE + lmentor)

One `index.js` containing three finished bundles, so the CatPaw client only
needs a single `index.js.md5` address and sees XPTV sites, ONE一个 /
Cookie管家 (and the demo/demo_web examples), and the lmentor sites
(Darklessing/catvod) together.

## Layout

- `vendor/catpaw-index.js`, `vendor/catpaw-config.js` — copies of the
  catpaw-uzn dist bundle (with ONE spider) and its config.
- `vendor/xptv-index.js`, `vendor/xptv-config.js` — copies of the
  fangkuia/XPTV dist bundle and its config.
- `vendor/lmentor-index.js`, `vendor/lmentor-config.js` — copies of the
  Darklessing/catvod `lmentor` dist bundle and its config.
- `merged-entry.js` — runtime template: starts all three sub-bundles with a
  fake `catServerFactory` (captures each fastify handler, binds no port),
  then serves one real server that dispatches `/config` (merged JSON),
  `/spider/<seg>/*` to the owner recorded from each sub-bundle's own
  `/config` at start (handles lmentor's dynamic emby/alist/webdav segment
  names), `/web` and `/check` to catpaw, `/website` and `/website/*` to
  lmentor (its config page), `/website/` to XPTV (its config data), and
  everything else to XPTV. Each sub-bundle gets its own `NODE_PATH`
  subdirectory (`xptv/`, `catpaw/`, `lmentor/`) so their db files do not
  overwrite each other, and is started with its own embedded vendor config
  (the three configs share keys such as `sites`/`pans`/`danmu`/`alist`
  with different values).
- `build.cjs` — embeds the vendor bundles and configs into the template,
  writes the key-union config (XPTV wins, then lmentor, then catpaw) as
  `index.config.js`, plus md5 files and a flat `dist.zip` in `merge/out/`.
- `out/` — build output.

## Rebuild

```bash
node merge/build.cjs            # -> merge/out/
node merge/build.cjs --install  # also copy to repo root dist/ and dist.zip
```

Refresh `vendor/` first when any upstream bundle changes (see header
comment in `build.cjs`). Root `dist/` and `*.zip` are gitignored; pushing
the built files requires adding them explicitly.

Note: lmentor also starts its danmu_api (port 9321) and a proxy (port
5321) in-process on real ports, same as standalone; the merged entry only
captures its main fastify handler.

## Title cleaning

`category`/`search`/`detail` responses from every spider are intercepted
in the merge layer and title fields (`vod_name`, `vod_remarks`, episode
names inside `vod_play_url` — URLs and `$`/`#` structure untouched) are
cleaned with local rules: ad phrases, URLs/bare domains, promo brackets,
quality/version tags, extra whitespace. A `🧹 标题清洗` site in `/config`
opens a settings page (`/titleclean`) with the on/off switch and optional
AI enhancement fields (OpenAI-compatible base URL, model, API key;
defaults `https://open.bigmodel.cn/api/paas/v4` + `glm-4-flash`). No key
is built in; without a key only local rules run. AI calls are batched per
response, cached in memory, time out at 2.5s, and any failure falls back
to the local result. Settings persist as `titleclean.json` in the base
`NODE_PATH` directory.

The emitted `index.js` is a small loader around the gzip+base64 merged
bundle (zlib-decompressed at start) because the raw 13.7MB bundle exceeds
the GitHub connector's push size limit; `vendor/lmentor-index.js` is
stored in the repo as `lmentor-index.js.gz.b64` for the same reason and
decoded by `build.cjs` when the raw file is absent.
