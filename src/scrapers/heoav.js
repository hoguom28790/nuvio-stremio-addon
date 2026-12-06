const axios = require('axios');
const cache = require('../utils/cache');
const { pagedList } = require('../utils/pagedList');

// HeoAV (heoav.xyz): JAV with Vietnamese subtitles. Lists (`/phim-moi/`, `/xem-nhieu/`, `/search/<tag>/`) hold 30-40 cards
// and page with `?page=N` (a page past the end repeats the last one: pagedList drops the repeats). The player page
// (/player/?id=<slug>) asks `/m3u8.php?id=<slug>&d=heoav.xyz`, a plain media playlist whose segments are
// `/data.php?id=<slug>&ts=<hash>` (real MPEG-TS served as image/png, no Referer or cookie needed, no CORS headers).
const BASE_URL = 'https://heoav.xyz';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const WANT = 30;
const SLUG_RE = /^[A-Za-z0-9_-]+$/;

const client = axios.create({
    baseURL: BASE_URL,
    timeout: 12000,
    headers: { 'User-Agent': USER_AGENT, 'Referer': `${BASE_URL}/` }
});

const GENRE_MAP = {
    'Phim Mới': '/phim-moi/',
    'Xem Nhiều': '/xem-nhieu/',
    'Thích Nhiều': '/thich-nhieu/',
    'Điểm Cao': '/diem-cao/',
    'Hay Nhất Tuần': '/best-of-the-week/',
    'Không Che': '/search/uncensored/',
    'Jav Việt Sub': '/search/jav-viet-sub/',
    'Jav Không Che Việt Sub': '/search/jav-khong-che-viet-sub/',
    'Loạn Luân': '/search/loan-luan/',
    'Ngoại Tình': '/search/ngoai-tinh/',
    'Vú To': '/search/vu-to/',
    'Mông To': '/search/mong-to/',
    'Tập Thể': '/search/tap-the/',
    'Gái Xinh': '/search/gai-xinh/',
    'Milf': '/search/milf/',
    'Bố Chồng Nàng Dâu': '/search/bo-chong-nang-dau/'
};

function decode(str) {
    return String(str || '')
        .replace(/<[^>]+>/g, '')
        .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/\s+/g, ' ').trim();
}

