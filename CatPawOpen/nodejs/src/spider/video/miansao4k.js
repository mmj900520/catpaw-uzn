// 「盘」免扫4K CatPaw Type 3 spider — ported from the user-supplied
// TVBox Python spider 免扫4K.py (22 pan-site aggregation + 影探4K layer,
// UC/夸克/小飞机/蓝奏/移动云盘 no-login engines). Python logic is
// reimplemented in Node; no account/cookie/key is baked in (ext cookies
// stay optional and empty by default).
import http from 'http';
import https from 'https';
import zlib from 'zlib';
import crypto from 'crypto';

const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 11; M2007J3SC Build/RKQ1.200826.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/77.0.3865.120 MQQBrowser/6.2 TBS/045714 Mobile Safari/537.36';
const PC_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) uc-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch';
const VIDEO_EXT = ['.mp4', '.mkv', '.ts', '.iso', '.rmvb', '.avi', '.mov', '.mpeg', '.mpg', '.wmv', '.3gp', '.asf', '.m4v', '.flv', '.vob', '.strm', '.tp', '.f4v', '.webm', '.m2ts', '.ogv'];
const isVideoName = (n) => VIDEO_EXT.some((e) => String(n || '').toLowerCase().endsWith(e));

const PAN_RES = [
    ['UC', /https?:\/\/drive\.uc\.cn\/s\/[0-9a-zA-Z]+(?:\?pwd=\w+)?/],
    ['夸克', /https?:\/\/pan\.quark\.cn\/s\/[0-9a-zA-Z]+(?:\?pwd=\w+)?/],
    ['百度', /https?:\/\/pan\.baidu\.com\/s\/[0-9a-zA-Z_-]+(?:\?pwd=\w+)?/],
    ['迅雷', /https?:\/\/pan\.xunlei\.com\/s\/[\w-]+/],
    ['天翼', /https?:\/\/cloud\.189\.cn\/(?:t\/|web\/share\?code=)[\w]+/],
    ['阿里', /https?:\/\/(?:www\.)?(?:aliyundrive|alipan)\.com\/s\/[\w]+/],
    ['移动', /https?:\/\/caiyun\.139\.com\/[\w/]+/],
    ['小飞机', /https?:\/\/share\.feijipan\.com\/s\/[A-Za-z0-9]+/],
    ['蓝奏', /https?:\/\/[a-z0-9.-]*lanzou[a-z]*\.(?:com|net|org|cn)\/[^\s"'<>]+/],
    ['移动云盘', /https?:\/\/yun\.139\.com\/shareweb\/#?\/?w?\/i\/[A-Za-z0-9]+/],
];
const FREE_KINDS = ['UC', '夸克', '小飞机', '蓝奏', '移动云盘'];

// ---------------- HTTP layer: cookie session on node http/https ----------------
class Resp {
    constructor(status, headers, body, url) {
        this.status_code = status;
        this.headers = headers || {};
        this.content = body || Buffer.alloc(0);
        this.url = url || '';
    }
    get text() { return this.content.toString('utf8'); }
    json() { return JSON.parse(this.text); }
}

class Session {
    constructor(ua) {
        this.headers = ua ? { 'User-Agent': ua } : {};
        this.cookies = new Map(); // host -> Map(name -> value)
    }
    _cookieHeader(host) {
        const parts = [];
        for (const [h, jar] of this.cookies) {
            if (host === h || host.endsWith('.' + h) || h.endsWith('.' + host)) {
                for (const [k, v] of jar) parts.push(k + '=' + v);
            }
        }
        return parts.join('; ');
    }
    _storeCookies(host, setCookie) {
        if (!setCookie) return;
        const arr = Array.isArray(setCookie) ? setCookie : [setCookie];
        for (const line of arr) {
            const first = String(line).split(';')[0];
            const eq = first.indexOf('=');
            if (eq <= 0) continue;
            const name = first.slice(0, eq).trim();
            const value = first.slice(eq + 1).trim();
            let domain = host;
            const dm = /;\s*domain=([^;]+)/i.exec(line);
            if (dm) domain = dm[1].trim().replace(/^\./, '');
            if (!this.cookies.has(domain)) this.cookies.set(domain, new Map());
            if (value) this.cookies.get(domain).set(name, value);
            else this.cookies.get(domain).delete(name);
        }
    }
    cookieNames() {
        const names = new Set();
        for (const jar of this.cookies.values()) for (const k of jar.keys()) names.add(k);
        return names;
    }
    cookieHeaderAll() {
        const parts = [];
        for (const jar of this.cookies.values()) for (const [k, v] of jar) parts.push(k + '=' + v);
        return parts.join('; ');
    }
    setCookie(domain, name, value) {
        if (!this.cookies.has(domain)) this.cookies.set(domain, new Map());
        this.cookies.get(domain).set(name, value);
    }
    async request(method, url, opt = {}) {
        const timeout = (opt.timeout || 10) * 1000;
        let target = url;
        if (opt.params) {
            const qs = new URLSearchParams();
            for (const [k, v] of Object.entries(opt.params)) {
                if (Array.isArray(v)) v.forEach((x) => qs.append(k, x));
                else qs.append(k, v);
            }
            target += (target.includes('?') ? '&' : '?') + qs.toString();
        }
        const headers = Object.assign({}, this.headers, opt.headers || {});
        let body = null;
        if (opt.json !== undefined && opt.json !== null) {
            body = Buffer.from(JSON.stringify(opt.json), 'utf8');
            if (!headers['Content-Type']) headers['Content-Type'] = 'application/json; charset=utf-8';
        } else if (opt.data !== undefined && opt.data !== null) {
            if (typeof opt.data === 'object' && !Buffer.isBuffer(opt.data)) {
                body = Buffer.from(new URLSearchParams(opt.data).toString(), 'utf8');
                if (!headers['Content-Type']) headers['Content-Type'] = 'application/x-www-form-urlencoded';
            } else {
                body = Buffer.isBuffer(opt.data) ? opt.data : Buffer.from(String(opt.data), 'utf8');
            }
        }
        if (!headers['Accept-Encoding']) headers['Accept-Encoding'] = 'gzip';
        const allowRedirects = opt.allow_redirects !== false;
        let current = target;
        let curMethod = method;
        let curBody = body;
        for (let hop = 0; hop <= 10; hop++) {
            const u = new URL(current);
            const h = Object.assign({}, headers);
            const ck = this._cookieHeader(u.hostname);
            if (ck && !h.Cookie && !h.cookie) h.Cookie = ck;
            if (curBody) h['Content-Length'] = curBody.length;
            const resp = await new Promise((resolve, reject) => {
                const lib = u.protocol === 'https:' ? https : http;
                const req = lib.request(u, {
                    method: curMethod, headers: h, rejectUnauthorized: false,
                }, (res) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
                    res.on('error', reject);
                });
                req.on('error', reject);
                req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
                if (curBody) req.write(curBody);
                req.end();
            });
            this._storeCookies(u.hostname, resp.headers['set-cookie']);
            let raw = resp.body;
            const enc = String(resp.headers['content-encoding'] || '').toLowerCase();
            try {
                if (enc.includes('gzip') && raw.length) raw = zlib.gunzipSync(raw);
                else if (enc.includes('deflate') && raw.length) raw = zlib.inflateSync(raw);
                else if (enc.includes('br') && raw.length) raw = zlib.brotliDecompressSync(raw);
            } catch (e) { /* keep raw */ }
            const loc = resp.headers.location;
            if (allowRedirects && loc && [301, 302, 303, 307, 308].includes(resp.status) && hop < 10) {
                current = new URL(loc, current).toString();
                if ([301, 302, 303].includes(resp.status) && curMethod !== 'GET' && curMethod !== 'HEAD') {
                    curMethod = 'GET'; curBody = null;
                    delete headers['Content-Type']; delete headers['Content-Length'];
                }
                continue;
            }
            const hdrs = {};
            for (const [k, v] of Object.entries(resp.headers)) hdrs[k] = v;
            return new Resp(resp.status, hdrs, raw, current);
        }
        throw new Error('too many redirects');
    }
    get(url, opt) { return this.request('GET', url, opt); }
    post(url, opt) { return this.request('POST', url, opt); }
    head(url, opt) { return this.request('HEAD', url, opt); }
}
const makeSession = (ua = MOBILE_UA) => new Session(ua);
const sharedSession = new Session();
const requests = {
    get: (url, opt) => sharedSession.get(url, opt),
    post: (url, opt) => sharedSession.post(url, opt),
};
async function httpGet(session, url, timeout = 8, headers) {
    const r = await session.get(url, { timeout, headers: headers || {} });
    return r.text;
}
function stripTags(s) {
    return String(s || '').replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .trim();
}
function attr(tag, name) {
    const m = new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + "\\s*=\\s*[\"']([^\"']*)[\"']", 'i').exec(tag || '');
    return m ? stripTags(m[1]) : '';
}
const quote = (s) => encodeURIComponent(String(s));

// ---------------- AES helpers (node crypto) ----------------
function aesEcbEncryptHex(key, text) {
    const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
    cipher.setAutoPadding(true);
    return Buffer.concat([cipher.update(Buffer.from(String(text), 'utf8')), cipher.final()]).toString('hex').toUpperCase();
}
function aesCbcEncryptB64(key, iv, raw) {
    const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
    cipher.setAutoPadding(true);
    const ct = Buffer.concat([cipher.update(raw), cipher.final()]);
    return Buffer.concat([iv, ct]).toString('base64');
}
function aesCbcDecryptB64(key, text) {
    const blob = Buffer.from(String(text).trim(), 'base64');
    const decipher = crypto.createDecipheriv('aes-128-cbc', key, blob.subarray(0, 16));
    decipher.setAutoPadding(true);
    return Buffer.concat([decipher.update(blob.subarray(16)), decipher.final()]).toString('utf8');
}

// ---------------- No-login engines: UC / Quark ----------------
class UCDrive {
    constructor(cookie = '') {
        this.PC_API = 'https://pc-api.uc.cn/1/clouddrive';
        this.SHARE_RE = /https?:\/\/drive\.uc\.cn\/s\/([0-9a-zA-Z]+)(?:\?pwd=(\w+))?/;
        this.cookie = cookie;
        this._stokenCache = {};
    }
    _headersCommon() { return { Referer: 'https://drive.uc.cn', Cookie: this.cookie || '', 'User-Agent': PC_UA }; }
    _headersAnon() { return { 'User-Agent': PC_UA, 'Accept-Encoding': 'identity', Referer: 'https://drive.uc.cn' }; }
    async _postJson(url, body, headers, timeout = 20) {
        const hdrs = Object.assign({ 'User-Agent': PC_UA, 'Content-Type': 'application/json; charset=utf-8' }, headers || {});
        const resp = await requests.post(url, { json: body, headers: hdrs, timeout });
        return resp.text;
    }
    async shareToken(pwdId, passcode = '') {
        const url = this.PC_API + '/share/sharepage/token?__t=' + Date.now();
        const text = await this._postJson(url, { pwd_id: pwdId, passcode: passcode || '' }, this._headersCommon());
        const data = JSON.parse(text);
        const stoken = (data.data || {}).stoken || '';
        if (stoken) this._stokenCache[pwdId] = stoken;
        return [data, stoken];
    }
    async _getStoken(pwdId, passcode = '') {
        if (this._stokenCache[pwdId]) return this._stokenCache[pwdId];
        return (await this.shareToken(pwdId, passcode))[1];
    }
    async listVideos(shareUrl, passcode = '', limit = 0) {
        const m = this.SHARE_RE.exec(shareUrl || '');
        if (!m) return [];
        const pwdId = m[1];
        const pc = passcode || m[2] || '';
        let stoken = '';
        try { stoken = await this._getStoken(pwdId, pc); } catch (e) { return []; }
        if (!stoken) return [];
        const out = [];
        await this._walk(pwdId, stoken, '0', out, 0, limit);
        return out;
    }
    async _walk(pwdId, stoken, pdirFid, out, depth, limit = 0) {
        if (depth > 12 || (limit && out.length >= limit)) return;
        let page = 1;
        for (;;) {
            const url = this.PC_API + '/share/sharepage/detail?pr=UCBrowser&fr=pc'
                + '&pwd_id=' + pwdId + '&stoken=' + quote(stoken) + '&pdir_fid=' + pdirFid
                + '&force=0&_page=' + page + '&_size=50&_sort=file_type:asc,file_name:asc';
            const r = await requests.get(url, { headers: this._headersCommon(), timeout: 10 });
            const data = r.json();
            const items = (data.data || {}).list || [];
            if (!items.length) break;
            for (const it of items) {
                if (it.dir) await this._walk(pwdId, stoken, it.fid || '0', out, depth + 1, limit);
                else if (it.file && ([1, 2].includes(it.category) || isVideoName(it.file_name))) {
                    out.push({ fid: it.fid || '', file_name: it.file_name || '未命名', size: it.size || 0, share_fid_token: it.share_fid_token || '', pwd_id: pwdId, stoken });
                }
                if (limit && out.length >= limit) return;
            }
            if (items.length < 50) break;
            page += 1;
        }
    }
    async downloadUrlAnon(pwdId, fid, fidToken) {
        let stoken = '';
        try { stoken = await this._getStoken(pwdId) || ''; } catch (e) { stoken = ''; }
        const body = { fids: [fid], fids_token: [fidToken], pwd_id: pwdId, stoken, speedup_session: '' };
        const text = await this._postJson(this.PC_API + '/file/download?pr=UCBrowser&fr=wechat', body, this._headersAnon());
        const data = JSON.parse(text);
        const arr = data.data || [];
        return arr.length ? (arr[0].download_url || '') : '';
    }
    async playAnonymous(pwdId, fid, fidToken) {
        const dl = await this.downloadUrlAnon(pwdId, fid, fidToken);
        if (!dl) return { parse: 0, url: '', header: this._headersAnon() };
        return { parse: 0, url: dl, header: { 'User-Agent': PC_UA, 'Accept-Encoding': 'identity', Referer: dl + '\\' } };
    }
    async streamAlive(dl, timeout = 6) {
        if (!dl) return false;
        try {
            const r = await requests.get(dl, {
                headers: { 'User-Agent': PC_UA, 'Accept-Encoding': 'identity', Referer: dl + '\\', Range: 'bytes=0-0' }, timeout,
            });
            return [200, 206].includes(r.status_code);
        } catch (e) { return false; }
    }
}

class QuarkDrive {
    constructor(cookie = '') {
        this.PC_API = 'https://drive-pc.quark.cn/1/clouddrive';
        this.SHARE_RE = /https?:\/\/pan\.quark\.cn\/s\/([0-9a-zA-Z]+)(?:\?pwd=(\w+))?/;
        this.cookie = cookie;
        this.session = makeSession(PC_UA);
        this._stokenCache = {};
    }
    _headers() {
        const h = { Referer: 'https://pan.quark.cn', 'User-Agent': PC_UA };
        if (this.cookie) h.Cookie = this.cookie;
        return h;
    }
    cookieHeader() {
        const parts = [];
        const ck = this.session.cookieHeaderAll();
        if (ck) parts.push(ck);
        if (this.cookie) parts.push(this.cookie);
        return parts.join('; ');
    }
    async _postJson(url, body, headers, timeout = 20) {
        const hdrs = Object.assign({ 'User-Agent': PC_UA, 'Content-Type': 'application/json; charset=utf-8' }, headers || {});
        const resp = await this.session.post(url, { json: body, headers: hdrs, timeout });
        return resp.text;
    }
    async shareToken(pwdId, passcode = '') {
        try {
            const text = await this._postJson(
                this.PC_API + '/share/sharepage/token?__t=' + Date.now(),
                { pwd_id: pwdId, passcode: passcode || '' }, this._headers());
            const data = JSON.parse(text);
            const stoken = (data.data || {}).stoken || '';
            if (stoken) this._stokenCache[pwdId] = stoken;
            return [data, stoken];
        } catch (e) { return [{}, '']; }
    }
    async _getStoken(pwdId, passcode = '') {
        if (this._stokenCache[pwdId]) return this._stokenCache[pwdId];
        return (await this.shareToken(pwdId, passcode))[1];
    }
    async listVideos(shareUrl, passcode = '', limit = 0) {
        const m = this.SHARE_RE.exec(shareUrl || '');
        if (!m) return [];
        const pwdId = m[1];
        const pc = passcode || m[2] || '';
        let stoken = '';
        try { stoken = await this._getStoken(pwdId, pc); } catch (e) { return []; }
        if (!stoken) return [];
        const out = [];
        await this._walk(pwdId, stoken, '0', out, 0, limit);
        return out;
    }
    async _walk(pwdId, stoken, pdirFid, out, depth, limit = 0) {
        if (depth > 12 || (limit && out.length >= limit)) return;
        let page = 1;
        for (;;) {
            const url = this.PC_API + '/share/sharepage/detail?pr=ucpro&fr=pc'
                + '&pwd_id=' + pwdId + '&stoken=' + quote(stoken) + '&pdir_fid=' + pdirFid
                + '&force=0&_page=' + page + '&_size=50&_sort=file_type:asc,file_name:asc';
            let items;
            try {
                const r = await this.session.get(url, { headers: this._headers(), timeout: 10 });
                items = (r.json().data || {}).list || [];
            } catch (e) { break; }
            if (!items.length) break;
            for (const it of items) {
                if (it.dir) await this._walk(pwdId, stoken, it.fid || '0', out, depth + 1, limit);
                else if (it.file && ([1, 2].includes(it.category) || isVideoName(it.file_name))) {
                    out.push({ fid: it.fid || '', file_name: it.file_name || '未命名', size: it.size || 0, share_fid_token: it.share_fid_token || '', pwd_id: pwdId, stoken });
                }
                if (limit && out.length >= limit) return;
            }
            if (items.length < 50) break;
            page += 1;
        }
    }
    async _warmSession(pwdId, stoken) {
        if (this.session.cookieNames().has('__pugs')) return;
        try { await this._walk(pwdId, stoken, '0', [], 0, 1); } catch (e) { /* ignore */ }
    }
    async downloadInfo(pwdId, fid, fidToken) {
        let stoken = '';
        try { stoken = await this._getStoken(pwdId) || ''; } catch (e) { stoken = ''; }
        const anonymous = !this.cookie;
        if (!anonymous) await this._warmSession(pwdId, stoken);
        const body = { fids: [fid], fids_token: [fidToken], pwd_id: pwdId, stoken, speedup_session: '' };
        const url = this.PC_API + '/file/download?pr=pc&fr=' + (anonymous ? 'wechat' : 'pc');
        try {
            let text;
            if (anonymous) {
                const hdrs = Object.assign(this._headers(), { 'Content-Type': 'application/json; charset=utf-8' });
                text = (await requests.post(url, { json: body, headers: hdrs, timeout: 20 })).text;
            } else {
                text = await this._postJson(url, body, this._headers());
            }
            const arr = JSON.parse(text).data || [];
            if (!arr.length) return {};
            const it = arr[0];
            return { url: it.download_url || '', size: parseInt(it.size || 0, 10) || 0, name: it.file_name || '' };
        } catch (e) { return {}; }
    }
    async downloadUrlAnon(pwdId, fid, fidToken) {
        return (await this.downloadInfo(pwdId, fid, fidToken)).url || '';
    }
    async playAnonymous(pwdId, fid, fidToken) {
        const dl = await this.downloadUrlAnon(pwdId, fid, fidToken);
        if (!dl) return { parse: 0, url: '', header: this._headers() };
        const h = { 'User-Agent': PC_UA, 'Accept-Encoding': 'identity', Referer: 'https://pan.quark.cn' };
        if (this.cookie) {
            const ck = this.cookieHeader();
            if (ck) h.Cookie = ck;
        }
        return { parse: 0, url: dl, header: h };
    }
    async streamAlive(dl, timeout = 6) {
        if (!dl) return false;
        const h = { 'User-Agent': PC_UA, 'Accept-Encoding': 'identity', Referer: 'https://pan.quark.cn', Range: 'bytes=0-0' };
        if (this.cookie) {
            const ck = this.cookieHeader();
            if (ck) h.Cookie = ck;
        }
        try {
            const getter = this.cookie ? this.session : sharedSession;
            const r = await getter.get(dl, { headers: h, timeout });
            return [200, 206].includes(r.status_code);
        } catch (e) { return false; }
    }
}

// ---------------- No-login engines: Feijipan / Lanzou / Yidong ----------------
class FeijipanDrive {
    constructor() {
        this.SHARE_RE = /https?:\/\/share\.feijipan\.com\/s\/([A-Za-z0-9]+)/;
        this.API = 'https://api.feijipan.com/';
        this.KEY = Buffer.from('dingHao-disk-app', 'utf8');
        this._HEADERS = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
            'Accept-Language': 'zh-CN,zh;q=0.9',
            'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
            'sec-ch-ua-mobile': '?0',
            'sec-ch-ua-platform': '"Windows"',
            'Sec-Fetch-Dest': 'document',
            'Sec-Fetch-Mode': 'navigate',
            'Sec-Fetch-Site': 'same-site',
            'Sec-Fetch-User': '?1',
            'Upgrade-Insecure-Requests': '1',
        };
        this._sess = new Session();
        this._sess.headers = Object.assign({}, this._HEADERS);
    }
    _uuid() {
        const alpha = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_';
        let s = '';
        for (let i = 0; i < 20; i++) s += alpha[crypto.randomInt(alpha.length)];
        return s;
    }
    _common(shareId, uuid, code) {
        uuid = uuid || this._uuid();
        const p = {
            devType: 6, devModel: 'Chrome', uuid, extra: 2,
            timestamp: aesEcbEncryptHex(this.KEY, String(Date.now())),
        };
        if (shareId) p.shareId = shareId;
        if (code) p.code = code;
        p.type = 0; p.offset = 1; p.limit = 110; p.referer = '';
        return [uuid, p];
    }
    async listVideos(shareUrl, limit = 0, code = null, timeout = 20) {
        const m = this.SHARE_RE.exec(shareUrl || '');
        if (!m) return [];
        const shareId = m[1];
        let data; let uuid;
        try {
            const [u, p] = this._common(shareId, null, code);
            uuid = u;
            const url = this.API + 'ws/recommend/list?'
                + Object.entries(p).map(([k, v]) => k + '=' + quote(v)).join('&');
            const h = Object.assign({}, this._HEADERS, {
                Referer: 'https://share.feijipan.com/', Origin: 'https://share.feijipan.com', appToken: '',
            });
            const r = await this._sess.post(url, { headers: h, timeout });
            data = r.json();
        } catch (e) { return []; }
        if (!data || typeof data !== 'object' || !['0', 'None', 'undefined'].includes(String(data.status))) return [];
        const out = [];
        for (const grp of data.list || []) {
            for (const f of grp.fileList || []) {
                out.push({ file_name: f.fileName || f.fileId, fid: f.fileId, size: f.fileSize, link_id: shareId, uuid });
                if (limit && out.length >= limit) return out;
            }
        }
        return out;
    }
    async play(fid, linkId, uuid, timeout = 20) {
        uuid = uuid || this._uuid();
        const ms = Date.now();
        const params = {
            downloadId: aesEcbEncryptHex(this.KEY, fid + '|'),
            enable: 1, devType: 6, uuid,
            timestamp: aesEcbEncryptHex(this.KEY, String(ms)),
            auth: aesEcbEncryptHex(this.KEY, fid + '|' + ms),
            shareId: linkId,
        };
        const url = this.API + 'ws/file/redirect?'
            + Object.entries(params).map(([k, v]) => k + '=' + quote(v)).join('&');
        const h = Object.assign({}, this._HEADERS, {
            Referer: 'https://share.feijipan.com/s/' + linkId, appToken: '',
        });
        try {
            const r = await this._sess.get(url, { headers: h, timeout, allow_redirects: false });
            if ([301, 302, 303, 307, 308].includes(r.status_code)) {
                const loc = r.headers.location || r.headers.Location || '';
                if (loc) return { parse: 0, url: loc, header: { 'User-Agent': this._HEADERS['User-Agent'] } };
            }
        } catch (e) { /* fall through */ }
        return { parse: 0, msg: '小飞机直链获取失败（分享可能已失效或需登录）' };
    }
}

