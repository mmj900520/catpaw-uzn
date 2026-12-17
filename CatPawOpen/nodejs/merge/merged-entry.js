'use strict';
/*
 * Merged CatPaw package: XPTV bundle + catpaw-uzn bundle (with ONE spider)
 * + lmentor bundle (Darklessing/catvod) in a single index.js, so the
 * client only needs one index.js.md5 address.
 *
 * How it works:
 * - Each sub-bundle is embedded in its own module scope below.
 * - During sub-bundle start, globalThis.catServerFactory is replaced with a
 *   fake factory that captures the fastify request handler and returns a
 *   fake http.Server (no real port is bound).
 * - The merged package then creates ONE real server through the host's
 *   original catServerFactory and dispatches:
 *     /config                 -> merged JSON from all three sub-bundles
 *     /spider/<seg>/*         -> owner recorded from each sub-bundle's own
 *                                /config at start (handles lmentor's dynamic
 *                                emby/alist/webdav segment names)
 *     /web, /check            -> catpaw
 *     /website                -> lmentor config page (its generated URL)
 *     /website/               -> XPTV config data (its generated URL)
 *     /website/*              -> lmentor
 *     everything else         -> XPTV
 * - Each sub-bundle gets its own NODE_PATH subdirectory so their db.json
 *   files do not overwrite each other, and is started with its OWN embedded
 *   vendor config: the three configs share keys (sites/pans/danmu/alist...)
 *   with different values, so one merged config cannot serve all three.
 *
 * Title cleaning: category/search/detail responses from every spider pass
 * through a local-rule title cleaner (ad words, URLs, promo brackets,
 * quality/version tags). Optional AI cleaning uses a user-supplied
 * OpenAI-compatible endpoint/key from the 标题清洗 settings page
 * (/titleclean, also a site in /config); no key is built in, and any AI
 * failure falls back to the local result.
 *
 * This file is a template: build.cjs replaces the bundle/config placeholders.
 */
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { Writable } = require('stream');

function loadBundle(factory) {
    const m = { exports: {} };
    factory(m, m.exports, require, __filename, __dirname);
    return m.exports;
}

const catpawBundle = loadBundle(function (module, exports, require, __filename, __dirname) {
/*__CATPAW_BUNDLE__*/
});

const xptvBundle = loadBundle(function (module, exports, require, __filename, __dirname) {
/*__XPTV_BUNDLE__*/
});

const lmentorBundle = loadBundle(function (module, exports, require, __filename, __dirname) {
/*__LMENTOR_BUNDLE__*/
});

const embeddedConfigs = {
    catpaw: /*__CATPAW_CONFIG__*/ null,
    xptv: /*__XPTV_CONFIG__*/ null,
    lmentor: /*__LMENTOR_CONFIG__*/ null,
};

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
            if (cb) cb(null, 'http://127.0.0.1:0');
        });
        return this;
    }
    address() {
        return { address: '127.0.0.1', family: 'IPv4', port: 0 };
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
    catpaw: { bundle: catpawBundle, handle: null, server: null },
    xptv: { bundle: xptvBundle, handle: null, server: null },
    lmentor: { bundle: lmentorBundle, handle: null, server: null },
};
// spider segment -> owner name, rebuilt from sub /config responses
let segmentOwners = {};
let outerServer = null;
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
    if (result && typeof result.then === 'function') await result;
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

// Invoke a fastify handler with a mock GET request and capture the response.
function capture(handle, urlPath, timeoutMs) {
    return new Promise((resolve, reject) => {
        const socket = new net.Socket();
        Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' });
        Object.defineProperty(socket, 'remotePort', { value: 0 });
        const req = new http.IncomingMessage(socket);
        req.method = 'GET';
        req.url = urlPath;
        req.headers = { host: '127.0.0.1' };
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
            const body = sep >= 0 ? raw.slice(sep + 4) : raw;
            resolve({ statusCode: res.statusCode, headers: res.getHeaders(), body: body.toString('utf8') });
        });
        res.on('error', (e) => { clearTimeout(timer); reject(e); });
        req.push(null);
        try {
            handle(req, res);
        } catch (e) {
            clearTimeout(timer);
            reject(e);
        }
    });
}

