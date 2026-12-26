const axios = require('axios');
const cache = require('../utils/cache');
const { pagedList } = require('../utils/pagedList');

// The site keeps changing its domain (javhdz.one -> .page -> .shop -> .tv; the old names redirect) and its video CDN
// (tiktokcdn.top) answers 200 only to the Referer of the CURRENT domain (403 to an old one or none); /data/ covers load
// without a Referer. The GitHub Action that updates the catalog follows the redirect every 6 hours and records the current
// domain in src/data/javhd_site.json; this module reads it (BASE_URL below is only the fallback).
const DEFAULT_BASE_URL = 'https://javhdz.tv';
let BASE_URL = DEFAULT_BASE_URL;
const SITE_BASE_RE = /^https:\/\/javhdz\.[a-z0-9]+$/;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const client = axios.create({
    timeout: 12000,
    headers: {
        'User-Agent': USER_AGENT,
        'Referer': `${BASE_URL}/`
    }
});

// Load static catalog with cache in memory
let cachedCatalog = null;
let slugMap = null;

const REMOTE_SITE_URL = 'https://raw.githubusercontent.com/hoguom28790/nuvio-stremio-addon/master/src/data/javhd_site.json';
const REMOTE_CATALOG_URL = 'https://raw.githubusercontent.com/hoguom28790/nuvio-stremio-addon/master/src/data/javhd_catalog.json';

let lastCatalogFetchTime = 0;
const CATALOG_TTL = 3600 * 1000; // 1 hour TTL

function initSlugMap() {
    if (cachedCatalog && Array.isArray(cachedCatalog)) {
        slugMap = new Map();
        for (const item of cachedCatalog) {
            if (item.slug) slugMap.set(item.slug, item);
            if (item.id) {
                slugMap.set(item.id, item);
                const cleanId = item.id.replace('javhd:', '');
                slugMap.set(cleanId, item);
            }
        }
    }
}

let lastSiteFetchTime = 0;
async function loadSiteBase() {
    if (Date.now() - lastSiteFetchTime < CATALOG_TTL) return BASE_URL;
    lastSiteFetchTime = Date.now();
    let base = '';
    if (typeof process !== 'undefined' && process.versions && process.versions.node) {
        try {
            const req = Function('return require')();
            const fs = req('fs');
            const path = req('path');
            const dir = typeof __dirname !== 'undefined' ? __dirname : process.cwd();
            for (const p of [path.resolve(dir, '../data/javhd_site.json'), path.join(process.cwd(), 'src', 'data', 'javhd_site.json')]) {
                if (fs.existsSync(p)) { base = (JSON.parse(fs.readFileSync(p, 'utf8')) || {}).base || ''; break; }
            }
        } catch (e) { /* fall through to the remote copy */ }
    }
    if (!base) {
        try {
            const res = await axios.get(REMOTE_SITE_URL, { timeout: 8000 });
            const d = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
            base = (d && d.base) || '';
        } catch (e) { /* keep the current one */ }
    }
    if (SITE_BASE_RE.test(base)) BASE_URL = base;
    return BASE_URL;
}

async function ensureStaticCatalog() {
    await loadSiteBase();
    const isExpired = (Date.now() - lastCatalogFetchTime) > CATALOG_TTL;
    if (cachedCatalog && Array.isArray(cachedCatalog) && cachedCatalog.length > 0 && !isExpired) {
        return cachedCatalog;
    }

    // Check local filesystem in Node.js
    if (typeof process !== 'undefined' && process.versions && process.versions.node) {
        try {
            const req = Function('return require')();
            const fs = req('fs');
            const path = req('path');
            const dir = typeof __dirname !== 'undefined' ? __dirname : process.cwd();
            const possible = [
                path.resolve(dir, '../data/javhd_catalog.json'),
                path.resolve(dir, '../../src/data/javhd_catalog.json'),
                path.join(process.cwd(), 'src', 'data', 'javhd_catalog.json'),
                path.join(process.cwd(), 'data', 'javhd_catalog.json'),
                '/opt/render/project/src/src/data/javhd_catalog.json',
                '/opt/render/project/src/data/javhd_catalog.json'
            ];
            for (const p of possible) {
                if (fs.existsSync(p)) {
                    const raw = fs.readFileSync(p, 'utf8');
                    const text = raw && raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw;
                    cachedCatalog = JSON.parse(text);
                    lastCatalogFetchTime = Date.now();
                    initSlugMap();
                    break;
                }
            }
        } catch (e) {}
    }

    // Fetch from GitHub CDN in Cloudflare Worker or if local not found
    if (!cachedCatalog || !Array.isArray(cachedCatalog) || cachedCatalog.length === 0) {
        try {
            const res = await axios.get(REMOTE_CATALOG_URL, { timeout: 15000 });
            let data = res.data;
            if (typeof data === 'string') {
                const text = data.charCodeAt(0) === 0xFEFF ? data.slice(1) : data;
                data = JSON.parse(text);
            }
            if (Array.isArray(data) && data.length > 0) {
                cachedCatalog = data;
                lastCatalogFetchTime = Date.now();
                initSlugMap();
            }
        } catch (e) {
            console.warn('[JavHD] Failed to load remote catalog:', e.message);
        }
    }

    return cachedCatalog || [];
}

