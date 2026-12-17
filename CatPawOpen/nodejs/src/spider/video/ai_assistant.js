// AI助手入口站：标题/集名净化设置。点击后在客户端内置浏览器打开
// 合并层服务的设置页面 /merged/ai-settings（模型提供商、API Key、
// 净化开关都在那里配置，保存在设备本地，不写进仓库）。

const COVER =
    'data:image/svg+xml;base64,' +
    Buffer.from(
        '<svg width="300" height="450" xmlns="http://www.w3.org/2000/svg">' +
            '<rect width="300" height="450" fill="#1f6f5b"/>' +
            '<text x="150" y="215" font-size="34" fill="#ffffff" text-anchor="middle">AI助手</text>' +
            '<text x="150" y="262" font-size="24" fill="#d8f3e8" text-anchor="middle">标题净化</text>' +
            '</svg>'
    ).toString('base64');

function settingsUrl(inReq) {
    let port = 0;
    try {
        const addr = inReq && inReq.server && inReq.server.server
            && inReq.server.server.address && inReq.server.server.address();
        if (addr && addr.port) port = addr.port;
    } catch (e) { /* ignore */ }
    return 'http://127.0.0.1:' + port + '/merged/ai-settings';
}

async function init(_inReq, _outResp) {
    return {};
}

async function home(_inReq, _outResp) {
    return {
        class: [{ type_id: 'setting', type_name: 'AI标题净化设置' }],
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
                vod_name: '点击打开 AI助手设置',
                vod_pic: COVER,
                vod_remarks: '模型 / API Key / 净化开关',
            },
        ],
    };
}

async function detail(inReq, _outResp) {
    const url = settingsUrl(inReq);
    try {
        await inReq.server.messageToDart(
            { action: 'openInternalWebview', opt: { url } },
            inReq
        );
    } catch (e) {
        console.error('[ai_assistant] openInternalWebview failed:', e && e.message);
    }
    return {
        list: [
            {
                vod_id: 'open',
                vod_name: 'AI助手 · 标题净化设置',
                vod_pic: COVER,
                vod_content:
                    '已在内置浏览器打开 AI助手设置页：选择模型提供商、填写 API Key（留空则使用本地规则），' +
                    '打开详情页集名净化 / 搜索结果标题净化开关后保存即可。' +
                    '如果没有自动打开，请手动访问 ' + url,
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
        key: 'aiassistant',
        name: '🧹 AI助手',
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