function mergeConfigJson(parts) {
    // parts: [{name, cfg}] in priority order; first part wins key conflicts
    const out = {};
    for (const { cfg } of parts) {
        for (const k of Object.keys(cfg || {})) {
            if (!(k in out)) out[k] = cfg[k];
        }
    }
    for (const section of ['video', 'read', 'comic', 'music', 'pan']) {
        const sites = [];
        const usedKeys = new Set();
        for (const { name, cfg } of parts) {
            const list = (cfg[section] && cfg[section].sites) || [];
            for (const site of list) {
                if (!site) continue;
                const copy = Object.assign({}, site);
                if (usedKeys.has(copy.key)) copy.key = copy.key + '_' + name;
                usedKeys.add(copy.key);
                sites.push(copy);
            }
        }
        const base = parts.map((p) => p.cfg[section]).find((v) => v) || {};
        out[section] = Object.assign({}, base, { sites });
    }
    if (!out.color || (Array.isArray(out.color) && out.color.length === 0)) {
        const withColor = parts.map((p) => p.cfg.color).find((c) => c && c.length);
        out.color = withColor || [];
    }
    return out;
}

function recordSegments(name, cfg) {
    for (const section of ['video', 'read', 'comic', 'music', 'pan']) {
        const list = (cfg[section] && cfg[section].sites) || [];
        for (const site of list) {
            const m = site && typeof site.api === 'string' && site.api.match(/^\/spider\/([^/]+)\//);
            if (m && !(m[1] in segmentOwners)) segmentOwners[m[1]] = name;
        }
    }
}

async function refreshSegmentOwners() {
    segmentOwners = {};
    // catpaw first so its segments win any overlap, then xptv, then lmentor
    for (const name of ['catpaw', 'xptv', 'lmentor']) {
        try {
            const r = await capture(subs[name].handle, '/config');
            recordSegments(name, JSON.parse(r.body));
        } catch (e) {
            console.error('[merged] segment scan failed for', name, e && e.message);
        }
    }
}

async function handleConfig(req, res) {
    try {
        const names = ['xptv', 'catpaw', 'lmentor'];
        const results = await Promise.all(names.map((n) => capture(subs[n].handle, '/config')));
        const parts = names.map((n, i) => ({ name: n, cfg: JSON.parse(results[i].body) }));
        segmentOwners = {};
        for (const name of ['catpaw', 'xptv', 'lmentor']) {
            recordSegments(name, parts.find((p) => p.name === name).cfg);
        }
        const merged = mergeConfigJson(parts);
        if (merged.video && Array.isArray(merged.video.sites) &&
            !merged.video.sites.some((s) => s && s.key === 'nodejs_titleclean')) {
            merged.video.sites.push({
                key: 'nodejs_titleclean', name: '🧹 标题清洗', type: 3,
                api: '/spider/titleclean/3', supportSearch: false,
            });
        }
        const body = JSON.stringify(merged);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
        res.end(body);
    } catch (e) {
        console.error('[merged] /config merge failed:', e && e.message);
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(e && e.message || e) }));
    }
}


// ---------------- title cleaning ----------------
const https = require('https');
let baseNodePathGlobal = '.';
const TITLECLEAN_DEFAULTS = {
    enabled: true,
    aiEnabled: true,
    apiBase: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-flash',
    apiKey: '',
};
let titleCleanCache = new Map();

function titleCleanSettingsPath() {
    return path.join(baseNodePathGlobal, 'titleclean.json');
}
function loadTitleCleanSettings() {
    try {
        const raw = fs.readFileSync(titleCleanSettingsPath(), 'utf8');
        return Object.assign({}, TITLECLEAN_DEFAULTS, JSON.parse(raw));
    } catch (e) {
        return Object.assign({}, TITLECLEAN_DEFAULTS);
    }
}
function saveTitleCleanSettings(settings) {
    const merged = Object.assign({}, TITLECLEAN_DEFAULTS, settings);
    fs.mkdirSync(baseNodePathGlobal, { recursive: true });
    fs.writeFileSync(titleCleanSettingsPath(), JSON.stringify(merged, null, 2));
    return merged;
}

