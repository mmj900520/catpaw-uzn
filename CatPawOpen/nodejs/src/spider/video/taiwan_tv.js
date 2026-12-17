// 📺 台湾直播：iptv-org 台湾公开频道列表 (tw.m3u)，运行时拉取解析，
// 带缓存；拉取失败用内置快照兜底。频道为公开直播流，部分有地区限制。
import req from '../../util/req.js';

const M3U_URL = 'https://iptv-org.github.io/iptv/countries/tw.m3u';
const UA =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

// 内置快照（2026-12-17 自 tw.m3u，rtmp 已剔除）：[英文名, group, logo, url]
const SNAPSHOT = [
    ['AXN Asia Taiwan', 'Movies;Series', 'https://upload.wikimedia.org/wikipedia/commons/thumb/5/52/AXN_logo_%282015%29.svg/960px-AXN_logo_%282015%29.svg.png', 'http://125.227.210.55:4050/VideoInput/play.ts'],
    ['Beautiful Life TV', 'Religious', 'https://i.imgur.com/hkwcBM9.png', 'https://5ddce30eb4b55.streamlock.net/bltvhd/bltv1/playlist.m3u8'],
    ['CGNTV Chinese', 'Religious', 'https://i.imgur.com/bPoPAbR.png', 'https://d3e05csss9c272.cloudfront.net/out/v1/f0bf71c57581470fb9379f603e8f5d83/CGNWebLiveCN.m3u8'],
    ['Cinemax Asia Taiwan', 'Movies', 'https://i.imgur.com/c8crJfA.png', 'http://125.227.210.55:1001/VideoInput/play.ts'],
    ['CTi Variety', 'General', 'https://i.imgur.com/tqsKObw.png', 'http://23.237.10.66:16372'],
    ['CTS News', 'News', 'https://i.imgur.com/V1EVtRm.png', 'http://seb.sason.top/sc/hsxw_fhd.m3u8'],
    ['DaAi 1', 'General', 'https://i.imgur.com/KdJi9af.png', 'https://pulltv1.wanfudaluye.com/live/tv1.m3u8'],
    ['DaAi 2', 'General', 'https://i.imgur.com/KdJi9af.png', 'https://pulltv2.wanfudaluye.com/live/tv2.m3u8'],
    ['Dali TV', 'General', 'https://i.imgur.com/pFIMLsA.png', 'http://www.dalitv.com.tw:4568/live/dali/index.m3u8'],
    ['Discovery Asia Taiwan', 'Entertainment', 'https://i.imgur.com/foLICwL.png', 'http://125.227.210.55:1004/VideoInput/play.ts'],
    ['EBC Financial News', 'News', 'https://i.imgur.com/uFDkOhV.png', 'http://seb.sason.top/sc/dscjxw_fhd.m3u8'],
    ['EBC Foreign Movie', 'Movies', 'https://i.imgur.com/oUhYdea.png', 'http://111.59.139.85:11888/tsfile/live/1217_1.m3u8?key=txiptv'],
    ['EBC News', 'News', 'https://i.imgur.com/QFZs80p.png', 'http://seb.sason.top/sc/dsxw_fhd.m3u8'],
    ['FTV (Taiwan)', 'General', 'https://i.imgur.com/q8ahtbT.png', 'http://seb.sason.top/ptv/ftv.php?id=ms'],
    ['FTV One', 'General', 'https://i.imgur.com/HBT2o0I.png', 'http://seb.sason.top/ptv/ftv.php?id=dy'],
    ['Good 2', 'Religious', 'https://i.imgur.com/YxFRoft.png', 'https://live.streamingfast.net/osmflivech2.m3u8'],
    ['Good TV (Taiwan)', 'Religious', 'https://i.imgur.com/k28Kc3o.png', 'https://live.streamingfast.net/osmflivech1.m3u8'],
    ['Hakka TV', 'Culture', 'https://i.imgur.com/1CdGSbU.png', 'https://h5cul1yar48um3t.wcetv.com/hls/hakkatv.m3u8'],
    ['HBO Asia Taiwan', 'Movies', 'https://thumb.wikimedia.org/wikipedia/commons/thumb/d/d5/HBO_Asia.png/960px-HBO_Asia.png', 'http://125.227.210.55:1003/VideoInput/play.ts'],
    ['Indigenous TV', 'Culture', 'https://i.imgur.com/vmk4F9u.png', 'http://streamipcf.akamaized.net/live/_definst_/smil:liveabr.smil/playlist.m3u8'],
    ['NTD TV Asia-Pacific', 'General', 'https://i.imgur.com/iyFXcDy.png', 'https://live.ntdtv.com/aplive200/playlist.m3u8'],
    ['PTS 3', 'Undefined', 'https://i.imgur.com/I6sVDDt.png', 'http://111.59.139.85:11888/tsfile/live/1222_1.m3u8?key=txiptv'],
    ['SET News', 'News', 'https://i.imgur.com/EGVbAvJ.png', 'http://seb.sason.top/sc/sllive_fhd.m3u8'],
    ['SJTV', 'Undefined', 'https://i.imgur.com/PTsFn9B.png', 'http://111.59.139.85:11888/tsfile/live/1220_1.m3u8?key=txiptv'],
    ['Supreme Master TV', 'Undefined', 'https://i.imgur.com/kFMHayP.png', 'https://lbs-us1.suprememastertv.com/720p.m3u8'],
    ['Taiwan Indigenous TV', 'General', 'https://i.imgur.com/QqIdVqz.png', 'https://streamipcfapp.akamaized.net/live/_definst_/live_720/key_b1500.m3u8'],
    ['TTV (Taiwan)', 'Undefined', 'https://upload.wikimedia.org/wikipedia/en/thumb/3/32/TTV_2nd_logo.svg/960px-TTV_2nd_logo.svg.png', 'http://162.19.247.76:22222/live/taishi/index.m3u8'],
    ['TTV News', 'News', 'https://i.imgur.com/AfkK0gv.png', 'https://live.wcetv.com/hls/master-ttvnews.m3u8'],
    ['TVBS News', 'News', 'https://i.imgur.com/171lwfg.png', 'http://seb.sason.top/sc/tvbsxw_fhd.m3u8'],
    ['TVBS-Asia', 'Entertainment', 'https://i.imgur.com/4S1rkhm.png', 'http://38.64.72.148/hls/modn/list/4005/playlist.m3u8'],
    ['WXTV', 'Religious', 'https://i.imgur.com/s8tiTeb.png', 'https://mobile.ccdntech.com/transcoder/_definst_/vod164_Live/live/chunklist_w1177047531.m3u8'],
];

