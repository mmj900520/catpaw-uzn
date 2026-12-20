'use strict';
/*
 * Merged CatPaw package: douer bundle (main, its site order/layout first)
 * + XPTV bundle + catpaw-uzn bundle (ONE / Cookie Butler) in a single
 * index.js, so the client only needs one index.js.md5 address.
 *
 * How it works:
 * - Each sub-bundle is embedded in its own module scope below.
 * - During sub-bundle start, globalThis.catServerFactory is replaced with a
 *   fake factory that captures the fastify request handler and returns a
 *   fake http.Server (no real port is bound).
 * - The merged package then creates ONE real server through the host's
 *   original catServerFactory and dispatches:
 *     /config                 -> merged JSON (douer sites first, then
 *                                XPTV, then ONE)
 *     /full-config            -> merged unfiltered site list for douer's
 *                                通用配置 站源管理 table (it reads this;
 *                                routing it to XPTV hid douer's 62 sites)
 *     /merged/*               -> merge-layer endpoints: deleted-site list
 *     /spider/<seg>/*         -> sub-bundle owning <seg> in its /config
 *     /website, /website/*    -> douer 通用配置 page (exclusive; the
 *                                XPTV 配置页面 site was removed)
 *     /homepage, /homepage/*  -> douer CatPawPlay 首页 (homePageUrl in
 *                                /config; POST /homepage/open from its JS)
 *     /search-suggest         -> douer (searchSuggestionUrl in /config)
 *     /web, /check            -> catpaw
 *     everything else         -> XPTV
 * - Each sub-bundle gets its own NODE_PATH subdirectory so their db.json
 *   files do not overwrite each other.
 *
 * This file is a template: build.cjs replaces the three bundle placeholders.
 */
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { EventEmitter } = require('events');
const { Writable } = require('stream');

function loadBundle(factory) {
    const m = { exports: {} };
    factory(m, m.exports, require, __filename, __dirname);
    return m.exports;
}

const douerBundle = loadBundle(function (module, exports, require, __filename, __dirname) {
/*__DOUER_BUNDLE__*/
});

const catpawBundle = loadBundle(function (module, exports, require, __filename, __dirname) {
/*__CATPAW_BUNDLE__*/
});

const xptvBundle = loadBundle(function (module, exports, require, __filename, __dirname) {
/*__XPTV_BUNDLE__*/
});

// The outer (real) server is started before the sub-bundles so its port
// is known when they ask for their own address. Sub-bundles build
// absolute URLs from server.address() (e.g. douer's baseset spider opens
// the 通用配置 page at `${address().url}/website`); reporting port 0 here
// made those pages open http://127.0.0.1:0/website and show blank.
let outerServer = null;
let subsReady = false;
let readyPromise = null;
let resolveReady = null;
let baseNodePathGlobal = '.';

function armReady() {
    subsReady = false;
    readyPromise = new Promise((resolve) => { resolveReady = resolve; });
}
function markReady() {
    subsReady = true;
    if (resolveReady) { const r = resolveReady; resolveReady = null; r(true); }
}
// Wait for sub-bundles instead of answering 503: the client treats a
// 503 /config during the startup window as an empty source and shows
// no sites at all (observed on device, first start after seeding).
function waitReady(timeoutMs) {
    if (subsReady) return Promise.resolve(true);
    if (!readyPromise) return Promise.resolve(false);
    return Promise.race([
        readyPromise,
        new Promise((resolve) => setTimeout(() => resolve(subsReady), timeoutMs)),
    ]);
}

function outerAddress() {
    try {
        const addr = outerServer && typeof outerServer.address === 'function'
            ? outerServer.address() : null;
        if (addr && typeof addr === 'object' && addr.port > 0) return addr;
    } catch (e) { /* fall through */ }
    return { address: '127.0.0.1', family: 'IPv4', port: 0 };
}

class FakeServer extends EventEmitter {
    constructor(handle) {
        super();
        this.handle = handle;
        this.listening = false;
        this.keepAliveTimeout = 5000;
        this.headersTimeout = 60000;
        this.requestTimeout = 0;
        this.timeout = 0;
        this.maxRequestsPerSocket = 0;
    }
    listen(...args) {
        const cb = args.find((a) => typeof a === 'function');
        this.listening = true;
        process.nextTick(() => {
            this.emit('listening');
            if (cb) cb(null, 'http://127.0.0.1:' + outerAddress().port);
        });
        return this;
    }
    address() {
        const addr = outerAddress();
        return { address: addr.address || '127.0.0.1', family: addr.family || 'IPv4', port: addr.port };
    }
    close(cb) {
        this.listening = false;
        process.nextTick(() => {
            this.emit('close');
            if (cb) cb();
        });
        return this;
    }
    setTimeout() { return this; }
    closeAllConnections() {}
    closeIdleConnections() {}
    ref() { return this; }
    unref() { return this; }
}

const subs = {
    douer: { bundle: douerBundle, handle: null, server: null },
    catpaw: { bundle: catpawBundle, handle: null, server: null },
    xptv: { bundle: xptvBundle, handle: null, server: null },
};
// spider path segment -> owning sub-bundle, learned from each /config
const segmentOwner = {};
let started = false;

function deepClone(obj) {
    try { return JSON.parse(JSON.stringify(obj || {})); } catch (e) { return obj || {}; }
}

async function startSub(name, config, baseNodePath) {
    const sub = subs[name];
    sub.handle = null;
    sub.server = null;
    const subDir = path.join(baseNodePath, name);
    try { fs.mkdirSync(subDir, { recursive: true }); } catch (e) { /* host may restrict fs; JsonDB will surface errors */ }
    process.env.NODE_PATH = subDir;
    globalThis.catServerFactory = (handle) => {
        sub.handle = handle;
        sub.server = new FakeServer(handle);
        return sub.server;
    };
    const result = sub.bundle.start(deepClone(config));
    if (result && typeof result.then === 'function') {
        // Do not block startup on the bundle's start() promise: douer
        // does network work inside it that can take minutes on a bad
        // network, while its HTTP handler is ready almost immediately.
        // Readiness is judged by the factory call + /check below.
        result.catch((e) => console.error(
            '[merged] sub-bundle', name, 'start() rejected:', e && e.message));
    }
    // fastify instance creation may happen after an await inside start();
    // wait until the factory was actually called.
    const deadline = Date.now() + 15000;
    while (!sub.handle && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
    }
    if (!sub.handle) throw new Error('merged: sub-bundle ' + name + ' did not create a server');
    // Wait until fastify is ready to answer /check (routes registered).
    const readyDeadline = Date.now() + 15000;
    let lastErr = null;
    while (Date.now() < readyDeadline) {
        try {
            const r = await capture(sub.handle, '/check', 3000);
            if (r.statusCode >= 200 && r.statusCode < 300) return;
            lastErr = new Error('check status ' + r.statusCode);
        } catch (e) { lastErr = e; }
        await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('merged: sub-bundle ' + name + ' not ready: ' + (lastErr && lastErr.message));
}

function capture(handle, urlPath, timeoutMs) {
    return captureReq(handle, 'GET', urlPath, {}, null, timeoutMs);
}

// Invoke a fastify handler with a mock request and capture the response.
function captureReq(handle, method, urlPath, headers, bodyBuf, timeoutMs) {
    return new Promise((resolve, reject) => {
        const socket = new net.Socket();
        Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' });
        Object.defineProperty(socket, 'remotePort', { value: 0 });
        const req = new http.IncomingMessage(socket);
        req.method = method || 'GET';
        req.url = urlPath;
        // Include the real outer port: sub-bundle /config handlers build
        // absolute URLs (danmu/homepage/search-suggest) from the Host
        // header and server.address(), both must carry the real port.
        req.headers = Object.assign({}, headers || {}, { host: '127.0.0.1:' + outerAddress().port });
        // Never let a sub-bundle compress its response: the capture below
        // decodes the body as text, which would corrupt gzip/br bytes.
        delete req.headers['accept-encoding'];
        delete req.headers['Accept-Encoding'];
        if (bodyBuf && bodyBuf.length) req.headers['content-length'] = String(bodyBuf.length);
        req.httpVersion = '1.1';
        req.httpVersionMajor = 1;
        req.httpVersionMinor = 1;
        req.connection = socket;

        const chunks = [];
        const res = new http.ServerResponse(req);
        const fakeSocket = new Writable({
            write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); },
        });
        Object.defineProperty(fakeSocket, 'remoteAddress', { value: '127.0.0.1' });
        Object.defineProperty(fakeSocket, 'remotePort', { value: 0 });
        res.assignSocket(fakeSocket);

        const timer = setTimeout(() => reject(new Error('capture timeout: ' + urlPath)), timeoutMs || 20000);
        res.on('finish', () => {
            clearTimeout(timer);
            const raw = Buffer.concat(chunks);
            const sep = raw.indexOf('\r\n\r\n');
            let bodyBuf = sep >= 0 ? raw.slice(sep + 4) : raw;
            // Parse the raw header block: fastify writes headers via
            // writeHead(), which res.getHeaders() does NOT reflect, so
            // content-type was silently dropped. That made the client
            // treat category JSON as a plain string (FormatException:
            // expected Map) and render /website HTML as raw text.
            const headers = {};
            if (sep > 0) {
                for (const line of raw.slice(0, sep).toString('latin1').split('\r\n').slice(1)) {
                    const i = line.indexOf(':');
                    if (i <= 0) continue;
                    const k = line.slice(0, i).trim().toLowerCase();
                    const v = line.slice(i + 1).trim();
                    if (k === 'set-cookie') {
                        if (!Array.isArray(headers[k])) headers[k] = [];
                        headers[k].push(v);
                    } else if (headers[k] !== undefined) {
                        headers[k] = headers[k] + ', ' + v;
                    } else {
                        headers[k] = v;
                    }
                }
            }
            for (const [k, v] of Object.entries(res.getHeaders())) {
                if (headers[k] === undefined) headers[k] = v;
            }
            // Decode chunked framing if present; the framed bytes must
            // never be forwarded as the body.
            if (String(headers['transfer-encoding'] || '').toLowerCase().includes('chunked')) {
                const parts = [];
                let pos = 0;
                while (pos < bodyBuf.length) {
                    const eol = bodyBuf.indexOf('\r\n', pos);
                    if (eol < 0) break;
                    const size = parseInt(bodyBuf.slice(pos, eol).toString('latin1').trim(), 16);
                    if (!Number.isFinite(size) || size <= 0) break;
                    parts.push(bodyBuf.slice(eol + 2, eol + 2 + size));
                    pos = eol + 2 + size + 2;
                }
                if (parts.length) bodyBuf = Buffer.concat(parts);
            }
            resolve({
                statusCode: res.statusCode, headers,
                body: bodyBuf.toString('utf8'), bodyBuf,
            });
        });
        res.on('error', (e) => { clearTimeout(timer); reject(e); });
        if (bodyBuf && bodyBuf.length) req.push(bodyBuf);
        req.push(null);
        try {
            handle(req, res);
        } catch (e) {
            clearTimeout(timer);
            reject(e);
        }
    });
}

// Sites dropped at the user's request: XPTV 配置页面/📺直播源 and catpaw
// 视频示例/Web视频示例/Cookie管家 (douer's 通用配置 already covers
// QR cookie login). ONE一个 and the other 19 XPTV sites stay.
// aiassistant: the 🧹 AI助手 site entry is redundant now that the
// CatPawPlay /homepage has an AI助手 button opening /merged/ai-settings;
// the settings page and title-cleaning interception stay in the merge layer.
// mengtaiqi/fenzhu: dropped at the user's request (2026-12-18, upstream
// interface unreachable from the device); filtering here also hides them
// on devices where the seed already installed them, and the seed archive
// no longer contains them.
const DROP_SITE_KEYS = new Set([
    'nodejs_qrcode', 'nodejs_demo', 'nodejs_demo_web', 'nodejs_cookiebutler',
    'nodejs_liveSource', 'aiassistant', 'nodejs_aiassistant',
    'nodejs_mengtaiqi', 'nodejs_fenzhu',
    // 「设」配置 (baseset) site restored at the user's request
    // (2026-12-20, option A card list): 通用配置/弹幕服务/AI助手/
    // Cookie备份 cards, alongside the CatPawPlay homepage (小地球)
    // buttons. The three merged type:7 「设」webpage sites stay gone.
]);

