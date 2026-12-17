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
 *                                XPTV, then ONE, then 🧹 AI助手)
 *     /full-config            -> merged unfiltered site list for douer's
 *                                通用配置 站源管理 table (it reads this;
 *                                routing it to XPTV hid douer's 62 sites)
 *     /merged/*               -> merge-layer endpoints: AI助手 title
 *                                cleaning settings, swipe-delete site list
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
let baseNodePathGlobal = '.';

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
const DROP_SITE_KEYS = new Set([
    'nodejs_qrcode', 'nodejs_demo', 'nodejs_demo_web', 'nodejs_cookiebutler',
    'nodejs_liveSource',
]);

const AI_SITE = {
    key: 'nodejs_aihelper', name: '🧹 AI助手', type: 3, api: '/spider/aihelper/3',
};

function mergeConfigJson(douerCfg, xptvCfg, catpawCfg, extraFilter) {
    // douer is the main package: its top-level layout (video extras, color)
    // and site order come first; XPTV then catpaw sites are appended.
    const out = Object.assign({}, douerCfg);
    for (const section of ['video', 'read', 'comic', 'music', 'pan']) {
        const dSites = (douerCfg[section] && douerCfg[section].sites) || [];
        const xSites = (xptvCfg[section] && xptvCfg[section].sites) || [];
        const cSites = (catpawCfg[section] && catpawCfg[section].sites) || [];
        const usedKeys = new Set();
        const sites = [];
        const all = dSites.concat(xSites, cSites);
        if (section === 'video') all.push(AI_SITE);
        for (const site of all) {
            if (!site || DROP_SITE_KEYS.has(site.key)) continue;
            if (extraFilter && extraFilter.has(site.key)) continue;
            const copy = Object.assign({}, site);
            if (usedKeys.has(copy.key)) copy.key = copy.key + '_extra';
            usedKeys.add(copy.key);
            sites.push(copy);
        }
        out[section] = Object.assign({}, douerCfg[section] || {}, { sites });
    }
    if (!out.color || (Array.isArray(out.color) && out.color.length === 0)) {
        out.color = xptvCfg.color || catpawCfg.color || [];
    }
    return out;
}

// ---------- merge-layer state (deleted sites + title cleaning) ----------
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
const TC_DEFAULTS = {
    enabled: true, aiEnabled: false,
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-flash', apiKey: '',
};
function tcSettings() {
    return Object.assign({}, TC_DEFAULTS, readJsonFile('titleclean.json', {}));
}

const AD_PHRASES = [
    '最新地址', '防走丢', '公众号', '免费观看', '在线观看', '高清在线', '无广告',
    '广告', '官网', '备用地址', '发布页', '收藏本站', '请收藏', '防屏蔽',
    '加群', 'QQ群', '微信群', '扫码', '下载APP', '下载app', 'APP下载',
];
const TAG_WORDS = [
    '4K', '1080P', '1080p', '720P', '720p', '480P', 'HD', '高清版', '高清',
    '超清', '蓝光版', '蓝光', '抢先版', '完整版', '未删减版', '未删减',
    '中英字幕', '中文字幕', '字幕版', '国语版', '粤语版', '双语版', '修复版',
    'TC版', 'TS版', 'BD版', 'DVD版', 'WEB-DL', 'BluRay', 'REMUX',
];
function localCleanTitle(input) {
    let t = String(input || '');
    if (!t) return t;
    t = t.replace(/https?:\/\/\S+/gi, ' ');
    t = t.replace(/\b(?:[a-z0-9-]+\.)+(?:com|net|org|cc|top|xyz|vip|io|me|tv|site|online|club|info|biz|pro|fun|live|app|link|icu|monster|cfd|sbs|pics|work|world|today|buzz|rest|quest|bond|cyou|xin|shop|store|wang|ren|mobi|asia|group|team|run|guru|zone|one|two|pro)\b/gi, ' ');
    // bracketed promo segments
    t = t.replace(/[【\[]([^【】\[\]]{0,60})[】\]]/g, (m, inner) => {
        if (/https?|www\.|\.(com|net|cc|top|xyz|vip|io|me|tv)\b/i.test(inner)) return ' ';
        if (AD_PHRASES.some((w) => inner.includes(w))) return ' ';
        if (TAG_WORDS.some((w) => inner.trim() === w)) return ' ';
        return m;
    });
    for (const w of AD_PHRASES) t = t.split(w).join(' ');
    for (const w of TAG_WORDS) {
        t = t.replace(new RegExp('(^|[\\s\\-_/|·:：])' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=$|[\\s\\-_/|·:：])', 'g'), '$1');
    }
    t = t.replace(/[【】\[\]]/g, ' ').replace(/\s{2,}/g, ' ')
        .replace(/^[\s\-_/|·:：,，.。]+|[\s\-_/|·:：,，.。]+$/g, '').trim();
    return t || String(input || '').trim();
}

const tcCache = new Map();
async function aiCleanTitles(titles, settings) {
    const need = [];
    const out = titles.map((t) => {
        if (tcCache.has(t)) return tcCache.get(t);
        need.push(t);
        return null;
    });
    if (!need.length) return out;
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 2500) : null;
    try {
        const resp = await fetch(settings.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                authorization: 'Bearer ' + settings.apiKey,
            },
            body: JSON.stringify({
                model: settings.model,
                temperature: 0,
                messages: [
                    { role: 'system', content: '你是剧集标题清洗助手。去掉广告、网址、推广词、清晰度/版本标签，保留剧名、季数、集数。只返回 JSON 字符串数组，长度与输入一致，不要解释。' },
                    { role: 'user', content: JSON.stringify(need) },
                ],
            }),
            signal: ctrl ? ctrl.signal : undefined,
        });
        if (!resp.ok) throw new Error('ai http ' + resp.status);
        const data = await resp.json();
        const text = data && data.choices && data.choices[0] && data.choices[0].message
            ? String(data.choices[0].message.content || '') : '';
        const m = text.match(/\[[\s\S]*\]/);
        const arr = m ? JSON.parse(m[0]) : null;
        if (!Array.isArray(arr) || arr.length !== need.length) throw new Error('ai bad array');
        need.forEach((t, i) => {
            const v = typeof arr[i] === 'string' && arr[i].trim() ? arr[i].trim() : localCleanTitle(t);
            tcCache.set(t, v);
        });
    } catch (e) {
        need.forEach((t) => tcCache.set(t, localCleanTitle(t)));
    } finally {
        if (timer) clearTimeout(timer);
    }
    return titles.map((t) => tcCache.get(t) || localCleanTitle(t));
}

async function cleanTitlesBatch(titles) {
    const settings = tcSettings();
    if (!settings.enabled) return titles.slice();
    if (settings.aiEnabled && settings.apiKey) {
        try { return await aiCleanTitles(titles, settings); }
        catch (e) { /* fall through to local */ }
    }
    return titles.map(localCleanTitle);
}

