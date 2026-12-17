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

async function handleMerged(req, res, pathname) {
    // Only the swipe-delete site list remains; AI助手/title cleaning and
    // the /website injection were removed at the user's request (the
    // injected script rendered as raw text in the device webview).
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
        if (pathname === '/web' || pathname === '/check') {
            subs.catpaw.handle(req, res);
            return;
        }
        if (pathname === '/website' || pathname === '/website/'
            || pathname.startsWith('/website/')) {
            // douer 通用配置 page, served untouched (no injection)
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