const NAME_MAP = [
    [/^TTV News/i, '台视新闻'],
    [/^TTV/i, '台视'],
    [/^CTS News/i, '华视新闻'],
    [/^CTS/i, '华视'],
    [/^FTV One/i, '民视第一台'],
    [/^FTV/i, '民视'],
    [/^EBC Financial News/i, '东森财经新闻'],
    [/^EBC Foreign Movie/i, '东森洋片'],
    [/^EBC News/i, '东森新闻'],
    [/^SET News/i, '三立新闻'],
    [/^TVBS News/i, 'TVBS新闻'],
    [/^TVBS-?Asia/i, 'TVBS-Asia'],
    [/^DaAi 1/i, '大爱一台'],
    [/^DaAi 2/i, '大爱二台'],
    [/^Hakka TV/i, '客家电视'],
    [/^Taiwan Indigenous TV/i, '原民台'],
    [/^Indigenous TV/i, '原民台'],
    [/^PTS/i, '公视'],
    [/^CTi Variety/i, '中天综合'],
    [/^Dali TV/i, '大立电视'],
    [/^Good TV/i, '好消息电视'],
    [/^Good 2/i, '好消息2台'],
    [/^Beautiful Life TV/i, '美丽人生电视'],
    [/^NTD TV/i, '新唐人亚太'],
    [/^Discovery/i, 'Discovery探索'],
    [/^Supreme Master TV/i, '无上师电视'],
];

const CATS = [
    { type_id: 'news', type_name: '新闻' },
    { type_id: 'general', type_name: '综合' },
    { type_id: 'movie', type_name: '影视娱乐' },
    { type_id: 'other', type_name: '其他' },
];

function catOf(group) {
    const g = String(group || '').toLowerCase();
    if (g.includes('news')) return 'news';
    if (g.includes('general') || g.includes('culture')) return 'general';
    if (g.includes('movie') || g.includes('series') || g.includes('entertainment')) return 'movie';
    return 'other';
}

function zhName(raw) {
    const clean = String(raw || '')
        .replace(/\s*\((?:\d+p|SD|HD)\)\s*/gi, ' ')
        .replace(/\s*\[(?:Geo-blocked|Not 24\/7)\]\s*/gi, ' ')
        .trim();
    for (const [re, zh] of NAME_MAP) if (re.test(clean)) return zh;
    return clean;
}