// Clean vod_name / vod_remarks / episode names in a spider JSON payload.
async function cleanSpiderPayload(obj) {
    const settings = tcSettings();
    if (!settings.enabled || !obj || typeof obj !== 'object') return obj;
    const list = Array.isArray(obj.list) ? obj.list : [];
    if (!list.length) return obj;
    const jobs = []; // {get,set}
    for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        for (const field of ['vod_name', 'vod_remarks']) {
            if (typeof item[field] === 'string' && item[field]) {
                jobs.push({ value: item[field], apply: (v) => { item[field] = v; } });
            }
        }
        if (typeof item.vod_play_url === 'string' && item.vod_play_url.includes('$')) {
            const groups = item.vod_play_url.split('$$$');
            const parsed = groups.map((g) => g.split('#').map((ep) => {
                const i = ep.indexOf('$');
                return i > 0 ? { name: ep.slice(0, i), rest: ep.slice(i) } : { name: null, rest: ep };
            }));
            parsed.flat().forEach((ep) => {
                if (ep.name) jobs.push({ value: ep.name, apply: (v) => { ep.name = v; } });
            });
            jobs.push({
                value: null,
                apply: () => {
                    item.vod_play_url = parsed
                        .map((g) => g.map((ep) => (ep.name === null ? ep.rest : ep.name + ep.rest)).join('#'))
                        .join('$$$');
                },
            });
        }
    }
    const real = jobs.filter((j) => j.value !== null);
    const uniq = [...new Set(real.map((j) => j.value))].slice(0, 200);
    const cleaned = await cleanTitlesBatch(uniq);
    const map = new Map(uniq.map((t, i) => [t, cleaned[i]]));
    for (const j of jobs) {
        if (j.value === null) j.apply();
        else if (map.has(j.value)) j.apply(map.get(j.value));
    }
    return obj;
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

