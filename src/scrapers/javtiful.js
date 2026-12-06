const axios = require('axios');
const cache = require('../utils/cache');
const { pagedList } = require('../utils/pagedList');

const BASE_URL = 'https://javtiful.com';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const DEFAULT_PAGE_SIZE = 24;
// Language segment of the site's paths. It was /vn/ and is now /vi/ (the old one redirects); the parser accepts any.
const LANG = 'vi';

const client = axios.create({
    baseURL: BASE_URL,
    timeout: 12000,
    headers: { 'User-Agent': USER_AGENT, 'Referer': `${BASE_URL}/` }
});

// Sort options of /<lang>/videos?sort=<value>
const GENRE_MAP = {
    'Mới Nhất': '',
    'Hot Hôm Nay': 'popular_today',
    'Hot Tuần Này': 'popular_week',
    'Hot Tháng Này': 'popular_month',
    'Xem Nhiều Nhất': 'most_viewed',
    'Nhiều Like Nhất': 'most_liked',
    'Mới Thêm Hôm Nay': 'added_today',
    'Mới Thêm Tuần Này': 'added_week',
    'Mới Thêm Tháng Này': 'added_month'
};

function decode(str) {
    return String(str || '')
        .replace(/<[^>]+>/g, '')
        .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/\s+/g, ' ').trim();
}