function parseM3u(text) {
    const out = [];
    let cur = null;
    for (const rawLine of String(text).split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.startsWith('#EXTINF')) {
            const name = line.slice(line.lastIndexOf(',') + 1).trim();
            const group = (line.match(/group-title="([^"]*)"/) || [])[1] || '';
            const logo = (line.match(/tvg-logo="([^"]*)"/) || [])[1] || '';
            cur = { name, group, logo };
        } else if (cur && /^https?:\/\//i.test(line)) {
            out.push({ name: cur.name, group: cur.group, logo: cur.logo, url: line });
            cur = null;
        } else if (cur && line && !line.startsWith('#')) {
            cur = null; // rtmp 等不支持的协议剔除
        }
    }
    return out;
}

let cache = { at: 0, channels: null };

async function channels() {
    if (cache.channels && Date.now() - cache.at < 6 * 3600 * 1000) return cache.channels;
    let list = null;
    try {
        let text = '';
        if (typeof fetch === 'function') {
            const resp = await fetch(M3U_URL, {
                headers: { 'User-Agent': UA },
                signal: AbortSignal.timeout(10000),
            });
            if (resp.ok) text = await resp.text();
        }
        if (!text) {
            const resp = await req.get(M3U_URL, {
                headers: { 'User-Agent': UA },
                timeout: 10000,
                responseType: 'text',
                transformResponse: [(d) => d],
                validateStatus: () => true,
                proxy: false,
            });
            if (resp.status === 200) text = resp.data;
        }
        const parsed = text ? parseM3u(text) : [];
        if (parsed.length >= 10) list = parsed;
    } catch (e) {
        console.error('[taiwantv] fetch m3u failed:', e && e.message);
    }
    if (!list) {
        list = SNAPSHOT.map(([name, group, logo, url]) => ({ name, group, logo, url }));
    }
    const seen = new Set();
    const chans = [];
    for (const c of list) {
        if (seen.has(c.url)) continue;
        seen.add(c.url);
        chans.push({
            id: 'tw' + chans.length,
            name: zhName(c.name),
            rawName: c.name,
            cat: catOf(c.group),
            logo: c.logo || '',
            url: c.url,
        });
    }
    cache = { at: Date.now(), channels: chans };
    return chans;
}

function toVod(c) {
    return {
        vod_id: c.id,
        vod_name: c.name,
        vod_pic: c.logo,
        vod_remarks: '直播',
    };
}

async function init(_inReq, _outResp) {
    return {};
}

async function home(_inReq, _outResp) {
    const chans = await channels();
    return { class: CATS, list: chans.map(toVod) };
}

async function category(inReq, _outResp) {
    const tid = inReq.body ? inReq.body.id : undefined;
    const chans = await channels();
    const list = !tid || tid === 'all' ? chans : chans.filter((c) => c.cat === tid);
    return { page: 1, pagecount: 1, limit: list.length, total: list.length, list: list.map(toVod) };
}

async function detail(inReq, _outResp) {
    const ids = !Array.isArray(inReq.body.id) ? [inReq.body.id] : inReq.body.id;
    const chans = await channels();
    const list = [];
    for (const id of ids) {
        const c = chans.find((x) => x.id === id);
        if (!c) continue;
        list.push({
            vod_id: c.id,
            vod_name: c.name,
            vod_pic: c.logo,
            vod_content: '台湾直播频道：' + c.name + '（公开直播流，部分频道有地区限制，播不了请切换台湾节点）',
            vod_play_from: '台湾直播',
            vod_play_url: c.name + '$' + c.url,
        });
    }
    return { list };
}

async function play(inReq, _outResp) {
    const url = inReq.body ? inReq.body.id : '';
    return {
        parse: 0,
        url,
        header: { 'User-Agent': UA },
    };
}

async function search(inReq, _outResp) {
    const wd = String((inReq.body && inReq.body.wd) || '').trim().toLowerCase();
    const chans = await channels();
    const list = wd
        ? chans.filter((c) => c.name.toLowerCase().includes(wd) || c.rawName.toLowerCase().includes(wd))
        : chans;
    return { page: 1, pagecount: 1, limit: list.length, total: list.length, list: list.map(toVod) };
}

export default {
    meta: {
        key: 'taiwantv',
        name: '📺 台湾直播',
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