const AI_SETTINGS_HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>🧹 AI助手 · 剧集标题清洗</title>
<style>body{font-family:-apple-system,sans-serif;margin:0;padding:20px;background:#f5f5f7;color:#111}
.card{background:#fff;border-radius:14px;padding:18px;max-width:560px;margin:0 auto}
label{display:block;margin:14px 0 6px;font-size:14px;color:#555}
input[type=text],input[type=password]{width:100%;box-sizing:border-box;padding:10px;border:1px solid #ddd;border-radius:8px;font-size:15px}
.row{display:flex;justify-content:space-between;align-items:center;margin:16px 0}
button{width:100%;padding:13px;border:0;border-radius:10px;background:#1677ff;color:#fff;font-size:16px;margin-top:18px}
.note{font-size:13px;color:#888;line-height:1.6}</style></head><body><div class="card">
<h2>🧹 AI助手 · 剧集标题清洗</h2>
<p class="note">自动清洗所有站点的剧集标题、备注和集名。本地规则默认开启（去广告词/网址/清晰度标签，不联网）；AI 清洗需填自己的接口 Key，失败自动回退本地规则。</p>
<div class="row"><span>标题清洗</span><input type="checkbox" id="enabled"></div>
<div class="row"><span>AI 清洗（可选）</span><input type="checkbox" id="aiEnabled"></div>
<label>接口地址（OpenAI 兼容）</label><input type="text" id="baseUrl">
<label>模型</label><input type="text" id="model">
<label>API Key <span id="keyState"></span></label><input type="password" id="apiKey" placeholder="留空则不修改已保存的 Key">
<div class="row"><span>清除已保存的 Key</span><input type="checkbox" id="clearKey"></div>
<button id="save">保存</button><p class="note" id="msg"></p></div>
<script>
fetch('/merged/ai-settings.json').then(r=>r.json()).then(s=>{
 enabled.checked=s.enabled;aiEnabled.checked=s.aiEnabled;baseUrl.value=s.baseUrl;model.value=s.model;
 keyState.textContent=s.hasKey?'（已保存）':'（未保存）';});
save.onclick=()=>{fetch('/merged/ai-settings.json',{method:'POST',headers:{'content-type':'application/json'},
 body:JSON.stringify({enabled:enabled.checked,aiEnabled:aiEnabled.checked,baseUrl:baseUrl.value.trim(),
 model:model.value.trim(),apiKey:apiKey.value.trim(),clearKey:clearKey.checked})})
 .then(r=>r.json()).then(()=>{msg.textContent='已保存，刷新源后生效。';apiKey.value='';})
 .catch(e=>msg.textContent='保存失败：'+e);};
</script></body></html>`;

async function handleMerged(req, res, pathname) {
    if (pathname === '/merged/ai-settings' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(AI_SETTINGS_HTML) });
        res.end(AI_SETTINGS_HTML);
        return;
    }
    if (pathname === '/merged/ai-settings.json') {
        if (req.method === 'GET') {
            const s = tcSettings();
            sendJson(res, 200, {
                enabled: !!s.enabled, aiEnabled: !!s.aiEnabled,
                baseUrl: s.baseUrl, model: s.model, hasKey: !!s.apiKey,
            });
            return;
        }
        if (req.method === 'POST') {
            let body = {};
            try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch (e) { /* ignore */ }
            const cur = tcSettings();
            const next = {
                enabled: body.enabled !== false,
                aiEnabled: !!body.aiEnabled,
                baseUrl: String(body.baseUrl || TC_DEFAULTS.baseUrl),
                model: String(body.model || TC_DEFAULTS.model),
                apiKey: body.clearKey ? '' : (body.apiKey ? String(body.apiKey) : cur.apiKey),
            };
            writeJsonFile('titleclean.json', next);
            tcCache.clear();
            sendJson(res, 200, { code: 0, hasKey: !!next.apiKey });
            return;
        }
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
    if (pathname === '/merged/titleclean/test' && req.method === 'POST') {
        let body = {};
        try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch (e) { /* ignore */ }
        const titles = Array.isArray(body.titles) ? body.titles.map(String) : [];
        const t0 = Date.now();
        const cleaned = await cleanTitlesBatch(titles);
        sendJson(res, 200, { code: 0, data: cleaned, ms: Date.now() - t0 });
        return;
    }
    sendJson(res, 404, { code: 1, message: 'not found' });
}

// 🧹 AI助手 site, served by the merge layer itself.
async function handleAiHelper(req, res, action) {
    const settingsUrl = hostBase(req) + '/merged/ai-settings';
    if (action === 'home') {
        sendJson(res, 200, { class: [{ type_id: 'ai', type_name: '剧集标题清洗' }] });
    } else if (action === 'category') {
        sendJson(res, 200, {
            page: 1, pagecount: 1, limit: 1, total: 1,
            list: [{
                vod_id: 'webpage:' + Buffer.from(settingsUrl).toString('base64'),
                vod_name: '点击打开 AI助手设置',
                vod_remarks: '本地规则默认开 · AI 需自填 Key',
            }],
        });
    } else if (action === 'detail') {
        sendJson(res, 200, {
            list: [{
                vod_id: 'ai', vod_name: '🧹 AI助手',
                vod_content: '自动清洗所有站点的剧集标题、备注和集名。本地规则默认开启；'
                    + 'AI 清洗在设置页填自己的接口地址、模型和 Key（默认智谱 glm-4-flash）。'
                    + '设置页：' + settingsUrl
                    + '（也可从「设」配置→通用配置右下角 🧹 AI助手 按钮进入）',
                vod_play_from: '设置',
                vod_play_url: '打开设置页$' + settingsUrl,
            }],
        });
    } else if (action === 'search') {
        sendJson(res, 200, { page: 1, pagecount: 1, list: [] });
    } else if (action === 'play') {
        sendJson(res, 200, { url: settingsUrl, parse: 0 });
    } else {
        sendJson(res, 200, {});
    }
}

// Injected into douer's 通用配置 page: swipe-left-to-delete on the
// 站源管理 table rows (rows with an enable switch) + floating buttons.
const WEBSITE_INJECT = `<style>
.merged-del-btn{position:absolute;right:0;top:0;bottom:0;width:72px;background:#ff3b30;color:#fff;
display:flex;align-items:center;justify-content:center;font-size:15px;z-index:5;cursor:pointer}
.merged-fab{position:fixed;right:14px;z-index:9999;border:0;border-radius:22px;padding:10px 16px;
font-size:14px;color:#fff;box-shadow:0 2px 10px rgba(0,0,0,.25);cursor:pointer}
</style><script>
(function(){
if(window.__mergedSwipeDelete)return;window.__mergedSwipeDelete=1;
var nameToKey={};
function loadMap(){fetch('/full-config').then(function(r){return r.json()}).then(function(c){
 ((c.video&&c.video.sites)||[]).forEach(function(s){nameToKey[s.name]=s.key;});scan();}).catch(function(){});}
function toast(t){var d=document.createElement('div');d.textContent=t;
 d.style.cssText='position:fixed;left:50%;bottom:90px;transform:translateX(-50%);background:rgba(0,0,0,.8);color:#fff;padding:10px 18px;border-radius:20px;z-index:10000;font-size:14px';
 document.body.appendChild(d);setTimeout(function(){d.remove()},2600);}
function enhance(row){
 if(row.__mergedDone)return;
 if(!row.querySelector('.ant-switch'))return;
 var text=(row.textContent||'').replace(/\\s+/g,'');
 var name=null,key=null;
 Object.keys(nameToKey).forEach(function(n){if(text.indexOf(n.replace(/\\s+/g,''))>=0&&(!name||n.length>name.length)){name=n;key=nameToKey[n];}});
 if(!key)return;
 row.__mergedDone=1;row.style.position='relative';row.style.transition='transform .18s';
 var btn=document.createElement('div');btn.className='merged-del-btn';btn.textContent='删除';btn.style.display='none';
 row.appendChild(btn);
 var sx=0,sy=0,open=false;
 row.addEventListener('touchstart',function(e){sx=e.touches[0].clientX;sy=e.touches[0].clientY;},{passive:true});
 row.addEventListener('touchmove',function(e){
   var dx=e.touches[0].clientX-sx,dy=e.touches[0].clientY-sy;
   if(Math.abs(dx)>Math.abs(dy)&&dx<-40){open=true;btn.style.display='flex';row.style.transform='translateX(-72px)';}
   else if(dx>40){open=false;btn.style.display='none';row.style.transform='';}
 },{passive:true});
 btn.addEventListener('click',function(e){
   e.stopPropagation();
   if(!confirm('删除站源「'+name+'」？\\n刷新源后从站点列表消失，可用右下角按钮恢复。'))return;
   fetch('/merged/delete-site',{method:'POST',headers:{'content-type':'application/json'},
     body:JSON.stringify({key:key})}).then(function(r){return r.json()}).then(function(){
     row.remove();toast('已删除「'+name+'」，刷新源后生效');showRestore();
   }).catch(function(){toast('删除失败');});
 });
}
function scan(){document.querySelectorAll('.ant-table-row,tr').forEach(enhance);}
var restoreBtn=null;
function showRestore(){
 if(restoreBtn)return;
 restoreBtn=document.createElement('button');restoreBtn.className='merged-fab';
 restoreBtn.textContent='恢复已删站源';restoreBtn.style.bottom='76px';restoreBtn.style.background='#ff9500';
 restoreBtn.onclick=function(){
   fetch('/merged/deleted-sites').then(function(r){return r.json()}).then(function(j){
     var n=(j.data||[]).length;
     if(!n){toast('没有已删除的站源');return;}
     if(!confirm('恢复全部 '+n+' 个已删站源？'))return;
     fetch('/merged/restore-sites',{method:'POST',headers:{'content-type':'application/json'},body:'{}'})
      .then(function(){toast('已恢复，刷新源后生效');setTimeout(function(){location.reload()},800);});
   });};
 document.body.appendChild(restoreBtn);
}
function fabs(){
 var ai=document.createElement('button');ai.className='merged-fab';ai.textContent='🧹 AI助手';
 ai.style.bottom='24px';ai.style.background='#1677ff';
 ai.onclick=function(){location.href='/merged/ai-settings';};
 document.body.appendChild(ai);
 fetch('/merged/deleted-sites').then(function(r){return r.json()}).then(function(j){
   if((j.data||[]).length)showRestore();}).catch(function(){});
}
loadMap();fabs();
new MutationObserver(function(){scan();}).observe(document.body,{childList:true,subtree:true});
setInterval(scan,2000);
})();
</script>`;

async function handleWebsite(req, res) {
    try {
        const r = await captureReq(subs.douer.handle, req.method, req.url, req.headers, null, 20000);
        const ct = String((r.headers && r.headers['content-type']) || '');
        let outBuf = r.bodyBuf || Buffer.from(r.body, 'utf8');
        // Inject only into a real HTML document; anything else (JSON API
        // replies, assets, errors) passes through byte-for-byte.
        if (req.method === 'GET' && ct.toLowerCase().includes('text/html')
            && r.body.includes('</body>') && !r.body.includes('__mergedSwipeDelete')) {
            const body = r.body.replace('</body>', WEBSITE_INJECT + '</body>');
            outBuf = Buffer.from(body, 'utf8');
        }
        const headers = Object.assign({}, r.headers);
        delete headers['content-length'];
        delete headers['transfer-encoding'];
        delete headers['content-encoding'];
        headers['content-length'] = outBuf.length;
        res.writeHead(r.statusCode, headers);
        res.end(outBuf);
    } catch (e) {
        console.error('[merged] /website proxy failed:', e && e.message);
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(e && e.message || e) }));
    }
}

// Proxy a spider category/search/detail response and clean its titles.
async function handleSpiderClean(req, res, owner) {
    try {
        const bodyBuf = await readBody(req);
        const r = await captureReq(subs[owner].handle, req.method, req.url, req.headers, bodyBuf, 60000);
        const headers = Object.assign({}, r.headers);
        delete headers['content-length'];
        delete headers['transfer-encoding'];
        delete headers['content-encoding'];
        let outBuf = r.bodyBuf || Buffer.from(r.body, 'utf8');
        const ct = String(headers['content-type'] || '').toLowerCase();
        // Strict gate: only rewrite a 2xx JSON object payload with a
        // list array. Anything else passes through byte-for-byte with
        // its original content-type, so cleaning can never corrupt a
        // response the client would otherwise parse.
        if (r.statusCode >= 200 && r.statusCode < 300 && ct.includes('json')) {
            try {
                const obj = JSON.parse(r.body);
                if (obj && typeof obj === 'object' && !Array.isArray(obj) && Array.isArray(obj.list)) {
                    await cleanSpiderPayload(obj);
                    outBuf = Buffer.from(JSON.stringify(obj), 'utf8');
                    headers['content-type'] = 'application/json; charset=utf-8';
                }
            } catch (e) { /* invalid JSON: pass through untouched */ }
        }
        headers['content-length'] = outBuf.length;
        res.writeHead(r.statusCode, headers);
        res.end(outBuf);
    } catch (e) {
        console.error('[merged] spider clean proxy failed:', e && e.message);
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(e && e.message || e) }));
    }
}


async function disabledSiteKeys() {
    // douer 通用配置 站源管理 saves enable toggles to /website/sites/list;
    // honour them for every package's sites, not just douer's.
    try {
        const r = await capture(subs.douer.handle, '/website/sites/list');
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

async function handleConfig(req, res) {
    try {
        const [d, x, c, disabled] = await Promise.all([
            capture(subs.douer.handle, '/config'),
            capture(subs.xptv.handle, '/config'),
            capture(subs.catpaw.handle, '/config'),
            disabledSiteKeys(),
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
            capture(subs.douer.handle, '/full-config'),
            capture(subs.xptv.handle, '/full-config'),
            capture(subs.catpaw.handle, '/config'),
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
    try {
        const pathname = String(req.url || '/').split('?')[0];
        if (!subsReady) {
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'merged: starting' }));
            return;
        }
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
        const aiM = pathname.match(/^\/spider\/aihelper\/3\/(\w+)$/);
        if (aiM) {
            handleAiHelper(req, res, aiM[1]);
            return;
        }
        if (pathname === '/web' || pathname === '/check') {
            subs.catpaw.handle(req, res);
            return;
        }
        if (pathname === '/website' || pathname === '/website/') {
            // douer 通用配置 page, with swipe-delete/AI助手 injection
            handleWebsite(req, res);
            return;
        }
        if (pathname.startsWith('/website/')) {
            subs.douer.handle(req, res);
            return;
        }
        if (pathname === '/t4' || pathname === '/uz' || pathname === '/index.js.md5') {
            // douer subscription endpoints advertised in 通用配置
            subs.douer.handle(req, res);
            return;
        }
        if (pathname === '/homepage' || pathname.startsWith('/homepage/')
            || pathname === '/search-suggest') {
            // douer page routes advertised in its /config (homePageUrl,
            // searchSuggestionUrl); /homepage JS POSTs to /homepage/open.
            // Neither XPTV nor catpaw registers these paths.
            subs.douer.handle(req, res);
            return;
        }
        const m = pathname.match(/^\/spider\/([^/]+)/);
        if (m) {
            let seg = m[1];
            try { seg = decodeURIComponent(seg); } catch (e) { /* keep raw */ }
            // Unknown segments are douer dynamic sites added in 通用配置
            // (本地JS/外部猫源/Emby/Alist/CMS) after startup learning.
            const owner = segmentOwner[seg] || 'douer';
            const cleanM = pathname.match(/^\/spider\/[^/]+\/3\/(category|search|detail)$/);
            if (cleanM && tcSettings().enabled) {
                handleSpiderClean(req, res, owner);
                return;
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
    subsReady = false;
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
    try {
        await startSub('douer', config, baseNodePath);
        await startSub('xptv', config, baseNodePath);
        await startSub('catpaw', config, baseNodePath);
        await learnSegments();
    } finally {
        globalThis.catServerFactory = realFactory;
        if (savedDevPort === undefined) delete process.env.DEV_HTTP_PORT;
        else process.env.DEV_HTTP_PORT = savedDevPort;
        // Leave NODE_PATH at the XPTV subdir: XPTV routes read NODE_PATH at
        // request time; catpaw only used it at start (db path captured).
        process.env.NODE_PATH = path.join(baseNodePath, 'xptv');
    }
    subsReady = true;
    started = true;
    return outerServer;
}

async function stop() {
    started = false;
    subsReady = false;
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
