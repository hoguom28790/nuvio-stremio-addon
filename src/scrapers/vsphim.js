const axios = require('axios');
const cache = require('../utils/cache');

// VSPhim (nguon.vsphim.com): an OPhim-style JSON API for adult video (~24k titles, 24 per page).
//   list    GET /api/danh-sach/phim-moi-cap-nhat?page=N   (also /api/the-loai/<slug>, /api/quoc-gia/<slug>)
//   search  GET /api/tim-kiem?keyword=..&limit=24&page=N
//   detail  GET /api/phim/<slug> -> { movie, episodes: [{ server_name, server_data: [{ name, link_embed | link_m3u8 }] }] }
// The embed page (https://<n>.streamvsphim.top/video/<id>) names its HLS playlist in plain text; the playlist's segments are
// real MPEG-TS served as image/png (no Referer, no CORS), so playback goes through the edge (browser CORS, `.ts` URLs).
const BASE_URL = 'https://nguon.vsphim.com';
const API = `${BASE_URL}/api`;
const PAGE_SIZE = 24;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const HTTP_OPTS = { timeout: 12000, headers: { Accept: 'application/json', 'User-Agent': USER_AGENT, Referer: `${BASE_URL}/` } };
const MEDIA_HOST_RE = /(^|\.)streamvsphim\.top$/i;
const SLUG_RE = /^[A-Za-z0-9_-]+$/;

const LISTS = { 'Mới Cập Nhật': 'danh-sach/phim-moi-cap-nhat' };
const GENRES = {
    'JAV': 'jav', 'Vietsub': 'vietsub', 'Không Che': 'khong-che', 'Uncensored': 'uncensored', 'Hentai': 'hentai',
    'Loạn Luân': 'loan-luan', 'Ngoại Tình': 'ngoai-tinh', 'Milf': 'milf', 'Vú To': 'vu-to', 'Creampie': 'creampie',
    'Cosplay': 'cosplay', 'Gái Xinh': 'gai-xinh', 'Amateur': 'amateur'
};
const COUNTRIES = { 'Nhật Bản': 'nhat-ban', 'Trung Quốc': 'trung-quoc', 'Việt Nam': 'viet-nam', 'Âu Mỹ': 'au-my' };

// Option labels for the Stremio manifest (kept next to the maps so they cannot drift apart)
const CATALOG_OPTIONS = [
    ...Object.keys(LISTS),
    ...Object.keys(GENRES).map(n => `Thể loại: ${n}`),
    ...Object.keys(COUNTRIES).map(n => `Quốc gia: ${n}`)
];

function edgeBaseOf(host) {
    if (!host) return '';
    const edgeHost = !host.includes('onrender.com') ? host : ((typeof process !== 'undefined' && process.env && process.env.CF_HOST) || 'hophimaddon.hophim-4g6qbubt.workers.dev');
    return edgeHost.includes('://') ? edgeHost : `https://${edgeHost}`;
}

function parseId(id) {
    const m = String(id).replace(/\.json$/, '').match(/^vsphim:([A-Za-z0-9_-]+)$/);
    return m ? m[1] : null;
}

async function getJson(url) {
    const res = await axios.get(url, HTTP_OPTS);
    const d = res.data;
    if (d && typeof d === 'object') return d;
    try { return JSON.parse(String(d || '')); } catch (e) { return null; }
}

/** Covers go through the edge (/vsphim/poster/<path under /storage/images/>): cached, no dependence on the device reaching the site. */
function posterUrl(url, host) {
    const edge = edgeBaseOf(host);
    const m = String(url || '').match(/^https?:\/\/nguon\.vsphim\.com\/storage\/images\/([A-Za-z0-9_\/.-]+\.(?:jpe?g|png|webp))$/i);
    return edge && m ? `${edge}/vsphim/poster/${m[1]}` : (url || '');
}

