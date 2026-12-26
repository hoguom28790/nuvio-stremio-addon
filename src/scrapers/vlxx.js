const axios = require('axios');
const cache = require('../utils/cache');
const { pagedList } = require('../utils/pagedList');

// The site moved vlxx.phd -> vlxx.net -> vlxx.luxe (the old names redirect, which drops the POST of the player ajax; the lists use <img src>, no longer data-original)
const BASE_URL = 'https://vlxx.luxe';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const client = axios.create({
    baseURL: BASE_URL,
    timeout: 12000,
    headers: {
        'User-Agent': USER_AGENT,
        'Referer': `${BASE_URL}/`
    }
});

// Category path mapping
const CATEGORY_MAP = {
    'vlxx-movie': '/',
    'vlxx-latest': '/',
    'vlxx-vietsub': '/vietsub/',
    'vlxx-uncensored': '/khong-che/',
    'vlxx-popular': '/phim-sex-hay/',
    'vlxx-jav': '/jav/',
    'vlxx-hocsinh': '/hoc-sinh/',
    'vlxx-vungtrom': '/vung-trom/',
    'vlxx-cap3': '/cap-3/',
    'vlxx-aumy': '/chau-au/'
};

// Genre path mapping
const GENRE_MAP = {
    'tat-ca': '/',
    'moi-cap-nhat': '/',
    'vietsub': '/vietsub/',
    'khong-che': '/khong-che/',
    'khong-che-uncensored': '/khong-che/',
    'uncensored': '/khong-che/',
    'phim-hay': '/phim-sex-hay/',
    'jav': '/jav/',
    'sex-hoc-sinh': '/hoc-sinh/',
    'hoc-sinh': '/hoc-sinh/',
    'vung-trom': '/vung-trom/',
    'vung-trom-ngoai-tinh': '/vung-trom/',
    'ngoai-tinh': '/vung-trom/',
    'phim-cap-3': '/cap-3/',
    'cap-3': '/cap-3/',
    'sex-my-chau-au': '/chau-au/',
    'chau-au': '/chau-au/',
    'my': '/chau-au/',
    'xvideos': '/xvideos/',
    'xnxx': '/xnxx/',
    'xxx': '/xxx/'
};

// Slugify helper for search and URL matching
function slugify(str) {
    if (!str) return '';
    return str.normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'D')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