/**
 * Cover URL: any old mirror (javhdz.one/.page/.bz/.wtf) or relative path -> javhdz.shop/data/..., which devices load directly
 * (the Worker is blocked by the site, so there is no poster proxy any more).
 */
function formatPoster(poster) {
    if (!poster) return '';
    let clean = String(poster).replace(/https?:\/\/wsrv\.nl\/\?url=/g, '');
    try { clean = decodeURIComponent(clean); } catch (e) {}
    if (clean.startsWith('//')) clean = 'https:' + clean;
    else if (clean.startsWith('/')) clean = `${BASE_URL}${clean}`;
    else if (!clean.startsWith('http')) clean = `${BASE_URL}/${clean}`;
    return clean.replace(/^https?:\/\/javhdz\.[a-z0-9]+\//, `${BASE_URL}/`);
}

// Genre to URL mapping on javhdz.shop
const GENRE_MAP = {
    'Tất Cả': '/video/',
    'Mới Cập Nhật': '/video/',
    'Thịnh Hành': '/trending/',
    'Vietsub': '/tag/vietsub/',
    'Có Che (Censored)': '/category/censored-2/',
    'Không Che (Uncensored)': '/category/uncensored-3/',
    'Người Đẹp (Beauty)': '/category/beauty-4/',
    'Tokyo Hot': '/tag/Tokyo+Hot/',
    'S-Cute': '/tag/S-Cute/',
    'Loạn Luân': '/tag/loạn+luân/',
    'Gái Xinh': '/tag/gái+xinh/',
    'Vụng Trộm': '/tag/vụng+trộm/',
    'Gái Dâm': '/tag/gái+dâm/',
    'Tập Thể': '/tag/tập+thể/',
    'Học Đường': '/tag/sex+học+đường/',
    'Văn Phòng': '/tag/sex+văn+phòng/',
    'Bố Chồng Nàng Dâu': '/tag/bố+chồng+nàng+dâu/',
    'Hiếp Dâm': '/tag/hiếp+dâm/',
    'Sex Teen': '/tag/sex+teen/'
};

// Parse HTML page containing movie cards
function parseMovieCards(html, host = '') {
    const metas = [];
    const seenSlugs = new Set();

    const cardRegex = /<li[^>]*>\s*<a\s+class="movie-item[\s\S]*?<\/li>/gi;
    let match;

    while ((match = cardRegex.exec(html)) !== null) {
        const fullCard = match[0];
        
        const slugMatch = fullCard.match(/href="(?:\/)?([^"\/]+)\.html"/i);
        if (!slugMatch || !slugMatch[1]) continue;
        const slug = slugMatch[1].trim();

        if (seenSlugs.has(slug)) continue;
        seenSlugs.add(slug);

        const titleMatch = fullCard.match(/title="([^"]*)"/i);
        let title = (titleMatch && titleMatch[1]) ? titleMatch[1].trim() : slug;

        let poster = '';
        const imgMatch = fullCard.match(/(?:data-src|src)="([^"]+)"/i);
        if (imgMatch && imgMatch[1]) {
            poster = formatPoster(imgMatch[1].trim(), host);
        }

        let subBadge = '';
        const subMatch = fullCard.match(/<span class="meta-sub">([^<]*)<\/span>/i);
        if (subMatch && subMatch[1]) {
            subBadge = subMatch[1].trim();
        }

        title = title.replace(/&amp;/g, '&')
                     .replace(/&quot;/g, '"')
                     .replace(/&#039;/g, "'")
                     .replace(/&lt;/g, '<')
                     .replace(/&gt;/g, '>');

        metas.push({
            id: `javhd:${slug}`,
            type: 'movie',
            name: title,
            poster: poster,
            posterShape: 'poster',
            description: `JavHD • ${subBadge ? '[' + subBadge + '] ' : ''}${title}\n⚡ Định tuyến: TikTok CDN Tốc Độ Cao (1080p Full HD)\nNhật Bản Vietsub 18+`
        });
    }

    return metas;
}