function resolveRequest(extra) {
    const skip = parseInt(extra.skip, 10) || 0;
    const page = Math.floor(skip / PAGE_SIZE) + 1;
    const q = extra.search && String(extra.search).trim();
    if (q) return { url: `${API}/tim-kiem?keyword=${encodeURIComponent(q)}&limit=${PAGE_SIZE}&page=${page}`, skip };
    const g = typeof extra.genre === 'string' ? extra.genre.trim() : '';
    let m;
    if ((m = g.match(/^Thể loại:\s*(.+)$/)) && GENRES[m[1].trim()]) return { url: `${API}/the-loai/${GENRES[m[1].trim()]}?page=${page}`, skip };
    if ((m = g.match(/^Quốc gia:\s*(.+)$/)) && COUNTRIES[m[1].trim()]) return { url: `${API}/quoc-gia/${COUNTRIES[m[1].trim()]}?page=${page}`, skip };
    return { url: `${API}/${LISTS[g] || LISTS['Mới Cập Nhật']}?page=${page}`, skip };
}

function toMeta(item, host) {
    const poster = posterUrl(item.poster_url || item.thumb_url, host);
    const origin = String(item.origin_name || '').replace(/^\(Uncensored Leaked\)\s*/i, '');
    return {
        id: `vsphim:${item.slug}`,
        type: 'movie',
        name: item.name,
        poster,
        background: poster,
        posterShape: 'landscape',
        releaseInfo: item.year ? String(item.year) : undefined,
        description: [item.name, origin && origin !== item.name ? origin : '', item.country].filter(Boolean).join('\n'),
        genres: ['18+', item.country].filter(Boolean)
    };
}

async function getCatalog(catalogId, type, extra = {}, host) {
    try {
        const { url, skip } = resolveRequest(extra);
        const key = `vsphim:list:${url}:${host || ''}`;
        let metas = cache.get(key);
        if (!metas) {
            const data = await getJson(url);
            const items = data && Array.isArray(data.items) ? data.items : (data && data.data && Array.isArray(data.data.items) ? data.data.items : []);
            metas = items.filter(i => i && i.slug).map(i => toMeta(i, host));
            if (metas.length) cache.set(key, metas, 600);
        }
        return metas.slice(skip % PAGE_SIZE);
    } catch (err) {
        console.error('[VSPhim Catalog Error]', err.message);
        return [];
    }
}

async function loadDetail(slug) {
    const key = `vsphim:detail:${slug}`;
    const cached = cache.get(key);
    if (cached) return cached;
    const data = await getJson(`${API}/phim/${encodeURIComponent(slug)}`);
    if (!data || !data.movie) return null;
    cache.set(key, data, 900);
    return data;
}

/** Playable entries of a title: [{ index, server, name, embed, m3u8 }] in the site's order. */
function entriesOf(detail) {
    const out = [];
    for (const srv of (detail && detail.episodes) || []) {
        for (const ep of srv.server_data || []) {
            if (!ep || (!ep.link_embed && !ep.link_m3u8)) continue;
            out.push({ index: out.length, server: srv.server_name || '', name: ep.name || ep.filename || 'Full', embed: ep.link_embed || '', m3u8: ep.link_m3u8 || '' });
        }
    }
    return out;
}

async function getMeta(type, id, host) {
    const slug = parseId(id);
    if (!slug) return null;
    try {
        const d = await loadDetail(slug);
        if (!d) return null;
        const m = d.movie;
        const poster = posterUrl(m.poster_url || m.thumb_url, host);
        const cats = (m.category || []).map(c => c.name).filter(Boolean);
        const countries = (m.country || []).map(c => c.name).filter(Boolean);
        const origin = String(m.origin_name || '').replace(/^\(Uncensored Leaked\)\s*/i, '');
        return {
            id: `vsphim:${slug}`,
            type: 'movie',
            name: m.name,
            poster,
            background: poster,
            posterShape: 'landscape',
            releaseInfo: m.year ? String(m.year) : undefined,
            description: [m.content || origin || m.name, [m.lang, m.quality].filter(Boolean).join(' • ')].filter(Boolean).join('\n\n'),
            genres: Array.from(new Set(['18+', ...cats, ...countries])).slice(0, 10)
        };
    } catch (err) {
        console.error(`[VSPhim Meta Error] ${id}:`, err.message);
        return null;
    }
}