// Strip HTML tags helper
function stripHtml(html) {
    if (!html) return '';
    return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

// Parse video cards from HTML listing: <div id="video-N" class="video-item"><a title href><img src|data-original>
// <div class="ribbon">..</div></a><div class="video-name"><a>title</a></div></div>
function parseVideoList(html) {
    const items = [];
    const seen = new Set();
    const blocks = String(html || '').split(/<div id="video-(?=\d+" class="video-item")/).slice(1);
    for (const block of blocks) {
        const vid = (block.match(/^(\d+)"/) || [])[1];
        if (!vid || seen.has(vid)) continue;
        const link = block.match(/<a[^>]*?href="([^"]*)"/);
        if (!link) continue;
        seen.add(vid);
        const href = link[1];
        const attr = (re) => { const m = block.match(re); return m ? m[1] : ''; };
        const title = attr(/<a[^>]*?title="([^"]*)"/) || stripHtml((block.match(/<div class="video-name">[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/) || [])[1]);
        const img = attr(/<img[^>]*?data-original="([^"]*)"/) || attr(/<img[^>]*?\ssrc="([^"]*)"/);
        const poster = img ? (/^https?:/.test(img) ? img : `${BASE_URL}${img.startsWith('/') ? '' : '/'}${img}`) : `${BASE_URL}/img/${vid}.jpg`;
        const ribbon = attr(/<div class="ribbon">([^<]*)<\/div>/).trim();

        // Extract slug from href: /video/:slug/:id/
        const slugMatch = href.match(/\/video\/([^\/]+)\/\d+\//);
        const slug = slugMatch ? slugMatch[1] : `video-${vid}`;

        items.push({
            id: vid,
            slug,
            title: stripHtml(title.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")),
            url: href,
            poster,
            ribbon
        });
    }
    return items;
}

/**
 * 1. GET CATALOG
 */
async function getCatalog(catalogId, type, extra = {}) {
    const skip = extra.skip ? parseInt(extra.skip, 10) || 0 : 0;
    const search = extra.search ? String(extra.search).trim() : '';

    // Path of page `n` of the requested list. Category lists paginate as `<path><n>/`; the home list as `/new/<n>/`.
    let listKey;
    let pathFor;
    if (search) {
        const querySlug = slugify(search);
        listKey = `search:${querySlug}`;
        pathFor = page => (page === 1 ? `/search/${querySlug}/` : `/search/${querySlug}/${page}/`);
    } else {
        let basePath = CATEGORY_MAP[catalogId] || '/';
        if (extra.genre) {
            const cleanGenre = extra.genre.replace(/^Thể loại:\s*/i, '').trim().toLowerCase();
            const mapped = GENRE_MAP[slugify(cleanGenre)];
            if (mapped) basePath = mapped;
        }
        listKey = basePath;
        pathFor = page => (page === 1 ? basePath : (basePath === '/' ? `/new/${page}/` : `${basePath}${page}/`));
    }

    const fetchPage = async (page) => {
        const res = await client.get(pathFor(page));
        return parseVideoList(res.data).map(item => {
            const genres = ['18+'];
            if (item.ribbon) genres.push(item.ribbon);
            return {
                id: `vlxx:${item.slug}:${item.id}`,
                name: item.title,
                type: 'movie',
                poster: item.poster,
                background: item.poster,
                description: `${item.ribbon ? '[' + item.ribbon + '] ' : ''}${item.title}`,
                releaseInfo: item.ribbon || undefined,
                genres: genres
            };
        });
    };

    try {
        return await pagedList({ key: `vlxx:${listKey}`, skip, want: 30, fetchPage, ttl: 900 });
    } catch (err) {
        console.error(`[VLXX Catalog Error] ${listKey}:`, err.message);
        return [];
    }
}

/**
 * 2. GET META
 */
async function getMeta(type, id) {
    const cleanId = id.replace(/^vlxx:/, '').replace(/\.json$/, '');
    const parts = cleanId.split(':');
    const vid = parts.length > 1 ? parts[parts.length - 1] : parts[0];
    const slug = parts.length > 1 ? parts[0] : '';

    const cacheKey = `vlxx:meta:${vid}`;
    const cached = cache.get(cacheKey);
    if (cached) return cached;

    try {
        let pageUrl = slug ? `/video/${slug}/${vid}/` : null;
        let html = '';

        if (pageUrl) {
            try {
                const res = await client.get(pageUrl);
                html = res.data;
            } catch (e) {
                // If specific slug URL fails, try search fallback
                pageUrl = null;
            }
        }

        if (!pageUrl) {
            const resSearch = await client.get(`/search/${vid}/`);
            const items = parseVideoList(resSearch.data);
            const found = items.find(i => i.id === vid) || items[0];
            if (found && found.url) {
                const res = await client.get(found.url);
                html = res.data;
            }
        }

        const titleMatch = html.match(/<h1 class="page-title breadcrumb"[^>]*>([\s\S]*?)<\/h1>/i);
        const title = titleMatch ? stripHtml(titleMatch[1]) : `VLXX Video #${vid}`;

        const descMatch = html.match(/<div class="video-description">([\s\S]*?)<\/div>/i);
        const description = descMatch ? stripHtml(descMatch[1]) : title;

        const codeMatch = html.match(/<span class="video-code">([^<]+)<\/span>/i);
        const code = codeMatch ? codeMatch[1].trim() : '';

        const actressMatch = html.match(/<div class="actress-tag"><a[^>]*>([^<]+)<\/a><\/div>/i);
        const actress = actressMatch ? actressMatch[1].trim() : '';

        const tags = [];
        const tagRegex = /<div class="category-tag">([\s\S]*?)<\/div>/i;
        const tagBlock = html.match(tagRegex);
        if (tagBlock) {
            const innerTags = [...tagBlock[1].matchAll(/<a[^>]*>([^<]+)<\/a>/g)].map(m => m[1].trim());
            tags.push(...innerTags);
        }

        const poster = `${BASE_URL}/img/${vid}.jpg`;
        const genres = Array.from(new Set(['18+', ...tags])).filter(Boolean);

        const meta = {
            id: `vlxx:${slug || 'video'}:${vid}`,
            name: title,
            type: 'movie',
            poster: poster,
            background: poster,
            description: `${code ? '[' + code + '] ' : ''}${actress ? 'Diễn viên: ' + actress + '\n\n' : ''}${description}`,
            releaseInfo: code || undefined,
            genres: genres,
            behaviorHints: {
                defaultVideoId: `vlxx:${slug || 'video'}:${vid}`
            }
        };

        cache.set(cacheKey, meta, 3600);
        return meta;
    } catch (err) {
        console.error(`[VLXX Meta Error] ID: ${id}:`, err.message);
        return null;
    }
}

/**
 * Helper to resolve .vl manifest URL from ajax.php and embed page
 */
async function resolveManifestUrl(vid, serverId = 1) {
    const cacheKey = `vlxx:manifestUrl:${vid}:${serverId}`;
    const cached = cache.get(cacheKey);
    if (cached) return cached;

    const params = new URLSearchParams();
    params.append('vlxx_server', '1');
    params.append('id', String(vid));
    params.append('server', String(serverId));

    const resAjax = await client.post('/ajax.php', params.toString(), {
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'X-Requested-With': 'XMLHttpRequest',
            'Referer': `${BASE_URL}/`
        }
    });

    const m = (resAjax.data?.player || '').match(/src=["']([^"']+)["']/i);
    if (!m) {
        throw new Error(`Could not extract embed URL for video ${vid} server ${serverId}`);
    }

    const embedUrl = m[1];
    const resEmbed = await axios.get(embedUrl, {
        headers: {
            'User-Agent': USER_AGENT,
            'Referer': `${BASE_URL}/`
        },
        timeout: 10000
    });

    const srcMatch = resEmbed.data.match(/window\.__SRC\s*=\s*(\[.*?\]);/s);
    if (!srcMatch) {
        throw new Error(`Could not find window.__SRC in embed ${embedUrl}`);
    }

    const srcArr = JSON.parse(srcMatch[1]);
    const fileUrl = srcArr[0]?.file;
    if (!fileUrl) {
        throw new Error(`No file URL in window.__SRC for video ${vid}`);
    }

    cache.set(cacheKey, fileUrl, 3600);
    return fileUrl;
}

/**
 * 3. GET STREAM
 */
async function getStream(id, type, host = 'hophimaddon.hophim-4g6qbubt.workers.dev') {
    const cleanId = id.replace(/^vlxx:/, '').replace(/\.json$/, '');
    const parts = cleanId.split(':');
    const vid = parts.length > 1 ? parts[parts.length - 1] : parts[0];

    const hostBase = host.includes('://') ? host : `https://${host}`;
    const streams = [];

    // Server 1 (Chính - Full HD)
    streams.push({
        name: '🔞 VLXX',
        title: `[Máy chủ #1 Full HD]\n⚡ Tốc độ cao • Tua mượt mà`,
        url: `${hostBase}/vlxx/stream/${vid}/1.m3u8`,
        behaviorHints: {
            notWebReady: false,
            bingeGroup: 'vlxx-s1'
        }
    });

    // Server 2 (Dự phòng)
    streams.push({
        name: '🔞 VLXX [Dự phòng]',
        title: `[Máy chủ #2 Dự phòng]\n⚡ Tuyến dự phòng Server #2`,
        url: `${hostBase}/vlxx/stream/${vid}/2.m3u8`,
        behaviorHints: {
            notWebReady: false,
            bingeGroup: 'vlxx-s2'
        }
    });

    return streams;
}

/**
 * 4. GET REWRITTEN M3U8 PLAYLIST
 */
async function getM3u8(vid, serverId = 1, host = 'hophimaddon.hophim-4g6qbubt.workers.dev') {
    const manifestUrl = await resolveManifestUrl(vid, serverId);
    const hostBase = host.includes('://') ? host : `https://${host}`;

    let content = '';
    if (typeof fetch !== 'undefined') {
        const res = await fetch(manifestUrl, {
            headers: {
                'User-Agent': USER_AGENT,
                'Referer': 'https://play.vlstream.net/'
            },
            referrer: 'https://play.vlstream.net/',
            referrerPolicy: 'unsafe-url'
        });
        if (!res.ok) {
            throw new Error(`Failed to fetch VLXX playlist status ${res.status}`);
        }
        content = await res.text();
    } else {
        const res = await axios.get(manifestUrl, {
            headers: {
                'User-Agent': USER_AGENT,
                'Referer': 'https://play.vlstream.net/'
            },
            timeout: 12000
        });
        content = res.data;
    }

    const edgeHost = host && !host.includes('onrender.com') ? host : ((typeof process !== 'undefined' && process.env && process.env.CF_HOST) || 'hophimaddon.hophim-4g6qbubt.workers.dev');
    const edgeBase = edgeHost.includes('://') ? edgeHost : `https://${edgeHost}`;
    const segmentBase = `${edgeBase}/vlxx/segment.ts`;
    const separator = segmentBase.includes('?') ? '&' : '?';

    const lines = content.split('\n');
    const rewritten = lines.map(line => {
        const trimmed = line.trim();
        if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
            // ends in .ts: FFmpeg-based players pick the demuxer from the end of the URL (segments may be named .png)
            return `${segmentBase}${separator}url=${encodeURIComponent(trimmed)}&f=seg.ts`;
        }
        return line;
    }).join('\n');

    return rewritten;
}

module.exports = {
    getCatalog,
    getMeta,
    getStream,
    getM3u8,
    resolveManifestUrl,
    parseVideoList,
    slugify
};