// Douer (woleigedouer/CatPawOpen) new version ships only the 配置 site by
// default; its ~60 sites are opt-in installs from the source repository
// (local JS files under <data>/douer/custom-spiders, loaded at start).
// The merge layer pre-installs all of them on first start (seed archive
// fetched once from this repo's vendor copy, raw + gh-proxy mirror; it is
// too large to embed without exceeding push limits) plus the old defaults
// Apple Music webpage and the default Alist library, so the merged list
// stays complete as before. A marker file records the one-time seeding:
// later user uninstalls / deletions in 通用配置 are respected and never
// re-seeded. If the fetch fails, seeding retries on the next start.
const DOUER_SEED_URLS = [
    'https://raw.githubusercontent.com/mmj900520/catpaw-uzn/refs/heads/main/CatPawOpen/nodejs/merge/vendor/douer-custom-spiders.json.gz.b64',
    'https://gh-proxy.com/https://raw.githubusercontent.com/mmj900520/catpaw-uzn/refs/heads/main/CatPawOpen/nodejs/merge/vendor/douer-custom-spiders.json.gz.b64',
];
const DOUER_SEED_MARKER = '.merged-douer-seeded-v1';

// Old douer layout: site order + 「荐/设/盘/直/推」name prefixes, kept at
// the user's request. 「采」电影天堂 was removed upstream and is gone;
// 蒙太奇/粉猪 were dropped at the user's request (see DROP_SITE_KEYS).
const DOUER_LAYOUT = [
    ['nodejs_douban', '「荐」豆瓣'],
    ['nodejs_baseset', '「设」配置'],
    ['nodejs_wanou', '「盘」玩偶'],
    ['nodejs_muou', '「盘」木偶'],
    ['nodejs_labi', '「盘」蜡笔'],
    ['nodejs_shandian', '「盘」闪电'],
    ['nodejs_duoduo', '「盘」多多'],
    ['nodejs_ouge', '「盘」欧歌'],
    ['nodejs_huajuan', '「盘」花卷'],
    ['nodejs_huban', '「盘」虎斑'],
    ['nodejs_xiaoban', '「盘」小斑'],
    ['nodejs_woniu', '「盘」蜗牛'],
    ['nodejs_libvio', '「盘」立播'],
    ['nodejs_4kzn', '「盘」指南'],
    ['nodejs_guanying', '「盘」观影'],
    ['nodejs_rrdyw', '「盘」人人'],
    ['nodejs_jjsou', '「盘」JJ搜'],
    ['nodejs_tgchannel', '「盘」TG搜'],
    ['nodejs_tgsou', '「盘」TG搜²'],
    ['nodejs_pomo', '「盘」Pomo'],
    ['nodejs_jutoushe', '「盘」剧透社'],
    ['nodejs_quanpansou', '「盘」全盘搜'],
    ['nodejs_pansou', '「盘」PanSou'],
    ['nodejs_123ypzysq', '「盘」123社区'],
    ['nodejs_miniyingshi', '「盘」迷你影视'],
    ['nodejs_cloudseekr', '「盘」CLOUDSEEK'],
    ['nodejs_fenxiang', '「盘」分享'],
    ['nodejs_mycloud', '「盘」我的'],
    ['nodejs_doubi', '「直」豆哔'],
    ['nodejs_guazi', '「直」瓜子'],
    ['nodejs_juzhi', '「直」橘汁'],
    ['nodejs_xiaopingguo', '「直」苹果'],
    ['nodejs_gulu', '「直」咕噜'],
    ['nodejs_jinpai', '「直」金牌'],
    ['nodejs_czzy', '「直」厂长'],
    ['nodejs_jianpian', '「直」荐片'],
    ['nodejs_yingtan', '「直」影探'],
    ['nodejs_xingya', '「直」星芽'],
    ['nodejs_xifannext', '「直」稀饭'],
    ['nodejs_hongguo', '「直」红果'],
    ['nodejs_hanju', '「直」韩剧'],
    ['nodejs_zhuiju', '「直」追剧'],
    ['nodejs_mino', '「直」MiNO'],
    ['nodejs_anich', '「直」AniCh'],
    ['nodejs_juxiafan', '「直」剧下饭'],
    ['nodejs_dbku', '「直」独播库'],
    ['nodejs_dashixiong', '「直」大师兄'],
    ['nodejs_hanxiaoquan', '「直」韩小圈'],
    ['nodejs_girigiri', '「直」爱动漫'],
    ['nodejs_ciyuancheng', '「直」次元城'],
    ['nodejs_jiong', '「直」囧次元'],
    ['nodejs_dmbus', '「直」动漫巴士'],
    ['nodejs_akianime', '「直」AkiAnime'],
    ['nodejs_dmghg', '「直」动漫共和国'],
    ['nodejs_tgfilebot', '「直」TGFileBot'],
    ['nodejs_tgvideo', '「直」TG视频'],
    ['nodejs_kafei', '「直」咖啡'],
    ['nodejs_live2vod', '「直」直播'],
    ['nodejs_alist_alist_default', '「直」亿苯正经的Alist库'],
    ['nodejs_push', '「推」推送'],
    ['nodejs_webpage_a7561d5155708bcf1c60d83a', 'Apple Music'],
];
const DOUER_ORDER = new Map(DOUER_LAYOUT.map(([k], i) => [k, i]));
const DOUER_NAMES = new Map(DOUER_LAYOUT);

function layoutDouerSites(sites) {
    // Rename to the prefixed display names and restore the old order.
    // Unknown (user-added) douer sites keep their relative order after the
    // known layout, still ahead of XPTV/ONE.
    return sites
        .map((site, i) => {
            const copy = Object.assign({}, site);
            if (DOUER_NAMES.has(copy.key)) copy.name = DOUER_NAMES.get(copy.key);
            const rank = DOUER_ORDER.has(copy.key) ? DOUER_ORDER.get(copy.key) : 1000 + i;
            return { copy, rank, i };
        })
        .sort((a, b) => (a.rank - b.rank) || (a.i - b.i))
        .map((x) => x.copy);
}

function mergeConfigJson(douerCfg, xptvCfg, catpawCfg, extraFilter) {
    // douer is the main package: its top-level layout (video extras, color)
    // and site order come first; XPTV then catpaw sites are appended.
    const out = Object.assign({}, douerCfg);
    for (const section of ['video', 'read', 'comic', 'music', 'pan']) {
        let dSites = (douerCfg[section] && douerCfg[section].sites) || [];
        if (section === 'video') dSites = layoutDouerSites(dSites);
        const xSites = (xptvCfg[section] && xptvCfg[section].sites) || [];
        const cSites = (catpawCfg[section] && catpawCfg[section].sites) || [];
        const usedKeys = new Set();
        const sites = [];
        const all = dSites.concat(xSites, cSites);
        for (const site of all) {
            if (!site || DROP_SITE_KEYS.has(site.key)) continue;
            if (extraFilter && extraFilter.has(site.key)) continue;
            const copy = Object.assign({}, site);
            if (usedKeys.has(copy.key)) copy.key = copy.key + '_extra';
            usedKeys.add(copy.key);
            if (copy.key === 'nodejs_baseset') {
                // 「设」配置 as a type:7 webpage site opening the
                // CatPawPlay homepage (四按钮) directly, like the
                // 小地球 entry (user request 2026-12-20) — no QR
                // card list / blank detail page. Same key/name/order;
                // the baseset spider stays reachable for 通用配置
                // internals. homeUrl is loopback with the live port,
                // same form as homePageUrl in /config.
                copy.type = 7;
                copy.homeUrl = 'http://127.0.0.1:' + outerAddress().port + '/homepage';
            }
            sites.push(copy);
        }
        // No merged 「设」webpage sites: settings live on the CatPawPlay
        // homepage (小地球) buttons only (user request 2026-12-20).
        out[section] = Object.assign({}, douerCfg[section] || {}, { sites });
    }
    if (!out.color || (Array.isArray(out.color) && out.color.length === 0)) {
        out.color = xptvCfg.color || catpawCfg.color || [];
    }
    return out;
}

// ---------- merge-layer state (deleted sites) ----------
function stateFile(name) { return path.join(baseNodePathGlobal, name); }
function readJsonFile(name, fallback) {
    try { return JSON.parse(fs.readFileSync(stateFile(name), 'utf8')); }
    catch (e) { return fallback; }
}
function writeJsonFile(name, obj) {
    try {
        fs.mkdirSync(baseNodePathGlobal, { recursive: true });
        fs.writeFileSync(stateFile(name), JSON.stringify(obj, null, 2));
    } catch (e) { console.error('[merged] write', name, 'failed:', e && e.message); }
}
function deletedSiteKeys() {
    const d = readJsonFile('deleted-sites.json', []);
    return new Set(Array.isArray(d) ? d : []);
}
function sendJson(res, code, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
    res.end(body);
}
function readBody(req) {
    return new Promise((resolve) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', () => resolve(Buffer.concat(chunks)));
    });
}
function hostBase(req) {
    const host = (req.headers && req.headers.host) || ('127.0.0.1:' + outerAddress().port);
    return 'http://' + host;
}

// ---------- AI助手 title cleaning (ReelFlow-style) ----------
// Settings + cache live in the runtime data dir only; no key is built in.
// Cleaning intercepts spider category/search/detail JSON responses in the
// merge layer. /website is never touched or injected; /homepage only
// gains the 🧹 AI助手 button (see handleHomepage).
const https = require('https');
const crypto = require('crypto');

const AI_PROVIDERS = {
    'OpenAI': { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    'DeepSeek': { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    'Anthropic': { baseUrl: 'https://api.anthropic.com/v1', model: 'claude-3-5-haiku-latest' },
    'Google Gemini': { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.0-flash' },
    '硅基流动': { baseUrl: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-7B-Instruct' },
    'OpenRouter': { baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' },
    '智谱': { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
    '自定义': { baseUrl: '', model: '' },
};
const AI_DEFAULTS = {
    provider: '智谱', protocol: 'openai',
    baseUrl: AI_PROVIDERS['智谱'].baseUrl, model: AI_PROVIDERS['智谱'].model,
    apiKey: '', detailClean: true, keepSize: true, searchClean: true,
};
function aiSettings() {
    const s = readJsonFile('ai-settings.json', {});
    return Object.assign({}, AI_DEFAULTS, (s && typeof s === 'object') ? s : {});
}
function aiCache() {
    const c = readJsonFile('ai-clean-cache.json', {});
    return (c && typeof c === 'object' && !Array.isArray(c)) ? c : {};
}

// Local rules: strip promo urls / ad words / quality tags / junk brackets.
// keepSize=true preserves 4K/1080p/大小-style info in the title.
function localCleanTitle(raw, keepSize) {
    let s = String(raw == null ? '' : raw);
    if (!s) return s;
    s = s.replace(/https?:\/\/[^\s\]】）)]+/gi, ' ');
    s = s.replace(/\b(?:www\.)?[a-z0-9-]+\.(?:com|net|org|xyz|top|cc|io|me|tv|vip|site|online|club|pro|live|fun|icu|app|link|shop|store|info|biz|cn)\b/gi, ' ');
    s = s.replace(/(?:加|加微信|微信|QQ|qq|电报|TG|tg|Telegram|公众号|扫码|下载APP|下载app|最新地址|备用地址|防失联|收藏本站|广告|推广|博彩|棋牌|彩票|娱乐城|首存|注册送|免费看|在线看|高清在线|全集在线)[^\s\]】）)]*/g, ' ');
    if (!keepSize) {
        s = s.replace(/(?:4K|8K|2160P|1080P|720P|480P|HDR10?\+?|杜比视界|蓝光|超清|高清|标清|原盘|REMUX|WEB-?DL|BluRay|x26[45]|HEVC|H\.?26[45]|AV1|10bit)/gi, ' ');
        s = s.replace(/\b(?:HD|FHD|UHD|AAC|DTS)\b/gi, ' ');
        s = s.replace(/\b\d+(?:\.\d+)?\s*(?:GB|MB|G|M)\b/gi, ' ');
    }
    s = s.replace(/[\[【（(][^\]】）)]*(?:广告|推广|www\.|http|\.com|\.net|\.xyz|微信|QQ|下载)[^\]】）)]*[\]】）)]/gi, ' ');
    s = s.replace(/[\[【]\s*[\]】]/g, ' ').replace(/[（(]\s*[）)]/g, ' ');
    s = s.replace(/[|｜/\\_~～·•\-—–=＋+]{2,}/g, ' ');
    s = s.replace(/\s+/g, ' ').replace(/^[\s\-—–|｜·•:：,，.。]+|[\s\-—–|｜·•:：,，]+$/g, '').trim();
    return s || String(raw).trim();
}