const LZ_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.39 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.39';
const BROWSER_HEADERS = {
    'User-Agent': LZ_UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-User': '?1',
    'Upgrade-Insecure-Requests': '1',
};
const LZ_ACW_BOX = [6, 28, 34, 31, 33, 18, 30, 23, 9, 8, 19, 38, 17, 24, 0, 5, 32, 21, 10, 22, 25, 14, 15, 3, 16, 27, 13, 35, 2, 29, 11, 26, 4, 36, 1, 39, 37, 7, 20, 12];
const LZ_ACW_MASK = '3000176000856006061501533003690027800375';
const lzSession = new Session();
lzSession.headers = Object.assign({}, BROWSER_HEADERS);

async function lzReq(url, headers, data, follow = true, timeout = 20) {
    const h = Object.assign({}, BROWSER_HEADERS, headers || {});
    try {
        const r = data !== undefined && data !== null
            ? await lzSession.post(url, { headers: h, data, timeout, allow_redirects: follow })
            : await lzSession.get(url, { headers: h, timeout, allow_redirects: follow });
        const hh = {};
        for (const [k, v] of Object.entries(r.headers)) hh[k.toLowerCase()] = v;
        return [r.status_code, hh, r.content];
    } catch (e) {
        return [-1, {}, Buffer.from(String(e && e.message || e), 'utf8')];
    }
}
function lzAcw(arg1) {
    const box = new Array(arg1.length).fill('\0');
    LZ_ACW_BOX.forEach((j, i) => { if (j < box.length && i < arg1.length) box[j] = arg1[i]; });
    const h1 = box.join('');
    let out = '';
    for (let i = 0; i < Math.min(h1.length, LZ_ACW_MASK.length) - 1; i += 2) {
        const v1 = parseInt(h1.slice(i, i + 2), 16);
        const v2 = parseInt(LZ_ACW_MASK.slice(i, i + 2), 16);
        if (Number.isNaN(v1) || Number.isNaN(v2)) break;
        out += (v1 ^ v2).toString(16).padStart(2, '0');
    }
    return out;
}
async function lzGetHtml(url, referer, timeout = 20) {
    const hdr = referer ? { Referer: referer } : {};
    let [st, h, b] = await lzReq(url, hdr, null, true, timeout);
    let t = b.toString('utf8');
    for (let i = 0; i < 8; i++) {
        const m = /arg1='([0-9A-Z]+)'/.exec(t);
        if (!m) break;
        lzSession.setCookie(new URL(url).hostname, 'acw_sc__v2', lzAcw(m[1]));
        [st, h, b] = await lzReq(url, hdr, null, true, timeout);
        t = b.toString('utf8');
    }
    return [st, h, t];
}
function lzSplitShare(url) {
    const m = /^(https?:\/\/[^/]+)\/(.*)$/.exec(String(url || '').trim());
    if (!m) throw new Error('不是蓝奏云链接: ' + url);
    return [m[1], m[2].split('?')[0].split('#')[0].replace(/^\/+|\/+$/g, '')];
}
const lzFirst = (t, pat, dflt = null) => {
    const m = new RegExp(pat).exec(t || '');
    return m ? m[1] : dflt;
};
async function lzListFiles(shareUrl, pwd = null, timeout = 20) {
    const [host, sid] = lzSplitShare(shareUrl);
    const [st, , t] = await lzGetHtml(host + '/' + sid, host + '/', timeout);
    const info = { host, share_id: sid, http: st, files: [], need_pwd: false };
    if (t.includes('取消分享') || t.includes('来晚啦')) { info.err = '分享已失效'; return [false, info]; }
    if (t.includes('filemoreajax.php') || t.includes('pwdload') || t.includes('passwddiv')) {
        const vardefs = {};
        for (const m of t.matchAll(/var\s+(\w+)\s*=\s*'([^']*)'/g)) vardefs[m[1]] = m[2];
        const fid = lzFirst(t, 'file=(\\d+)');
        const uid = lzFirst(t, "'uid'\\s*:\\s*'([^']*)'");
        const puid = lzFirst(t, "'puid'\\s*:\\s*'([^']*)'");
        const tvar = lzFirst(t, "'t'\\s*:\\s*(\\w+)");
        const kvar = lzFirst(t, "'k'\\s*:\\s*(\\w+)");
        const name = lzFirst(t, "var\\s+in7q1h\\s*=\\s*'([^']*)'");
        if (!fid) { info.err = '解析提取码页失败（fid 未找到）'; return [false, info]; }
        if (pwd === null || pwd === undefined) {
            info.need_pwd = true; info.err = '需要提取码'; info.fname = name;
            return [false, info];
        }
        const data = {
            lx: 2, fid, uid: uid || '', puid: puid || '', pg: 1, rep: 0,
            t: vardefs[tvar || ''] || '', k: vardefs[kvar || ''] || '', up: 1, ls: 1, pwd,
        };
        const [, , b2] = await lzReq(host + '/filemoreajax.php?file=' + fid, {
            Referer: host + '/' + sid, Origin: host, 'X-Requested-With': 'XMLHttpRequest',
            Accept: 'application/json, text/javascript, */*; q=0.01',
        }, data, true, timeout);
        let j;
        try { j = JSON.parse(b2.toString('utf8')); } catch (e) {
            info.err = 'filemoreajax 返回非 JSON'; return [false, info];
        }
        info.zt = j.zt;
        if (String(j.zt) === '3') { info.err = '提取码不正确'; return [false, info]; }
        if (!['1', '6'].includes(String(j.zt))) { info.err = 'filemoreajax zt=' + j.zt; return [false, info]; }
        const files = (j.text || []).map((it) => ({ id: it.id, name: it.name_all, size: it.size, time: it.time, icon: it.icon }));
        if (!files.length) { info.err = '没有文件'; return [false, info]; }
        info.files = files;
        return [true, info];
    }
    if (t.includes('<iframe')) {
        const ttl = lzFirst(t, '<title>(.*?)</title>', '') || '';
        const size = lzFirst(t, '大小\\W*([0-9.]+\\s*[BKMG]+)', '');
        info.files = [{ id: sid, name: ttl.replace(' - 蓝奏云', '').trim(), size, time: '', icon: '' }];
        return [true, info];
    }
    const subs = [...t.matchAll(/(?:folderlink|mbxfolder).+?href="\/([^"]+)"/g)].map((m) => m[1]);
    if (subs.length) { info.folder = true; info.subs = subs; return [true, info]; }
    info.err = '未识别的页面结构（len=' + t.length + '）';
    return [false, info];
}
async function lzFileUrl(host, fileId, timeout = 20) {
    const [st, , t] = await lzGetHtml(host + '/' + fileId, host + '/', timeout);
    const m = /<iframe[^>]*src="([^"]+)"/.exec(t);
    if (!m) return [false, { err: '文件页没有 iframe', http: st }];
    const src = m[1].startsWith('http') ? m[1] : host + m[1];
    const [, , t2] = await lzGetHtml(src, host + '/' + fileId, timeout);
    const ajaxdata = lzFirst(t2, "var\\s+ajaxdata\\s*=\\s*'([^']*)'");
    const wpSign = lzFirst(t2, "var\\s+wp_sign\\s*=\\s*'([^']*)'");
    const kdns = lzFirst(t2, 'var\\s+kdns\\s*=\\s*(\\d+)', '0');
    let d1 = lzFirst(t2, "var\\s+domain1\\s*=\\s*'([^']*)'");
    const d2 = lzFirst(t2, "var\\s+domain2\\s*=\\s*'([^']*)'");
    if (!ajaxdata || !wpSign) return [false, { err: 'iframe 页参数缺失' }];
    if (!d1 && !d2) {
        const mx = /url\s*:\s*'(\/ajaxfiles\.php\?file=\d+)'/.exec(t2);
        if (mx) d1 = host + mx[1];
    }
    let lastErr = null;
    for (const domAjax of [d1, d2].filter(Boolean)) {
        const data = { action: 'downprocess', websignkey: ajaxdata, signs: ajaxdata, sign: wpSign, websign: '', kd: kdns, ves: 1 };
        const [, , b3] = await lzReq(domAjax, {
            Referer: host + '/' + fileId, Origin: host, 'X-Requested-With': 'XMLHttpRequest',
            Accept: 'application/json, text/javascript, */*; q=0.01',
        }, data, true, timeout);
        let j;
        try { j = JSON.parse(b3.toString('utf8')); } catch (e) { lastErr = 'ajax 非 JSON'; continue; }
        if (String(j.zt) !== '1') { lastErr = JSON.stringify(j).slice(0, 200); continue; }
        const dl = String(j.dom || '').replace(/\/$/, '') + '/file/' + String(j.url || '').replace(/^\//, '');
        const dlHeaders = { Referer: host + '/' + fileId, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' };
        let [st4, h4, b4] = await lzReq(dl, dlHeaders, null, false, timeout);
        for (let i = 0; i < 8; i++) {
            const mm = /arg1='([0-9A-Z]+)'/.exec(b4.toString('utf8'));
            if (!mm) break;
            lzSession.setCookie(new URL(dl).hostname, 'acw_sc__v2', lzAcw(mm[1]));
            [st4, h4, b4] = await lzReq(dl, dlHeaders, null, false, timeout);
        }
        if (h4.location) return [true, { url: h4.location, http: st4 }];
        const t4 = b4.toString('utf8');
        if (t4.includes('down_r') && t4.includes('ajax.php')) {
            const mf = /'file'\s*:\s*'([^']+)'/.exec(t4);
            const msig = /'sign'\s*:\s*'([^']+)'/.exec(t4);
            const mel = /down_r\((\d+)\)/.exec(t4);
            if (mf && msig) {
                const aurl = dl.split('?')[0].replace(/\/$/, '') + '/ajax.php';
                const [, , b5] = await lzReq(aurl, { Referer: dl, 'X-Requested-With': 'XMLHttpRequest' },
                    { file: mf[1], el: mel ? mel[1] : '2', sign: msig[1] }, true, timeout);
                let j3 = {};
                try { j3 = JSON.parse(b5.toString('utf8')); } catch (e) { j3 = {}; }
                if (String(j3.zt) === '1' && j3.url) return [true, { url: j3.url, http: st4 }];
                lastErr = '验证页 ajax 失败';
                continue;
            }
        }
        let j2 = {};
        try { j2 = JSON.parse(t4); } catch (e) { j2 = {}; }
        if (j2 && j2.url) return [true, { url: j2.url, http: st4 }];
        lastErr = 'download page http=' + st4;
    }
    return [false, { err: lastErr || '全部域名失败' }];
}
class LanzouDrive {
    constructor() { this.SHARE_RE = /https?:\/\/([a-z0-9.-]*lanzou[a-z]*\.(?:com|net|org|cn))\/([^/\s"'<>]+)/; }
    async listVideos(shareUrl, limit = 0, code = null, timeout = 20) {
        if (!code) {
            const m = /[?&]pwd=([A-Za-z0-9]+)/.exec(shareUrl || '');
            if (m) code = m[1];
        }
        const [ok, info] = await lzListFiles(shareUrl, code, timeout);
        if (!ok) return [];
        const out = [];
        for (const f of info.files || []) {
            out.push({ file_name: f.name, fid: f.id, size: f.size, host: info.host, share_id: info.share_id });
            if (limit && out.length >= limit) break;
        }
        return out;
    }
    async play(fid, host, shareId, timeout = 20) {
        const [ok, u] = await lzFileUrl(host, fid, timeout);
        if (ok && u.url) return { parse: 0, url: u.url };
        return { parse: 0, msg: u.err || '蓝奏直链获取失败' };
    }
}

class YidongDrive {
    constructor() {
        this.SHARE_RE = /yun\.139\.com\/shareweb\/#?\/?w?\/i\/([A-Za-z0-9]+)/;
        this.BASE = 'https://share-kd-njs.yun.139.com/yun-share';
        this.KEY = Buffer.from('PVGDwmcvfs1uV3d1', 'utf8');
        this._HEADERS = {
            'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
            Accept: 'application/json, text/plain, */*',
            'Content-Type': 'application/json;charset=UTF-8',
            'X-Deviceinfo': '||9|12.27.0|firefox|140.0|12b780037221ab547c682223327dc9cd||linux unknow|1920X526|zh-CN|||',
            'hcy-cool-flag': '1', 'CMS-DEVICE': 'default', 'x-m4c-caller': 'PC',
            'X-Yun-Api-Version': 'v1',
            Origin: 'https://yun.139.com', Referer: 'https://yun.139.com/',
        };
        this._sess = new Session();
    }
    async _post(path, payload, timeout = 25) {
        const raw = Buffer.from(JSON.stringify(payload), 'utf8');
        const body = Buffer.from(aesCbcEncryptB64(this.KEY, crypto.randomBytes(16), raw), 'utf8');
        let last = null;
        for (let i = 0; i < 3; i++) {
            try {
                const r = await this._sess.post(this.BASE + path, { data: body, headers: this._HEADERS, timeout });
                try { return [true, JSON.parse(aesCbcDecryptB64(this.KEY, r.text))]; }
                catch (e) { return [false, { raw: r.text.slice(0, 200) }]; }
            } catch (e) { last = e; }
        }
        return [false, { raw: String(last && last.message || last) }];
    }
    _list(linkId, pCaId = '', timeout = 25, passwd = '') {
        const req = { account: '', linkID: linkId, pCaID: pCaId || 'root' };
        if (passwd) req.passwd = passwd;
        return this._post('/richlifeApp/devapp/IOutLink/getOutLinkInfoV6', { getOutLinkInfoReq: req }, timeout);
    }
    _content(linkId, contentId, timeout = 25) {
        return this._post('/richlifeApp/devapp/IOutLink/getContentInfoFromOutLink',
            { getContentInfoFromOutLinkReq: { account: '', linkID: linkId, contentId } }, timeout);
    }
    _ok(d) { return d && typeof d === 'object' && String(d.resultCode) === '0'; }
    async listVideos(shareUrl, limit = 0, code = null, depth = 4, timeout = 25) {
        const m = this.SHARE_RE.exec(shareUrl || '');
        if (!m) return [];
        if (!code) {
            const mp = /[?&]pwd=([A-Za-z0-9]+)/.exec(shareUrl || '');
            if (mp) code = mp[1];
        }
        const linkId = m[1];
        const files = [];
        let frontier = [''];
        for (let d = 0; d < Math.max(1, depth); d++) {
            const nxt = [];
            for (const pid of frontier) {
                const [ok, resp] = await this._list(linkId, pid, timeout, code || '');
                if (!ok || !this._ok(resp)) continue;
                const data = resp.data || {};
                for (const f of data.coLst || []) files.push(f);
                if (limit && files.length >= limit) break;
                for (const c of (data.caLst || []).slice(0, 3)) if (c.caID) nxt.push(c.caID);
            }
            if (limit && files.length >= limit) break;
            if (!nxt.length) break;
            frontier = nxt.slice(0, 8);
        }
        const res = [];
        for (const f of files) {
            res.push({ file_name: f.coName || f.coID, fid: f.coID, size: f.coSize, link_id: linkId, suffix: f.coSuffix });
            if (limit && res.length >= limit) break;
        }
        return res;
    }
    async _forceHq(url, timeout = 15) {
        const u = String(url || '');
        if (!u.includes('.m3u8')) return u;
        let txt;
        try {
            const r = await this._sess.get(u, {
                headers: { 'User-Agent': this._HEADERS['User-Agent'], Referer: 'https://yun.139.com/' }, timeout,
            });
            txt = r.text || '';
        } catch (e) { return u; }
        if (!txt.includes('#EXT-X-STREAM-INF')) return u;
        let best = null; let bestArea = -1;
        const lines = txt.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
                const mres = /RESOLUTION=(\d+)x(\d+)/.exec(lines[i]);
                if (i + 1 < lines.length && !lines[i + 1].startsWith('#')) {
                    const area = mres ? parseInt(mres[1], 10) * parseInt(mres[2], 10) : 0;
                    if (area > bestArea) { bestArea = area; best = lines[i + 1]; }
                }
            }
        }
        if (!best) return u;
        let child = new URL(best, u).toString();
        if (!best.includes('?') && u.includes('?')) child += '?' + u.split('?', 2)[1];
        return child;
    }
    async play(fid, linkId, code, timeout = 25) {
        const [ok, d] = await this._content(linkId, fid, timeout);
        if (!ok || !this._ok(d)) return { parse: 0, msg: '移动云盘直链获取失败（分享可能已失效）' };
        const ci = (d.data || {}).contentInfo || {};
        const url = ci.presentHURL || ci.presentURL || ci.presentLURL;
        if (!url) return { parse: 0, msg: '移动云盘未返回播放地址（可能非视频或需登录）' };
        return { parse: 0, url: await this._forceHq(url), header: { 'User-Agent': this._HEADERS['User-Agent'] } };
    }
}

// ---------------- Site adapters (22 pan sites) ----------------
const quotePy = (s) => encodeURIComponent(String(s == null ? '' : s)).replace(/%2F/g, '/');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LINK_TITLES = new Map();
function cacheLinkTitle(url, name) {
    const n = String(name || '').replace(/<\/?em>/gi, '').trim();
    if (!url || !n || n.startsWith('http')) return;
    if (LINK_TITLES.size >= 600) LINK_TITLES.delete(LINK_TITLES.keys().next().value);
    LINK_TITLES.set(url, n);
}
function absUrl(base, href) {
    href = String(href || '').trim();
    if (!href) return '';
    if (href.startsWith('//')) return 'https:' + href;
    if (href.startsWith('/')) return base + href;
    if (href.startsWith('http')) return href;
    return base + '/' + href;
}
function toDetailUrl(url) {
    const m = /^(.*?)(?:\/index\.php)?\/vod\/play\/id\/(\d+)/.exec(url || '');
    if (m) return m[1] + '/index.php/vod/detail/id/' + m[2] + '.html';
    return url;
}
function extractPans(text) {
    const out = {};
    const s = String(text || '');
    for (const [kind, rx] of PAN_RES) {
        const g = new RegExp(rx.source, 'g');
        let m;
        while ((m = g.exec(s))) {
            const link = m[0].replace(/[\\"'.,;)]+$/, '');
            if (!out[kind]) out[kind] = [];
            if (!out[kind].includes(link)) out[kind].push(link);
        }
    }
    return out;
}
function freeKind(u) {
    for (const [kind, rx] of PAN_RES) if (FREE_KINDS.includes(kind) && rx.test(u || '')) return kind;
    return '';
}
function guessShowName(fname) {
    let s = String(fname || '');
    s = s.replace(/\.[a-z0-9]{2,4}$/i, '');
    s = s.split(/[([【]/)[0];
    s = s.replace(/\.S\d{1,2}E\d{1,3}.*$/i, '').replace(/\.E\d{1,3}.*$/i, '');
    s = s.split(/第[\d一二三四五六七八九十百]+[集期话回]/)[0];
    s = s.replace(/[\s._-]*(2160p|1080p|720p|4k|8k|web-?dl|hdr|hevc|x26[45]|h\.?26[45]|aac|remux|bluray|bdrip).*$/i, '');
    s = s.replace(/[\s._-]*(19|20)\d{2}.*$/, '');
    s = s.replace(/^[\d\s._-]+|[\d\s._-]+$/g, '').trim();
    return s.length >= 2 && s.length <= 24 ? s : '';
}
function bestShowName(fnames) {
    let best = '';
    for (const f of (fnames || []).slice(0, 5)) {
        const g = guessShowName(f);
        if (!g) continue;
        const hasCn = /[一-鿿]/.test(g);
        const bestCn = /[一-鿿]/.test(best);
        if (!best || (hasCn && !bestCn) || (hasCn === bestCn && g.length > best.length)) best = g;
    }
    return best;
}

// episode id codec / numbering / naming
const EP_PREFIX = { UC: 'U', '夸克': 'Q', '小飞机': 'F', '蓝奏': 'L', '移动云盘': 'Y' };
const EP_KIND = { U: 'UC', Q: '夸克', F: '小飞机', L: '蓝奏', Y: '移动云盘' };
function epEncode(kind, item) {
    const payload = {};
    for (const k of ['fid', 'pwd_id', 'share_fid_token', 'link_id', 'host', 'file_name']) payload[k] = item[k] || '';
    return EP_PREFIX[kind] + '~' + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}
function epDecode(playId) {
    const s = String(playId || '');
    if (s.length < 2 || s[1] !== '~' || !EP_KIND[s[0]]) return ['', {}];
    try { return [EP_KIND[s[0]], JSON.parse(Buffer.from(s.slice(2), 'base64url').toString('utf8'))]; }
    catch (e) { return ['', {}]; }
}
const CN_DIGIT = { '零': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
function cn2int(s) {
    s = String(s || '');
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    let total = 0; let cur = 0;
    for (const ch of s) {
        if (ch in CN_DIGIT) cur = CN_DIGIT[ch];
        else if (ch === '十') { total += (cur || 1) * 10; cur = 0; }
        else if (ch === '百') { total += (cur || 1) * 100; cur = 0; }
        else return null;
    }
    return total + cur;
}
function epNum(fname) {
    let s = String(fname || '').replace(/\.[a-z0-9]{2,4}$/i, '');
    let m = /S(\d{1,2})E(\d{1,3})/i.exec(s);
    if (m) return [parseInt(m[1], 10), parseInt(m[2], 10)];
    let season = 1;
    m = /第(\d+|[零一二两三四五六七八九十百]+)[季部]/.exec(s);
    if (m) { season = cn2int(m[1]) || 1; s = s.replace(m[0], ' '); }
    const pats = [
        /第(\d+|[零一二两三四五六七八九十百]+)[集期话回]/,
        /\b[Ee][Pp]?\s*0*(\d{1,3})\b/,
        /\[(\d{1,3})\]/,
        /(?:^|[\s._\-()（）【])0*(\d{1,3})(?:[\s._\-()）】]|$)/,
    ];
    for (const p of pats) {
        m = p.exec(s);
        if (m) {
            const ep = cn2int(m[1]);
            if (ep && ep > 0 && ep < 1000) return [season, ep];
        }
    }
    return [season, null];
}
function sortEps(items) {
    const seen = new Set(); const uniq = [];
    for (const it of items) {
        const k = it.fid || it.link_id || it.file_name;
        if (seen.has(k)) continue;
        seen.add(k); uniq.push(it);
    }
    const numbered = new Map(); const rest = [];
    for (const it of uniq) {
        const [season, ep] = epNum(it.file_name);
        it._season = season; it._ep = ep;
        if (ep) {
            const key = season + ':' + ep;
            const old = numbered.get(key);
            if (!old || (it.size || 0) > (old.size || 0)) numbered.set(key, it);
        } else rest.push(it);
    }
    const sorted = [...numbered.values()].sort((a, b) => a._season - b._season || a._ep - b._ep);
    const names = new Set(sorted.map((i) => i.file_name));
    rest.sort((a, b) => String(a.file_name).localeCompare(String(b.file_name)));
    return sorted.concat(rest.filter((i) => !names.has(i.file_name)));
}
function epName(fname, idx, size, season, ep) {
    const raw = String(fname || '');
    let base;
    if (ep) base = (season > 1 ? 'S' + String(season).padStart(2, '0') : '') + '第' + String(ep).padStart(2, '0') + '集';
    else {
        const noExt = raw.replace(/\.[a-z0-9]{2,4}$/i, '');
        base = (/[一-鿿]/.test(noExt) && noExt.length <= 24) ? noExt : (noExt.slice(0, 20) || '第' + String(idx).padStart(2, '0') + '集');
    }
    const segs = [];
    const q = /(2160p|1080p|720p|4k|8k)/i.exec(raw);
    if (q) segs.push(q[1].toLowerCase() === '2160p' ? '4K' : q[1].toUpperCase());
    const sz = Number(size) || 0;
    if (sz >= 1073741824) segs.push((sz / 1073741824).toFixed(1) + 'G');
    else if (sz > 0) segs.push(Math.round(sz / 1048576) + 'M');
    const ext = /\.([a-z0-9]{2,4})$/i.exec(raw);
    if (ext) segs.push(ext[1].toUpperCase());
    return (base + segs.join('·')).replace(/[$#]/g, ' ');
}

const SITES = [
    { id: '玩偶', name: '玩偶', type: 'wogg', site: ['https://www.wogg.net', 'https://wogg.xxooo.cf', 'https://woggpan.xxooo.cf'] },
    { id: '木偶', name: '木偶', type: 'webshare', site: ['https://123.666291.xyz', 'https://666.666291.xyz', 'https://www.muou.site', 'https://www.muou.asia'] },
    { id: '多多', name: '多多', type: 'webshare', site: ['https://tv.yydsys.top', 'https://tv.yydsys.cc', 'https://tv.214521.xyz'] },
    { id: '欧歌', name: '欧歌', type: 'webshare', site: ['https://woog.nxog.eu.org', 'https://woog.nxog.fun', 'https://woog.430520.xyz'] },
    { id: '二小', name: '二小', type: 'webshare', site: ['https://www.2xiaopan.top', 'https://2xiaopan.top', 'https://www.erxiaozhan.top', 'https://www.2xiaozhan.top', 'https://wexwp.cc'] },
    { id: '虎斑', name: '虎斑', type: 'webshare', site: ['http://38.76.197.172:16969'] },
    { id: '快映', name: '快映', type: 'webshare', site: ['http://38.76.197.172:12521'] },
    { id: '花卷', name: '花卷', type: 'webshare', site: ['https://www.hjzhencai.top'] },
    { id: '卡卡', name: '卡卡', type: 'kkpan', site: ['https://www.kkpans.com'] },
    { id: '即刻', name: '即刻', type: 'jike', site: ['https://api.uuuka.com'] },
    { id: '指南', name: '指南', type: 'zhinan', site: ['https://4kxc.com'] },
    { id: '双星', name: '双星', type: 'shuangxing', site: ['https://1.star2.cn'] },
    { id: '爱盼', name: '爱盼', type: 'aipan', site: ['https://www.aipan.me'] },
    { id: '觅盘', name: '觅盘', type: 'mipan', site: ['https://www.mipan.so'] },
    { id: '趣盘', name: '趣盘', type: 'qupan', site: ['https://b.funletu.com'] },
    { id: '盘搜', name: '盘搜', type: 'pansou', site: ['https://pansou.noisework.cn'] },
    { id: '盘搜2', name: '盘搜2', type: 'pansou', site: ['https://so.252035.xyz'] },
    { id: '盘搜3', name: '盘搜3', type: 'pansou', site: ['https://pan.ailinux.de'] },
    { id: '大盘搜', name: '大盘搜', type: 'dapanso', site: ['https://dapanso.com'] },
    { id: '皮搜', name: '皮搜', type: 'psou', site: ['https://psou.cc'] },
    { id: '小云搜', name: '小云搜', type: 'yunso', site: ['https://www.yunso.net'] },
    { id: '花园', name: '花园', type: 'gardenmix', site: ['https://api.animes.garden'], dmhy_site: ['https://dmhy.fanacg.com', 'https://share.dmhy.org'] },
];
const CATE_ID = [{ n: '电影', v: '1' }, { n: '剧集', v: '2' }, { n: '综艺', v: '3' }, { n: '动漫', v: '4' }, { n: '纪录片', v: '5' }, { n: '短剧', v: '26' }];
const nv = (arr) => [{ n: '全部', v: '' }].concat(arr.map((x) => ({ n: x, v: x })));
const FILTERS_WEBSHARE = {
    cateId: CATE_ID,
    class: nv(['Netflix', '惊悚', '悬疑', '剧情', '灾难', '冒险', '动作', '科幻', '喜剧', '爱情', '奇幻', '恐怖', '战争', '犯罪', '动画', '古装', '武侠', '权谋', '家庭', '历史', '传记', '警匪', '江湖', '职场', '音乐', '歌舞', '运动', '励志', '同xing', '换身']),
    area: nv(['大陆', '香港', '台湾', '美国', '韩国', '日本', '英国', '泰国', '法国', '印度', '西班牙', '俄罗斯', '加拿大', '澳大利亚', '意大利', '德国', '其他']),
    year: [{ n: '全部', v: '' }].concat(Array.from({ length: 27 }, (_, i) => ({ n: String(2026 - i), v: String(2026 - i) }))),
    by: [{ n: '最新', v: 'time' }, { n: '最热', v: 'hits' }, { n: '高分好评', v: 'score' }],
};
const FILTERS_WOGG = {
    cateId: CATE_ID,
    class: nv(['动作', '喜剧', '爱情', '科幻', '恐怖', '剧情', '战争', '警匪', '犯罪', '动画', '奇幻', '武侠', '冒险', '枪战', '悬疑', '惊悚', '经典', '青春', '文艺', '古装', '历史', '运动', '纪录片']),
    area: nv(['大陆', '香港', '台湾', '美国', '法国', '英国', '日本', '韩国', '德国', '泰国', '印度', '意大利', '西班牙', '加拿大', '其他']),
    year: FILTERS_WEBSHARE.year,
    by: FILTERS_WEBSHARE.by,
};

// ---- maccms (wogg + webshare) ----
const CAT_ALIASES = { 1: ['电影', '影片'], 2: ['剧集', '电视剧', '连续剧'], 3: ['综艺', '娱乐'], 4: ['动漫', '动画', '卡通'], 5: ['纪录片', '纪录'], 26: ['短剧', '微短剧'] };
const WOGG_FALLBACK_MAP = { 1: 1, 2: 2, 3: 4, 4: 3, 26: 6 };
function parseTypeLinks(html, pattern) {
    const out = []; const seen = new Set();
    const re = new RegExp('<a\\b([^>]*)>([\\s\\S]*?)</a>', 'gi');
    let m;
    while ((m = re.exec(html || ''))) {
        const href = attr(m[1], 'href');
        const im = pattern.exec(href);
        if (!im) continue;
        let name = attr(m[1], 'title') || stripTags(m[2]);
        if (!name) { const img = /<img\b([^>]*)>/i.exec(m[2]); if (img) name = attr(img[1], 'alt'); }
        name = name.replace(/&nbsp;/g, ' ').trim();
        if (!name || /^(更多|全部|查看|首页)/.test(name)) continue;
        const id = parseInt(im[1], 10);
        const key = id + ':' + name;
        if (seen.has(key)) continue;
        seen.add(key); out.push([id, name]);
    }
    return out;
}
function aliasMap(pairs) {
    const map = {};
    for (const [std, aliases] of Object.entries(CAT_ALIASES)) {
        for (const [id, name] of pairs) {
            if (aliases.some((a) => name.includes(a))) { map[std] = id; break; }
        }
    }
    return map;
}
async function webshareTypeMap(site) {
    if ('_typemap' in site) return site._typemap;
    let pairs = [];
    for (const path of ['/', '/index.php/vod/show/id/1.html']) {
        try {
            const html = await httpGet(site.session, site.url + path, 8);
            pairs = parseTypeLinks(html, /\/vod\/(?:type|show)\/id\/(\d+)/);
            if (pairs.length) break;
        } catch (e) { /* try next */ }
    }
    if (!pairs.length) { site._typemap = null; return null; }
    const map = aliasMap(pairs);
    if (!Object.keys(map).length) {
        const ids = new Set(pairs.map((p) => p[0]));
        if ([1, 2, 3, 4].every((i) => ids.has(i))) { site._typemap = { 1: 1, 2: 2, 3: 3, 4: 4 }; return site._typemap; }
    }
    site._typemap = map;
    return map;
}
async function woggTypeMap(site) {
    if ('_woggmap' in site) return site._woggmap;
    let pairs = [];
    try {
        const html = await httpGet(site.session, site.url + '/', 8);
        pairs = parseTypeLinks(html, /(?:vodshow\/|\/vod\/show\/id\/)(\d+)/);
    } catch (e) { pairs = []; }
    site._woggmap = pairs.length ? aliasMap(pairs) : Object.assign({}, WOGG_FALLBACK_MAP);
    return site._woggmap;
}
async function resolveCat(site, stdId) {
    const map = site.type === 'wogg' ? await woggTypeMap(site) : await webshareTypeMap(site);
    if (map === null) return stdId;
    return map[stdId] != null ? map[stdId] : null;
}
function maccmsCategoryUrl(site, catId, pg, extend, indexPhp) {
    const cls = quotePy(extend.class || ''); const area = quotePy(extend.area || '');
    const year = extend.year || ''; const by = extend.by || '';
    if (site.type === 'wogg') {
        return site.url + (indexPhp ? '/index.php' : '') + '/vodshow/' + catId + '-' + area + '-' + by + '-' + cls + '-----' + pg + '---' + year + '.html';
    }
    if (extend.class || extend.area || extend.year || extend.by) {
        let u = site.url + '/index.php/vod/show';
        if (area) u += '/area/' + area;
        if (by) u += '/by/' + by;
        if (cls) u += '/class/' + cls;
        u += '/id/' + catId + '/page/' + pg;
        if (year) u += '/year/' + year;
        return u + '.html';
    }
    return site.url + '/index.php/vod/show/id/' + catId + '/page/' + pg + '.html';
}
function maccmsParseList(site, html) {
    const out = []; const seen = new Set();
    const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(html || '')) && out.length < 90) {
        const href = attr(m[1], 'href');
        if (!/(\/vod\/detail\/|\/vod\/play\/|voddetail\/|vodplay\/)/.test(href)) continue;
        const img = /<img\b([^>]*)>/i.exec(m[2]);
        let title = attr(m[1], 'title') || (img ? attr(img[1], 'alt') : '') || stripTags(m[2].replace(/<img[^>]*>/gi, ''));
        title = title.replace(/\s+/g, ' ').trim().slice(0, 80);
        if (!title) continue;
        const vodId = toDetailUrl(absUrl(site.url, href));
        if (seen.has(vodId)) continue;
        seen.add(vodId);
        let pic = '';
        const pickImg = (tag) => attr(tag, 'data-src') || attr(tag, 'data-original') || attr(tag, 'src');
        if (img) pic = pickImg(img[1]);
        const after = (html || '').slice(re.lastIndex, re.lastIndex + 600);
        if (!pic) { const im2 = /<img\b([^>]*)>/i.exec(after); if (im2) pic = pickImg(im2[1]); }
        let remarks = '';
        const rm = /class="[^"]*(?:module-item-text|module-item-note)[^"]*"[^>]*>([\s\S]*?)<\//i.exec((html || '').slice(re.lastIndex, re.lastIndex + 300));
        if (rm) remarks = stripTags(rm[1]);
        out.push({ vod_id: vodId, vod_name: title, vod_pic: absUrl(site.url, pic), vod_remarks: remarks });
    }
    return out;
}
async function maccmsCategory(site, tid, pg, extend) {
    const std = String(extend.cateId || '1');
    const catId = await resolveCat(site, std);
    if (catId === null) return [];
    const html = await httpGet(site.session, maccmsCategoryUrl(site, catId, pg, extend, false), 8);
    let vods = maccmsParseList(site, html);
    if (!vods.length && site.type === 'wogg') {
        const html2 = await httpGet(site.session, maccmsCategoryUrl(site, catId, pg, extend, true), 8);
        vods = maccmsParseList(site, html2);
    }
    return vods;
}
async function maccmsSearch(site, key, pg) {
    const url = site.type === 'wogg'
        ? site.url + '/vodsearch/-------------.html?wd=' + quotePy(key) + '&submit='
        : site.url + '/index.php/vod/search/page/' + pg + '/wd/' + quotePy(key) + '.html';
    return maccmsParseList(site, await httpGet(site.session, url, 8));
}
async function maccmsDetailPans(site, detailUrl) {
    const html = await httpGet(site.session, toDetailUrl(detailUrl), 10);
    let pans = {};
    const re = /data-clipboard-text="([^"]*)"/gi;
    let m;
    while ((m = re.exec(html || ''))) {
        const got = extractPans(m[1]);
        for (const [k, v] of Object.entries(got)) {
            pans[k] = pans[k] || [];
            for (const link of v) if (!pans[k].includes(link)) pans[k].push(link);
        }
    }
    if (!Object.keys(pans).length) pans = extractPans(html);
    return [pans, html];
}

// ---- JSON API sites: kkpan / jike / aipan ----
async function kkpanList(site, url, isSearch) {
    const d = (await site.session.get(url, { timeout: 8 })).json();
    return (d.data || []).map((it) => ({
        vod_id: 'kk:' + it.id,
        vod_name: it.file_name || '',
        vod_pic: '',
        vod_remarks: isSearch ? (Math.round((it.file_size || 0) / 107374182.4) / 10) + 'G' : String(it.created_at || '').slice(0, 10),
    }));
}
const kkpanCategory = (site, tid, pg) => kkpanList(site, site.url + '/api/resources/public?page=' + pg + '&limit=24', false);
const kkpanSearch = (site, key, pg) => kkpanList(site, site.url + '/api/resources/public?page=' + pg + '&limit=24&search=' + quotePy(key), true);
async function kkpanDetail(site, realId) {
    const id = String(realId).replace(/^kk:/, '');
    const d = (await site.session.get(site.url + '/api/resources/public/' + id, { timeout: 8 })).json();
    const data = d.data || {};
    let pans = {};
    if (data.share_link) {
        for (const [kind, rx] of PAN_RES) if (rx.test(data.share_link)) { pans[kind] = [data.share_link]; break; }
    }
    if (!Object.keys(pans).length) pans = extractPans(JSON.stringify(data));
    return [pans, data.description || data.file_name || ''];
}
function jikeItems(d) {
    const out = [];
    for (const it of ((d.data || {}).items || [])) {
        if (!it.source_link) continue;
        const name = String(it.title || '').replace(/<\/?em>/gi, '');
        out.push({ vod_id: it.source_link, vod_name: name, vod_pic: '', vod_remarks: String(it.update_time || '').slice(0, 16) });
        cacheLinkTitle(it.source_link, name);
    }
    return out;
}
const jkNorm = (s) => String(s || '').replace(/[\s\-_·:：,，.。!！?？'"“”‘’()（）[\]【】《》<>]/g, '').toLowerCase();
function lcsLen(a, b) {
    let best = 0; let prev = new Array(b.length + 1).fill(0);
    for (let i = 1; i <= a.length; i++) {
        const cur = new Array(b.length + 1).fill(0);
        for (let j = 1; j <= b.length; j++) {
            cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : 0;
            if (cur[j] > best) best = cur[j];
        }
        prev = cur;
    }
    return best;
}
async function jikeSearch(site, key, pg) {
    const d = (await site.session.get(site.url + '/api/search?keyword=' + quotePy(key) + '&limit=50', { timeout: 8 })).json();
    const vods = jikeItems(d);
    const nk = jkNorm(key);
    vods.sort((a, b) => {
        const na = jkNorm(a.vod_name); const nb = jkNorm(b.vod_name);
        const ca = na.includes(nk) ? 0 : 1; const cb = nb.includes(nk) ? 0 : 1;
        if (ca !== cb) return ca - cb;
        if (ca === 0) return na.length - nb.length;
        return lcsLen(nb, nk) - lcsLen(na, nk);
    });
    return vods;
}
async function jikeCategory(site, tid, pg) {
    const d = (await site.session.get(site.url + '/api/contents/?page=' + pg, { timeout: 8 })).json();
    return jikeItems(d);
}
function aipanItems(d, isSearch) {
    const movies = d.movies || (d.data || {}).movies || [];
    return movies.map((it) => ({
        vod_id: 'ap:' + it.id,
        vod_name: it.title || '',
        vod_pic: it.cover || '',
        vod_remarks: isSearch ? String(it.subtitle || it.rate || '') : String(it.rate || ''),
    }));
}
async function aipanSearch(site, key) {
    return aipanItems((await site.session.get(site.url + '/api/movies/search?q=' + quotePy(key), { timeout: 8 })).json(), true);
}
async function aipanCategory(site, tid, pg) {
    return aipanItems((await site.session.get(site.url + '/api/movies/list?page=' + pg + '&pageSize=30', { timeout: 8 })).json(), false);
}
async function aipanDetail(site, realId) {
    const id = String(realId).replace(/^ap:/, '');
    const d = (await site.session.get(site.url + '/api/movies/detail/' + id, { timeout: 8 })).json();
    const pans = {};
    for (const p of d.panLinks || []) {
        const link = p.url || p.link || '';
        for (const [kind, rx] of PAN_RES) {
            if (rx.test(link)) {
                pans[kind] = pans[kind] || [];
                if (!pans[kind].includes(link)) pans[kind].push(link);
                break;
            }
        }
    }
    return [Object.keys(pans).length ? pans : extractPans(JSON.stringify(d)), d.synopsis || ''];
}

// chunk C marker
async function dapansoSearch(site, key, pg) {
    let html;
    try { html = await httpGet(site.session, site.url + '/search?keyword=' + quotePy(key) + '&page=' + pg, 12); }
    catch (e) { return []; }
    const out = [];
    for (const block of String(html || '').split('<div class="item').slice(1)) {
        const tm = /class="title"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
        const title = tm ? stripTags(tm[1]).slice(0, 40) : '';
        const seen = new Set();
        const re = /href="(https?:\/\/(?:pan\.quark\.cn|drive\.uc\.cn|caiyun\.139\.com)\/s\/[\w?=&-]+)"/gi;
        let m;
        while ((m = re.exec(block))) {
            if (seen.has(m[1])) continue;
            seen.add(m[1]);
            const kind = m[1].includes('pan.quark') ? '夸克' : m[1].includes('drive.uc') ? 'UC' : '移动云盘';
            out.push({ vod_id: m[1], vod_name: title, vod_pic: '', vod_remarks: kind + '免登' });
            cacheLinkTitle(m[1], title);
        }
    }
    return out;
}
const PANSOU_KINDS = [['UC', 'drive.uc.cn/s/'], ['夸克', 'pan.quark.cn/s/'], ['小飞机', 'share.' + 'feiji' + 'pan.com/s/'], ['蓝奏', null], ['移动云盘', 'yun.139' + '.com/share' + 'web/']];
async function pansouSearch(site, key) {
    const d = (await site.session.get(site.url + '/api/search?kw=' + quotePy(key), { timeout: 8 })).json();
    const merged = (d.data || {}).merged_by_type || {};
    const out = []; const counts = {};
    for (const items of Object.values(merged)) {
        for (const it of items || []) {
            let url = it.url || '';
            let kind = '';
            for (const [k, frag] of PANSOU_KINDS) {
                const hit = frag ? url.includes(frag) : /lanzou[a-z]*\.(com|net|org|cn)\//.test(url);
                if (hit) { kind = k; break; }
            }
            if (!kind || (counts[kind] || 0) >= 30) continue;
            counts[kind] = (counts[kind] || 0) + 1;
            if (it.password && !url.includes('?')) url += '?pwd=' + quotePy(it.password);
            const name = it.note || url;
            out.push({ vod_id: url, vod_name: name, vod_pic: '', vod_remarks: kind + '免登' });
            cacheLinkTitle(url, name);
        }
    }
    return out;
}
async function psouSearch(site, key) {
    let d;
    try { d = (await site.session.post(site.url + '/api/front/search_start', { data: { title: key }, timeout: 8 })).json(); }
    catch (e) { return []; }
    const out = [];
    for (const it of ((d.data || {}).local || [])) {
        let url = it.url || '';
        const kind = freeKind(url);
        if (!kind) continue;
        if (it.code && !url.includes('?')) url += '?pwd=' + it.code;
        const name = String(it.title || '').replace(/<\/?em>/gi, '');
        out.push({ vod_id: url, vod_name: name, vod_pic: '', vod_remarks: kind + '免登 ' + String(it.datetime || '').slice(0, 10) });
        cacheLinkTitle(url, name);
    }
    return out;
}
async function yunsoSearch(site, key) {
    const d = (await site.session.get(site.url + '/api/Core/search2?wd=' + quotePy(key), { timeout: 8 })).json();
    const html = String(d.data || '').replace(/\\\//g, '/');
    const out = []; const seen = new Set();
    const re = /<a\b[^>]*\burl="([^"]+)"([^>]*)>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(html)) && out.length < 40) {
        let url = m[1].replace(/[?&]+$/, '');
        if (seen.has(url)) continue;
        seen.add(url);
        const kind = freeKind(url);
        if (!kind) continue;
        const pa = /\bpa="([^"]*)"/.exec(m[2]);
        if (pa && pa[1] && !url.includes('?')) url += '?pwd=' + pa[1];
        const name = stripTags(m[3]);
        out.push({ vod_id: url, vod_name: name, vod_pic: '', vod_remarks: kind + '免登' });
        cacheLinkTitle(url, name);
    }
    return out;
}
async function qupanSearch(site, key, pg) {
    const d = (await site.session.post(site.url + '/search', {
        json: { keyword: key, categoryid: 0, filetypeid: 1, courseid: 1, page: pg, pageSize: 15, sortBy: 'sort', order: 'desc', offset: 0 },
        headers: { Origin: 'https://b.funletu.com', Referer: 'https://b.funletu.com/search' },
        timeout: 8,
    })).json();
    if (String(d.code) !== '200') return [];
    return (((d.data || {}).list) || []).map((it) => {
        const name = String(it.title || '').replace(/<\/?em>/gi, '');
        cacheLinkTitle(it.url, name);
        return { vod_id: it.url || '', vod_name: name, vod_pic: '', vod_remarks: String(it.updatetime || '') };
    }).filter((v) => v.vod_id);
}
async function mipanSearch(site, key, pg) {
    if (!site._token) {
        try {
            const d = (await site.session.get(site.url + '/api/token', { timeout: 5 })).json();
            site._token = d.token || (d.data || {}).token || '';
        } catch (e) { site._token = ''; }
        if (!site._token) return [];
    }
    const d = (await site.session.post(site.url + '/api/search', {
        json: { kw: key, page: pg }, headers: { 'x-mipan-token': site._token }, timeout: 8,
    })).json();
    let items = [];
    if (Array.isArray(d.data)) items = d.data;
    else for (const arr of Object.values((d.data || {}).merged_by_type || {})) items = items.concat(arr || []);
    const out = []; const seen = new Set();
    for (const it of items) {
        if (out.length >= 30) break;
        const raw = it.url || it.link || '';
        let url = ''; let kind = '';
        for (const [k, rx] of PAN_RES) {
            const m = rx.exec(raw);
            if (m) { kind = k; url = m[0]; break; }
        }
        if (!url || !FREE_KINDS.includes(kind)) continue;
        if (it.password && !url.includes('?pwd=')) url += '?pwd=' + it.password;
        if (seen.has(url)) continue;
        seen.add(url);
        const name = String(it.note || it.title || it.name || '').replace(/<\/?em>/gi, '');
        out.push({ vod_id: url, vod_name: name, vod_pic: '', vod_remarks: String(it.datetime || it.time || '').slice(0, 16) });
        cacheLinkTitle(url, name);
    }
    return out;
}

// ---- HTML page sites: zhinan / shuangxing ----
function wpParse(site, html) {
    const out = []; const seen = new Set();
    const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(html || ''))) {
        const href = attr(m[1], 'href');
        if (!(/\/book[^/]*\/\d+[^/]*\.html$/.test(href) || /\/books?\/\d+/.test(href))) continue;
        const img = /<img\b([^>]*)>/i.exec(m[2]);
        let title = attr(m[1], 'title') || (img ? attr(img[1], 'alt') : '') || stripTags(m[2]);
        title = title.trim().slice(0, 80);
        if (title.length < 2) continue;
        const vodId = absUrl(site.url, href);
        if (seen.has(vodId)) continue;
        seen.add(vodId);
        out.push({ vod_id: vodId, vod_name: title, vod_pic: img ? (attr(img[1], 'src') || attr(img[1], 'data-src')) : '', vod_remarks: '' });
    }
    return out;
}
async function zhinanCategory(site, tid, pg, extend) {
    const cat = extend.cateId || 'zuixin';
    return wpParse(site, await httpGet(site.session, site.url + '/books/' + cat + (pg > 1 ? '/page/' + pg : ''), 8));
}
async function zhinanSearch(site, key, pg) {
    return wpParse(site, await httpGet(site.session, site.url + '/?s=' + quotePy(key) + (pg > 1 ? '&paged=' + pg : ''), 8));
}
function htmlLinkParse(site, html) {
    const out = []; const seen = new Set();
    const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(html || '')) && out.length < 60) {
        const href = attr(m[1], 'href');
        if (!href || /^(javascript|#|mailto)/i.test(href)) continue;
        const img = /<img\b([^>]*)>/i.exec(m[2]);
        let title = stripTags(m[2]) || (img ? attr(img[1], 'alt') : '') || attr(m[1], 'title');
        title = title.trim().slice(0, 80);
        if (title.length < 4) continue;
        const vodId = absUrl(site.url, href);
        if (seen.has(vodId) || vodId === site.url || vodId === site.url + '/') continue;
        seen.add(vodId);
        out.push({ vod_id: vodId, vod_name: title, vod_pic: img ? (attr(img[1], 'src') || attr(img[1], 'data-src')) : '', vod_remarks: '' });
    }
    return out;
}
async function shuangxingSearch(site, key, pg) {
    return htmlLinkParse(site, await httpGet(site.session, site.url + '/search/?keyword=' + quotePy(key) + '&page=' + pg, 8));
}
async function shuangxingCategory(site, tid, pg) {
    return htmlLinkParse(site, await httpGet(site.session, site.url + '/?page=' + pg, 8));
}
async function pageDetailPans(site, pageUrl) {
    let html = await httpGet(site.session, pageUrl, 15);
    html = String(html || '').replace(/(https?:\/\/[^\s"'<>]+)[\s\S]{0,30}?提取码[\s:：]*([a-zA-Z0-9]{4})/g, '$1?pwd=$2');
    return [extractPans(html), html];
}

// ---- gardenmix (Anime Garden + dmhy) ----
const G_TAG = /^(?:\d{4}|第?\d+[-~]\d+|S\d+E\d+|AVC|HEVC|AAC|FLAC|GB|BIG5|CHS|CHT|JPN|ENG|1080P|720P|4K|HDR|60FPS|国语|粤语|简繁|双语|内嵌|外挂|生肉|熟肉|全集|合集|完结|连载|番剧|国漫|日漫|剧场版|动画|漫画|特摄|日剧|美剧|剧集|综艺|音乐|游戏|其他|TV|OVA|OAD|SP|Movie|NCOP|NCED)$/i;
const G_GRP = /(字幕社|字幕组|制作组|压制组|Raw|Sub|Fansub|季度新番)/i;
function gardenCleanTitle(title) {
    const t = String(title || '').trim();
    if (!t) return '';
    const outside = t.split(/[\[【]/)[0].replace(/[\s._-]*(19|20)\d{2}\s*$/, '').replace(/第\d+[话集期回卷]\s*$/, '').split(/[/｜]/)[0].trim();
    if (outside.length >= 2 && !/^(第?\d+[话集期回]|E\d+)$/i.test(outside)) return outside.slice(0, 36);
    const segs = [];
    const re = /\[([^\]]*)\]|【([^】]*)】/g;
    let m;
    while ((m = re.exec(t))) segs.push((m[1] || m[2] || '').trim());
    for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        if (s.length < 2 || G_TAG.test(s) || G_GRP.test(s)) continue;
        if (i === 0 && segs.length > 1 && !/[一-鿿]/.test(s)) continue;
        return s.split(/[/｜]/)[0].trim().slice(0, 36);
    }
    return t.replace(/^[\[【][^\]】]*[\]】]\s*/, '').split(/[/｜]/)[0].trim().slice(0, 36);
}
const G_POSTER_CACHE = new Map();
async function gardenPoster(name) {
    if (!name) return '';
    if (G_POSTER_CACHE.has(name)) return G_POSTER_CACHE.get(name);
    const candidates = [name, name.replace(/第\d+[话集期回]\s*$/, ''), name.replace(/第\d+[季部]\s*$/, ''), name.replace(/Season\s*\d+\s*$/i, ''), name.replace(/S\d+\s*$/i, '')]
        .map((s) => s.trim()).filter((s, i, a) => s && a.indexOf(s) === i);
    let pic = '';
    const sess = makeSession();
    for (const cand of candidates) {
        if (pic) break;
        try {
            const d = (await sess.post('https://graphql.anilist.co', {
                json: { query: 'query($s:String){Page(perPage:1){media(search:$s,type:ANIME){coverImage{large}}}}', variables: { s: cand } }, timeout: 6,
            })).json();
            pic = (((d.data || {}).Page || {}).media || [])[0]?.coverImage?.large || '';
        } catch (e) { /* next */ }
        if (pic) break;
        try {
            const d = (await sess.get('https://kitsu.io/api/edge/anime?filter[text]=' + quotePy(cand) + '&page[limit]=1', {
                headers: { Accept: 'application/vnd.api+json' }, timeout: 6,
            })).json();
            pic = (d.data || [])[0]?.attributes?.posterImage?.large || '';
        } catch (e) { /* next */ }
        if (pic) break;
        try {
            const d = (await sess.post('https://api.bgm.tv/v0/search/subject?page=1&limit=3', {
                json: { keyword: cand, filter: { type: 2 } }, timeout: 3,
            })).json();
            const img = (d.data || [])[0]?.images || {};
            pic = img.large || img.common || '';
        } catch (e) { /* next */ }
    }
    G_POSTER_CACHE.set(name, pic);
    return pic;
}
async function gardenGet(site, path) {
    try {
        const r = await site.session.get(site.url + path, { headers: { Accept: 'application/json' }, timeout: 8 });
        if (!r.text) return null;
        return r.json();
    } catch (e) { return null; }
}
function gardenItems(d, pic) {
    return ((d || {}).resources || ((d || {}).data || {}).resources || []).map((it) => {
        const name = gardenCleanTitle(it.title) || String(it.title || '').slice(0, 24);
        const gb = ((it.size || 0) / 1073741824).toFixed(1);
        return {
            vod_id: 'g:' + (it.provider || 'dmhy') + ':' + (it.providerId || it.id),
            vod_name: name,
            vod_pic: pic || '',
            vod_remarks: ((it.fansub || {}).name || '压制组') + ' | ' + (it.type || '动画') + ' | ' + gb + 'GB',
        };
    });
}
async function gardenSearch(site, key, pg) {
    const d = await gardenGet(site, '/resources?search=' + quotePy(key) + '&pageSize=30&page=' + pg);
    const vods = gardenItems(d, '');
    if (vods.length) {
        const pic = await gardenPoster(key);
        if (pic) vods.forEach((v) => { v.vod_pic = pic; });
    }
    return vods;
}
async function gardenCategory(site, cat, pg) {
    let path = '/resources?pageSize=30&page=' + pg;
    if (cat && cat !== 'all' && /^[一-鿿]{2,4}$/.test(cat)) path += '&type=' + quotePy(cat);
    const vods = gardenItems(await gardenGet(site, path), '');
    const seen = new Set(); const uniq = [];
    for (const v of vods) if (!seen.has(v.vod_name)) { seen.add(v.vod_name); uniq.push(v); }
    await Promise.race([
        Promise.all(uniq.map(async (v) => { v.vod_pic = await gardenPoster(v.vod_name); })),
        sleep(6000),
    ]);
    return uniq;
}
async function gardenDetail(site, realId) {
    const parts = String(realId).split(':');
    const provider = parts[1] || 'dmhy'; const id = parts.slice(2).join(':');
    const d = await gardenGet(site, '/detail/' + provider + '/' + id);
    const it = (d || {}).resource || (d || {}).data || d || {};
    const title = gardenCleanTitle(it.title) || String(it.title || '');
    const gb = ((it.size || 0) / 1073741824).toFixed(1);
    return [extractPans(JSON.stringify(d || {})), title, ((it.fansub || {}).name || '') + ' | ' + gb + 'GB\n' + (it.title || '')];
}
function mixDmhySite(site) {
    if (!site._dmhy) {
        site._dmhy = { id: '花园', name: '花园', type: 'dmhy', site: site.dmhy_site, url: site.dmhy_site[0], session: makeSession() };
    }
    return site._dmhy;
}
function dmhyParse(site, html, pic) {
    const out = []; const seen = new Set();
    const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(html || '')) && out.length < 40) {
        const href = attr(m[1], 'href');
        if (!href.includes('/topics/view/')) continue;
        const raw = stripTags(m[2]);
        const vodId = absUrl(site.url, href);
        if (seen.has(vodId)) continue;
        seen.add(vodId);
        out.push({ vod_id: vodId, vod_name: gardenCleanTitle(raw) || raw.slice(0, 24), vod_pic: pic || '', vod_remarks: '动漫花园' });
    }
    return out;
}
async function dmhySearch(site, key, pg) {
    const html = await httpGet(site.session, site.url + '/topics/list?keyword=' + quotePy(key) + '&page=' + pg, 15);
    return dmhyParse(site, html, await gardenPoster(key));
}
async function dmhyCategory(site, cat, pg) {
    const url = cat && cat !== 'all'
        ? site.url + '/topics/list/sort_id/' + cat + '/page/' + pg
        : site.url + '/topics/list?page=' + pg;
    return dmhyParse(site, await httpGet(site.session, url, 15), '');
}
async function dmhyDetail(site, pageUrl) {
    const html = await httpGet(site.session, pageUrl, 15);
    const hm = /<h[13][^>]*>([\s\S]*?)<\/h[13]>/i.exec(html || '');
    const raw = hm ? stripTags(hm[1]) : '';
    return [extractPans(html), gardenCleanTitle(raw) || raw, raw];
}
async function gardenmixSearch(site, key, pg) {
    const [g, d] = await Promise.all([
        gardenSearch(site, key, pg).catch(() => []),
        dmhySearch(mixDmhySite(site), key, pg).catch(() => []),
    ]);
    for (const v of d) { v.vod_id = 'dmhy::' + v.vod_id; v.vod_remarks = '动漫花园 ' + v.vod_remarks; }
    return g.concat(d);
}
async function gardenmixCategory(site, tid, pg, extend) {
    const cat = extend.cateId || 'all';
    if (cat.startsWith('d:')) {
        const vods = await dmhyCategory(mixDmhySite(site), cat.slice(2), pg);
        for (const v of vods) { v.vod_id = 'dmhy::' + v.vod_id; v.vod_remarks = '动漫花园 ' + v.vod_remarks; }
        return vods;
    }
    return gardenCategory(site, cat.startsWith('g:') ? cat.slice(2) : cat, pg);
}
const CAT_FN = {
    webshare: maccmsCategory, wogg: maccmsCategory, kkpan: kkpanCategory, jike: jikeCategory,
    aipan: aipanCategory, zhinan: zhinanCategory, shuangxing: shuangxingCategory, gardenmix: gardenmixCategory,
};
const SEARCH_FN = {
    webshare: maccmsSearch, wogg: maccmsSearch, kkpan: kkpanSearch, jike: jikeSearch,
    aipan: aipanSearch, qupan: qupanSearch, pansou: pansouSearch, dapanso: dapansoSearch,
    psou: psouSearch, yunso: yunsoSearch, mipan: mipanSearch, zhinan: zhinanSearch,
    shuangxing: shuangxingSearch, gardenmix: gardenmixSearch,
};
const LINK_TYPES = ['jike', 'qupan', 'mipan', 'pansou', 'dapanso', 'psou', 'yunso'];

