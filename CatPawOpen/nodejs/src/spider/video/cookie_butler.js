// Cookie Butler 入口站：点击后在客户端内置浏览器打开
// https://cookie-butler.douer.me/ ，选平台扫码获取 Cookie 后复制，
// 再粘贴到配置页面对应平台的配置项里。
// 本站只负责拉起网页，不接触、不保存任何凭证。

const COOKIE_BUTLER_URL = 'https://cookie-butler.douer.me/';

const COVER =
    'data:image/svg+xml;base64,' +
    Buffer.from(
        '<svg width="300" height="450" xmlns="http://www.w3.org/2000/svg">' +
            '<rect width="300" height="450" fill="#222222"/>' +
            '<text x="150" y="210" font-size="30" fill="#ffffff" text-anchor="middle">Cookie</text>' +
            '<text x="150" y="255" font-size="30" fill="#ffffff" text-anchor="middle">Butler</text>' +
            '</svg>'
    ).toString('base64');

async function init(_inReq, _outResp) {
    return {};
}

async function home(_inReq, _outResp) {
    return {
        class: [{ type_id: 'cookie', type_name: '扫码获取Cookie' }],
    };
}

async function category(_inReq, _outResp) {
    return {
        page: 1,
        pagecount: 1,
        limit: 1,
        total: 1,
        list: [
            {
                vod_id: 'open',
                vod_name: '点击打开 Cookie Butler',
                vod_pic: COVER,
                vod_remarks: '夸克/UC/UT/百度/阿里/光鸭/115/B站',
            },
        ],
    };
}

async function detail(inReq, _outResp) {
    try {
        await inReq.server.messageToDart(
            { action: 'openInternalWebview', opt: { url: COOKIE_BUTLER_URL } },
            inReq
        );
    } catch (e) {
        console.error('[cookie_butler] openInternalWebview failed:', e && e.message);
    }
    return {
        list: [
            {
                vod_id: 'open',
                vod_name: 'Cookie Butler',
                vod_pic: COVER,
                vod_content:
                    '已在内置浏览器打开 Cookie Butler：选择平台，点击二维码生成后用对应 App 扫码，' +
                    '扫码成功后复制文本框里的凭证，再粘贴到配置页面对应平台的配置项中保存。' +
                    '如果没有自动打开，请手动访问 ' +
                    COOKIE_BUTLER_URL,
            },
        ],
    };
}

async function play(_inReq, _outResp) {
    return { url: '' };
}

async function search(_inReq, _outResp) {
    return { page: 1, pagecount: 1, list: [] };
}

export default {
    meta: {
        key: 'cookiebutler',
        name: 'Cookie管家',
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