// Fetch a page of the site with an ordinary browser User-Agent. the site answers Cloudflare's "Attention Required" (403) to
// the Worker's IP range; the addon does not disguise itself to get around that (no crawler User-Agents, no third-party reader):
// an empty string means "the site did not let us in" and the callers fall back to the auto-updated catalog.
async function fetchPage(targetUrl) {
    try {
        const res = await client.get(targetUrl, {
            headers: {
                'User-Agent': USER_AGENT,
                'Referer': `${BASE_URL}/`,
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'vi,en-US;q=0.9,en;q=0.8'
            },
            timeout: 6000
        });
        const html = typeof res.data === 'string' ? res.data : '';
        if (html && !html.includes('Attention Required') && !html.includes('Cloudflare</title>') && (html.includes('movie-item') || html.includes('window.atob') || html.includes('<h1'))) {
            return html;
        }
    } catch (e) {
        // blocked or unreachable
    }
    return '';
}

/**
 * Get catalog movies for JavHD: live pages of javhdz.shop (paged with the shared pagedList), the static catalog only as
 * an offline fallback.
 */
function staticCatalogItems(extra, host) {
    if (!cachedCatalog || !Array.isArray(cachedCatalog) || cachedCatalog.length === 0) return [];
    const stripAccents = (s) => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
    // only movies with a stream link: without the live page there is no other way to play one
    let results = cachedCatalog.filter(m => m && m.streamUrl);

    if (extra.search) {
        const qLower = String(extra.search).trim().toLowerCase();
        results = results.filter(m =>
            (m.name && m.name.toLowerCase().includes(qLower)) ||
            (m.slug && m.slug.toLowerCase().includes(qLower)) ||
            (m.genres && m.genres.some(g => g.toLowerCase().includes(qLower))));
    } else if (extra.genre) {
        const gNorm = stripAccents(extra.genre);
        if (gNorm !== 'tat ca' && gNorm !== 'moi cap nhat' && gNorm !== 'thinh hanh') {
            if (gNorm.includes('khong che') || gNorm.includes('uncensored')) {
                results = results.filter(m => (m.genres || []).some(genre => {
                    const n = stripAccents(genre);
                    return n.includes('khong che') || n.includes('uncensored');
                }));
            } else if (gNorm.includes('co che') || gNorm.includes('censored')) {
                results = results.filter(m => (m.genres || []).some(genre => {
                    const n = stripAccents(genre);
                    return n.includes('censored') || n.includes('co che') || !n.includes('khong che');
                }));
            } else {
                const keywords = gNorm.replace(/\([^)]*\)/g, '').trim().split(/\s+/).filter(Boolean);
                results = results.filter(m => (m.genres || []).some(genre => {
                    const n = stripAccents(genre);
                    return keywords.every(kw => n.includes(kw));
                }));
            }
        }
    }
    return results.map(m => ({
        id: m.id,
        type: 'movie',
        name: m.name,
        poster: formatPoster(m.poster, host),
        posterShape: 'poster',
        description: m.description
    }));
}