const AD_KEYWORDS = [
    '最新地址', '永久地址', '防走丢', '发布页', '备用域名', '官方网站', '官网',
    '广告', '推广', '扫码', '公众号', '加微信', '微信号', 'QQ群', 'qq群',
    '下载APP', '下载app', '免费观看', '在线观看', '高清在线', '点击观看',
    '立即播放', '收藏本站', '加入收藏', '手机版', '电脑版', '备用站',
];
const TAG_WORDS = [
    '4K', '8K', '1080P', '1080p', '720P', '720p', '480P', '480p', '2160P', '2160p',
    'HD', 'FHD', 'UHD', 'BD', 'BluRay', 'WEB-DL', 'WEBRip', 'HDR', 'SDR',
    'TS', 'TC', 'CAM', '抢先版', '完整版', '未删减版', '删减版', '加长版',
    '导演剪辑版', '修复版', '高清版', '超清版', '蓝光版', '国语版', '中字版',
    '中英字幕', '双字', '内嵌字幕', '外挂字幕', '高清', '超清', '蓝光',
];

function cleanTitleLocal(input, allowEmpty) {
    if (typeof input !== 'string') return input;
    let t = input;
    // URLs and bare domains
    t = t.replace(/https?:\/\/[^\s\]】)）]+/gi, ' ');
    t = t.replace(/www\.[^\s\]】)）]+/gi, ' ');
    t = t.replace(/[a-z0-9][a-z0-9-]*\.(com|cn|net|org|io|me|tv|cc|xyz|top|vip|live|site|online|info|biz|app|pro|club|fun|icu|buzz|work|link|wang|ren|mobi|asia|gov|edu)(\.[a-z]{2})?(\/[^\s\]】)）]*)?/gi, ' ');
    // bracketed segments containing promo/ad content or quality tags
    t = t.replace(/[【\[(（]([^】\])）]{0,60})[】\])）]/g, (whole, inner) => {
        const s = inner.trim();
        if (!s) return ' ';
        if (AD_KEYWORDS.some((k) => s.includes(k))) return ' ';
        if (TAG_WORDS.some((k) => s === k || s.includes(k))) return ' ';
        if (/^(更新至|全\d+集|完结|第.+集|HD|4K)/.test(s) && s.length <= 8) return ' ';
        return whole;
    });
    // ad phrases anywhere
    for (const k of AD_KEYWORDS) t = t.split(k).join(' ');
    // standalone quality/version tags (word-ish boundaries)
    for (const k of TAG_WORDS) {
        const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        t = t.replace(new RegExp('(^|[\\s\\-_|·:：/\\\\])' + esc + '(?=$|[\\s\\-_|·:：/\\\\])', 'g'), '$1 ');
    }
    t = t.replace(/[【\[(（]\s*[】\])）]/g, ' ');
    t = t.replace(/\s+/g, ' ').trim();
    t = t.replace(/^[\s\-_|·:：,，.。/\\]+/, '').replace(/[\s\-_|·:：,，/\\]+$/, '').trim();
    return t || (allowEmpty ? '' : input.trim());
}

function cleanEpisodeName(name) {
    if (!name || /^(第?\d+[集话期]|EP?\d+|HD|4K)$/i.test(name.trim())) return name;
    const cleaned = cleanTitleLocal(name);
    return cleaned || name;
}

function cleanPlayUrl(playUrl) {
    if (typeof playUrl !== 'string' || !playUrl.includes('$')) return playUrl;
    return playUrl.split('$$$').map((line) =>
        line.split('#').map((ep) => {
            const idx = ep.indexOf('$');
            if (idx <= 0) return ep;
            return cleanEpisodeName(ep.slice(0, idx)) + ep.slice(idx);
        }).join('#')
    ).join('$$$');
}

