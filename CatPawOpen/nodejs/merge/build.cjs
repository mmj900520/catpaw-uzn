'use strict';
/*
 * Build the merged CatPaw package (XPTV + catpaw-uzn/ONE + lmentor) into merge/out/.
 *
 *   node merge/build.cjs            -> merge/out/{index.js,index.config.js,*.md5,dist.zip}
 *   node merge/build.cjs --install  -> also copy to repo root dist/ and dist.zip
 *
 * Inputs are the vendor copies in merge/vendor/ so rebuilding never embeds
 * an already-merged bundle into itself. Refresh vendor/ manually when the
 * upstream XPTV dist or the catpaw dist changes:
 *   cp <repo>/dist/index.js        merge/vendor/catpaw-index.js
 *   cp <repo>/dist/index.config.js merge/vendor/catpaw-config.js
 *   cp <XPTV>/dist/index.js        merge/vendor/xptv-index.js
 *   cp <XPTV>/dist/index.config.js merge/vendor/xptv-config.js
 *   cp <lmentor>/dist/index.js        merge/vendor/lmentor-index.js
 *   cp <lmentor>/dist/index.config.js merge/vendor/lmentor-config.js
 *
 * The emitted index.js is a small loader around the gzip+base64 merged
 * bundle (decompressed with zlib at start): the raw bundle exceeds the
 * GitHub connector's push size limit. vendor/lmentor-index.js is likewise
 * stored in the repo as lmentor-index.js.gz.b64 and decoded here when the
 * raw file is absent.
 *
 * Each vendor config is also embedded into index.js: sub-bundles are
 * started with their own config because their keys overlap with different
 * values. The emitted index.config.js is the key union (XPTV wins, then
 * lmentor, then catpaw) and only serves as host-side fallback.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const zlib = require('zlib');

const mergeDir = __dirname;
const repoRoot = path.resolve(mergeDir, '..', '..', '..');
const vendorDir = path.join(mergeDir, 'vendor');
const outDir = path.join(mergeDir, 'out');

function md5(buf) {
    return crypto.createHash('md5').update(buf).digest('hex');
}

function loadConfig(file) {
    const code = fs.readFileSync(file, 'utf8');
    const m = { exports: {} };
    vm.runInNewContext(code, { module: m, exports: m.exports, console }, { filename: file });
    return m.exports.default || m.exports;
}

// --- minimal store-only zip writer (flat files) ---
const crcTable = (() => {
    const table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c;
    }
    return table;
})();
function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}
function zipStore(files) {
    // files: [{name, data:Buffer}]
    const chunks = [];
    const central = [];
    let offset = 0;
    for (const f of files) {
        const nameBuf = Buffer.from(f.name, 'utf8');
        const crc = crc32(f.data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x0800, 6); // UTF-8 names
        local.writeUInt16LE(0, 8); // store
        local.writeUInt16LE(0, 10);
        local.writeUInt16LE(0x21, 12); // 1980-01-01
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(f.data.length, 18);
        local.writeUInt32LE(f.data.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        chunks.push(local, nameBuf, f.data);

        const cen = Buffer.alloc(46);
        cen.writeUInt32LE(0x02014b50, 0);
        cen.writeUInt16LE(20, 4);
        cen.writeUInt16LE(20, 6);
        cen.writeUInt16LE(0x0800, 8);
        cen.writeUInt16LE(0, 10);
        cen.writeUInt16LE(0, 12);
        cen.writeUInt16LE(0x21, 14);
        cen.writeUInt32LE(crc, 16);
        cen.writeUInt32LE(f.data.length, 20);
        cen.writeUInt32LE(f.data.length, 24);
        cen.writeUInt16LE(nameBuf.length, 28);
        cen.writeUInt32LE(offset, 42);
        central.push(cen, nameBuf);
        offset += local.length + nameBuf.length + f.data.length;
    }
    const centralBuf = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(centralBuf.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...chunks, centralBuf, end]);
}

function main() {
    const template = fs.readFileSync(path.join(mergeDir, 'merged-entry.js'), 'utf8');
    const catpawCode = fs.readFileSync(path.join(vendorDir, 'catpaw-index.js'), 'utf8');
    const xptvCode = fs.readFileSync(path.join(vendorDir, 'xptv-index.js'), 'utf8');
    const lmentorRawPath = path.join(vendorDir, 'lmentor-index.js');
    const lmentorCode = fs.existsSync(lmentorRawPath)
        ? fs.readFileSync(lmentorRawPath, 'utf8')
        : zlib.gunzipSync(Buffer.from(
              fs.readFileSync(path.join(vendorDir, 'lmentor-index.js.gz.b64'), 'utf8'), 'base64'
          )).toString('utf8');
    for (const ph of ['/*__CATPAW_BUNDLE__*/', '/*__XPTV_BUNDLE__*/', '/*__LMENTOR_BUNDLE__*/',
                      '/*__CATPAW_CONFIG__*/', '/*__XPTV_CONFIG__*/', '/*__LMENTOR_CONFIG__*/']) {
        if (!template.includes(ph)) throw new Error('merged-entry.js placeholder missing: ' + ph);
    }
    const catpawCfg = loadConfig(path.join(vendorDir, 'catpaw-config.js'));
    const xptvCfg = loadConfig(path.join(vendorDir, 'xptv-config.js'));
    const lmentorCfg = loadConfig(path.join(vendorDir, 'lmentor-config.js'));
    const indexJs = template
        .replace('/*__CATPAW_BUNDLE__*/', () => catpawCode)
        .replace('/*__XPTV_BUNDLE__*/', () => xptvCode)
        .replace('/*__LMENTOR_BUNDLE__*/', () => lmentorCode)
        .replace('/*__CATPAW_CONFIG__*/ null', () => JSON.stringify(catpawCfg))
        .replace('/*__XPTV_CONFIG__*/ null', () => JSON.stringify(xptvCfg))
        .replace('/*__LMENTOR_CONFIG__*/ null', () => JSON.stringify(lmentorCfg));

    // key union for the emitted index.config.js; XPTV wins, then lmentor
    const mergedCfg = Object.assign({}, catpawCfg, lmentorCfg, xptvCfg);
    const configJs =
        "'use strict';\n" +
        'Object.defineProperty(exports, "__esModule", { value: true });\n' +
        'exports.default = ' + JSON.stringify(mergedCfg, null, 2) + ';\n';

    fs.mkdirSync(outDir, { recursive: true });
    const packed = zlib.gzipSync(Buffer.from(indexJs, 'utf8'), { level: 9 }).toString('base64');
    const loader =
        "'use strict';\n" +
        '/* Merged CatPaw package (XPTV + catpaw-uzn/ONE + lmentor + title cleaning).\n' +
        '   Bundle is gzip+base64 packed to stay under push size limits;\n' +
        '   see CatPawOpen/nodejs/merge/ in the repository for sources. */\n' +
        "const zlib = require('zlib');\n" +
        "const code = zlib.gunzipSync(Buffer.from(PACKED, 'base64')).toString('utf8');\n" +
        "new Function('module', 'exports', 'require', '__filename', '__dirname', code)" +
        '(module, exports, require, __filename, __dirname);\n';
    const loaderJs = loader.replace('PACKED', () => JSON.stringify(packed));
    const files = [
        { name: 'index.js', data: Buffer.from(loaderJs, 'utf8') },
        { name: 'index.config.js', data: Buffer.from(configJs, 'utf8') },
    ];
    files.push({ name: 'index.js.md5', data: Buffer.from(md5(files[0].data), 'utf8') });
    files.push({ name: 'index.config.js.md5', data: Buffer.from(md5(files[1].data), 'utf8') });
    const zip = zipStore(files);

    for (const f of files) fs.writeFileSync(path.join(outDir, f.name), f.data);
    fs.writeFileSync(path.join(outDir, 'dist.zip'), zip);

    console.log('index.js', files[0].data.length, 'md5', files[2].data.toString());
    console.log('index.config.js', files[1].data.length, 'md5', files[3].data.toString());
    console.log('dist.zip', zip.length, 'md5', md5(zip));
    console.log('config keys', Object.keys(mergedCfg).join(','));

    if (process.argv.includes('--install')) {
        const distDir = path.join(repoRoot, 'dist');
        fs.mkdirSync(distDir, { recursive: true });
        for (const f of files) fs.writeFileSync(path.join(distDir, f.name), f.data);
        fs.writeFileSync(path.join(repoRoot, 'dist.zip'), zip);
        console.log('installed to', distDir, 'and', path.join(repoRoot, 'dist.zip'));
    }
}

main();