// ---- local concurrent stream proxy (anti single-connection throttle) ----
class LocalStreamProxy {
    constructor() {
        this.entries = new Map();
        this.server = null;
        this.port = 0;
        this.seq = 0;
        this.thread = 16;
    }
    static instance() {
        if (!LocalStreamProxy._inst) LocalStreamProxy._inst = new LocalStreamProxy();
        return LocalStreamProxy._inst;
    }
    baseUrl() { return 'http://127.0.0.1:' + this.port; }
    async ensure() {
        if (this.server && this.port) return true;
        try {
            await new Promise((resolve, reject) => {
                const srv = http.createServer((req, res) => { this._handle(req, res).catch(() => { try { res.destroy(); } catch (e) {} }); });
                srv.on('error', reject);
                srv.listen(0, '127.0.0.1', () => { this.server = srv; this.port = srv.address().port; resolve(); });
            });
            return true;
        } catch (e) { return false; }
    }
    async register(url, headers, size, refresh) {
        if (!(await this.ensure())) return '';
        const sid = 's' + (++this.seq) + Math.random().toString(36).slice(2, 8);
        this.entries.set(sid, { url, headers: headers || {}, size: size || 0, refresh, at: Date.now() });
        if (this.entries.size > 64) this.entries.delete(this.entries.keys().next().value);
        return sid;
    }
    async _fetchRange(entry, start, end) {
        const headers = Object.assign({}, entry.headers, { Range: 'bytes=' + start + '-' + end });
        let r = await sharedSession.get(entry.url, { headers, timeout: 30 });
        if ([401, 403].includes(r.status_code) && entry.refresh) {
            const [url, hdrs] = await entry.refresh();
            if (url) {
                entry.url = url; entry.headers = hdrs || entry.headers;
                r = await sharedSession.get(entry.url, { headers: Object.assign({}, entry.headers, { Range: 'bytes=' + start + '-' + end }), timeout: 30 });
            }
        }
        return r;
    }
    async _handle(req, res) {
        const m = /^\/(probe|s)\/([A-Za-z0-9]+)/.exec(req.url || '');
        const entry = m && this.entries.get(m[2]);
        if (!entry) { res.writeHead(404); res.end(); return; }
        if (m[1] === 'probe') {
            const r = await this._fetchRange(entry, 0, 1023);
            const ok = [200, 206].includes(r.status_code) && r.content.length > 0;
            res.writeHead(ok ? 200 : 502, { 'Content-Type': 'application/octet-stream' });
            res.end(ok ? r.content.subarray(0, 64) : Buffer.alloc(0));
            return;
        }
        let total = entry.size || 0;
        let start = 0; let end = total ? total - 1 : -1;
        const rm = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
        if (rm) { start = parseInt(rm[1], 10); if (rm[2]) end = parseInt(rm[2], 10); }
        if (!total || end < 0) {
            const probe = await this._fetchRange(entry, start, start + 1023);
            const cr = /bytes \d+-\d+\/(\d+)/.exec(String(probe.headers['content-range'] || ''));
            if (cr) total = parseInt(cr[1], 10);
            else if (probe.status_code === 200) total = start + probe.content.length;
            if (end < 0) end = total ? total - 1 : start + probe.content.length - 1;
            entry.size = total;
        }
        if (total && end >= total) end = total - 1;
        const length = Math.max(0, end - start + 1);
        const headers = {
            'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': length,
        };
        if (rm && total) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + total;
        res.writeHead(rm && total ? 206 : 200, headers);
        if (req.method === 'HEAD' || !length) { res.end(); return; }
        const SEG = 2 * 1024 * 1024;
        const segs = [];
        for (let s = start; s <= end; s += SEG) segs.push([s, Math.min(end, s + SEG - 1)]);
        const inflight = new Map();
        const launch = (i) => {
            if (i < segs.length && !inflight.has(i)) {
                inflight.set(i, this._fetchRange(entry, segs[i][0], segs[i][1]).then((r) => {
                    if (![200, 206].includes(r.status_code)) throw new Error('upstream ' + r.status_code);
                    return r.content;
                }));
            }
        };
        for (let i = 0; i < segs.length; i++) {
            for (let j = i; j < Math.min(segs.length, i + this.thread); j++) launch(j);
            const buf = await inflight.get(i);
            inflight.delete(i);
            if (res.destroyed) return;
            const want = segs[i][1] - segs[i][0] + 1;
            const chunk = buf.length > want ? buf.subarray(0, want) : buf;
            if (!res.write(chunk)) await new Promise((r) => res.once('drain', r));
            if (buf.length < want) break;
        }
        res.end();
    }
}