async function getCatalog(catalogId, type, extra = {}, host = '') {
    try {
        await ensureStaticCatalog();
        const skip = parseInt(extra.skip, 10) || 0;
        const search = extra.search ? String(extra.search).trim() : '';

        // Path of page `n` of the requested list (all of them are `<path>/page/<n>/`)
        let listKey;
        let pathFor;
        if (search) {
            listKey = `search:${search}`;
            pathFor = page => `${BASE_URL}/search/${encodeURIComponent(search)}/${page > 1 ? `page/${page}/` : ''}`;
        } else {
            let basePath;
            if (extra.genre && GENRE_MAP[extra.genre]) {
                basePath = GENRE_MAP[extra.genre].replace(/\/$/, '');
            } else {
                switch (catalogId) {
                    case 'javhd-trending': basePath = '/trending'; break;
                    case 'javhd-censored': basePath = '/category/censored-2'; break;
                    case 'javhd-uncensored': basePath = '/category/uncensored-3'; break;
                    case 'javhd-beauty': basePath = '/category/beauty-4'; break;
                    case 'javhd-latest':
                    default: basePath = '/video'; break;
                }
            }
            listKey = basePath;
            pathFor = page => `${BASE_URL}${basePath}/${page > 1 ? `page/${page}/` : ''}`;
        }

        const livePage = async (page) => {
            const html = await fetchPage(pathFor(page));
            return html ? parseMovieCards(html, host) : [];
        };
        const args = { key: `javhd:${listKey}:${host}`, skip, want: 18, fetchPage: livePage };

        // live site first; the static catalog only when the site gives nothing at all
        const probe = await pagedList({ ...args, skip: 0, want: 1 });
        if (probe.length > 0) return await pagedList(args);

        console.warn(`[JavHD] Live list unavailable for ${listKey}, using the static catalog`);
        return staticCatalogItems(extra, host).slice(skip, skip + 18);
    } catch (err) {
        console.error('[JavHD Catalog Error]:', err.message);
        return [];
    }
}

/**
 * Get movie metadata from single page or static catalog
 */
async function getMeta(type, id, host = '') {
    try {
        await ensureStaticCatalog();
        const cleanId = id.replace(/^javhd:/, '').replace(/\.json$/, '');
        const slug = cleanId.split(':')[0];

        if (slugMap && slugMap.has(slug)) {
            const item = slugMap.get(slug);
            const proxyPoster = formatPoster(item.poster, host);
            const proxyBg = formatPoster(item.background || item.poster, host);
            return {
                id: `javhd:${slug}`,
                type: 'movie',
                name: item.name,
                poster: proxyPoster,
                background: proxyBg,
                posterShape: 'poster',
                description: item.description || `Xem phim ${item.name} Vietsub Full HD tại JavHD.`,
                genres: item.genres && item.genres.length > 0 ? item.genres : ['JavHD', 'Vietsub', '18+'],
                releaseInfo: '2026',
                behaviorHints: {
                    defaultVideoId: `javhd:${slug}`
                }
            };
        }

        const cacheKey = `javhd:meta:${slug}:${host}`;
        const cached = cache.get(cacheKey);
        if (cached) return cached;

        const targetUrl = `${BASE_URL}/${slug}.html`;
        const html = await fetchPage(targetUrl);

        let title = '';
        const titleMatch = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
        if (titleMatch && titleMatch[1]) {
            title = titleMatch[1].replace(/<[^>]+>/g, '').trim();
        }
        if (!title) {
            const ogTitle = html.match(/property="og:title"\s+content="([^"]+)"/i);
            if (ogTitle) title = ogTitle[1].trim();
        }
        title = (title || slug).replace(/&amp;/g, '&').replace(/&#039;/g, "'").replace(/&quot;/g, '"');

        let poster = '';
        const ogImage = html.match(/property="og:image"\s+content="([^"]+)"/i);
        if (ogImage && ogImage[1]) {
            poster = formatPoster(ogImage[1].trim(), host);
        }

        let description = '';
        const descMatch = html.match(/name="description"\s+content="([^"]+)"/i);
        if (descMatch && descMatch[1]) {
            description = descMatch[1].trim();
        }

        const genres = [];
        const tagRegex = /<a\s+class="tag-link"[^>]*>([^<]+)<\/a>/gi;
        let tagMatch;
        const seenTags = new Set();
        while ((tagMatch = tagRegex.exec(html)) !== null) {
            const tag = tagMatch[1].trim();
            if (tag && !seenTags.has(tag.toLowerCase())) {
                seenTags.add(tag.toLowerCase());
                genres.push(tag);
                if (genres.length >= 10) break;
            }
        }

        const meta = {
            id: `javhd:${slug}`,
            type: 'movie',
            name: title,
            poster: poster,
            background: poster,
            posterShape: 'poster',
            description: description || `Xem phim ${title} Vietsub Full HD tại JavHD.`,
            genres: genres.length > 0 ? genres : ['JavHD', 'Vietsub', '18+'],
            releaseInfo: '2026',
            behaviorHints: {
                defaultVideoId: `javhd:${slug}`
            }
        };

        cache.set(cacheKey, meta, 3600);
        return meta;
    } catch (err) {
        console.error('[JavHD Meta Error]:', err.message);
        return null;
    }
}