function absUrl(src) {
    if (!src) return '';
    if (/^https?:\/\//i.test(src)) return src;
    return `${BASE_URL}${src.startsWith('/') ? '' : '/'}${src}`;
}

/**
 * Route site thumbnails through the edge poster proxy (/javtiful/poster/...): sends the Referer and caches at the edge.
 */
function proxyPoster(src, host) {
    const abs = absUrl(src);
    const m = abs.match(/^https?:\/\/(?:www\.)?javtiful\.com\/uploads\/uploads\/(.+)$/);
    if (!m || !host) return abs;
    const edgeHost = !host.includes('onrender.com') ? host : ((typeof process !== 'undefined' && process.env && process.env.CF_HOST) || 'hophimaddon.hophim-4g6qbubt.workers.dev');
    const edgeBase = edgeHost.includes('://') ? edgeHost : `https://${edgeHost}`;
    return `${edgeBase}/javtiful/poster/${m[1]}`;
}

function parseId(id) {
    const m = String(id).replace(/\.json$/, '').match(/^javtiful:(\d+):(.+)$/);
    return m ? { vid: m[1], slug: m[2] } : null;
}

/**
 * Parse a list page: every `<article class="video-card">` linking to /<lang>/video/<id>/<slug>. Partner (ad) cards are skipped.
 */
function parseList(html) {
    const items = [];
    const seen = new Set();
    const blocks = String(html || '').split('<article class="video-card');
    for (const block of blocks.slice(1)) {
        if (block.slice(0, 40).includes('video-card--partner')) continue;
        const link = block.match(/href="(?:https?:\/\/(?:www\.)?javtiful\.com)?\/(?:[a-z]{2}\/)?video\/(\d+)\/([^"?#]+)"/);
        if (!link) continue;
        const key = link[1];
        if (seen.has(key)) continue;
        seen.add(key);
        const title = block.match(/class="video-card__title"[^>]*title="([^"]*)"/) || block.match(/class="video-card__title"[^>]*>([\s\S]*?)<\/a>/);
        const img = block.match(/data-front-lazy-src="([^"]+)"/) || block.match(/<img[^>]+src="(\/uploads\/[^"]+)"/);
        const det = block.match(/<span class="video-card__details">([\s\S]*?)<\/span>/);
        const quality = det ? (det[1].match(/<strong>([^<]+)<\/strong>/) || [])[1] : '';
        const duration = det ? decode(det[1].replace(/<strong>[^<]*<\/strong>/, '')) : '';
        items.push({
            vid: link[1],
            slug: link[2],
            title: decode(title ? title[1] : link[2]),
            poster: absUrl(img ? img[1] : ''),
            quality: quality || '',
            duration
        });
    }
    return items;
}

async function fetchHtml(path) {
    const res = await client.get(path, { responseType: 'text', transformResponse: [d => d] });
    return typeof res.data === 'string' ? res.data : '';
}

function toMeta(item, host) {
    const poster = proxyPoster(item.poster, host);
    const info = [item.quality, item.duration].filter(Boolean).join(' • ');
    return {
        id: `javtiful:${item.vid}:${item.slug}`,
        type: 'movie',
        name: item.title,
        poster,
        background: poster,
        posterShape: 'landscape',
        description: `${item.title}${info ? `\n${info}` : ''}`,
        genres: ['18+']
    };
}

async function getCatalog(catalogId, type, extra = {}, host) {
    const search = extra.search ? String(extra.search).trim() : '';
    const skip = parseInt(extra.skip, 10) || 0;

    let path;
    const params = new URLSearchParams();
    if (search) {
        path = `/${LANG}/search`;
        params.set('q', search);
    } else {
        path = `/${LANG}/videos`;
        const sort = GENRE_MAP[extra.genre];
        if (sort) params.set('sort', sort);
    }

    const fetchPage = async (page) => {
        const p = new URLSearchParams(params);
        if (page > 1) p.set('page', String(page));
        const qs = p.toString();
        return parseList(await fetchHtml(qs ? `${path}?${qs}` : path)).map(item => toMeta(item, host));
    };

    try {
        return await pagedList({ key: `javtiful:${path}?${params.toString()}`, skip, want: DEFAULT_PAGE_SIZE, fetchPage });
    } catch (err) {
        console.error(`[Javtiful Catalog Error] ${path}:`, err.message);
        return [];
    }
}

async function getMeta(type, id, host) {
    const p = parseId(id);
    if (!p) return null;
    const cacheKey = `javtiful:meta:${p.vid}`;
    const cached = cache.get(cacheKey);
    if (cached) return cached;

    try {
        const html = await fetchHtml(`/${LANG}/video/${p.vid}/${encodeURIComponent(p.slug)}`);
        const og = (prop) => {
            const m = html.match(new RegExp(`<meta[^>]+property="og:${prop}"[^>]+content="([^"]*)"`, 'i'))
                || html.match(new RegExp(`<meta[^>]+content="([^"]*)"[^>]+property="og:${prop}"`, 'i'));
            return m ? decode(m[1]) : '';
        };
        const h1 = (html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || [])[1];
        const name = decode(h1) || og('title') || p.slug.toUpperCase();
        const poster = proxyPoster(og('image') || (html.match(/<video[^>]*id="front-player"[^>]*poster="([^"]+)"/) || [])[1] || '', host);
        const meta = {
            id: `javtiful:${p.vid}:${p.slug}`,
            type: 'movie',
            name,
            poster,
            background: poster,
            posterShape: 'landscape',
            description: og('description') || name,
            genres: ['18+']
        };
        cache.set(cacheKey, meta, 3600);
        return meta;
    } catch (err) {
        console.error(`[Javtiful Meta Error] ${id}:`, err.message);
        return null;
    }
}

/**
 * Read the `playerSources` JSON array embedded in the page (falls back to the <source> tags of #front-player).
 */
function parseSources(html) {
    const i = html.indexOf('"playerSources"');
    if (i >= 0) {
        const a = html.indexOf('[', i);
        let depth = 0;
        for (let k = a; a >= 0 && k < html.length && k < a + 20000; k++) {
            if (html[k] === '[') depth++;
            else if (html[k] === ']' && --depth === 0) {
                try {
                    const arr = JSON.parse(html.slice(a, k + 1));
                    if (Array.isArray(arr) && arr.length) return arr.filter(s => s && s.src);
                } catch (e) { /* fall through */ }
                break;
            }
        }
    }
    const video = (html.match(/<video[^>]*id="front-player"[\s\S]*?<\/video>/) || [])[0] || '';
    return [...video.matchAll(/<source[^>]*>/g)].map(m => ({
        src: (m[0].match(/src="([^"]+)"/) || [])[1],
        size: Number((m[0].match(/size="(\d+)"/) || [])[1]) || 0
    })).filter(s => s.src);
}

/**
 * Since 2026-11 the page no longer lists its sources: it carries a playback endpoint the site's own player POSTs to
 * (answer: {success, sources:[{src, size, label}]}). Two forms: `{"endpoint":"/vi/video/<id>/playback","ticket":"p1..."}`
 * (body `ticket=<ticket>`; a 409 brings `renewTicket`) and, since 2026-12, `{"endpoint":"/playback/token=<token>"}` with the
 * token inside the path and an empty body (a 409 `renewTicket` becomes the new token). It is all part of the public page,
 * no browser-side computation is involved.
 */
function parsePlayback(html) {
    const m = String(html || '').match(/"playback":\{"endpoint":"([^"]+)"(?:,"ticket":"([^"]*)")?/);
    return m ? { endpoint: absUrl(m[1].replace(/\\\//g, '/')), ticket: m[2] || '' } : null;
}

function cookieHeader(res) {
    const raw = (res.headers && res.headers.get && res.headers.get('set-cookie')) || '';
    return raw.split(/,(?=\s*[A-Za-z0-9_.-]+=)/).map(c => c.split(';')[0].trim()).filter(Boolean).join('; ');
}

async function requestPlayback(pb, pageUrl, cookie) {
    const post = async (endpoint, ticket) => {
        const res = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'User-Agent': USER_AGENT,
                'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
                'Accept': 'application/json',
                'X-Requested-With': 'XMLHttpRequest',
                'Referer': pageUrl,
                'Origin': BASE_URL,
                ...(cookie ? { Cookie: cookie } : {})
            },
            ...(ticket ? { body: `ticket=${encodeURIComponent(ticket)}` } : {})
        });
        let json = null;
        try { json = await res.json(); } catch (e) { /* not JSON */ }
        return { status: res.status, json };
    };
    let r = await post(pb.endpoint, pb.ticket);
    if (r.status === 409 && r.json && r.json.renewTicket) {
        const renew = String(r.json.renewTicket);
        r = pb.ticket ? await post(pb.endpoint, renew) : await post(absUrl(`/playback/token=${encodeURIComponent(renew)}`), '');
    }
    const sources = r.json && r.json.success && Array.isArray(r.json.sources) ? r.json.sources : [];
    return sources.filter(s => s && s.src).map(s => ({ ...s, src: absUrl(s.src) }));
}

function edgeBaseOf(host) {
    if (!host) return '';
    const edgeHost = !host.includes('onrender.com') ? host : ((typeof process !== 'undefined' && process.env && process.env.CF_HOST) || 'hophimaddon.hophim-4g6qbubt.workers.dev');
    return edgeHost.includes('://') ? edgeHost : `https://${edgeHost}`;
}

/**
 * Sources of a movie, signed for whoever asks: the page (with its cookies), then the playback endpoint (current site) or
 * `playerSources` / <source> tags in the page (old site). Best quality first. Also returns what a download needs
 * (page URL, cookie header) because the playback links can be tied to the client that asked.
 */
async function fetchSources(vid, slug) {
    const pageUrl = `${BASE_URL}/${LANG}/video/${vid}/${encodeURIComponent(slug)}`;
    const res = await fetch(pageUrl, { headers: { 'User-Agent': USER_AGENT, 'Referer': `${BASE_URL}/` } });
    const html = await res.text();
    const cookie = cookieHeader(res);
    let sources = parseSources(html).map(s => ({ ...s, src: absUrl(s.src) }));
    if (!sources.length) {
        const pb = parsePlayback(html);
        if (pb) sources = await requestPlayback(pb, pageUrl, cookie);
    }
    sources.sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0));
    const h1 = (html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || [])[1];
    return { sources, pageUrl, cookie, title: decode(h1) || String(slug).toUpperCase() };
}