// ---------------- Spider orchestration ----------------
const spider = {
    ready: false, sites: {}, accelOn: true,
    slowCache: new Map(), proxyOkAt: 0, proxyFailAt: 0,
    k4Sess: makeSession(), k4DetailCache: new Map(), k4PlayCache: new Map(), playCache: new Map(),
};
function ensureInit(ext) {
    if (spider.ready && !ext) return;
    const e = ext || {};
    spider.uc = new UCDrive(e.uc_cookie || e.cookie || '');
    spider.quark = new QuarkDrive(e.quark_cookie || e.cookie || '');
    spider.fj = new FeijipanDrive();
    spider.lz = new LanzouDrive();
    spider.yd = new YidongDrive();
    spider.sites = {};
    for (const s of SITES) {
        spider.sites[s.id] = Object.assign({}, s, { session: makeSession(), url: s.site[0] });
    }
    spider.accelOn = String(e.accel == null ? 1 : e.accel) !== '0';
    spider.accel = LocalStreamProxy.instance();
    spider.ready = true;
}
const isDead = (site) => Date.now() < (site._dead_until || 0);
async function withMirrors(site, fn) {
    const mirrors = site.site || [site.url];
    const start = Math.max(0, mirrors.indexOf(site.url));
    const order = mirrors.slice(start).concat(mirrors.slice(0, start));
    let last = null;
    for (const u of order) {
        site.url = u;
        try { return await fn(); } catch (err) { last = err; }
    }
    throw last || new Error('no mirror');
}
function tagVod(v, sid) {
    v.vod_pic = String(v.vod_pic || '').trim();
    v.vod_id = sid + '@' + (v.vod_id || '');
    v.vod_remarks = (sid + ' | ' + (v.vod_remarks || '')).replace(/^[\s|]+|[\s|]+$/g, '');
    const name = String(v.vod_name || '').trim();
    if (name && !name.startsWith('http') && !v.vod_id.includes('_t=')
        && PAN_RES.some(([, rx]) => rx.test(v.vod_id))) {
        v.vod_id += (v.vod_id.includes('?') ? '&' : '?') + '_t=' + encodeURIComponent(name);
    }
    return v;
}
async function parallelTimeout(items, fn, timeoutMs) {
    const wrapped = items.map((it) => Promise.race([
        Promise.resolve().then(() => fn(it)).catch(() => []),
        sleep(timeoutMs).then(() => []),
    ]));
    const results = await Promise.all(wrapped);
    return results.flat();
}