function aiHttpPostJson(urlStr, apiKey, payload, timeoutMs) {
    return new Promise((resolve, reject) => {
        let u;
        try { u = new URL(urlStr); } catch (e) { reject(new Error('接口地址无效')); return; }
        const body = Buffer.from(JSON.stringify(payload), 'utf8');
        const lib = u.protocol === 'http:' ? http : https;
        const req = lib.request({
            method: 'POST', hostname: u.hostname,
            port: u.port || (u.protocol === 'http:' ? 80 : 443),
            path: u.pathname + u.search,
            headers: {
                'content-type': 'application/json',
                'content-length': body.length,
                'authorization': 'Bearer ' + apiKey,
            },
            timeout: timeoutMs,
        }, (resp) => {
            const chunks = [];
            resp.on('data', (c) => chunks.push(c));
            resp.on('end', () => resolve({ status: resp.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('timeout', () => req.destroy(new Error('请求超时')));
        req.on('error', reject);
        req.end(body);
    });
}
function aiChatUrl(baseUrl) {
    const b = String(baseUrl || '').replace(/\/+$/, '');
    return /\/chat\/completions$/.test(b) ? b : b + '/chat/completions';
}
async function aiCleanBatch(texts, settings) {
    // Returns array aligned with texts, or null on any failure.
    const keepNote = settings.keepSize
        ? '保留 4K/1080P/文件大小等资源信息。' : '去掉 4K/1080P/文件大小等资源信息。';
    const prompt = '你是影视标题净化助手。把下面 JSON 数组中的每个标题/集名净化：去掉广告词、推广网址、'
        + '站点名、多余括号和符号，只保留片名/集名本身（如“第3集”保留集数）。' + keepNote
        + '不要翻译、不要改写片名。只输出一个 JSON 字符串数组，长度和顺序与输入一致，不要任何解释。\n'
        + JSON.stringify(texts);
    const r = await aiHttpPostJson(aiChatUrl(settings.baseUrl), settings.apiKey, {
        model: settings.model,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0,
    }, 2500);
    if (r.status < 200 || r.status >= 300) return null;
    const j = JSON.parse(r.body);
    const content = j && j.choices && j.choices[0] && j.choices[0].message
        && j.choices[0].message.content;
    if (typeof content !== 'string') return null;
    const m = content.match(/\[[\s\S]*\]/);
    const arr = JSON.parse(m ? m[0] : content);
    if (!Array.isArray(arr) || arr.length !== texts.length) return null;
    return arr.map((v, i) => (typeof v === 'string' && v.trim()) ? v.trim() : texts[i]);
}

// Clean a list of strings: cache -> AI (if key) -> local rules fallback.
async function cleanTexts(texts, settings) {
    const out = texts.map((t) => localCleanTitle(t, settings.keepSize));
    if (!settings.apiKey || !settings.baseUrl || !settings.model) return out;
    const cache = aiCache();
    const needIdx = [];
    const needTexts = [];
    texts.forEach((t, i) => {
        const key = crypto.createHash('md5')
            .update(settings.model + '|' + (settings.keepSize ? '1' : '0') + '|' + t).digest('hex');
        if (typeof cache[key] === 'string' && cache[key]) out[i] = cache[key];
        else if (needTexts.length < 80) { needIdx.push(i); needTexts.push(t); }
    });
    if (!needTexts.length) return out;
    try {
        const cleaned = await aiCleanBatch(needTexts, settings);
        if (cleaned) {
            needIdx.forEach((idx, k) => {
                out[idx] = cleaned[k];
                const key = crypto.createHash('md5')
                    .update(settings.model + '|' + (settings.keepSize ? '1' : '0') + '|' + texts[idx]).digest('hex');
                cache[key] = cleaned[k];
            });
            const keys = Object.keys(cache);
            if (keys.length > 5000) keys.slice(0, keys.length - 5000).forEach((k) => delete cache[k]);
            writeJsonFile('ai-clean-cache.json', cache);
        }
    } catch (e) { /* fall back to local rules already in out */ }
    return out;
}

async function cleanSpiderJson(action, json, settings) {
    const list = Array.isArray(json.list) ? json.list : null;
    if (!list || !list.length) return false;
    const jobs = []; // {get,set}
    for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        if (typeof item.vod_name === 'string' && item.vod_name) {
            jobs.push({ text: item.vod_name, set: (v) => { item.vod_name = v; } });
        }
        if (typeof item.vod_remarks === 'string' && item.vod_remarks) {
            jobs.push({ text: item.vod_remarks, set: (v) => { item.vod_remarks = v; } });
        }
        if (action === 'detail' && typeof item.vod_play_url === 'string' && item.vod_play_url) {
            const lines = item.vod_play_url.split('$$$');
            const rebuilt = lines.map((line) => line.split('#').map((ep) => {
                const i = ep.indexOf('$');
                if (i <= 0) return ep;
                const name = ep.slice(0, i), url = ep.slice(i + 1);
                const holder = { name, url };
                jobs.push({ text: name, set: (v) => { holder.name = v; }, holder });
                return holder;
            }));
            item.__mergedPlayLines = rebuilt;
        }
    }
    if (!jobs.length) return false;
    const cleaned = await cleanTexts(jobs.map((j) => j.text), settings);
    jobs.forEach((j, i) => j.set(cleaned[i]));
    for (const item of list) {
        if (item && item.__mergedPlayLines) {
            item.vod_play_url = item.__mergedPlayLines
                .map((line) => line.map((ep) => (typeof ep === 'string' ? ep : ep.name + '$' + ep.url)).join('#'))
                .join('$$$');
            delete item.__mergedPlayLines;
        }
    }
    return true;
}

const AI_SETTINGS_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI助手 · 标题净化设置</title>
<style>
body{font-family:-apple-system,system-ui,sans-serif;margin:0;padding:16px;background:#f5f5f7;color:#111}
.card{background:#fff;border-radius:14px;padding:16px;margin-bottom:14px}
h2{margin:0 0 4px;font-size:19px} .sub{color:#666;font-size:13px;margin-bottom:8px}
label{display:block;font-size:13px;color:#555;margin:12px 0 5px}
select,input[type=text],input[type=password]{width:100%;box-sizing:border-box;padding:11px;border:1px solid #ddd;border-radius:9px;font-size:15px;background:#fff}
.row{display:flex;justify-content:space-between;align-items:center;padding:12px 0;border-bottom:1px solid #eee}
.row:last-child{border-bottom:none}.row .t{font-size:15px}.row .d{font-size:12px;color:#888;margin-top:2px}
.switch{position:relative;width:50px;height:30px;flex:none}
.switch input{opacity:0;width:0;height:0}
.slider{position:absolute;inset:0;background:#ccc;border-radius:30px;transition:.2s}
.slider:before{content:"";position:absolute;width:24px;height:24px;left:3px;top:3px;background:#fff;border-radius:50%;transition:.2s}
.switch input:checked + .slider{background:#1f6f5b}
.switch input:checked + .slider:before{transform:translateX(20px)}
button{width:100%;padding:13px;border:none;border-radius:10px;font-size:16px;margin-top:10px}
.primary{background:#1f6f5b;color:#fff}.ghost{background:#eee;color:#111}
#msg{font-size:14px;margin-top:12px;white-space:pre-wrap}
.note{font-size:12px;color:#888;line-height:1.6}
</style></head><body>
<div class="card"><h2>🧹 AI助手</h2><div class="sub">标题 / 集名净化设置</div>
<label>API 提供商</label><select id="provider"></select>
<label>接口协议</label><select id="protocol"><option value="openai">OpenAI 兼容</option></select>
<label>HTTPS 服务地址</label><input type="text" id="baseUrl" placeholder="https://api.example.com/v1">
<label>模型 ID</label><input type="text" id="model" placeholder="模型名称">
<label>API Key</label><input type="password" id="apiKey" placeholder="留空则使用本地规则">
<button class="ghost" id="testBtn">测试模型连接</button>
<div id="msg"></div></div>
<div class="card">
<div class="row"><div><div class="t">详情页集名净化</div><div class="d">净化详情页的标题与每集名称</div></div>
<label class="switch"><input type="checkbox" id="detailClean"><span class="slider"></span></label></div>
<div class="row"><div><div class="t">保留资源大小</div><div class="d">净化时保留 4K / 大小等资源信息</div></div>
<label class="switch"><input type="checkbox" id="keepSize"><span class="slider"></span></label></div>
<div class="row"><div><div class="t">搜索结果标题净化</div><div class="d">净化分类与搜索结果的标题</div></div>
<label class="switch"><input type="checkbox" id="searchClean"><span class="slider"></span></label></div>
<button class="ghost" id="clearBtn">清除净化缓存</button>
<button class="primary" id="saveBtn">保存</button></div>
<div class="card note">启用净化后，待整理的标题/集名会发送到所选模型进行处理；API Key 只保存在本机。
留空 API Key 时使用本地规则（去广告词、推广网址等）。Anthropic / Google Gemini 使用其 OpenAI 兼容端点。</div>
<script>
var PROVIDERS=__PROVIDERS__;
var $=function(id){return document.getElementById(id)};
var sel=$('provider');
Object.keys(PROVIDERS).forEach(function(k){var o=document.createElement('option');o.value=k;o.textContent=k;sel.appendChild(o)});
sel.onchange=function(){var p=PROVIDERS[sel.value];if(p){$('baseUrl').value=p.baseUrl;$('model').value=p.model}};
function msg(t){$('msg').textContent=t}
function collect(){return{provider:sel.value,protocol:$('protocol').value,baseUrl:$('baseUrl').value.trim(),
model:$('model').value.trim(),apiKey:$('apiKey').value.trim(),
detailClean:$('detailClean').checked,keepSize:$('keepSize').checked,searchClean:$('searchClean').checked}}
fetch('/merged/ai-settings/data').then(function(r){return r.json()}).then(function(j){
var s=j.data||{};sel.value=s.provider||'智谱';$('baseUrl').value=s.baseUrl||'';$('model').value=s.model||'';
$('apiKey').placeholder=s.hasKey?'已保存（留空保持不变）':'留空则使用本地规则';
$('detailClean').checked=!!s.detailClean;$('keepSize').checked=!!s.keepSize;$('searchClean').checked=!!s.searchClean;
}).catch(function(e){msg('读取设置失败：'+e)});
$('saveBtn').onclick=function(){fetch('/merged/ai-settings/save',{method:'POST',
headers:{'content-type':'application/json'},body:JSON.stringify(collect())})
.then(function(r){return r.json()}).then(function(j){msg(j.code===0?'✅ 已保存':'保存失败：'+(j.message||''))})
.catch(function(e){msg('保存失败：'+e)})};
$('testBtn').onclick=function(){msg('测试中…');fetch('/merged/ai-settings/test',{method:'POST',
headers:{'content-type':'application/json'},body:JSON.stringify(collect())})
.then(function(r){return r.json()}).then(function(j){msg((j.ok?'✅ ':'❌ ')+(j.message||''))})
.catch(function(e){msg('❌ 测试失败：'+e)})};
$('clearBtn').onclick=function(){fetch('/merged/ai-settings/clear-cache',{method:'POST'})
.then(function(r){return r.json()}).then(function(){msg('✅ 净化缓存已清除')})
.catch(function(e){msg('清除失败：'+e)})};
</script></body></html>`;

async function handleAiSettings(req, res, pathname) {
    if (pathname === '/merged/ai-settings' && req.method === 'GET') {
        const body = AI_SETTINGS_HTML.replace('__PROVIDERS__', JSON.stringify(AI_PROVIDERS));
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(body) });
        res.end(body);
        return true;
    }
    if (pathname === '/merged/ai-settings/data' && req.method === 'GET') {
        const s = aiSettings();
        sendJson(res, 200, { code: 0, data: {
            provider: s.provider, protocol: s.protocol, baseUrl: s.baseUrl, model: s.model,
            hasKey: !!s.apiKey, detailClean: !!s.detailClean, keepSize: !!s.keepSize,
            searchClean: !!s.searchClean,
        } });
        return true;
    }
    if (pathname === '/merged/ai-settings/save' && req.method === 'POST') {
        let body = {};
        try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch (e) { /* ignore */ }
        const cur = aiSettings();
        const next = {
            provider: String(body.provider || cur.provider),
            protocol: 'openai',
            baseUrl: String(body.baseUrl || '').trim(),
            model: String(body.model || '').trim(),
            // empty key field keeps the saved key (page never shows it)
            apiKey: body.apiKey ? String(body.apiKey).trim() : cur.apiKey,
            detailClean: !!body.detailClean, keepSize: !!body.keepSize, searchClean: !!body.searchClean,
        };
        writeJsonFile('ai-settings.json', next);
        sendJson(res, 200, { code: 0, message: 'saved' });
        return true;
    }
    if (pathname === '/merged/ai-settings/clear-cache' && req.method === 'POST') {
        writeJsonFile('ai-clean-cache.json', {});
        sendJson(res, 200, { code: 0, message: 'cleared' });
        return true;
    }
    if (pathname === '/merged/ai-settings/test' && req.method === 'POST') {
        let body = {};
        try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch (e) { /* ignore */ }
        const cur = aiSettings();
        const baseUrl = String(body.baseUrl || cur.baseUrl || '').trim();
        const model = String(body.model || cur.model || '').trim();
        const apiKey = body.apiKey ? String(body.apiKey).trim() : cur.apiKey;
        if (!apiKey) {
            sendJson(res, 200, { code: 0, ok: false, message: '未填 API Key，将使用本地规则净化' });
            return true;
        }
        if (!baseUrl || !model) {
            sendJson(res, 200, { code: 0, ok: false, message: '请先填写服务地址和模型 ID' });
            return true;
        }
        try {
            const r = await aiHttpPostJson(aiChatUrl(baseUrl), apiKey, {
                model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1,
            }, 10000);
            if (r.status >= 200 && r.status < 300) {
                sendJson(res, 200, { code: 0, ok: true, message: '连接成功，模型 ' + model + ' 可用' });
            } else {
                let detail = '';
                try { const j = JSON.parse(r.body); detail = (j.error && (j.error.message || j.error.code)) || ''; } catch (e) { /* ignore */ }
                sendJson(res, 200, { code: 0, ok: false, message: '连接失败（HTTP ' + r.status + '）' + (detail ? '：' + detail : '') });
            }
        } catch (e) {
            sendJson(res, 200, { code: 0, ok: false, message: '连接失败：' + (e && e.message || e) });
        }
        return true;
    }
    return false;
}

// Intercept a spider category/search/detail response and clean titles.
// Strict gating: only 200 + application/json is modified; anything else
// (or any error) is forwarded byte-for-byte with original headers.
async function handleSpiderClean(req, res, owner, action) {
    const bodyBuf = await readBody(req);
    let captured;
    try {
        captured = await captureReq(subs[owner].handle, req.method, req.url, req.headers, bodyBuf, 60000);
    } catch (e) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(e && e.message || e) }));
        return;
    }
    const headers = Object.assign({}, captured.headers);
    delete headers['content-length'];
    delete headers['transfer-encoding'];
    delete headers['connection'];
    let outBuf = captured.bodyBuf;
    const ctype = String(headers['content-type'] || '').toLowerCase();
    if (captured.statusCode === 200 && ctype.includes('application/json')) {
        try {
            const json = JSON.parse(captured.body);
            const settings = aiSettings();
            if (await cleanSpiderJson(action, json, settings)) {
                outBuf = Buffer.from(JSON.stringify(json), 'utf8');
            }
        } catch (e) { outBuf = captured.bodyBuf; }
    }
    headers['content-length'] = String(outBuf.length);
    res.writeHead(captured.statusCode, headers);
    res.end(outBuf);
}

// CatPawPlay 首页 (/homepage): douer's page has buttons that POST
// /homepage/open. Add 🧹 AI助手 + 🔐 Cookie备份 buttons navigating the
// same webview to the merge layer's pages (same origin, relative path).
// Anchor priority: after Apple Music button (original layout) -> after
// the last </button> on the page -> before </body> -> appended. The
// Apple Music button comes from a seeded webpage the user can delete in
// 通用配置; anchoring only on it made both settings buttons vanish.
// Only GET /homepage 200 text/html is modified; POST /homepage/open and
// all of /website are forwarded untouched.
const HOMEPAGE_AI_BUTTON = '<button class="btn" style="background:#16a34a" '
    + 'onclick="location.href=\'/merged/ai-settings\'">🧹 AI助手</button>';
const HOMEPAGE_COOKIE_BUTTON = '<button class="btn" style="background:#2563eb" '
    + 'onclick="location.href=\'/merged/cookie-backup\'">🔐 Cookie备份</button>';
const HOMEPAGE_CONFIG_BUTTON = '<button class="btn" '
    + 'onclick="location.href=\'/website\'">⚙️ 通用配置</button>';
function injectHomepageButtons(body) {
    // Apple Music already exists as a webpage site in the site list;
    // drop its homepage button too (user request 2026-12-20).
    body = body.replace(/<button[^>]*>\s*Apple Music\s*<\/button>/g, '');
    const missing = [];
    if (!body.includes('/merged/ai-settings')) missing.push(HOMEPAGE_AI_BUTTON);
    if (!body.includes('/merged/cookie-backup')) missing.push(HOMEPAGE_COOKIE_BUTTON);
    if (!missing.length) return body;
    const anchor = '>Apple Music</button>';
    let at = body.indexOf(anchor);
    if (at >= 0) at += anchor.length;
    if (at < 0) {
        const lastBtn = body.lastIndexOf('</button>');
        if (lastBtn >= 0) at = lastBtn + '</button>'.length;
    }
    if (at >= 0) {
        return body.slice(0, at) + '\n  ' + missing.join('\n  ') + body.slice(at);
    }
    // No buttons at all (seed missing): standalone row incl. 通用配置 so
    // every settings entry stays reachable.
    const row = '<div style="display:flex;flex-wrap:wrap;gap:8px;padding:12px">'
        + HOMEPAGE_CONFIG_BUTTON + missing.join('') + '</div>';
    const bodyEnd = body.lastIndexOf('</body>');
    if (bodyEnd >= 0) return body.slice(0, bodyEnd) + row + body.slice(bodyEnd);
    return body + row;
}
async function handleHomepage(req, res) {
    let captured;
    try {
        captured = await captureReq(subs.douer.handle, 'GET', req.url, req.headers, null, 20000);
    } catch (e) {
        subs.douer.handle(req, res);
        return;
    }
    const headers = Object.assign({}, captured.headers);
    delete headers['content-length'];
    delete headers['transfer-encoding'];
    delete headers['connection'];
    let outBuf = captured.bodyBuf;
    const ctype = String(headers['content-type'] || '').toLowerCase();
    if (captured.statusCode === 200 && ctype.includes('text/html')) {
        outBuf = Buffer.from(injectHomepageButtons(captured.body), 'utf8');
    }
    headers['content-length'] = String(outBuf.length);
    res.writeHead(captured.statusCode, headers);
    res.end(outBuf);
}

// ---------- 配置站 (baseset) cards ----------
// UZ shows the 配置 site as webpage cards (通用配置/弹幕服务/Apple Music)
// from baseset /category; the /homepage button injection never shows
// there, so AI助手/Cookie备份 must be cards in this list too.
// Douer original detail form (rTi in the vendor bundle): open the page
// via messageToDart openInternalWebview, then return
// {list:[{vod_name:'',vod_content:''}]} — a single blank item, no
// vod_play_from/url. UZ presents the webview over the detail page and
// closing it returns to the card list. Deviations broke on device:
// an empty list shows 加载失败/未找到视频详情数据, and a detail with a
// 网页 play episode leaves UZ sitting on the 立即播放/选集 detail page.
// Douer original home form: class type_name is `${lanBase}/website`,
// which UZ renders as a category tab showing the LAN address
// (192.168.x.x); rewrite it to plain 配置 below.
const BASESET_EXTRA_CARDS = [
    { vod_id: 'mergedAiSettings', vod_name: '🧹 AI助手', path: '/merged/ai-settings' },
    { vod_id: 'mergedCookieBackup', vod_name: '🔐 Cookie备份', path: '/merged/cookie-backup' },
];
function basesetCardUrl(req, id) {
    // Loopback base: the webview runs on-device, and no LAN address
    // (192.168.x.x) should surface in the UI or page URLs.
    const base = 'http://127.0.0.1:' + outerAddress().port;
    if (id === 'openInternalWebsite') return { name: '通用配置', url: base + '/website' };
    const extra = BASESET_EXTRA_CARDS.find((c) => c.vod_id === id);
    if (extra) return { name: extra.vod_name, url: base + extra.path };
    if (id.startsWith('webpage:file:')) {
        return { name: '网页', url: base + '/spider/webpage/7/' + id.slice('webpage:file:'.length) + '/web' };
    }
    if (id.startsWith('webpage:')) {
        try {
            const url = Buffer.from(id.slice('webpage:'.length), 'base64url').toString('utf8');
            if (/^https?:\/\//.test(url)) return { name: 'Apple Music', url };
        } catch (e) { /* fall through */ }
    }
    return null;
}
async function handleBaseset(req, res, pathname) {
    const action = pathname.split('/').pop();
    const bodyBuf = await readBody(req);
    if (action === 'home') {
        try {
            const captured = await captureReq(subs.douer.handle, 'POST', req.url,
                { 'content-type': req.headers['content-type'] || 'application/json' }, bodyBuf, 20000);
            const j = JSON.parse(captured.body);
            if (Array.isArray(j.class)) {
                for (const c of j.class) {
                    // Douer puts `${lanBase}/website` in type_name; UZ
                    // shows it as the category tab (the 192.168.x.x the
                    // user asked to remove).
                    if (c && /^(https?:\/\/|\d+\.\d+\.\d+\.\d+)/.test(String(c.type_name || ''))) {
                        c.type_name = '配置';
                    }
                }
            }
            sendJson(res, 200, j);
        } catch (e) {
            console.error('[merged] baseset home failed:', e && e.message);
            sendJson(res, 200, { class: [{ type_id: 'setting', type_name: '配置' }] });
        }
        return;
    }
    if (action === 'category') {
        try {
            const captured = await captureReq(subs.douer.handle, 'POST', req.url,
                { 'content-type': req.headers['content-type'] || 'application/json' }, bodyBuf, 20000);
            const j = JSON.parse(captured.body);
            if (Array.isArray(j.list)) {
                // Card list (user option A, 2026-12-20): 通用配置/
                // 弹幕服务 from douer, then AI助手/Cookie备份 appended.
                // Apple Music already exists as a webpage site in the
                // site list; drop its 配置站 card whatever id form
                // douer gives it (user request 2026-12-20).
                j.list = j.list.filter((i) => i
                    && !String(i.vod_id).startsWith('webpage:')
                    && !/apple\s*music/i.test(String(i.vod_name || ''))
                    && !BASESET_EXTRA_CARDS.some((c) => c.vod_id === i.vod_id));
                for (const c of BASESET_EXTRA_CARDS) {
                    j.list.push({ vod_id: c.vod_id, vod_name: c.vod_name, vod_pic: '', vod_remarks: '' });
                }
                j.total = j.list.length;
                j.limit = j.list.length;
                j.pagecount = 1;
            }
            sendJson(res, 200, j);
        } catch (e) {
            console.error('[merged] baseset category failed:', e && e.message);
            sendJson(res, 200, { page: 1, pagecount: 1, limit: 0, total: 0, list: [] });
        }
        return;
    }
    if (action === 'detail') {
        let id = '';
        try { id = String(JSON.parse(bodyBuf.toString('utf8') || '{}').id || ''); } catch (e) { /* ignore */ }
        const target = basesetCardUrl(req, id);
        if (!target) { // 弹幕服务 etc.: douer's own handling
            const captured = await captureReq(subs.douer.handle, 'POST', req.url,
                { 'content-type': req.headers['content-type'] || 'application/json' }, bodyBuf, 20000);
            res.writeHead(captured.statusCode, { 'content-type': 'application/json; charset=utf-8' });
            res.end(captured.bodyBuf);
            return;
        }
        // Douer original form: present the webview, then return a
        // single blank detail item (no play episodes). Empty list ->
        // UZ 加载失败 page; play episode -> UZ stays on the detail page.
        let opened = false;
        try {
            if (typeof globalThis.messageToDart === 'function') {
                await globalThis.messageToDart({ action: 'openInternalWebview', opt: { url: target.url } });
                opened = true;
            }
        } catch (e) { console.error('[merged] openInternalWebview failed:', e && e.message); }
        if (opened) {
            sendJson(res, 200, { list: [{ vod_name: '', vod_content: '' }] });
        } else {
            // No webview channel (non-UZ client): keep a playable
            // fallback episode so the page is still reachable.
            sendJson(res, 200, {
                list: [{
                    vod_id: id, vod_name: target.name, vod_pic: '',
                    vod_content: '已打开网页，如未弹出，点下方「打开」',
                    vod_play_from: '网页', vod_play_url: '打开$' + target.url,
                }],
            });
        }
        return;
    }
    if (action === 'play') {
        let id = '';
        try { id = String(JSON.parse(bodyBuf.toString('utf8') || '{}').id || ''); } catch (e) { /* ignore */ }
        sendJson(res, 200, { parse: 1, url: id });
        return;
    }
    subs.douer.handle(req, res);
}

// /website 通用配置 white screen in UZ WebView: ensure HTML content-type
// and root-relative asset paths resolve under /website/.
async function handleWebsiteRoot(req, res, urlOverride) {
    try {
        const captured = await captureReq(subs.douer.handle, 'GET', urlOverride || req.url, req.headers, null, 20000);
        const headers = Object.assign({}, captured.headers);
        delete headers['content-length'];
        delete headers['transfer-encoding'];
        delete headers['connection'];
        let body = captured.body;
        if (/^\s*(<!DOCTYPE|<html)/i.test(body)) {
            if (!String(headers['content-type'] || '').toLowerCase().includes('text/html')) {
                headers['content-type'] = 'text/html; charset=utf-8';
            }
            body = body.replace(/((?:src|href)=["'])\/(assets|static|js|css)\//g, '$1/website/$2/');
        }
        const outBuf = Buffer.from(body, 'utf8');
        headers['content-length'] = String(outBuf.length);
        headers['cache-control'] = 'no-store';
        res.writeHead(captured.statusCode, headers);
        res.end(outBuf);
    } catch (e) {
        subs.douer.handle(req, res);
    }
}

// ---------- Cookie 备份/导入 (merge-layer equivalent of cross-subscription
// cookie sharing; does not touch the client's VIP feature) ----------
// Douer stores pan cookies/tokens in its in-memory JsonDB
// (<data>/douer/default.db.json); external file edits are overwritten, so
// export reads and import writes go through douer's own /website APIs.
// The backup file is encrypted with a user-set password (scrypt +
// AES-256-GCM); the password is never stored. Cookie values are never
// logged and never leave the device except inside the encrypted file
// the user downloads/copies themselves.
const COOKIE_PLATFORMS = [
    { id: 'quark', name: '夸克', path: '/website/quark/cookie', kind: 'string' },
    { id: 'uc', name: 'UC', path: '/website/uc/cookie', kind: 'string' },
    { id: 'baidu', name: '百度', path: '/website/baidu/cookie', kind: 'string' },
    { id: 'y115', name: '115', path: '/website/115/cookie', kind: 'string' },
    { id: 'ali', name: '阿里', path: '/website/ali/token', kind: 'string' },
    { id: 'uctv', name: 'UT', path: '/website/uc-tv/token', kind: 'string' },
    { id: 'guangya', name: '光鸭', path: '/website/guangyapan/token', kind: 'string' },
    { id: 'pan123', name: '123', path: '/website/pan123/account', kind: 'account',
      fields: ['username', 'password', 'useDirectDownload', 'accessToken', 'refreshToken'] },
    { id: 'tianyi', name: '天翼', path: '/website/tianyi/account', kind: 'account',
      fields: ['username', 'password'] },
    { id: 'xunlei', name: '迅雷', path: '/website/xunlei/account', kind: 'account',
      fields: ['username', 'password'] },
    { id: 'yidong', name: '移动', path: '/website/yidong/authorization', kind: 'account',
      fields: ['authorization', 'phone'] },
];

async function readCookiePlatform(p) {
    const r = await capture(subs.douer.handle, p.path, 10000);
    const j = JSON.parse(r.body);
    if (!j || j.code !== 0) throw new Error(p.name + ' 读取失败');
    if (p.kind === 'string') return typeof j.data === 'string' ? j.data : '';
    const out = {};
    for (const f of p.fields) {
        const v = j.data && j.data[f];
        out[f] = f === 'useDirectDownload' ? !!v : (typeof v === 'string' ? v : '');
    }
    return out;
}
function cookiePlatformHas(p, value) {
    if (p.kind === 'string') return !!(value && String(value).trim());
    return p.fields.some((f) => f !== 'useDirectDownload'
        && value && typeof value[f] === 'string' && value[f].trim());
}
async function writeCookiePlatform(p, value) {
    const body = p.kind === 'string' ? { cookie: String(value || '') } : value;
    const r = await captureReq(subs.douer.handle, 'PUT', p.path,
        { 'content-type': 'application/json' },
        Buffer.from(JSON.stringify(body), 'utf8'), 10000);
    const j = JSON.parse(r.body);
    if (!j || j.code !== 0) throw new Error(p.name + ' 写入失败');
}
async function readAllCookies() {
    const out = {};
    for (const p of COOKIE_PLATFORMS) {
        try { out[p.id] = await readCookiePlatform(p); }
        catch (e) { out[p.id] = p.kind === 'string' ? '' : {}; }
    }
    return out;
}

function encryptCookieBackup(plainObj, password) {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const key = crypto.scryptSync(password, salt, 32);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([
        cipher.update(Buffer.from(JSON.stringify(plainObj), 'utf8')),
        cipher.final(),
    ]);
    return JSON.stringify({
        magic: 'merged-cookie-backup', version: 1,
        kdf: 'scrypt', cipher: 'aes-256-gcm',
        salt: salt.toString('base64'), iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        data: data.toString('base64'),
    }, null, 2);
}
function decryptCookieBackup(text, password) {
    let env;
    try { env = JSON.parse(String(text || '').trim()); }
    catch (e) { throw new Error('备份文件格式不对'); }
    if (!env || env.magic !== 'merged-cookie-backup' || env.version !== 1
        || !env.salt || !env.iv || !env.tag || !env.data) {
        throw new Error('不是有效的 Cookie 备份文件');
    }
    const key = crypto.scryptSync(password, Buffer.from(env.salt, 'base64'), 32);
    const decipher = crypto.createDecipheriv(
        'aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
    let plain;
    try {
        plain = Buffer.concat([
            decipher.update(Buffer.from(env.data, 'base64')),
            decipher.final(),
        ]).toString('utf8');
    } catch (e) {
        throw new Error('密码错误或备份文件已损坏');
    }
    const obj = JSON.parse(plain);
    if (!obj || typeof obj.platforms !== 'object' || !obj.platforms) {
        throw new Error('备份内容不完整');
    }
    return obj;
}

const COOKIE_BACKUP_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Cookie 备份 / 导入</title>
<style>
body{font-family:-apple-system,system-ui,sans-serif;margin:0;padding:16px;background:#f5f5f7;color:#111}
.card{background:#fff;border-radius:14px;padding:16px;margin-bottom:14px}
h2{margin:0 0 4px;font-size:19px} .sub{color:#666;font-size:13px;margin-bottom:8px}
label{display:block;font-size:13px;color:#555;margin:12px 0 5px}
input[type=password],input[type=text],input[type=url],textarea{width:100%;box-sizing:border-box;padding:11px;border:1px solid #ddd;border-radius:9px;font-size:15px;background:#fff}
textarea{height:110px;font-size:12px}
.row{display:flex;justify-content:space-between;align-items:center;padding:9px 0;border-bottom:1px solid #eee}
.row:last-child{border-bottom:none}
.badge{font-size:12px;padding:3px 9px;border-radius:20px;background:#eee;color:#888}
.badge.on{background:#e2f2e9;color:#1f6f5b}
button{width:100%;padding:13px;border:none;border-radius:10px;font-size:16px;margin-top:10px}
.primary{background:#1f6f5b;color:#fff}.ghost{background:#eee;color:#111}
#msg{font-size:14px;margin-top:12px;white-space:pre-wrap}
.warn{background:#fff4e5;border:1px solid #f0c98a;border-radius:10px;padding:11px;font-size:13px;line-height:1.6;color:#7a5410}
.note{font-size:12px;color:#888;line-height:1.6}
</style></head><body>
<div class="card"><h2>🔐 Cookie 备份</h2><div class="sub">各网盘登录状态一览（只显示有无，不显示内容）</div>
<div id="status">读取中…</div></div>
<div class="card"><div class="warn">⚠️ 备份文件加密后仍等于你的登录凭证：密码别忘了，也不要把备份文件和密码一起发给任何人。</div>
<label>备份密码（至少 6 位，自己设，导入时要用同一个）</label>
<input type="password" id="password" placeholder="设置备份密码">
<button class="primary" id="exportBtn">导出加密备份</button>
<button class="ghost" id="copyBtn" style="display:none">复制备份文本</button>
<textarea id="backupText" placeholder="导出的备份文本会显示在这里；导入时把备份文本粘贴到这里" style="margin-top:12px"></textarea>
<button class="primary" id="importBtn">导入备份（覆盖当前登录状态）</button>
<div id="msg"></div></div>
<div class="card"><h2>☁️ WebDAV 云备份</h2>
<div class="sub">把加密备份传到你自己的网盘（坚果云等），换设备一键恢复。上传的始终是加密文件，明文 Cookie 不会离开本机。</div>
<label>WebDAV 服务器地址（必须 https）</label>
<input type="url" id="davUrl" placeholder="https://dav.jianguoyun.com/dav/">
<label>账号</label>
<input type="text" id="davUser" placeholder="WebDAV 账号（坚果云填邮箱）" autocomplete="off">
<label>应用密码（不是登录密码，坚果云在「账户信息→安全选项→第三方应用管理」里生成）</label>
<input type="password" id="davPass" placeholder="已保存则留空不改">
<label>云端文件路径</label>
<input type="text" id="davPath" placeholder="/uzn-cookie-backup.json">
<button class="ghost" id="davSaveBtn">保存 WebDAV 配置</button>
<button class="ghost" id="davTestBtn">测试连接</button>
<button class="primary" id="davUploadBtn">上传云备份（用上方备份密码加密）</button>
<button class="primary" id="davRestoreBtn">从云端恢复（输入上方备份密码）</button>
<div class="note" style="margin-top:8px">两个密码别搞混：WebDAV 应用密码是登录网盘用的；备份密码是加密备份文件用的，恢复时要输对。</div>
</div>
<div class="card note">换订阅、换设备、清缓存后：打开本页，粘贴备份文本、输入密码、点导入，各网盘就不用重新扫码登录了。
导入前会自动留一份当前状态的回滚副本在本机。TG、人人等靠登录流程维持的会话不在备份范围内。</div>
<script>
var $=function(id){return document.getElementById(id)};
function msg(t){$('msg').textContent=t}
function loadStatus(){
fetch('/merged/cookie-backup/status').then(function(r){return r.json()}).then(function(j){
var html='';
(j.data||[]).forEach(function(p){
html+='<div class="row"><div>'+p.name+'</div><span class="badge'+(p.has?' on':'')+'">'
+(p.has?'已保存':'未登录')+'</span></div>';
});
if(j.updatedAt)html+='<div class="note" style="margin-top:8px">配置文件更新时间：'+j.updatedAt+'</div>';
$('status').innerHTML=html||'读取失败';
}).catch(function(e){$('status').textContent='读取失败：'+e});
}
loadStatus();
$('exportBtn').onclick=function(){
var pw=$('password').value;
if(pw.length<6){msg('密码至少 6 位');return}
msg('导出中…');
fetch('/merged/cookie-backup/export',{method:'POST',headers:{'content-type':'application/json'},
body:JSON.stringify({password:pw})}).then(function(r){return r.json()}).then(function(j){
if(j.code!==0){msg('导出失败：'+(j.message||''));return}
$('backupText').value=j.data.content;
$('copyBtn').style.display='block';
try{
var blob=new Blob([j.data.content],{type:'application/json'});
var a=document.createElement('a');a.href=URL.createObjectURL(blob);
a.download=j.data.filename;a.click();
}catch(e){}
msg('✅ 已导出 '+j.data.count+' 个平台的登录状态，文件已下载，文本也在上方框里。保存好文件和密码。');
}).catch(function(e){msg('导出失败：'+e)});
};
$('copyBtn').onclick=function(){
$('backupText').select();
try{document.execCommand('copy');msg('✅ 已复制备份文本')}catch(e){msg('复制失败，请长按文本框手动复制')}
};
$('importBtn').onclick=function(){
var pw=$('password').value;
var text=$('backupText').value.trim();
if(pw.length<6){msg('请输入备份时的密码');return}
if(!text){msg('请先粘贴备份文本');return}
if(!confirm('导入会覆盖当前各网盘登录状态，确定吗？'))return;
msg('导入中…');
fetch('/merged/cookie-backup/import',{method:'POST',headers:{'content-type':'application/json'},
body:JSON.stringify({password:pw,content:text})}).then(function(r){return r.json()}).then(function(j){
if(j.code!==0){msg('❌ 导入失败：'+(j.message||''));return}
msg('✅ 导入完成：'+j.data.restored.join('、')+'。回 App 刷新源即可使用，不用重新扫码。');
loadStatus();
}).catch(function(e){msg('导入失败：'+e)});
};
function davBody(extra){
var b={url:$('davUrl').value.trim(),username:$('davUser').value.trim(),
password:$('davPass').value,remotePath:$('davPath').value.trim()};
if(extra)for(var k in extra)b[k]=extra[k];
return b;
}
function davPost(path,body,doing){
msg(doing);
return fetch(path,{method:'POST',headers:{'content-type':'application/json'},
body:JSON.stringify(body)}).then(function(r){return r.json()});
}
fetch('/merged/cookie-backup/webdav').then(function(r){return r.json()}).then(function(j){
if(j.code!==0||!j.data)return;
$('davUrl').value=j.data.url||'';
$('davUser').value=j.data.username||'';
$('davPath').value=j.data.remotePath||'/uzn-cookie-backup.json';
if(j.data.hasPassword)$('davPass').placeholder='已保存应用密码，留空不改';
}).catch(function(e){});
$('davSaveBtn').onclick=function(){
davPost('/merged/cookie-backup/webdav/save',davBody(),'保存中…').then(function(j){
msg(j.code===0?'✅ WebDAV 配置已保存':'❌ 保存失败：'+(j.message||''));
if(j.code===0)$('davPass').value='';
}).catch(function(e){msg('保存失败：'+e)});
};
$('davTestBtn').onclick=function(){
davPost('/merged/cookie-backup/webdav/test',davBody(),'测试连接中…').then(function(j){
msg(j.code===0?'✅ 连接成功，账号和应用密码没问题':'❌ 连接失败：'+(j.message||''));
}).catch(function(e){msg('测试失败：'+e)});
};
$('davUploadBtn').onclick=function(){
var pw=$('password').value;
if(pw.length<6){msg('先在上方设置备份密码（至少 6 位），云备份用它加密');return}
davPost('/merged/cookie-backup/webdav/upload',davBody({backupPassword:pw}),'加密并上传中…').then(function(j){
if(j.code!==0){msg('❌ 上传失败：'+(j.message||''));return}
msg('✅ 云备份已上传（'+j.data.count+' 个平台），文件：'+j.data.remotePath);
}).catch(function(e){msg('上传失败：'+e)});
};
$('davRestoreBtn').onclick=function(){
var pw=$('password').value;
if(pw.length<6){msg('请输入备份时的备份密码');return}
if(!confirm('从云端恢复会覆盖当前各网盘登录状态，确定吗？'))return;
davPost('/merged/cookie-backup/webdav/restore',davBody({backupPassword:pw}),'从云端拉取并恢复中…').then(function(j){
if(j.code!==0){msg('❌ 恢复失败：'+(j.message||''));return}
msg('✅ 云端恢复完成：'+j.data.restored.join('、')+'。回 App 刷新源即可使用。');
loadStatus();
}).catch(function(e){msg('恢复失败：'+e)});
};
</script></body></html>`;

async function makeEncryptedCookieBackup(password) {
    const all = await readAllCookies();
    const platforms = {};
    let count = 0;
    for (const p of COOKIE_PLATFORMS) {
        if (cookiePlatformHas(p, all[p.id])) { platforms[p.id] = all[p.id]; count++; }
    }
    if (!count) throw new Error('当前没有任何已保存的登录状态，先去通用配置扫码登录');
    const content = encryptCookieBackup(
        { createdAt: new Date().toISOString(), platforms }, password);
    return { content, count };
}
async function applyCookieBackup(backup) {
    // Rollback copy of the current state (same on-device trust level
    // as douer's own db.json, which stores these values in plain).
    try {
        const current = await readAllCookies();
        writeJsonFile('cookie-backup-rollback.json',
            { createdAt: new Date().toISOString(), platforms: current });
    } catch (e) { /* rollback is best-effort */ }
    const restored = [];
    const failed = [];
    for (const p of COOKIE_PLATFORMS) {
        if (!(p.id in backup.platforms)) continue;
        try {
            await writeCookiePlatform(p, backup.platforms[p.id]);
            restored.push(p.name);
        } catch (e) { failed.push(p.name); }
    }
    return { restored, failed };
}

// ---------- WebDAV cloud backup of the encrypted cookie backup ----------
// Config (server/account/app-password) lives in the runtime data dir
// only, never in the repo, and the password is never echoed back or
// logged. Only the scrypt+AES-256-GCM encrypted backup is uploaded;
// plaintext cookies never leave the device.
function webdavConfig() {
    const c = readJsonFile('webdav-config.json', {});
    return {
        url: typeof c.url === 'string' ? c.url : '',
        username: typeof c.username === 'string' ? c.username : '',
        password: typeof c.password === 'string' ? c.password : '',
        remotePath: typeof c.remotePath === 'string' && c.remotePath
            ? c.remotePath : '/uzn-cookie-backup.json',
    };
}
function mergeWebdavInput(body) {
    // Page fields win when filled; blank password keeps the saved one.
    const saved = webdavConfig();
    const pick = (v, fallback) => (typeof v === 'string' && v.trim() ? v.trim() : fallback);
    return {
        url: pick(body && body.url, saved.url),
        username: pick(body && body.username, saved.username),
        password: body && typeof body.password === 'string' && body.password
            ? body.password : saved.password,
        remotePath: pick(body && body.remotePath, saved.remotePath),
    };
}
function webdavTarget(cfg) {
    let base;
    try { base = new URL(cfg.url); }
    catch (e) { throw new Error('WebDAV 服务器地址格式不对'); }
    const local = base.hostname === '127.0.0.1' || base.hostname === 'localhost';
    if (base.protocol !== 'https:' && !(local && base.protocol === 'http:')) {
        throw new Error('WebDAV 地址必须用 https，http 会明文传账号密码，已拒绝');
    }
    if (!cfg.username || !cfg.password) {
        throw new Error('请先填写 WebDAV 账号和应用密码');
    }
    const rel = String(cfg.remotePath || '/uzn-cookie-backup.json')
        .replace(/^\/+/, '');
    if (!rel || rel.includes('..')) throw new Error('云端文件路径不对');
    const basePath = base.pathname.endsWith('/') ? base.pathname : base.pathname + '/';
    const filePath = basePath + rel.split('/').map(encodeURIComponent).join('/');
    return { base, filePath, rel };
}
function webdavRequest(cfg, method, filePath, bodyBuf) {
    const { base } = webdavTarget(cfg);
    const auth = Buffer.from(cfg.username + ':' + cfg.password, 'utf8').toString('base64');
    const lib = base.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
        const req = lib.request({
            protocol: base.protocol, hostname: base.hostname,
            port: base.port || undefined, path: filePath, method,
            headers: {
                authorization: 'Basic ' + auth,
                'user-agent': 'merged-cookie-backup',
                ...(method === 'PROPFIND' ? { depth: '0' } : {}),
                ...(bodyBuf ? {
                    'content-type': 'application/json',
                    'content-length': bodyBuf.length,
                } : {}),
            },
            timeout: 20000,
        }, (resp) => {
            const chunks = [];
            resp.on('data', (c) => chunks.push(c));
            resp.on('end', () => resolve({
                status: resp.statusCode, body: Buffer.concat(chunks),
            }));
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
        if (bodyBuf) req.write(bodyBuf);
        req.end();
    });
}
function webdavError(status, what) {
    if (status === 401 || status === 403) {
        return what + '失败：账号或应用密码不对（坚果云要用应用密码，不是登录密码）';
    }
    if (status === 404) return what + '失败：云端路径不存在';
    if (status === 507) return what + '失败：云盘空间不足';
    return what + '失败：服务器返回 ' + status;
}
async function webdavCall(cfg, method, filePath, bodyBuf, what) {
    let r;
    try {
        r = await webdavRequest(cfg, method, filePath, bodyBuf);
    } catch (e) {
        if (e && e.message === 'timeout') throw new Error(what + '失败：连接超时，检查网络或服务器地址');
        throw new Error(what + '失败：连不上服务器（' + (e && e.code ? e.code : '网络错误') + '）');
    }
    return r;
}

async function handleCookieBackup(req, res, pathname) {
    if (pathname === '/merged/cookie-backup' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8',
            'content-length': Buffer.byteLength(COOKIE_BACKUP_HTML) });
        res.end(COOKIE_BACKUP_HTML);
        return true;
    }
    if (pathname === '/merged/cookie-backup/status' && req.method === 'GET') {
        const all = await readAllCookies();
        let updatedAt = '';
        try {
            const st = fs.statSync(path.join(baseNodePathGlobal, 'douer', 'default.db.json'));
            updatedAt = st.mtime.toISOString().replace('T', ' ').slice(0, 19);
        } catch (e) { /* ignore */ }
        sendJson(res, 200, { code: 0, updatedAt, data: COOKIE_PLATFORMS.map((p) => ({
            id: p.id, name: p.name, has: cookiePlatformHas(p, all[p.id]),
        })) });
        return true;
    }
    if (pathname === '/merged/cookie-backup/export' && req.method === 'POST') {
        let body = {};
        try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch (e) { /* ignore */ }
        const password = String(body.password || '');
        if (password.length < 6) {
            sendJson(res, 200, { code: 1, message: '密码至少 6 位' });
            return true;
        }
        let made;
        try { made = await makeEncryptedCookieBackup(password); }
        catch (e) {
            sendJson(res, 200, { code: 1, message: e.message });
            return true;
        }
        const { content, count } = made;
        const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        sendJson(res, 200, { code: 0, data: {
            filename: 'cookie-backup-' + stamp + '.json', content, count,
        } });
        return true;
    }
    if (pathname === '/merged/cookie-backup/import' && req.method === 'POST') {
        let body = {};
        try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch (e) { /* ignore */ }
        const password = String(body.password || '');
        let backup;
        try {
            backup = decryptCookieBackup(body.content, password);
        } catch (e) {
            // Wrong password / corrupt file: nothing is written.
            sendJson(res, 200, { code: 1, message: e.message });
            return true;
        }
        const { restored, failed } = await applyCookieBackup(backup);
        if (!restored.length) {
            sendJson(res, 200, { code: 1, message: '备份里没有可导入的平台' });
            return true;
        }
        sendJson(res, 200, { code: 0, data: { restored, failed } });
        return true;
    }
    if (pathname === '/merged/cookie-backup/webdav' && req.method === 'GET') {
        const cfg = webdavConfig();
        sendJson(res, 200, { code: 0, data: {
            url: cfg.url, username: cfg.username,
            remotePath: cfg.remotePath, hasPassword: !!cfg.password,
        } });
        return true;
    }
    if (pathname.startsWith('/merged/cookie-backup/webdav/') && req.method === 'POST') {
        let body = {};
        try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch (e) { /* ignore */ }
        const cfg = mergeWebdavInput(body);
        const action = pathname.slice('/merged/cookie-backup/webdav/'.length);
        try {
            if (action === 'save') {
                webdavTarget(cfg); // validate before saving
                writeJsonFile('webdav-config.json', cfg);
                sendJson(res, 200, { code: 0, data: { saved: true } });
                return true;
            }
            const { filePath, rel } = webdavTarget(cfg);
            if (action === 'test') {
                // Probe the WebDAV root, not the backup file's parent
                // (which may not exist yet; upload creates it).
                const dirPath = filePath.slice(0, filePath.length
                    - rel.split('/').map(encodeURIComponent).join('/').length);
                const r = await webdavCall(cfg, 'PROPFIND', dirPath, null, '测试连接');
                if (r.status === 207 || r.status === 200) {
                    writeJsonFile('webdav-config.json', cfg);
                    sendJson(res, 200, { code: 0, data: { ok: true } });
                } else {
                    sendJson(res, 200, { code: 1, message: webdavError(r.status, '测试连接') });
                }
                return true;
            }
            if (action === 'upload') {
                const backupPassword = String(body.backupPassword || '');
                if (backupPassword.length < 6) {
                    sendJson(res, 200, { code: 1, message: '备份密码至少 6 位' });
                    return true;
                }
                const made = await makeEncryptedCookieBackup(backupPassword);
                let r = await webdavCall(cfg, 'PUT', filePath,
                    Buffer.from(made.content, 'utf8'), '上传云备份');
                if (r.status === 404 || r.status === 409) {
                    // Parent directory missing: create each level, retry once.
                    const parts = rel.split('/').slice(0, -1);
                    let cur = filePath.slice(0, filePath.length
                        - rel.split('/').map(encodeURIComponent).join('/').length);
                    for (const part of parts) {
                        cur += encodeURIComponent(part) + '/';
                        await webdavCall(cfg, 'MKCOL', cur, null, '上传云备份');
                    }
                    r = await webdavCall(cfg, 'PUT', filePath,
                        Buffer.from(made.content, 'utf8'), '上传云备份');
                }
                if (r.status >= 200 && r.status < 300) {
                    writeJsonFile('webdav-config.json', cfg);
                    sendJson(res, 200, { code: 0, data: {
                        count: made.count, remotePath: '/' + rel,
                    } });
                } else {
                    sendJson(res, 200, { code: 1, message: webdavError(r.status, '上传云备份') });
                }
                return true;
            }
            if (action === 'restore') {
                const backupPassword = String(body.backupPassword || '');
                const r = await webdavCall(cfg, 'GET', filePath, null, '从云端恢复');
                if (r.status === 404) {
                    sendJson(res, 200, { code: 1, message: '云端还没有备份文件，先上传一次云备份' });
                    return true;
                }
                if (r.status < 200 || r.status >= 300) {
                    sendJson(res, 200, { code: 1, message: webdavError(r.status, '从云端恢复') });
                    return true;
                }
                let backup;
                try {
                    backup = decryptCookieBackup(r.body.toString('utf8'), backupPassword);
                } catch (e) {
                    sendJson(res, 200, { code: 1, message: e.message });
                    return true;
                }
                const { restored, failed } = await applyCookieBackup(backup);
                if (!restored.length) {
                    sendJson(res, 200, { code: 1, message: '云端备份里没有可导入的平台' });
                    return true;
                }
                writeJsonFile('webdav-config.json', cfg);
                sendJson(res, 200, { code: 0, data: { restored, failed } });
                return true;
            }
        } catch (e) {
            sendJson(res, 200, { code: 1, message: e.message });
            return true;
        }
    }
    return false;
}

async function handleMerged(req, res, pathname) {
    if (pathname.startsWith('/merged/ai-settings')) {
        if (await handleAiSettings(req, res, pathname)) return;
    }
    if (pathname.startsWith('/merged/cookie-backup')) {
        if (await handleCookieBackup(req, res, pathname)) return;
    }
    if (pathname === '/merged/deleted-sites' && req.method === 'GET') {
        sendJson(res, 200, { code: 0, data: [...deletedSiteKeys()] });
        return;
    }
    if (pathname === '/merged/delete-site' && req.method === 'POST') {
        let body = {};
        try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch (e) { /* ignore */ }
        const key = String(body.key || '');
        if (!key) { sendJson(res, 400, { code: 1, message: 'key required' }); return; }
        const set = deletedSiteKeys();
        set.add(key);
        writeJsonFile('deleted-sites.json', [...set]);
        sendJson(res, 200, { code: 0, data: [...set] });
        return;
    }
    if (pathname === '/merged/restore-sites' && req.method === 'POST') {
        let body = {};
        try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch (e) { /* ignore */ }
        let set = deletedSiteKeys();
        if (body.key) set.delete(String(body.key)); else set = new Set();
        writeJsonFile('deleted-sites.json', [...set]);
        sendJson(res, 200, { code: 0, data: [...set] });
        return;
    }
    sendJson(res, 404, { code: 1, message: 'not found' });
}

async function disabledSiteKeys() {
    // douer 通用配置 站源管理 saves enable toggles to /website/sites/list;
    // honour them for every package's sites, not just douer's.
    try {
        const r = await capture(subs.douer.handle, '/website/sites/list', 5000);
        const j = JSON.parse(r.body);
        const list = Array.isArray(j.data) ? j.data : [];
        return new Set(list.filter((i) => i && i.enable === false).map((i) => i.key));
    } catch (e) { return new Set(); }
}

function learnFromConfig(name, cfg) {
    for (const section of ['video', 'read', 'comic', 'music', 'pan']) {
        const sites = (cfg[section] && cfg[section].sites) || [];
        for (const site of sites) {
            const m = site && typeof site.api === 'string' && site.api.match(/^\/spider\/([^/]+)/);
            if (m && !segmentOwner[m[1]]) segmentOwner[m[1]] = name;
        }
    }
}

// Capture a sub-bundle config, tolerating a sub that is not up yet
// (degraded startup): missing subs contribute an empty config so
// /config never comes back empty while others are available.
async function captureCfg(name, urlPath) {
    const handle = subs[name] && subs[name].handle;
    if (!handle) return { body: JSON.stringify({ video: { sites: [] } }) };
    try { return await capture(handle, urlPath, 10000); }
    catch (e) {
        console.error('[merged] capture', name, urlPath, 'failed:', e && e.message);
        return { body: JSON.stringify({ video: { sites: [] } }) };
    }
}

async function handleConfig(req, res) {
    try {
        const [d, x, c, disabled] = await Promise.all([
            captureCfg('douer', '/config'),
            captureCfg('xptv', '/config'),
            captureCfg('catpaw', '/config'),
            disabledSiteKeys().catch(() => new Set()),
        ]);
        const dCfg = JSON.parse(d.body), xCfg = JSON.parse(x.body), cCfg = JSON.parse(c.body);
        learnFromConfig('douer', dCfg);
        learnFromConfig('xptv', xCfg);
        learnFromConfig('catpaw', cCfg);
        const filter = new Set([...deletedSiteKeys(), ...disabled]);
        const merged = mergeConfigJson(dCfg, xCfg, cCfg, filter);
        const body = JSON.stringify(merged);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
        res.end(body);
    } catch (e) {
        console.error('[merged] /config merge failed:', e && e.message);
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(e && e.message || e) }));
    }
}

async function handleFullConfig(req, res) {
    // douer's 通用配置 站源管理 table reads /full-config; it must list
    // every package's sites (incl. disabled ones), minus dropped/deleted.
    try {
        const [d, x, c] = await Promise.all([
            captureCfg('douer', '/full-config'),
            captureCfg('xptv', '/full-config'),
            captureCfg('catpaw', '/config'),
        ]);
        const dCfg = JSON.parse(d.body), xCfg = JSON.parse(x.body), cCfg = JSON.parse(c.body);
        learnFromConfig('douer', dCfg);
        learnFromConfig('xptv', xCfg);
        learnFromConfig('catpaw', cCfg);
        const merged = mergeConfigJson(dCfg, xCfg, cCfg, deletedSiteKeys());
        const body = JSON.stringify(merged);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
        res.end(body);
    } catch (e) {
        console.error('[merged] /full-config merge failed:', e && e.message);
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(e && e.message || e) }));
    }
}

function dispatch(req, res) {
    if (!subsReady) {
        // Hold the request until sub-bundles are up (seed fetch + start
        // is capped well under this), instead of 503 which the client
        // reads as an empty source. On timeout, fall through to the
        // degraded handlers: /config still returns whatever subs are
        // available rather than an empty list.
        waitReady(15000).then(() => {
            try { dispatchReady(req, res); }
            catch (e) {
                try {
                    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ error: String(e && e.message || e) }));
                } catch (_) { /* socket already gone */ }
            }
        });
        return;
    }
    dispatchReady(req, res);
}

function dispatchReady(req, res) {
    try {
        const pathname = String(req.url || '/').split('?')[0];
        if (pathname === '/config') {
            handleConfig(req, res);
            return;
        }
        if (pathname === '/full-config') {
            handleFullConfig(req, res);
            return;
        }
        if (pathname.startsWith('/merged/')) {
            handleMerged(req, res, pathname);
            return;
        }
        if (pathname === '/web' || pathname === '/check') {
            subs.catpaw.handle(req, res);
            return;
        }
        if ((pathname === '/website' || pathname === '/website/') && req.method === 'GET') {
            handleWebsiteRoot(req, res);
            return;
        }
        if (pathname === '/website' || pathname === '/website/'
            || pathname.startsWith('/website/')) {
            subs.douer.handle(req, res);
            return;
        }
        if (/^\/spider\/baseset\/\d+\/(home|category|detail|play)$/.test(pathname)
            && req.method === 'POST') {
            handleBaseset(req, res, pathname);
            return;
        }
        if (pathname === '/t4' || pathname === '/uz' || pathname === '/index.js.md5') {
            // douer subscription endpoints advertised in 通用配置
            subs.douer.handle(req, res);
            return;
        }
        if (pathname === '/homepage' && req.method === 'GET') {
            // douer CatPawPlay 首页 + merge-layer 🧹 AI助手 button.
            handleHomepage(req, res);
            return;
        }
        if (pathname.startsWith('/homepage/') || pathname === '/search-suggest') {
            // douer page routes advertised in its /config (homePageUrl,
            // searchSuggestionUrl); /homepage JS POSTs to /homepage/open.
            // Neither XPTV nor catpaw registers these paths.
            subs.douer.handle(req, res);
            return;
        }
        if (pathname === '/spider/mergedwebsite/7/web') { handleWebsiteRoot(req, res, '/website'); return; }
        if (pathname === '/spider/mergedai/7/web') { handleAiSettings(req, res, '/merged/ai-settings'); return; }
        if (pathname === '/spider/mergedcookie/7/web') { handleCookieBackup(req, res, '/merged/cookie-backup'); return; }
        const m = pathname.match(/^\/spider\/([^/]+)/);
        if (m) {
            let seg = m[1];
            try { seg = decodeURIComponent(seg); } catch (e) { /* keep raw */ }
            // Unknown segments are douer dynamic sites added in 通用配置
            // (本地JS/外部猫源/Emby/Alist/CMS) after startup learning.
            const owner = segmentOwner[seg] || 'douer';
            const actionM = pathname.match(/^\/spider\/[^/]+\/\d+\/(category|search|detail)$/);
            if (actionM && req.method === 'POST' && seg !== 'aiassistant' && seg !== 'baseset') {
                const settings = aiSettings();
                const enabled = actionM[1] === 'detail' ? settings.detailClean : settings.searchClean;
                if (enabled) {
                    handleSpiderClean(req, res, owner, actionM[1]);
                    return;
                }
            }
            subs[owner].handle(req, res);
            return;
        }
        subs.xptv.handle(req, res);
    } catch (e) {
        console.error('[merged] dispatch failed:', e && e.message);
        try {
            if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: String(e && e.message || e) }));
        } catch (_) { /* socket already gone */ }
    }
}

async function learnSegments() {
    for (const name of ['douer', 'xptv', 'catpaw']) {
        try {
            const r = await capture(subs[name].handle, '/config');
            const cfg = JSON.parse(r.body);
            for (const section of ['video', 'read', 'comic', 'music', 'pan']) {
                const sites = (cfg[section] && cfg[section].sites) || [];
                for (const site of sites) {
                    const m = site && typeof site.api === 'string' && site.api.match(/^\/spider\/([^/]+)/);
                    if (m && !segmentOwner[m[1]]) segmentOwner[m[1]] = name;
                }
            }
        } catch (e) {
            console.error('[merged] learnSegments failed for', name, e && e.message);
        }
    }
}

// One-time pre-install of douer's source-repository sites: fetch the
// seed archive and extract it into <data>/douer/custom-spiders before
// the douer sub-bundle starts (it loads local JS sites at startup).
// Existing files are never overwritten. Returns true when seeding ran
// this start (marker was absent), so Apple Music / Alist defaults are
// seeded exactly once too and later user deletions stick.
function fetchText(urlStr, redirects, timeoutMs) {
    const budget = timeoutMs || 8000;
    return new Promise((resolve, reject) => {
        let u;
        try { u = new URL(urlStr); } catch (e) { reject(e); return; }
        const lib = u.protocol === 'http:' ? http : https;
        const req = lib.get({
            hostname: u.hostname,
            port: u.port || (u.protocol === 'http:' ? 80 : 443),
            path: u.pathname + u.search,
            headers: { 'user-agent': 'CatPaw-merged-seed' },
            timeout: budget,
        }, (resp) => {
            if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location
                && (redirects || 0) < 5) {
                resp.resume();
                resolve(fetchText(new URL(resp.headers.location, u).toString(), (redirects || 0) + 1, budget));
                return;
            }
            const chunks = [];
            resp.on('data', (c) => chunks.push(c));
            resp.on('end', () => {
                if (resp.statusCode < 200 || resp.statusCode >= 300) {
                    reject(new Error('HTTP ' + resp.statusCode));
                    return;
                }
                resolve(Buffer.concat(chunks).toString('utf8'));
            });
        });
        // Hard deadline, not just socket inactivity: a slow-drip
        // response must not hold startup open.
        const deadline = setTimeout(
            () => req.destroy(new Error('fetch deadline ' + budget + 'ms')), budget);
        req.on('timeout', () => req.destroy(new Error('fetch timeout')));
        req.on('error', (e) => { clearTimeout(deadline); reject(e); });
        req.on('close', () => clearTimeout(deadline));
    });
}

async function seedDouerCustomSpiders(baseNodePath) {
    const douerDir = path.join(baseNodePath, 'douer');
    const marker = path.join(douerDir, DOUER_SEED_MARKER);
    try {
        if (fs.existsSync(marker)) return false;
        // Race both mirrors in parallel with an ~8s total budget.
        // Sequential 30s tries blocked startup for up to a minute on
        // device (raw slow/blocked), during which /config 503'd and
        // the client showed an empty source. On failure we start
        // degraded (配置+XPTV+ONE) and retry seeding next start;
        // the marker is only written after a successful seed.
        const seedB64 = await new Promise((resolve, reject) => {
            let pending = DOUER_SEED_URLS.length;
            let lastErr = null;
            for (const url of DOUER_SEED_URLS) {
                fetchText(url, 0, 8000).then((raw) => {
                    const text = raw.trim();
                    if (text.length <= 100000) throw new Error('seed too small: ' + text.length);
                    resolve(text);
                }).catch((e) => {
                    lastErr = e;
                    if (--pending === 0) {
                        reject(new Error('seed fetch failed: '
                            + (lastErr && lastErr.message || lastErr)));
                    }
                });
            }
        });
        // Seed archive: gzipped JSON {filename: source} (tar mangles the
        // Chinese filenames, so a plain JSON map is used instead).
        const files = JSON.parse(zlib.gunzipSync(
            Buffer.from(seedB64, 'base64')).toString('utf8'));
        const destDir = path.join(douerDir, 'custom-spiders');
        fs.mkdirSync(destDir, { recursive: true });
        let count = 0;
        for (const [name, source] of Object.entries(files)) {
            const base = path.basename(name);
            if (!base || !base.endsWith('.js') || typeof source !== 'string') continue;
            // Dropped at the user's request; skip even if a stale mirror
            // still serves the old seed archive containing them.
            if (base === '蒙太奇.js' || base === '粉猪.js') continue;
            const dest = path.join(destDir, base);
            if (!fs.existsSync(dest)) fs.writeFileSync(dest, source, 'utf8');
            count++;
        }
        if (count < 50) throw new Error('seed incomplete: ' + count);
        fs.writeFileSync(marker, JSON.stringify({ seededAt: new Date().toISOString(), files: count }));
        console.log('[merged] douer custom-spiders seeded:', count);
        return true;
    } catch (e) {
        console.error('[merged] douer seed failed (retry next start):', e && e.message);
        return false;
    }
}

// Restore old douer defaults that the new version dropped: Apple Music
// webpage (site + /homepage button) and the default Alist library.
// Only fills empty settings, and only on the seeding start.
async function seedDouerDefaults() {
    try {
        const r = await capture(subs.douer.handle, '/website/baseset/config');
        const j = JSON.parse(r.body);
        const pages = (j.data && j.data.webPages) || [];
        if (!pages.length) {
            await captureReq(subs.douer.handle, 'PUT', '/website/baseset/config',
                { 'content-type': 'application/json' },
                Buffer.from(JSON.stringify({ webPages: [{ name: 'Apple Music', url: 'https://am-4u2.pages.dev/' }] }), 'utf8'),
                10000);
        }
    } catch (e) { console.error('[merged] Apple Music seed failed:', e && e.message); }
    try {
        const r = await capture(subs.douer.handle, '/website/alist-video/setting');
        const j = JSON.parse(r.body);
        const servers = (j.data && j.data.servers) || [];
        if (!servers.length) {
            await captureReq(subs.douer.handle, 'PUT', '/website/alist-video/setting',
                { 'content-type': 'application/json' },
                Buffer.from(JSON.stringify({ servers: [{
                    id: 'alist_default', name: '亿苯正经的Alist库',
                    server: 'https://pan.lm379.cn', username: '', password: '', token: '', otpCode: '',
                }] }), 'utf8'),
                10000);
        }
    } catch (e) { console.error('[merged] Alist seed failed:', e && e.message); }
}

async function start(config) {
    if (started) {
        try { await stop(); } catch (e) { /* ignore */ }
    }
    const realFactory = globalThis.catServerFactory;
    const savedNodePath = process.env.NODE_PATH;
    const savedDevPort = process.env.DEV_HTTP_PORT;
    const baseNodePath = savedNodePath || '.';
    baseNodePathGlobal = baseNodePath;
    // Start the outer server FIRST so its real port is known before the
    // sub-bundles start: they capture server.address() into the absolute
    // URLs they hand the client (config pages, danmu, proxy links).
    armReady();
    outerServer = typeof realFactory === 'function' ? realFactory(dispatch) : http.createServer(dispatch);
    const port = savedDevPort || 0;
    if (outerServer && typeof outerServer.listen === 'function') {
        await new Promise((resolve) => {
            let done = false;
            const finish = () => { if (!done) { done = true; resolve(); } };
            try {
                outerServer.listen({ port, host: '127.0.0.1' }, finish);
            } catch (e) {
                finish();
            }
            // Host factories may already be listening or never call back.
            const deadline = Date.now() + 5000;
            const poll = () => {
                if (done) return;
                if (outerAddress().port > 0 || Date.now() > deadline) { finish(); return; }
                setTimeout(poll, 50);
            };
            poll();
        });
        try {
            const addr = outerServer.address && outerServer.address();
            console.log('[merged] listening', addr ? (addr.address + ':' + addr.port) : port);
        } catch (e) { /* ignore */ }
    }
    // Sub-bundles must not bind the dev port (their servers are fake anyway,
    // but keep their listen options at port 0).
    delete process.env.DEV_HTTP_PORT;
    const douerSeeded = await seedDouerCustomSpiders(baseNodePath);
    try {
        // A failing sub must not take the whole source down: start
        // each independently and serve whatever came up.
        try {
            await startSub('douer', config, baseNodePath);
            if (douerSeeded) await seedDouerDefaults();
        } catch (e) { console.error('[merged] douer start failed:', e && e.message); }
        try { await startSub('xptv', config, baseNodePath); }
        catch (e) { console.error('[merged] xptv start failed:', e && e.message); }
        try { await startSub('catpaw', config, baseNodePath); }
        catch (e) { console.error('[merged] catpaw start failed:', e && e.message); }
        await learnSegments();
    } finally {
        globalThis.catServerFactory = realFactory;
        if (savedDevPort === undefined) delete process.env.DEV_HTTP_PORT;
        else process.env.DEV_HTTP_PORT = savedDevPort;
        // Leave NODE_PATH at the XPTV subdir: XPTV routes read NODE_PATH at
        // request time; catpaw only used it at start (db path captured).
        process.env.NODE_PATH = path.join(baseNodePath, 'xptv');
    }
    markReady();
    started = true;
    return outerServer;
}

async function stop() {
    started = false;
    armReady();
    if (outerServer) {
        try { outerServer.close(() => {}); } catch (e) { /* ignore */ }
        outerServer = null;
    }
    for (const name of ['douer', 'catpaw', 'xptv']) {
        try {
            const r = subs[name].bundle.stop && subs[name].bundle.stop();
            if (r && typeof r.then === 'function') await r;
        } catch (e) { /* ignore */ }
        subs[name].handle = null;
        subs[name].server = null;
    }
}

module.exports = { start, stop };