function aiCleanTitles(titles, settings) {
    return new Promise((resolve) => {
        let url;
        try {
            url = new URL(settings.apiBase.replace(/\/+$/, '') + '/chat/completions');
        } catch (e) { resolve(null); return; }
        const payload = JSON.stringify({
            model: settings.model || 'glm-4-flash',
            temperature: 0,
            messages: [
                { role: 'system', content: '你是影视标题清洗器。去掉广告、网址、推广语、清晰度与版本标签，只保留作品本身标题。只输出 JSON 字符串数组，与输入等长同序，不要解释。' },
                { role: 'user', content: JSON.stringify(titles) },
            ],
        });
        const lib = url.protocol === 'http:' ? http : https;
        const req = lib.request({
            method: 'POST',
            hostname: url.hostname,
            port: url.port || (url.protocol === 'http:' ? 80 : 443),
            path: url.pathname + url.search,
            headers: {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
                authorization: 'Bearer ' + settings.apiKey,
            },
            timeout: 2500,
        }, (resp) => {
            const chunks = [];
            resp.on('data', (c) => chunks.push(c));
            resp.on('end', () => {
                try {
                    if (resp.statusCode < 200 || resp.statusCode >= 300) { resolve(null); return; }
                    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    const content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
                    const m = String(content || '').match(/\[[\s\S]*\]/);
                    const arr = JSON.parse(m ? m[0] : content);
                    if (!Array.isArray(arr) || arr.length !== titles.length) { resolve(null); return; }
                    resolve(arr.map((v, i) => (typeof v === 'string' && v.trim() && v.length <= titles[i].length + 10 ? v.trim() : null)));
                } catch (e) { resolve(null); }
            });
        });
        let settled = false;
        const done = (v) => { if (!settled) { settled = true; resolve(v); } };
        // hard deadline: socket timeout alone does not cover DNS/connect stalls
        setTimeout(() => { try { req.destroy(); } catch (e) {} done(null); }, 2500);
        req.on('timeout', () => { req.destroy(); done(null); });
        req.on('error', () => done(null));
        req.end(payload);
    });
}

async function cleanListJson(json, settings) {
    if (!json || !Array.isArray(json.list)) return json;
    const names = [];
    for (const item of json.list) {
        if (!item || typeof item !== 'object') continue;
        if (typeof item.vod_name === 'string' && item.vod_name) names.push(item.vod_name);
    }
    const localCleaned = new Map();
    for (const n of names) if (!localCleaned.has(n)) localCleaned.set(n, cleanTitleLocal(n));

    let aiResults = null;
    if (settings.aiEnabled && settings.apiKey) {
        const todo = [...localCleaned.keys()].filter((n) => !titleCleanCache.has(n)).slice(0, 80);
        if (todo.length) {
            aiResults = await aiCleanTitles(todo.map((n) => localCleaned.get(n)), settings).catch(() => null);
            if (aiResults) {
                todo.forEach((n, i) => {
                    if (aiResults[i]) titleCleanCache.set(n, aiResults[i]);
                });
                if (titleCleanCache.size > 2000) titleCleanCache = new Map([...titleCleanCache].slice(-1000));
            }
        }
    }
    for (const item of json.list) {
        if (!item || typeof item !== 'object') continue;
        if (typeof item.vod_name === 'string' && item.vod_name) {
            item.vod_name = titleCleanCache.get(item.vod_name) || localCleaned.get(item.vod_name) || item.vod_name;
        }
        if (typeof item.vod_remarks === 'string' && item.vod_remarks) {
            const r = cleanTitleLocal(item.vod_remarks, true);
            item.vod_remarks = r === item.vod_remarks.trim() ? item.vod_remarks : r;
        }
        if (typeof item.vod_play_url === 'string' && item.vod_play_url) {
            item.vod_play_url = cleanPlayUrl(item.vod_play_url);
        }
    }
    return json;
}