// ---- 影探4K layer ----
const K4_HOSTS = ['http://fkcms.lyyytv.cn', 'http://cms.lyyytv.cn'];
let k4ClsCache = [0, []];
async function k4Api(path, params) {
    const q = new URLSearchParams(params || {}).toString();
    for (const host of K4_HOSTS) {
        try {
            const r = await spider.k4Sess.get(host + '/api.php/app/' + path + '?' + q, {
                headers: { 'User-Agent': 'okhttp/4.12.0', 'Accept-Encoding': 'identity' }, timeout: 12,
            });
            if (r.status_code !== 200) continue;
            const d = r.json();
            if (d && typeof d === 'object' && ['1', '200'].includes(String(d.code == null ? '1' : d.code))) return d;
        } catch (e) { /* next host */ }
    }
    return {};
}
async function k4Classes() {
    const [ts, cached] = k4ClsCache;
    if (cached.length && Date.now() - ts < 21600000) return cached;
    const out = []; const seen = new Set();
    const d = await k4Api('nav', { token: '' });
    for (const it of d.list || []) {
        const tid = String(it.type_id || '').trim(); const name = String(it.type_name || '').trim();
        if (!tid || !name || seen.has(tid)) continue;
        if (name.length <= 2 && /^[①-⑳\s]+$/.test(name)) continue;
        if (['无损音乐', '音乐', '专辑', 'MV'].some((w) => name.includes(w))) continue;
        seen.add(tid); out.push([tid, name]);
    }
    const result = out.slice(0, 30).length ? out.slice(0, 30) : [['1', '最新电影']];
    k4ClsCache = [Date.now(), result];
    return result;
}
async function k4Vods(tid, pg, limit) {
    const d = await k4Api('video', { tid, pg: String(pg), limit: String(limit || 18) });
    const out = [];
    for (const it of d.list || []) {
        const name = String(it.vod_name || '').trim();
        if (!name) continue;
        out.push({ vod_id: 'k4:' + it.vod_id, vod_name: name, vod_pic: String(it.vod_pic || '').trim(), vod_remarks: it.vod_remarks || '' });
    }
    return [out, d];
}
async function categoryOne(site, tid, pg, extend) {
    if (isDead(site)) return [];
    const fn = CAT_FN[site.type];
    if (!fn) return [];
    try {
        const vods = await withMirrors(site, () => fn(site, tid, pg, extend || {})) || [];
        return vods.map((v) => tagVod(v, site.id));
    } catch (e) {
        site._dead_until = Date.now() + 60000;
        return [];
    }
}
async function searchOne(site, key, pg) {
    if (isDead(site)) return [];
    const fn = SEARCH_FN[site.type];
    if (!fn) return [];
    try {
        const vods = await withMirrors(site, () => fn(site, key, pg)) || [];
        return vods.map((v) => tagVod(v, site.id));
    } catch (e) {
        site._dead_until = Date.now() + 60000;
        return [];
    }
}