/**
 * Extract streaming URLs for JavHD
 */
async function getStream(id, type, host = 'hophimaddon.vercel.app') {
    try {
        await ensureStaticCatalog();
        const cleanId = id.replace(/^javhd:/, '').replace(/\.json$/, '');
        const slug = cleanId.split(':')[0];
        const cacheKey = `javhd:streams:${slug}:${host}`;
        const cached = cache.get(cacheKey);
        if (cached) return cached;

        let masterUrl = null;
        let title = slug;

        if (slugMap && slugMap.has(slug)) {
            const item = slugMap.get(slug);
            masterUrl = item.streamUrl;
            title = item.name;
        }

        if (!masterUrl) {
            const targetUrl = `${BASE_URL}/${slug}.html`;
            const html = await fetchPage(targetUrl);

            const atobMatch = html.match(/window\.atob\(["']([^"']+)["']\)/i);
            if (atobMatch && atobMatch[1]) {
                const b64 = atobMatch[1].trim();
                masterUrl = (typeof Buffer !== 'undefined' ? Buffer.from(b64, 'base64').toString('utf8') : atob(b64)).trim();
            }

            const titleMatch = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
            if (titleMatch && titleMatch[1]) {
                title = titleMatch[1].replace(/<[^>]+>/g, '').trim();
            }
            title = (title || slug).replace(/&amp;/g, '&').replace(/&#039;/g, "'").replace(/&quot;/g, '"');
        }

        if (!masterUrl || !masterUrl.startsWith('http')) {
            console.warn(`[JavHD] No stream URL found for ${slug}`);
            return [];
        }

        const currentHost = host.includes('://') ? host : `https://${host}`;

        const proxyHeaders = {
            request: {
                'User-Agent': USER_AGENT,
                'Referer': `${BASE_URL}/`
            }
        };

        const streams = [];

        // Nguồn duy nhất: VIP CDN trực tiếp (Tốc độ tối đa, tương thích trình phát hỗ trợ proxyHeaders)
        streams.push({
            name: '🔞 JavHD [VIP Direct CDN]',
            title: `[Full HD 1080p] ${title}\n⚡ Luồng Trực Tiếp CDN Gốc • Nhanh & Mượt`,
            url: masterUrl,
            behaviorHints: {
                notWebReady: false,
                bingeGroup: 'javhd-vip',
                proxyHeaders: proxyHeaders
            }
        });

        if (streams.length > 0) {
            cache.set(cacheKey, streams, 1800);
        }
        return streams;
    } catch (err) {
        console.error('[JavHD Stream Error]:', err.message);
        return [];
    }
}

/**
 * Proxy M3U8 content and unwrap segments (100% flat media playlist matching VLXX)
 */
async function getM3u8(slug, quality = '1080', host = 'hophimaddon.hophim-4g6qbubt.workers.dev', env = {}, opts = {}) {
    await ensureStaticCatalog();
    const hostBase = host.includes('://') ? host : `https://${host}`;
    const cacheKey = `javhd:m3u8:${slug}:${quality}:${host}`;
    const cached = opts.fresh ? null : cache.get(cacheKey);
    if (cached) return cached;

    let masterUrl = null;
    if (slugMap && slugMap.has(slug)) {
        masterUrl = slugMap.get(slug).streamUrl;
    }

    if (!masterUrl) {
        const targetUrl = `${BASE_URL}/${slug}.html`;
        const html = await fetchPage(targetUrl);
        const atobMatch = html.match(/window\.atob\(["']([^"']+)["']\)/i);
        if (atobMatch && atobMatch[1]) {
            const b64 = atobMatch[1].trim();
            masterUrl = (typeof Buffer !== 'undefined' ? Buffer.from(b64, 'base64').toString('utf8') : atob(b64)).trim();
        }
    }

    if (!masterUrl) {
        throw new Error('Video stream not found');
    }

    const qStr = String(quality).toLowerCase();
    const candidateUrls = [];

    if (qStr.includes('720')) {
        candidateUrls.push(masterUrl.replace('-playlist.m3u8', '-720.m3u8'));
        candidateUrls.push(masterUrl.replace('-playlist.m3u8', '-1080.m3u8'));
        candidateUrls.push(masterUrl);
    } else if (qStr.includes('480')) {
        candidateUrls.push(masterUrl.replace('-playlist.m3u8', '-480.m3u8'));
        candidateUrls.push(masterUrl.replace('-playlist.m3u8', '-720.m3u8'));
        candidateUrls.push(masterUrl);
    } else {
        candidateUrls.push(masterUrl.replace('-playlist.m3u8', '-1080.m3u8'));
        candidateUrls.push(masterUrl.replace('-playlist.m3u8', '-720.m3u8'));
        candidateUrls.push(masterUrl.replace('-playlist.m3u8', '-480.m3u8'));
        candidateUrls.push(masterUrl);
    }

    let content = '';
    const fetchHeaders = {
        'Referer': `${BASE_URL}/`,
        'User-Agent': USER_AGENT
    };

    async function fetchSingleM3u8(targetUrl, headers, timeoutMs = 2500) {
        if (typeof process !== 'undefined' && process.versions && process.versions.node) {
            try {
                const res = await client.get(targetUrl, { headers, timeout: timeoutMs });
                if (res && res.data && String(res.data).includes('#EXTM3U')) {
                    return { url: targetUrl, content: String(res.data) };
                }
            } catch (e) {}
        }
        if (typeof fetch !== 'undefined') {
            try {
                const res = await fetch(targetUrl, {
                    headers,
                    referrer: `${BASE_URL}/`,
                    referrerPolicy: 'unsafe-url',
                    signal: AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined
                });
                if (res.ok) {
                    const text = await res.text();
                    if (text && text.includes('#EXTM3U')) {
                        return { url: targetUrl, content: text };
                    }
                }
            } catch (e) {}
        }
        throw new Error('Failed to fetch M3U8 from ' + targetUrl);
    }

    // 1. Concurrent race across candidate qualities. Generous per-request timeout: datacenter IPs (Render)
    //    can take several seconds to reach tiktokcdn.top; the fastest response still wins immediately.
    try {
        // On Cloudflare (opts.fetchText set) tiktokcdn.top never answers the edge IP -> don't wait long for it
        const directTimeout = typeof opts.fetchText === 'function' ? 2500 : 12000;
        const winning = await Promise.any(candidateUrls.map(u => fetchSingleM3u8(u, fetchHeaders, directTimeout)));
        content = winning.content;
    } catch (raceErr) {
        content = '';
    }

    // 2. tiktokcdn.top refuses Cloudflare IPs (403 challenge) -> fetch the playlist text via the Vietnam proxy pool
    if ((!content || !content.includes('#EXTM3U')) && typeof opts.fetchText === 'function') {
        for (const targetM3u8Url of [candidateUrls[0], masterUrl]) {
            try {
                content = await opts.fetchText(targetM3u8Url, { headers: fetchHeaders, timeoutMs: 10000 });
                if (content && content.includes('#EXTM3U')) break;
            } catch (e) {
                content = '';
            }
        }
    }

    // 3. Nếu vẫn không thành công -> Dùng GAS / Proxy Resolver (vercel-m3u8-proxy is dead: 403/404)
    if (!content || !content.includes('#EXTM3U')) {
        const gasUrl = (env && env.GAS_PROXY_URL) || (env && env.KKPHIM_GAS_PROXY_URL) || (typeof process !== 'undefined' && process.env && process.env.GAS_PROXY_URL) || (typeof globalThis !== 'undefined' && globalThis.GAS_PROXY_URL) || (typeof globalThis !== 'undefined' && globalThis.KKPHIM_GAS_PROXY_URL);
        if (gasUrl && !gasUrl.includes('vercel-m3u8-proxy')) {
            for (const targetM3u8Url of candidateUrls) {
                try {
                    const proxyTarget = `${gasUrl}?url=${encodeURIComponent(targetM3u8Url)}&referer=${encodeURIComponent(BASE_URL + '/')}`;
                    const gasRes = await fetch(proxyTarget, {
                        signal: AbortSignal.timeout ? AbortSignal.timeout(3500) : undefined
                    });
                    if (gasRes.ok) {
                        const text = await gasRes.text();
                        if (text && text.includes('#EXTM3U')) {
                            content = text;
                            break;
                        }
                    }
                } catch (err) {}
            }
        }
    }

    // 4. Nếu content nhận được là Master Playlist (#EXT-X-STREAM-INF), lấy sub-variant thích hợp và fetch media playlist
    if (content && content.includes('#EXT-X-STREAM-INF')) {
        const lines = content.split('\n');
        let selectedSub = '';
        for (let i = 0; i < lines.length; i++) {
            const l = lines[i].trim();
            if (l.startsWith('#EXT-X-STREAM-INF')) {
                const nextLine = (lines[i + 1] || '').trim();
                if (nextLine && !nextLine.startsWith('#')) {
                    if (qStr.includes('720') && nextLine.includes('720')) {
                        selectedSub = nextLine;
                        break;
                    } else if (qStr.includes('480') && nextLine.includes('480')) {
                        selectedSub = nextLine;
                        break;
                    } else if (nextLine.includes('1080')) {
                        selectedSub = nextLine;
                        break;
                    } else if (!selectedSub) {
                        selectedSub = nextLine;
                    }
                }
            }
        }

        if (selectedSub) {
            let subTargetUrl = selectedSub;
            if (!subTargetUrl.startsWith('http')) {
                const baseDir = masterUrl.substring(0, masterUrl.lastIndexOf('/') + 1);
                subTargetUrl = baseDir + selectedSub;
            }
            try {
                const item = await fetchSingleM3u8(subTargetUrl, fetchHeaders, 10000);
                if (item && item.content && item.content.includes('#EXTM3U')) {
                    content = item.content;
                }
            } catch (errSub) {
                if (typeof opts.fetchText === 'function') {
                    try {
                        const viaProxy = await opts.fetchText(subTargetUrl, { headers: fetchHeaders, timeoutMs: 10000 });
                        if (viaProxy && viaProxy.includes('#EXTM3U')) content = viaProxy;
                    } catch (e) {}
                }
            }
        }
    }

    // A master playlist here means the variant could not be fetched; its relative variant URLs would break the player
    if (!content || !content.includes('#EXTM3U') || content.includes('#EXT-X-STREAM-INF')) {
        throw new Error('Could not retrieve JavHD stream playlist');
    }

    // 5. Chuẩn hóa media playlist giống hệt VLXX: Rewrite TẤT CẢ các segment URL sang Cloudflare Edge unwrapper
    const edgeHost = host && !host.includes('onrender.com') ? host : ((typeof process !== 'undefined' && process.env && process.env.CF_HOST) || 'hophimaddon.hophim-4g6qbubt.workers.dev');
    const edgeBase = edgeHost.includes('://') ? edgeHost : `https://${edgeHost}`;
    const segmentBase = `${edgeBase}/javhd/segment.ts`;
    const separator = segmentBase.includes('?') ? '&' : '?';

    // Signed segment URLs expire (~2h). `r=slug~quality~index` lets the Worker re-resolve a fresh URL for the same
    // segment when the CDN rejects an expired one (long movies, pauses, seeking).
    const refBase = `${encodeURIComponent(slug)}~${encodeURIComponent(quality)}`;
    let segIndex = 0;
    const lines = content.split('\n');
    const rewritten = lines.map(line => {
        const trimmed = line.trim();
        if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
            return `${segmentBase}${separator}url=${encodeURIComponent(trimmed)}&r=${refBase}~${segIndex++}`;
        }
        return line;
    }).join('\n');

    if (rewritten) {
        cache.set(cacheKey, rewritten, 1800);
    }
    return rewritten;
}

module.exports = {
    loadSiteBase,
    currentBase: () => BASE_URL,
    getCatalog,
    getMeta,
    getStream,
    getM3u8,
    GENRE_MAP,
    parseMovieCards,
    ensureStaticCatalog
};