// Buffer a sub-bundle response, clean title fields in JSON list payloads,
// then send. Any failure sends the original bytes unchanged.
function interceptClean(req, res, handler, settings) {
    const chunks = [];
    let statusCode = 200;
    let headers = {};
    const origWriteHead = res.writeHead.bind(res);
    const origSetHeader = res.setHeader.bind(res);
    const origEnd = res.end.bind(res);
    res.writeHead = (code, hdrs) => {
        statusCode = code;
        if (hdrs) headers = Object.assign({}, headers, hdrs);
        return res;
    };
    res.setHeader = (k, v) => { headers[k] = v; return res; };
    res.write = (chunk, enc, cb) => {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof enc === 'string' ? enc : 'utf8'));
        if (typeof enc === 'function') enc();
        if (typeof cb === 'function') cb();
        return true;
    };
    let finished = false;
    res.end = (chunk, enc, cb) => {
        if (finished) return res;
        finished = true;
        if (chunk && typeof chunk !== 'function') {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof enc === 'string' ? enc : 'utf8'));
        }
        const callback = typeof chunk === 'function' ? chunk : (typeof enc === 'function' ? enc : cb);
        (async () => {
            let body = Buffer.concat(chunks);
            try {
                const mergedHeaders = Object.assign({}, res.getHeaders ? res.getHeaders() : {}, headers);
                headers = mergedHeaders;
                if (statusCode >= 200 && statusCode < 300 && body.length) {
                    const json = JSON.parse(body.toString('utf8'));
                    if (json && Array.isArray(json.list)) {
                        await cleanListJson(json, settings);
                        body = Buffer.from(JSON.stringify(json), 'utf8');
                    }
                }
            } catch (e) { /* keep original body */ }
            try {
                const outHeaders = {};
                for (const [k, v] of Object.entries(headers)) {
                    const lk = k.toLowerCase();
                    if (lk === 'content-length' || lk === 'transfer-encoding') continue;
                    outHeaders[k] = v;
                }
                outHeaders['content-length'] = body.length;
                origWriteHead(statusCode, outHeaders);
                origEnd(body, callback);
            } catch (e) {
                try { origEnd(body, callback); } catch (_) { /* socket gone */ }
            }
        })();
        return res;
    };
    handler(req, res);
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
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', () => resolve(''));
    });
}

async function messageToDart(data) {
    try {
        const portFn = globalThis.catDartServerPort;
        const port = typeof portFn === 'function' ? portFn() : 0;
        if (!port) return null;
        const payload = JSON.stringify(data);
        return await new Promise((resolve) => {
            const r = http.request({
                method: 'POST', hostname: '127.0.0.1', port, path: '/msg',
                headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
                timeout: 5000,
            }, (resp) => { resp.resume(); resp.on('end', () => resolve(true)); });
            r.on('error', () => resolve(null));
            r.on('timeout', () => { r.destroy(); resolve(null); });
            r.end(payload);
        });
    } catch (e) { return null; }
}