// ---- detail: extract pan links, expand no-login lines ----
async function detailPans(site, realId) {
    const t = site.type;
    if (t === 'webshare' || t === 'wogg') {
        const [pans, raw] = await maccmsDetailPans(site, realId);
        const hm = /<h1[^>]*>([\s\S]*?)<\/h1>|<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw || '');
        const title = stripTags(hm ? (hm[1] || hm[2]) : '');
        const im = /class="[^"]*(?:module-item-pic|video-cover)[^"]*"[^>]*>\s*<img\b([^>]*)>/i.exec(raw || '');
        const pic = im ? (attr(im[1], 'data-src') || attr(im[1], 'src')) : '';
        return [pans, title, pic, ''];
    }
    if (t === 'kkpan') { const [pans, content] = await kkpanDetail(site, realId); return [pans, content, '', '']; }
    if (t === 'aipan') { const [pans, content] = await aipanDetail(site, realId); return [pans, '', '', content]; }
    if (t === 'gardenmix') {
        const [pans, title, content] = realId.startsWith('dmhy::')
            ? await dmhyDetail(mixDmhySite(site), realId.slice(6))
            : await gardenDetail(site, realId);
        return [pans, title, title ? await gardenPoster(title) : '', content];
    }
    if (LINK_TYPES.includes(t)) {
        const pans = {};
        for (const [name, rx] of PAN_RES) if (rx.test(realId)) pans[name] = [realId];
        return [pans, LINK_TITLES.get(realId) || '', '', ''];
    }
    const [pans, raw] = await pageDetailPans(site, realId);
    const hm = /<h[14][^>]*>([\s\S]*?)<\/h[14]>|<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw || '');
    return [pans, stripTags(hm ? (hm[1] || hm[2]) : ''), '', ''];
}
async function expandKind(kind, link) {
    try {
        if (kind === 'UC') return await spider.uc.listVideos(link, '', 500) || [];
        if (kind === '夸克') return await spider.quark.listVideos(link, '', 500) || [];
        if (kind === '小飞机') return await spider.fj.listVideos(link, 200) || [];
        if (kind === '蓝奏') return await spider.lz.listVideos(link, 200) || [];
        if (kind === '移动云盘') return await spider.yd.listVideos(link, 200, null, 4) || [];
    } catch (e) { return []; }
    return [];
}
async function buildVod(vodId, title, pic, content, pans) {
    const byKind = {}; let firstNames = [];
    for (const kind of FREE_KINDS) {
        for (const link of pans[kind] || []) {
            let items = await expandKind(kind, link);
            if (!items.length && ['小飞机', '蓝奏', '移动云盘'].includes(kind)) {
                for (let i = 0; i < 2 && !items.length; i++) {
                    await sleep(800);
                    items = await expandKind(kind, link);
                }
            }
            if (items.length) {
                (byKind[kind] = byKind[kind] || []).push(items);
                if (!firstNames.length) firstNames = items.slice(0, 5).map((it) => it.file_name || '');
            }
        }
    }
    const playFrom = []; const playUrl = [];
    const labels = { UC: 'UC无限', '夸克': '夸克无限', '蓝奏': '蓝奏云' };
    for (const kind of FREE_KINDS) {
        const groups = (byKind[kind] || []).slice().sort((a, b) => b.length - a.length);
        groups.forEach((items, i) => {
            const sorted = sortEps(items);
            const eps = sorted.map((it, n) => epName(it.file_name, n + 1, it.size, it._season || 1, it._ep) + '$' + epEncode(kind, it));
            playFrom.push((labels[kind] || kind) + eps.length + '集#' + (i + 1));
            playUrl.push(eps.join('#'));
        });
    }
    if (!playFrom.length) {
        playFrom.push('提示');
        playUrl.push('分享已失效或仅有百度等需登录网盘，请换一条$none');
    }
    if (!title || title.startsWith('http')) title = bestShowName(firstNames) || '网盘资源';
    return {
        vod_id: vodId, vod_name: title, vod_pic: String(pic || '').trim(), vod_content: content || '',
        vod_play_from: playFrom.join('$$$'), vod_play_url: playUrl.join('$$$'),
    };
}
function nameLike(a, b) {
    const norm = (x) => String(x || '').replace(/[[(（【].*?[\])）】]/g, '').replace(/[^\w一-鿿]/g, '').toLowerCase();
    const x = norm(a); const y = norm(b);
    if (!x || !y) return false;
    if (x.includes(y) || y.includes(x)) return true;
    const lcs = lcsLen(x, y);
    return (2 * lcs) / (x.length + y.length) > 0.62;
}