/** One stream per playable entry (usually just "Full"); each points at the edge, which resolves the playlist when played. */
async function getStream(id, type, host) {
    const slug = parseId(id);
    const edge = edgeBaseOf(host);
    if (!slug || !edge) return [];
    try {
        const d = await loadDetail(slug);
        const entries = entriesOf(d);
        const title = d && d.movie ? d.movie.name : slug;
        return entries.map(e => ({
            name: `🔞 VSPhim${e.server ? ` [${e.server}]` : ''}${entries.length > 1 ? ` • ${e.name}` : ''}`,
            title: `${title}\n📡 Phát qua Cloudflare Edge${d.movie.lang ? ` • ${d.movie.lang}` : ''}`,
            url: `${edge}/vsphim/play/${slug}/${e.index}.m3u8`,
            behaviorHints: { notWebReady: false, bingeGroup: `vsphim-${slug}-${e.index}` }
        }));
    } catch (err) {
        console.error(`[VSPhim Stream Error] ${id}:`, err.message);
        return [];
    }
}

/** The HLS playlist URL named by an embed page (`const url = \`.../master-b2.m3u8\``), or the first .m3u8 in it. */
function playlistFromEmbed(html) {
    const t = String(html || '');
    const m = t.match(/const\s+url\s*=\s*[`'"]([^`'"]+\.m3u8[^`'"]*)[`'"]/) || t.match(/(https?:\/\/[^\s"'`<>\\]+\.m3u8[^\s"'`<>\\]*)/);
    return m ? m[1] : null;
}

function allowedMedia(u) {
    try { const x = new URL(u); return x.protocol === 'https:' && MEDIA_HOST_RE.test(x.hostname); } catch (e) { return false; }
}

/** Playlist URL of one entry (on streamvsphim.top) or null. */
async function resolvePlaylist(slug, index) {
    const key = `vsphim:pl:${slug}:${index}`;
    const cached = cache.get(key);
    if (cached) return cached;
    const entry = entriesOf(await loadDetail(slug))[index];
    if (!entry) return null;
    let pl = entry.m3u8 && /\.m3u8/i.test(entry.m3u8) ? entry.m3u8 : null;
    if (!pl && entry.embed) {
        const res = await axios.get(entry.embed, { timeout: 12000, responseType: 'text', transformResponse: [d => d], headers: { 'User-Agent': USER_AGENT, Referer: `${BASE_URL}/` } });
        pl = playlistFromEmbed(typeof res.data === 'string' ? res.data : '');
    }
    if (!pl || !allowedMedia(pl)) return null;
    cache.set(key, pl, 600);
    return pl;
}

/**
 * Rewrites a playlist so that every segment goes through the edge: browsers need CORS headers, and FFmpeg-based players
 * pick the demuxer from the end of the URL (the segments are named .png), so every URL ends in `.ts`.
 */
function rewritePlaylist(text, baseUrl, edge) {
    if (!/^#EXTM3U/.test(String(text || '').trim())) return null;
    const wrap = (ref) => {
        let u;
        try { u = new URL(ref, baseUrl).href; } catch (e) { return null; }
        if (!allowedMedia(u)) return null;
        return `${edge}/vsphim/segment.ts?u=${encodeURIComponent(u)}&f=seg.ts`;
    };
    const out = [];
    for (const line of String(text).split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        if (t.startsWith('#')) { out.push(t.replace(/URI="([^"]+)"/g, (m, u) => { const w = wrap(u); return w ? `URI="${w}"` : m; })); continue; }
        const w = wrap(t);
        if (w) out.push(w);
    }
    return out.join('\n') + '\n';
}

async function getM3u8(slug, index, host) {
    if (!SLUG_RE.test(slug)) throw new Error('bad id');
    const edge = edgeBaseOf(host);
    if (!edge) throw new Error('edge host required');
    const pl = await resolvePlaylist(slug, parseInt(index, 10) || 0);
    if (!pl) throw new Error('video not available');
    const res = await axios.get(pl, { timeout: 12000, responseType: 'text', transformResponse: [d => d], headers: { 'User-Agent': USER_AGENT, Referer: pl.split('/video/')[0] + '/' } });
    const body = rewritePlaylist(typeof res.data === 'string' ? res.data : '', pl, edge);
    if (!body || !/#EXTINF/.test(body)) throw new Error('video not available');
    return body;
}

module.exports = { getCatalog, getMeta, getStream, getM3u8, rewritePlaylist, playlistFromEmbed, allowedMedia, posterUrl, resolveRequest, CATALOG_OPTIONS, SLUG_RE };