const TITLECLEAN_PAGE = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>标题清洗设置</title>
<style>body{font-family:-apple-system,sans-serif;margin:16px;color:#222}label{display:block;margin:14px 0 4px;font-size:14px}
input[type=text],input[type=password]{width:100%;padding:10px;border:1px solid #ccc;border-radius:8px;box-sizing:border-box}
button{margin-top:18px;padding:12px 20px;border:0;border-radius:8px;background:#1677ff;color:#fff;font-size:16px}
.row{display:flex;align-items:center;gap:8px;margin-top:14px}.hint{color:#888;font-size:12px;margin-top:4px}#msg{margin-top:12px;color:#1677ff}</style></head>
<body><h3>标题清洗设置</h3>
<div class="row"><input type="checkbox" id="enabled"><span>开启标题清洗（本地规则，默认开）</span></div>
<div class="row"><input type="checkbox" id="aiEnabled"><span>AI 增强清洗（填 Key 后生效，失败自动回退本地规则）</span></div>
<label>接口地址（OpenAI 兼容）</label><input type="text" id="apiBase">
<label>模型 ID</label><input type="text" id="model">
<label>API Key（只保存在本机，不填则只用本地规则）</label><input type="password" id="apiKey" placeholder="">
<div class="hint" id="keyHint"></div>
<button onclick="save()">保存</button> <button onclick="test()" style="background:#52c41a">测试 AI 连接</button>
<div id="msg"></div>
<script>
async function load(){const s=await (await fetch('/titleclean/settings')).json();
enabled.checked=s.enabled;aiEnabled.checked=s.aiEnabled;apiBase.value=s.apiBase;model.value=s.model;
keyHint.textContent=s.hasKey?'已保存 Key（留空保存则不修改，填新值则覆盖）':'尚未填写 Key';}
async function save(){const body={enabled:enabled.checked,aiEnabled:aiEnabled.checked,apiBase:apiBase.value.trim(),model:model.value.trim()};
if(apiKey.value.trim())body.apiKey=apiKey.value.trim();
const r=await fetch('/titleclean/save',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
msg.textContent=r.ok?'已保存':'保存失败';apiKey.value='';load();}
async function test(){msg.textContent='测试中…';
const r=await fetch('/titleclean/test',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({apiBase:apiBase.value.trim(),model:model.value.trim(),apiKey:apiKey.value.trim()})});
const d=await r.json();msg.textContent=d.ok?('AI 正常：'+d.sample):('AI 不可用，将使用本地规则（'+(d.error||'失败')+'）');}
load();
</script></body></html>`;

async function handleTitleClean(req, res, pathname) {
    const settings = loadTitleCleanSettings();
    if (pathname === '/titleclean' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(TITLECLEAN_PAGE) });
        res.end(TITLECLEAN_PAGE);
        return;
    }
    if (pathname === '/titleclean/settings' && req.method === 'GET') {
        sendJson(res, 200, {
            enabled: settings.enabled, aiEnabled: settings.aiEnabled,
            apiBase: settings.apiBase, model: settings.model, hasKey: !!settings.apiKey,
        });
        return;
    }
    if (pathname === '/titleclean/save' && req.method === 'POST') {
        try {
            const body = JSON.parse(await readBody(req) || '{}');
            const next = Object.assign({}, settings);
            if (typeof body.enabled === 'boolean') next.enabled = body.enabled;
            if (typeof body.aiEnabled === 'boolean') next.aiEnabled = body.aiEnabled;
            if (typeof body.apiBase === 'string' && body.apiBase) next.apiBase = body.apiBase;
            if (typeof body.model === 'string' && body.model) next.model = body.model;
            if (typeof body.apiKey === 'string' && body.apiKey) next.apiKey = body.apiKey;
            saveTitleCleanSettings(next);
            sendJson(res, 200, { ok: true });
        } catch (e) { sendJson(res, 400, { ok: false, error: String(e && e.message || e) }); }
        return;
    }
    if (pathname === '/titleclean/test' && req.method === 'POST') {
        try {
            const body = JSON.parse(await readBody(req) || '{}');
            const probe = Object.assign({}, settings, {
                apiBase: body.apiBase || settings.apiBase,
                model: body.model || settings.model,
                apiKey: body.apiKey || settings.apiKey,
            });
            if (!probe.apiKey) { sendJson(res, 200, { ok: false, error: '未填写 Key' }); return; }
            const sample = '【最新地址 www.example.com】庆余年 第二季 4K 高清版';
            const out = await aiCleanTitles([cleanTitleLocal(sample)], probe);
            if (out && out[0]) sendJson(res, 200, { ok: true, sample: out[0] });
            else sendJson(res, 200, { ok: false, error: '调用失败或超时' });
        } catch (e) { sendJson(res, 200, { ok: false, error: String(e && e.message || e) }); }
        return;
    }
    // spider interface for the settings site
    const action = pathname.split('/').pop();
    await readBody(req);
    const host = (req.headers && req.headers.host) || '127.0.0.1';
    const pageUrl = 'http://' + host + '/titleclean';
    if (action === 'init') { sendJson(res, 200, {}); return; }
    if (action === 'home') {
        sendJson(res, 200, { class: [{ type_id: 'setting', type_name: pageUrl }] });
        return;
    }
    if (action === 'category') {
        sendJson(res, 200, {
            page: 1, pagecount: 1, limit: 1, total: 1,
            list: [{
                vod_id: 'open', vod_name: '点击打开标题清洗设置',
                vod_remarks: settings.enabled ? (settings.apiKey ? '本地规则 + AI' : '本地规则') : '已关闭',
            }],
        });
        return;
    }
    if (action === 'detail') {
        await messageToDart({ action: 'openInternalWebview', opt: { url: pageUrl }, prefix: '/spider/titleclean/3' });
        sendJson(res, 200, {
            list: [{
                vod_id: 'open', vod_name: '标题清洗设置',
                vod_content: '已在内置浏览器打开设置页：可开关清洗、填写 AI 接口地址/模型/Key（默认智谱 glm-4-flash，不填 Key 只用本地规则）。如果没有自动打开，请手动访问 ' + pageUrl,
            }],
        });
        return;
    }
    if (action === 'search') { sendJson(res, 200, { page: 1, pagecount: 1, list: [] }); return; }
    if (action === 'play') { sendJson(res, 200, { url: '' }); return; }
    sendJson(res, 404, { error: 'not found' });
}

function dispatch(req, res) {
    try {
        const pathname = String(req.url || '/').split('?')[0];
        if (pathname === '/config') {
            handleConfig(req, res);
            return;
        }
        if (pathname === '/check' || pathname === '/web') {
            subs.catpaw.handle(req, res);
            return;
        }
        if (pathname === '/titleclean' || pathname.startsWith('/titleclean/') ||
            pathname === '/spider/titleclean' || pathname.startsWith('/spider/titleclean/')) {
            handleTitleClean(req, res, pathname).catch((e) => {
                console.error('[merged] titleclean failed:', e && e.message);
                try { sendJson(res, 500, { error: String(e && e.message || e) }); } catch (_) {}
            });
            return;
        }
        const seg = pathname.match(/^\/spider\/([^/]+)(\/|$)/);
        if (seg) {
            const owner = segmentOwners[seg[1]];
            const handler = owner && subs[owner] ? subs[owner].handle : subs.xptv.handle;
            const action = pathname.split('/').pop();
            if (action === 'category' || action === 'search' || action === 'detail') {
                const settings = loadTitleCleanSettings();
                if (settings.enabled) {
                    interceptClean(req, res, handler, settings);
                    return;
                }
            }
            handler(req, res);
            return;
        }
        if (pathname === '/website/') {
            subs.xptv.handle(req, res);
            return;
        }
        if (pathname === '/website' || pathname.startsWith('/website/')) {
            subs.lmentor.handle(req, res);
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

async function start(config) {
    if (started) {
        try { await stop(); } catch (e) { /* ignore */ }
    }
    const realFactory = globalThis.catServerFactory;
    const savedNodePath = process.env.NODE_PATH;
    const savedDevPort = process.env.DEV_HTTP_PORT;
    const baseNodePath = savedNodePath || '.';
    baseNodePathGlobal = baseNodePath;
    // Sub-bundles must not bind the dev port (their servers are fake anyway,
    // but keep their listen options at port 0).
    delete process.env.DEV_HTTP_PORT;
    try {
        await startSub('xptv', embeddedConfigs.xptv || config, baseNodePath);
        await startSub('catpaw', embeddedConfigs.catpaw || config, baseNodePath);
        await startSub('lmentor', embeddedConfigs.lmentor || config, baseNodePath);
        await refreshSegmentOwners();
    } finally {
        globalThis.catServerFactory = realFactory;
        if (savedDevPort === undefined) delete process.env.DEV_HTTP_PORT;
        else process.env.DEV_HTTP_PORT = savedDevPort;
        // Leave NODE_PATH at the XPTV subdir: XPTV routes read NODE_PATH at
        // request time; catpaw only used it at start (db path captured).
        process.env.NODE_PATH = path.join(baseNodePath, 'xptv');
    }
    outerServer = typeof realFactory === 'function' ? realFactory(dispatch) : http.createServer(dispatch);
    const port = process.env.DEV_HTTP_PORT || 0;
    if (outerServer && typeof outerServer.listen === 'function') {
        outerServer.listen({ port, host: '127.0.0.1' }, () => {
            try {
                const addr = outerServer.address && outerServer.address();
                console.log('[merged] listening', addr ? (addr.address + ':' + addr.port) : port);
            } catch (e) { /* ignore */ }
        });
    }
    started = true;
    return outerServer;
}

async function stop() {
    started = false;
    if (outerServer) {
        try { outerServer.close(() => {}); } catch (e) { /* ignore */ }
        outerServer = null;
    }
    for (const name of ['catpaw', 'xptv', 'lmentor']) {
        try {
            const r = subs[name].bundle.stop && subs[name].bundle.stop();
            if (r && typeof r.then === 'function') await r;
        } catch (e) { /* ignore */ }
        subs[name].handle = null;
        subs[name].server = null;
    }
}

module.exports = { start, stop };