const K4_HOST_RE = /(?:^|\.)(?:ym4kjx|hd4kjx|sd4kjx|mm4kjx|mv4kjx|vk4kjx)\.lyyyt(?:v|w)\.cn$/i;
const K4_CLOUD_RE = /(?:cmecloud\.cn|pan\.wo\.cn|telecomjs\.com|189\.cn|yuntong\.pan|wo\.cn)$/i;
function k4Is4k(url) {
    const u = String(url || '').trim();
    if (!u.startsWith('http')) return false;
    let host = '';
    try { host = new URL(u).hostname.toLowerCase(); } catch (e) { return false; }
    return K4_HOST_RE.test(host) || K4_CLOUD_RE.test(host);
}
async function k4Meta(vid) {
    const data = await k4Api('video_detail', { id: String(vid) });
    const item = data.data;
    if (!item || typeof item !== 'object') return [null, []];
    const vod = Object.assign({}, item);
    delete vod.vod_url_with_player;
    let sources = [];
    if (Array.isArray(item.vod_url_with_player)) {
        for (const p of item.vod_url_with_player) {
            if (p && p.url) sources.push([String(p.name || p.code || '').trim(), String(p.url)]);
        }
    }
    if (!sources.length) {
        const froms = String(vod.vod_play_from || '').split('$$$');
        const gs = String(vod.vod_play_url || '').split('$$$');
        gs.forEach((g, i) => sources.push([froms[i] || '线路' + (i + 1), g]));
    }
    const groups = [];
    for (const [name, group] of sources) {
        const pairs = String(group).split('#').filter((p) => p.includes('$'));
        const eps = [];
        for (const pair of pairs) {
            const idx = pair.indexOf('$');
            const epUrl = pair.slice(idx + 1).trim();
            if (epUrl && k4Is4k(epUrl)) eps.push(pair.slice(0, idx).trim() + '$k4:' + epUrl);
        }
        if (!eps.length || (pairs.length > 1 && eps.length === 1)) continue;
        let nm = name.replace(/[$#]/g, ' ').trim() || '高码云';
        if (!nm.toUpperCase().includes('4K')) nm = '4K·' + nm;
        groups.push([nm, eps]);
        if (groups.length >= 2) break;
    }
    return [vod, groups];
}
async function rankGroups(groups) {
    if (!groups.length) return [];
    const uniq = []; const seen = new Set();
    for (const g of groups) {
        const k = g[1][0] ? g[1][0].split('$').pop() : '';
        const sig = g[0] + '|' + g[1].length + '|' + k.slice(0, 80);
        if (!seen.has(sig)) { seen.add(sig); uniq.push(g); }
    }
    const probed = await Promise.all(uniq.map(async (g) => {
        const pid = g[1][0] && g[1][0].includes('$') ? g[1][0].slice(g[1][0].indexOf('$') + 1) : '';
        if (!pid) return [99999, g[0], g[1]];
        const t0 = Date.now();
        try {
            const p = await Promise.race([playerContent('', pid), sleep(8000).then(() => null)]);
            if (!p || !p.url) return [99999, g[0], g[1]];
            return [Date.now() - t0, g[0], g[1]];
        } catch (e) { return [99999, g[0], g[1]]; }
    }));
    const res = probed.filter((x) => x[0] < 99999).sort((a, b) => a[0] - b[0]);
    const out = []; const seenLabel = new Set();
    for (const [ms, label, eps] of res) {
        if (seenLabel.has(label)) continue;
        seenLabel.add(label);
        out.push([ms, label + ' ' + (ms / 1000).toFixed(1) + 's', eps]);
    }
    return out;
}
async function k4GroupsByName(name) {
    if (!name || name.length < 2) return [];
    const d = await k4Api('search', { text: name, pg: '1' });
    for (const it of d.list || []) {
        if (it && nameLike(name, it.vod_name || '')) {
            const [, groups] = await k4Meta(String(it.vod_id));
            if (groups.length) return groups.slice(0, 2);
        }
    }
    return [];
}
async function panGroupsByName(name, limit, budgetMs) {
    limit = limit || 2; budgetMs = budgetMs || 4000;
    if (!name || name.length < 2) return [];
    const key = 'pan|' + name;
    const hit = spider.k4DetailCache.get(key);
    if (hit && Date.now() - hit[0] < (hit[2] || 900) * 1000) return hit[1];
    const vids = [];
    const perSite = Object.values(spider.sites).map((site) => Promise.race([
        searchOne(site, name, 1).catch(() => []),
        sleep(budgetMs).then(() => []),
    ]));
    const settled = await Promise.all(perSite);
    for (const vs of settled) {
        for (const v of vs) {
            if (v.vod_id && !vids.includes(v.vod_id) && nameLike(name, v.vod_name || '')) vids.push(v.vod_id);
        }
    }
    const fastFirst = ['趣盘', '盘搜', '盘搜2', '盘搜3', '大盘搜', '小云搜', '皮搜', '即刻', '觅盘', '爱盼', '欧歌', '多多'];
    vids.sort((a, b) => (fastFirst.includes(a.split('@')[0]) ? 0 : 1) - (fastFirst.includes(b.split('@')[0]) ? 0 : 1));
    const oneGroup = async (vid) => {
        try {
            const d = await panDetail([vid], 1);
            const v = (d.list || [])[0];
            if (!v) return null;
            const froms = String(v.vod_play_from || '').split('$$$');
            const urls = String(v.vod_play_url || '').split('$$$');
            const sid = String(vid).split('@')[0];
            for (let i = 0; i < urls.length; i++) {
                const eps = urls[i].split('#').filter((e) => e.includes('$') && !e.endsWith('$none'));
                if (eps.length) return [sid + '·' + (froms[i] || '网盘').trim(), eps];
            }
        } catch (e) { /* ignore */ }
        return null;
    };
    let groups = (await Promise.all(vids.slice(0, limit).map(oneGroup))).filter(Boolean);
    if (!groups.length && vids.length > limit) {
        groups = (await Promise.all(vids.slice(limit, limit * 2).map(oneGroup))).filter(Boolean);
    }
    spider.k4DetailCache.set(key, [Date.now(), groups, groups.length ? 900 : 120]);
    if (spider.k4DetailCache.size > 60) {
        for (const k of [...spider.k4DetailCache.keys()].slice(0, 30)) spider.k4DetailCache.delete(k);
    }
    return groups;
}
async function k4Detail(vid) {
    const ck = 'vod|' + vid;
    const hit = spider.k4DetailCache.get(ck);
    if (hit && Date.now() - hit[0] < (hit[2] || 300) * 1000) return { list: [Object.assign({}, hit[1])] };
    const [vod, groups] = await k4Meta(vid);
    if (!vod) return { list: [] };
    const name = String(vod.vod_name || '');
    const budget = groups.length ? 3000 : 12000;
    const panGroups = await Promise.race([
        panGroupsByName(name, 2, budget).catch(() => []),
        sleep(budget + 12000).then(() => []),
    ]);
    const merged = groups.concat(panGroups);
    let ranked = await rankGroups(merged);
    if (!ranked.length && merged.length) ranked = merged.map((g) => [0, g[0], g[1]]);
    if (ranked.length) {
        vod.vod_play_from = ranked.map((x) => x[1]).join('$$$');
        vod.vod_play_url = ranked.map((x) => x[2].join('#')).join('$$$');
    } else {
        vod.vod_play_from = '';
        vod.vod_play_url = '';
        vod.vod_content = '⚠ 本片暂时没有可播线路：影探没给完整 4K 片源，网盘也没搜到同名资源。';
    }
    spider.k4DetailCache.set(ck, [Date.now(), Object.assign({}, vod), ranked.length ? 600 : 120]);
    return { list: [vod] };
}

async function panDetail(array, depth) {
    depth = depth || 0;
    if (!array || !array.length) return { list: [] };
    const vodId = String(array[0]);
    if (vodId.startsWith('k4:')) return k4Detail(vodId.slice(3));
    if (!vodId.includes('@')) {
        const pans = {};
        for (const [name, rx] of PAN_RES) if (rx.test(vodId)) pans[name] = [vodId];
        if (!Object.keys(pans).length) {
            return { list: [{ vod_id: vodId, vod_name: vodId, vod_pic: '', vod_play_from: '直连$$$嗅探$$$解析', vod_play_url: '播放$' + vodId + '$$$播放$' + vodId + '$$$播放$' + vodId }] };
        }
        return { list: [await buildVod(vodId, '', '', '', pans)] };
    }
    if (vodId.startsWith('k4@')) {
        const title = decodeURIComponent(vodId.slice(3));
        const d = await k4Api('search', { text: title, pg: '1' });
        for (const it of d.list || []) {
            if (nameLike(title, it.vod_name || '')) return k4Detail(String(it.vod_id));
        }
        return { list: [{ vod_id: vodId, vod_name: title, vod_pic: '', vod_play_from: '提示', vod_play_url: '未搜到可用线路$none' }] };
    }
    const at = vodId.indexOf('@');
    const sid = vodId.slice(0, at);
    let realId = vodId.slice(at + 1);
    let tagged = '';
    const tm = /[?&]_t=([^&]*)$/.exec(realId);
    if (tm) { tagged = decodeURIComponent(tm[1]); realId = realId.slice(0, tm.index); }
    const site = spider.sites[sid];
    if (!site) return { list: [] };
    let pans; let title; let pic; let content;
    try {
        [pans, title, pic, content] = await withMirrors(site, () => detailPans(site, realId));
    } catch (e) { return { list: [] }; }
    if (!Object.keys(pans).length) {
        return { list: [{ vod_id: vodId, vod_name: title || tagged || sid, vod_pic: pic, vod_play_from: '提示', vod_play_url: '未找到网盘链接$none' }] };
    }
    const vod = await buildVod(vodId, title || tagged, pic, content, pans);
    if (!depth) {
        const extra = await k4GroupsByName(vod.vod_name || '').catch(() => []);
        if (extra.length) {
            const groups = [];
            const froms = String(vod.vod_play_from || '').split('$$$');
            const urls = String(vod.vod_play_url || '').split('$$$');
            urls.forEach((g, i) => {
                const eps = g.split('#').filter((e) => e.includes('$') && !e.endsWith('$none'));
                if (eps.length) groups.push([(froms[i] || '网盘').trim(), eps]);
            });
            const ranked = await rankGroups(groups.concat(extra));
            if (ranked.length) {
                vod.vod_play_from = ranked.map((x) => x[1]).join('$$$');
                vod.vod_play_url = ranked.map((x) => x[2].join('#')).join('$$$');
            }
        }
    }
    return { list: [vod] };
}

// ---- play ----
async function quarkFreshLink(pwdId, fid, fidToken) {
    let info = {};
    if (fidToken) {
        try { info = await spider.quark.downloadInfo(pwdId, fid, fidToken) || {}; } catch (e) { info = {}; }
    }
    if (!info.url) {
        try {
            const items = await spider.quark.listVideos('https://pan.quark.cn/s/' + pwdId, '', 300);
            for (const x of items) {
                if (x.fid === fid) { info = await spider.quark.downloadInfo(pwdId, fid, x.share_fid_token) || {}; break; }
            }
        } catch (e) { /* ignore */ }
    }
    if (!info.url) return ['', {}, 0];
    const h = { 'User-Agent': PC_UA, 'Accept-Encoding': 'identity', Referer: 'https://pan.quark.cn' };
    const ck = spider.quark.cookieHeader();
    if (ck) h.Cookie = ck;
    return [info.url, h, parseInt(info.size || 0, 10) || 0];
}
async function slowLink(url, headers) {
    const ent = spider.slowCache.get(url);
    if (ent && Date.now() - ent[1] < 1800000) return ent[0];
    let slow = true;
    try {
        const t0 = Date.now();
        const r = await sharedSession.get(url, {
            headers: Object.assign({}, headers, { Range: 'bytes=0-98303' }), timeout: 10,
        });
        if ([200, 206].includes(r.status_code) && r.content.length > 0) {
            slow = Date.now() - t0 > 350;
        }
    } catch (e) { /* assume slow */ }
    spider.slowCache.set(url, [slow, Date.now()]);
    return slow;
}
async function proxyAlive(sid) {
    if (Date.now() - spider.proxyOkAt < 300000) return true;
    if (Date.now() - spider.proxyFailAt < 60000) return false;
    try {
        const r = await sharedSession.get(spider.accel.baseUrl() + '/probe/' + sid, { timeout: 5 });
        const ok = r.status_code === 200;
        if (ok) spider.proxyOkAt = Date.now(); else spider.proxyFailAt = Date.now();
        return ok;
    } catch (e) {
        spider.proxyFailAt = Date.now();
        return false;
    }
}
async function quarkPlay(it) {
    const pwdId = it.pwd_id || ''; const fid = it.fid || '';
    const [dl, headers, size] = await quarkFreshLink(pwdId, fid, it.share_fid_token || '');
    if (!dl) return { parse: 0, msg: '夸克直链获取失败，请重试或换集' };
    const direct = { parse: 0, url: dl, header: headers };
    if (!spider.accelOn) return direct;
    try {
        if (spider.quark.cookie && !(await slowLink(dl, headers))) return direct;
        const refresh = async () => (await quarkFreshLink(pwdId, fid, '')).slice(0, 2);
        const sid = await spider.accel.register(dl, headers, size, refresh);
        if (!sid || !(await proxyAlive(sid))) return direct;
        return { parse: 0, url: spider.accel.baseUrl() + '/s/' + sid, header: { 'User-Agent': PC_UA } };
    } catch (e) { return direct; }
}
const K4_PARSE_HOSTS = ['4kzj.lyyytv.cn', 'yjy.lyyytv.cn', 'fys.lyyytv.cn'];
const K4_COMBOS = [[0, 10], [2, 16], [1, 12], [0, 9], [1, 9], [0, 8]];
function k4Decode(body) {
    let text = String(body || '').trim();
    if (text.startsWith('{')) {
        try {
            const obj = JSON.parse(text);
            text = String(obj.url || obj.playUrl || '').trim();
        } catch (e) { return ''; }
    }
    if (!text.startsWith('http')) return '';
    const prefix = 'https://baidu.con/';
    if (text.startsWith(prefix)) {
        const rest = text.slice(prefix.length);
        if (rest.length <= 16) return '';
        const key = Buffer.from(rest.slice(0, 16), 'utf8');
        try {
            const cipher = Buffer.from(rest.slice(16).replace(/\s+/g, ''), 'base64');
            const decipher = crypto.createDecipheriv('aes-128-cbc', key, key);
            decipher.setAutoPadding(false);
            let plain = Buffer.concat([decipher.update(cipher), decipher.final()]);
            if (plain.length && plain[plain.length - 1] > 0 && plain[plain.length - 1] <= 16) {
                plain = plain.subarray(0, plain.length - plain[plain.length - 1]);
            }
            const result = plain.toString('utf8').trim();
            return result.startsWith('http') ? result : '';
        } catch (e) { return ''; }
    }
    return text;
}
async function k4Resolve(raw) {
    const fixed = String(raw).replace(/(lyyyt(?:v|w)\.cn\/d\/file\/)[0-9a-fA-F]*([0-9a-fA-F]{32})(?:\/[^?#]*)?/, '$1$2/v.mp4');
    const quoted = encodeURIComponent(fixed).replace(/%21/g, '!').replace(/%27/g, "'").replace(/%28/g, '(').replace(/%29/g, ')').replace(/%2A/g, '*');
    for (const [hi, pid] of K4_COMBOS) {
        const target = 'http://' + K4_PARSE_HOSTS[hi] + '/api/index?appid=10001&videoUrl=' + quoted + '&parsesId=' + pid;
        for (let rnd = 0; rnd < 2; rnd++) {
            if (rnd) await sleep(300);
            try {
                const r = await spider.k4Sess.get(target, {
                    headers: { 'User-Agent': 'okhttp/4.12.0', 'Accept-Encoding': 'identity' }, timeout: 8,
                });
                const got = k4Decode(r.text);
                if (got) return got;
            } catch (e) { /* next */ }
        }
    }
    return '';
}
async function k4Play(raw) {
    const headers = { 'User-Agent': MOBILE_UA, Accept: '*/*' };
    const u = String(raw || '').trim();
    if (!u.startsWith('http')) return { parse: 0, url: '', header: headers };
    const hit = spider.k4PlayCache.get(u);
    if (hit && Date.now() - hit[0] < 300000) return { parse: 0, url: hit[1], header: headers };
    let host = '';
    try { host = new URL(u).hostname.toLowerCase(); } catch (e) { /* ignore */ }
    const url = K4_CLOUD_RE.test(host) ? u : await k4Resolve(u);
    if (url) {
        spider.k4PlayCache.set(u, [Date.now(), url]);
        if (spider.k4PlayCache.size > 200) {
            for (const k of [...spider.k4PlayCache.keys()].slice(0, 100)) spider.k4PlayCache.delete(k);
        }
    }
    return { parse: 0, url: url || '', header: headers };
}
async function playerContent(flag, playId) {
    playId = String(playId || '');
    const hit = spider.playCache.get(playId);
    if (hit && playId && Date.now() - hit[0] < 120000) return Object.assign({}, hit[1]);
    const rst = await playerContentInner(flag, playId);
    if (rst && rst.url && playId) {
        spider.playCache.set(playId, [Date.now(), Object.assign({}, rst)]);
        if (spider.playCache.size > 200) {
            for (const k of [...spider.playCache.keys()].slice(0, 100)) spider.playCache.delete(k);
        }
    }
    return rst;
}
async function playerContentInner(flag, playId) {
    if (playId.startsWith('k4:')) return k4Play(playId.slice(3));
    if (flag === '直连') return { parse: 0, url: playId };
    if (flag === '嗅探') return { parse: 1, url: playId };
    if (flag === '解析') return { parse: 2, jx: 1, url: playId };
    if (playId === 'none' || !playId) return { parse: 0, msg: '该分享已失效或为需登录网盘，请换线路' };
    if (playId.startsWith('http')) {
        for (const [name, rx] of PAN_RES) {
            if (FREE_KINDS.includes(name) && rx.test(playId)) {
                const items = await expandKind(name, playId);
                if (items.length) return playerContent(flag, epEncode(name, items[0]));
                return { parse: 0, msg: name + '分享解析失败，请重试' };
            }
        }
        return { parse: 0, msg: '该网盘需登录，暂不支持免登播放' };
    }
    const [kind, it] = epDecode(playId);
    if (!kind) return { parse: 0, msg: '无法识别的播放地址' };
    let rst;
    try {
        if (kind === 'UC') rst = await spider.uc.playAnonymous(it.pwd_id, it.fid, it.share_fid_token);
        else if (kind === '夸克') rst = await quarkPlay(it);
        else if (kind === '小飞机') rst = await spider.fj.play(it.fid, it.link_id);
        else if (kind === '蓝奏') rst = await spider.lz.play(it.fid, it.host);
        else rst = await spider.yd.play(it.fid, it.link_id);
    } catch (e) {
        return { parse: 0, msg: kind + '解析失败: ' + (e && e.message || e) };
    }
    if (rst && rst.url) {
        if (/\.iso(?:$|[?#])/i.test(it.file_name || '')) rst.format = 'video/x-iso';
        return rst;
    }
    return { parse: 0, msg: (rst && rst.msg) || kind + '直链获取失败，请重试或换集' };
}

// ---------------- CatPaw wrapper ----------------
async function init(inReq) {
    ensureInit();
    const cfg = inReq && inReq.server && inReq.server.config && inReq.server.config.miansao4k;
    if (cfg && typeof cfg === 'object') ensureInit(cfg);
    return {};
}
async function home() {
    ensureInit();
    const classes = await k4Classes();
    return {
        class: classes.map(([t, n]) => ({ type_id: 'k4_' + t, type_name: n })),
        filters: {},
    };
}
async function category(inReq) {
    ensureInit();
    const body = (inReq && inReq.body) || {};
    const tid = String(body.id || '');
    const pg = parseInt(body.page, 10) || 1;
    let extend = body.filters || body.extend || {};
    if (typeof extend === 'string') {
        try { extend = extend ? JSON.parse(extend) : {}; } catch (e) { extend = {}; }
    }
    if (tid.startsWith('k4_')) {
        const [vods, d] = await k4Vods(tid.slice(3) || '1', pg, 18);
        return {
            list: vods, page: pg,
            pagecount: parseInt(d.pagecount, 10) || 999,
            limit: parseInt(d.limit, 10) || 18,
            total: parseInt(d.total, 10) || 0,
        };
    }
    const site = spider.sites[tid];
    if (!site) return { list: [], page: pg, pagecount: 1, limit: 90, total: 0 };
    const vods = await categoryOne(site, tid, pg, extend);
    return { list: vods, page: pg, pagecount: 999, limit: 90, total: 999999 };
}
async function search(inReq) {
    ensureInit();
    const body = (inReq && inReq.body) || {};
    const key = String(body.wd || '');
    const pg = parseInt(body.page, 10) || 1;
    const out = [];
    try {
        const d = await k4Api('search', { text: key, pg: String(pg) });
        for (const it of d.list || []) {
            const name = String(it.vod_name || '').trim();
            if (name) {
                out.push({
                    vod_id: 'k4:' + it.vod_id, vod_name: name,
                    vod_pic: String(it.vod_pic || '').trim(), vod_remarks: it.vod_remarks || '',
                });
            }
        }
    } catch (e) { /* ignore */ }
    const rest = await parallelTimeout(Object.values(spider.sites), (s) => searchOne(s, key, pg), 12000);
    out.push(...rest);
    return { list: out, page: pg, pagecount: 9999, limit: Math.max(1, out.length), total: out.length };
}
async function detail(inReq) {
    ensureInit();
    const ids = !Array.isArray(inReq.body.id) ? [inReq.body.id] : inReq.body.id;
    const list = [];
    for (const id of ids) {
        const d = await panDetail([id], 0);
        list.push(...(d.list || []));
    }
    return { list };
}
async function play(inReq) {
    ensureInit();
    const body = (inReq && inReq.body) || {};
    return playerContent(body.flag || '', body.id || '');
}
export default {
    meta: {
        key: 'miansao4k',
        name: '「盘」免扫4K',
        type: 3,
    },
    api: async (fastify) => {
        fastify.post('/init', init);
        fastify.post('/home', home);
        fastify.post('/category', category);
        fastify.post('/detail', detail);
        fastify.post('/play', play);
        fastify.post('/search', search);
    },
};