function slugify(str) {
    return String(str || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
        .replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase()
        .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function edgeBaseOf(host) {
    if (!host) return '';
    const edgeHost = !host.includes('onrender.com') ? host : ((typeof process !== 'undefined' && process.env && process.env.CF_HOST) || 'hophimaddon.hophim-4g6qbubt.workers.dev');
    return edgeHost.includes('://') ? edgeHost : `https://${edgeHost}`;
}

function parseId(id) {
    const m = String(id).replace(/\.json$/, '').match(/^heoav:([A-Za-z0-9_-]+)$/);
    return m ? m[1] : null;
}

/** Covers go through the edge (/heoav/poster/<slug>.jpg): cached, CORS-enabled, no dependence on the device reaching the site. */
function posterUrl(slug, host) {
    const edge = edgeBaseOf(host);
    return edge ? `${edge}/heoav/poster/${slug}.jpg` : `${BASE_URL}/poster_thumb/${slug}.jpg`;
}

/** Cards of a list page: `<article class="thumb-block video-preview-item"><a href="/videos/<slug>.html" title="..">`. */
function parseList(html) {
    const items = [];
    const seen = new Set();
    for (const block of String(html || '').split('<article').slice(1)) {
        if (!/video-preview-item/.test(block.slice(0, 200))) continue;
        const link = block.match(/href="(?:https?:\/\/[^/"]+)?\/videos\/([A-Za-z0-9_-]+)\.html"/);
        if (!link || seen.has(link[1])) continue;
        seen.add(link[1]);
        const title = block.match(/<a[^>]+title="([^"]*)"/) || block.match(/class="title">([\s\S]*?)<\/span>/) || block.match(/alt="([^"]*)"/);
        items.push({
            slug: link[1],
            title: decode(title ? title[1] : link[1]),
            duration: decode((block.match(/class="duration">([^<]*)</) || [])[1])
        });
    }
    return items;
}

async function fetchHtml(path) {
    const res = await client.get(path, { responseType: 'text', transformResponse: [d => d] });
    return typeof res.data === 'string' ? res.data : '';
}

function toMeta(item, host) {
    const poster = posterUrl(item.slug, host);
    return {
        id: `heoav:${item.slug}`,
        type: 'movie',
        name: item.title,
        poster,
        background: poster,
        posterShape: 'landscape',
        description: [item.title, item.duration && `⏱ ${item.duration}`].filter(Boolean).join('\n'),
        genres: ['18+', 'Vietsub']
    };
}

async function getCatalog(catalogId, type, extra = {}, host) {
    const search = extra.search ? String(extra.search).trim() : '';
    const skip = parseInt(extra.skip, 10) || 0;
    const base = search ? `/search/${slugify(search)}/` : (GENRE_MAP[extra.genre] || GENRE_MAP['Phim Mới']);
    if (search && !slugify(search)) return [];

    const fetchPage = async (page) => parseList(await fetchHtml(page > 1 ? `${base}?page=${page}` : base)).map(i => toMeta(i, host));
    try {
        return await pagedList({ key: `heoav:${base}:${host || ''}`, skip, want: WANT, fetchPage });
    } catch (err) {
        console.error(`[HeoAV Catalog Error] ${base}:`, err.message);
        return [];
    }
}

async function getMeta(type, id, host) {
    const slug = parseId(id);
    if (!slug) return null;
    const cacheKey = `heoav:meta:${slug}:${host || ''}`;
    const cached = cache.get(cacheKey);
    if (cached) return cached;
    try {
        const html = await fetchHtml(`/videos/${slug}.html`);
        const name = decode((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || [])[1]) || slug;
        const tagsBlock = (html.match(/id="tags-list"[\s\S]*?<\/div>/) || [''])[0];
        const tags = [...tagsBlock.matchAll(/<a[^>]+class="label"[^>]*>([\s\S]*?)<\/a>/g)].map(m => decode(m[1])).filter(Boolean);
        const poster = posterUrl(slug, host);
        const meta = {
            id: `heoav:${slug}`,
            type: 'movie',
            name,
            poster,
            background: poster,
            posterShape: 'landscape',
            description: [name, tags.length ? `🏷 ${tags.join(', ')}` : ''].filter(Boolean).join('\n\n'),
            genres: Array.from(new Set(['18+', ...tags.slice(0, 8)]))
        };
        cache.set(cacheKey, meta, 3600);
        return meta;
    } catch (err) {
        console.error(`[HeoAV Meta Error] ${id}:`, err.message);
        return null;
    }
}

/**
 * The site's playlist for a video (null when it is deleted/unavailable). The segment lines are rewritten to the edge:
 * browsers need CORS headers, FFmpeg-based players pick the demuxer from the end of the URL (the site serves the
 * segments as image/png), so every URL ends in `.ts`.
 */
function rewritePlaylist(text, slug, edge) {
    if (!/^#EXTM3U/.test(String(text || '').trim())) return null;
    const out = [];
    for (const line of String(text).split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        if (t.startsWith('#')) { out.push(t); continue; }
        let u;
        try { u = new URL(t, `${BASE_URL}/`); } catch (e) { continue; }
        const ts = u.searchParams.get('ts');
        if (u.hostname !== 'heoav.xyz' || u.pathname !== '/data.php' || !/^[a-f0-9]{8,64}$/i.test(ts || '')) continue;
        out.push(`${edge}/heoav/segment.ts?id=${encodeURIComponent(slug)}&ts=${ts}&f=seg.ts`);
    }
    return out.join('\n') + '\n';
}

async function getM3u8(slug, host) {
    if (!SLUG_RE.test(slug)) throw new Error('bad id');
    const edge = edgeBaseOf(host);
    if (!edge) throw new Error('edge host required');
    const res = await client.get(`/m3u8.php?id=${encodeURIComponent(slug)}&d=heoav.xyz`, {
        responseType: 'text', transformResponse: [d => d],
        headers: { 'Referer': `${BASE_URL}/player/?id=${slug}` }
    });
    const body = rewritePlaylist(typeof res.data === 'string' ? res.data : '', slug, edge);
    if (!body || !/#EXTINF/.test(body)) throw new Error('video not available');
    return body;
}

async function getStream(id, type, host) {
    const slug = parseId(id);
    const edge = edgeBaseOf(host);
    if (!slug || !edge) return [];
    return [{
        name: '🔞 HeoAV [Vietsub]',
        title: `${slug.toUpperCase().replace(/[-_]LTX$/i, '')}\n📡 Phát qua Cloudflare Edge`,
        url: `${edge}/heoav/play/${slug}.m3u8`,
        behaviorHints: { notWebReady: false, bingeGroup: `heoav-${slug}` }
    }];
}

module.exports = { getCatalog, getMeta, getStream, getM3u8, rewritePlaylist, parseList, posterUrl, GENRE_MAP, SLUG_RE };
