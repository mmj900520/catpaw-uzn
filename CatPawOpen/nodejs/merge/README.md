# Merged package (XPTV + catpaw-uzn/ONE)

One `index.js` containing both finished bundles, so the CatPaw client only
needs a single `index.js.md5` address and sees XPTV sites plus ONE一个
(and the demo/demo_web examples) together.

## Layout

- `vendor/catpaw-index.js`, `vendor/catpaw-config.js` — copies of the
  catpaw-uzn dist bundle (with ONE spider) and its config.
- `vendor/xptv-index.js`, `vendor/xptv-config.js` — copies of the
  fangkuia/XPTV dist bundle and its config.
- `merged-entry.js` — runtime template: starts both sub-bundles with a
  fake `catServerFactory` (captures each fastify handler, binds no port),
  then serves one real server that dispatches `/config` (merged JSON),
  `/spider/one/*`, `/spider/demo/*`, `/spider/demo_web/*`,
  `/spider/cookiebutler/*`, `/web` to the
  catpaw bundle and everything else to the XPTV bundle. Each sub-bundle
  gets its own `NODE_PATH` subdirectory (`xptv/`, `catpaw/`) so their
  db files do not overwrite each other.
- `build.cjs` — embeds the vendor bundles into the template, merges the
  configs (XPTV keys win; `color` is identical in both), writes md5 files
  and a flat `dist.zip` to `merge/out/`.
- `out/` — build output.

## Rebuild

```bash
node merge/build.cjs            # -> merge/out/
node merge/build.cjs --install  # also copy to repo root dist/ and dist.zip
```

Refresh `vendor/` first when either upstream bundle changes (see header
comment in `build.cjs`). Root `dist/` and `*.zip` are gitignored; pushing
the built files requires adding them explicitly.
