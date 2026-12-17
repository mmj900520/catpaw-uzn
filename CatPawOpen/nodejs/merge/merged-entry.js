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
 *                                XPTV, then catpaw demo/ONE/Cookie Butler)
 *     /spider/<seg>/*         -> sub-bundle owning <seg> in its /config
 *     /website, /website/*    -> douer config page (except exact
 *                                /website/ -> XPTV config data, matching
 *                                the URLs the two config spiders generate)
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
    douer: { bundle: douerBundle, handle: null, server: null },
    catpaw: { bundle: catpawBundle, handle: null, server: null },
    xptv: { bundle: xptvBundle, handle: null, server: null },
};
// spider path segment -> owning sub-bundle, learned from each /config
const segmentOwner = {};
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

function mergeConfigJson(douerCfg, xptvCfg, catpawCfg) {
    // douer is the main package: its top-level layout (video extras, color)
    // and site order come first; XPTV then catpaw sites are appended.
    const out = Object.assign({}, douerCfg);
    for (const section of ['video', 'read', 'comic', 'music', 'pan']) {
        const dSites = (douerCfg[section] && douerCfg[section].sites) || [];
        const xSites = (xptvCfg[section] && xptvCfg[section].sites) || [];
        const cSites = (catpawCfg[section] && catpawCfg[section].sites) || [];
        const usedKeys = new Set();
        const sites = [];
        for (const site of dSites.concat(xSites, cSites)) {
            if (!site) continue;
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

async function handleConfig(req, res) {
    try {
        const [d, x, c] = await Promise.all([
            capture(subs.douer.handle, '/config'),
            capture(subs.xptv.handle, '/config'),
            capture(subs.catpaw.handle, '/config'),
        ]);
        const merged = mergeConfigJson(JSON.parse(d.body), JSON.parse(x.body), JSON.parse(c.body));
        const body = JSON.stringify(merged);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
        res.end(body);
    } catch (e) {
        console.error('[merged] /config merge failed:', e && e.message);
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(e && e.message || e) }));
    }
}

function dispatch(req, res) {
    try {
        const pathname = String(req.url || '/').split('?')[0];
        if (pathname === '/config') {
            handleConfig(req, res);
            return;
        }
        if (pathname === '/web' || pathname === '/check') {
            subs.catpaw.handle(req, res);
            return;
        }
        if (pathname === '/website/') {
            // XPTV config spider generates /website/ for its config data
            subs.xptv.handle(req, res);
            return;
        }
        if (pathname === '/website' || pathname.startsWith('/website/')) {
            subs.douer.handle(req, res);
            return;
        }
        const m = pathname.match(/^\/spider\/([^/]+)/);
        if (m) {
            let seg = m[1];
            try { seg = decodeURIComponent(seg); } catch (e) { /* keep raw */ }
            const owner = segmentOwner[seg];
            if (owner && subs[owner]) {
                subs[owner].handle(req, res);
                return;
            }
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