/**
 * The stream is the edge's own MP4 URL (/javtiful/play/<id>/<slug>.mp4): the edge asks the site for a fresh link and
 * streams the video (with Range, so seeking works). The link the site hands out cannot be reused by another client
 * (HTTP 403 when a device or another request tries it), so the device never sees it. Without an edge host the site's
 * link itself is returned (old behaviour).
 */
async function getStream(id, type, host) {
    const p = parseId(id);
    if (!p) return [];
    const edge = edgeBaseOf(host);
    const cacheKey = `javtiful:stream:${p.vid}:${edge}`;
    const cached = cache.get(cacheKey);
    if (cached) return cached;

    try {
        const { sources, title } = await fetchSources(p.vid, p.slug);
        if (!sources.length) return [];
        const streams = edge
            ? [{
                name: '🔞 Javtiful [MP4]',
                title: `${title}\n📡 Phát qua Cloudflare Edge${sources[0].size ? ` • tới ${sources[0].size}p` : ''}`,
                url: `${edge}/javtiful/play/${p.vid}/${encodeURIComponent(p.slug)}.mp4`,
                behaviorHints: { notWebReady: false, bingeGroup: 'javtiful-edge' }
            }]
            : sources.map((s) => ({
                name: `🔞 Javtiful [${s.size ? `${s.size}p ` : ''}MP4]`,
                title: `${title}\n⚡ Phát trực tiếp từ CDN • Không qua máy chủ`,
                url: s.src,
                behaviorHints: { notWebReady: false, bingeGroup: `javtiful-${s.size || 'mp4'}` }
            }));
        cache.set(cacheKey, streams, 600);
        return streams;
    } catch (err) {
        console.error(`[Javtiful Stream Error] ${id}:`, err.message);
        return [];
    }
}

/** What the edge needs to download the best source of a movie right now: { src, pageUrl, cookie } or null. */
async function resolveMedia(vid, slug) {
    if (!/^\d+$/.test(String(vid)) || !/^[A-Za-z0-9_-]+$/.test(String(slug))) return null;
    const { sources, pageUrl, cookie } = await fetchSources(vid, slug);
    return sources.length ? { src: sources[0].src, pageUrl, cookie, size: sources[0].size } : null;
}

module.exports = { getCatalog, getMeta, getStream, resolveMedia, fetchSources, parseList, parseSources, parsePlayback, GENRE_MAP };
