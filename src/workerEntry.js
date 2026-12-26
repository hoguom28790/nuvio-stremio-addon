const addonInterface = require('./addon');
const { getManifest } = require('./manifest');
const { renderConfigPage } = require('./views/config');
const hentaiz = require('./scrapers/hentaiz');
const javhd = require('./scrapers/javhd');
const vlxx = require('./scrapers/vlxx');
const avdb = require('./scrapers/avdb');
const sexmup = require('./scrapers/sexmup');
const javhay = require('./scrapers/javhay');
const vlxxai = require('./scrapers/vlxxai');
const heoav = require('./scrapers/heoav');
const hohoj = require('./scrapers/hohoj');
const vsphim = require('./scrapers/vsphim');
const javtiful = require('./scrapers/javtiful');
const kkphim = require('./scrapers/kkphim');
const vsmov = require('./scrapers/vsmov');
import { vnFetchText, vnProbe } from './utils/vnSocketFetch';

// The same bundle also runs on Render (Dockerfile -> Node). There, raw sockets are unavailable (the Node proxy pool
// in vnProxyFetcher.js is used instead) and "delegate to Render" would be Render calling itself.
// navigator.userAgent is the reliable check: nodejs_compat also defines process.versions.node on Workers.
const IS_CF_WORKER = typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
const VN_FETCH = IS_CF_WORKER ? { fetchText: vnFetchText } : {};

// Edge cache for generated playlists (Workers do not cache their own responses automatically)
async function edgeCached(request, ctx, ttlSeconds, build) {
    const cache = typeof caches !== 'undefined' ? caches.default : null;
    const key = new Request(request.url, { method: 'GET' });
    if (cache) {
        const hit = await cache.match(key);
        if (hit) return hit;
    }
    const res = await build();
    if (cache && res && res.status === 200 && res.headers.get('X-Cacheable') === '1') {
        const headers = new Headers(res.headers);
        headers.delete('X-Cacheable');
        headers.set('Cache-Control', `public, max-age=${ttlSeconds}, s-maxage=${ttlSeconds}`);
        const body = await res.text();
        const out = new Response(body, { status: 200, headers });
        const put = cache.put(key, out.clone());
        if (ctx && ctx.waitUntil) ctx.waitUntil(put); else await put;
        return out;
    }
    return res;
}

// ---- Expired signed segment URLs (JavHD tiktokcdn x-expires, AVDB helvid e=, both ~2h) ----
// Playlists tag each segment with `r=<id parts>~<index>`. When the CDN rejects an expired URL, load a fresh playlist
// and retry the same segment index. Fresh playlists are memoised per isolate so a whole movie needs one refresh.
const refreshMemo = new Map();

function nthSegmentTarget(playlist, idx) {
    let line = null;
    if (idx === 'm') {
        const m = playlist.match(/#EXT-X-MAP:URI="([^"]+)"/);
        line = m && m[1];
    } else {
        const segs = playlist.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
        line = segs[parseInt(idx, 10)];
    }
    if (!line) return null;
    try { return new URL(line).searchParams.get('url'); } catch (e) { return null; }
}

async function refreshSegmentUrl(kind, ref, failedUrl, loadPlaylist) {
    const parts = String(ref).split('~');
    const idx = parts.pop();
    const ids = parts.map(p => { try { return decodeURIComponent(p); } catch (e) { return p; } });
    const key = `${kind}:${parts.join('~')}`;

    const memo = refreshMemo.get(key);
    if (memo) {
        const text = await memo.promise.catch(() => null);
        const u = text && nthSegmentTarget(text, idx);
        if (u && u !== failedUrl && Date.now() - memo.ts < 3600000) return u;
    }
    const promise = loadPlaylist(ids);
    refreshMemo.set(key, { promise, ts: Date.now() });
    if (refreshMemo.size > 200) refreshMemo.delete(refreshMemo.keys().next().value);
    const text = await promise.catch(() => null);
    if (!text) { refreshMemo.delete(key); return null; }
    const u = nthSegmentTarget(text, idx);
    return u && u !== failedUrl ? u : null;
}

function playlistResponse(text, ttlSeconds) {
    return new Response(text, {
        headers: {
            ...CORS_HEADERS,
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Cache-Control': `public, max-age=${ttlSeconds}, s-maxage=${ttlSeconds}`,
            'X-Cacheable': '1'
        }
    });
}

function parseConfig(configParam) {
    if (!configParam) return {};
    try {
        const binary = atob(configParam.replace(/-/g, '+').replace(/_/g, '/'));
        const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
        const decoded = new TextDecoder().decode(bytes);
        return JSON.parse(decoded);
    } catch (e) {
        try {
            return JSON.parse(decodeURIComponent(configParam));
        } catch (err) {
            return {};
        }
    }
}

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': '*'
};

const RENDER_BASE = 'https://nuvio-stremio-addon-1.onrender.com';

// Segment bridge through Render for upstreams that refuse Cloudflare IPs or whose tokens are
// bound to Render's IP (Render-minted AVDB/helvid playlists). Successful responses are cached at the edge.
async function proxyViaRender(renderUrl) {
    try {
        const upstream = await fetch(renderUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0' },
            redirect: 'manual',
            cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 86400, '300-599': 0 } }
        });
        if (!upstream.ok) {
            return new Response(`Upstream error: ${upstream.status}`, { status: upstream.status === 302 ? 502 : upstream.status, headers: CORS_HEADERS });
        }
        const headers = {
            ...CORS_HEADERS,
            'Content-Type': 'video/mp2t',
            'Cache-Control': 'public, max-age=86400, s-maxage=86400, immutable'
        };
        const len = upstream.headers.get('content-length');
        if (len) headers['Content-Length'] = len;
        return new Response(upstream.body, { status: 200, headers });
    } catch (err) {
        return new Response('Render bridge error: ' + err.message, { status: 502, headers: CORS_HEADERS });
    }
}

// Hosts JavHay's segments live on (they moved from tiktokcdn.com to ibyteimg.com): the route is not an open proxy
const JAVHAY_SEGMENT_HOSTS = /(^|\.)(fqcdn\.top|tiktokcdn\.com|ibyteimg\.com|fb-cdn-xx\.sbs)$/i;

// Names to try for a JavHay cover (relative to /wp-content/uploads/): jpg and webp are friendlier than avif (older posts
// exist as AVIF only: wsrv.nl blocks the domain and Cloudflare's resizer rejects AVIF, so those stay AVIF), and the
// size suffix of a thumbnail (-768x513) may be missing on the site, so the plain name is tried as well.
function javhayPosterNames(rel) {
    const m = String(rel).match(/^(\d{4}\/\d{2}\/)([A-Za-z0-9_-]+?)(-\d{2,4}x\d{2,4})?\.(avif|jpe?g|webp|png)$/i);
    if (!m) return [];
    const [, dir, stem, size = '', ext] = m;
    const names = [`${dir}${stem}${size}.jpg`, `${dir}${stem}${size}.webp`, `${dir}${stem}${size}.${ext.toLowerCase()}`];
    if (size) names.push(`${dir}${stem}.jpg`, `${dir}${stem}.webp`, `${dir}${stem}.${ext.toLowerCase()}`);
    return [...new Set(names)];
}

// Video segment unwrapper function (strips 95-byte PNG header with streaming & unlimited bandwidth)
async function handleSegmentProxy(targetUrl, referer) {
    if (!targetUrl) return new Response('Missing url query parameter', { status: 400, headers: CORS_HEADERS });

    try {
        let origin = '';
        try {
            origin = new URL(referer).origin;
        } catch (e) {
            origin = referer;
        }

        const upstream = await fetch(targetUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                'Referer': referer,
                'Origin': origin,
                'Accept': '*/*'
            },
            referrer: referer,
            referrerPolicy: 'unsafe-url',
            cf: {
                cacheEverything: true,
                cacheTtlByStatus: { '200-299': 86400, '300-599': 0 }
            }
        });

        if (!upstream.ok) {
            return new Response(`Upstream error: ${upstream.status}`, { status: upstream.status, headers: CORS_HEADERS });
        }

        const reader = upstream.body.getReader();
        let stripped = false;
        let leftover = new Uint8Array(0);

        const stream = new ReadableStream({
            async pull(controller) {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) {
                        if (!stripped && leftover.length > 0) {
                            controller.enqueue(leftover);
                        }
                        controller.close();
                        return;
                    }

                    if (!stripped) {
                        const combined = new Uint8Array(leftover.length + value.length);
                        combined.set(leftover);
                        combined.set(value, leftover.length);

                        if (combined.length >= 1024) {
                            if (combined[0] === 0x89 && combined[1] === 0x50 && combined[2] === 0x4E && combined[3] === 0x47) {
                                let offset = 95;
                                for (let i = 4; i <= Math.min(combined.length - 376, 2048); i++) {
                                    if (combined[i] === 0x47 && combined[i + 188] === 0x47 && combined[i + 376] === 0x47) {
                                        offset = i;
                                        break;
                                    }
                                }
                                controller.enqueue(combined.subarray(offset));
                            } else if (combined[0] !== 0x47) {
                                // Some CDNs put a few junk bytes (a fake header) before the MPEG-TS: drop them when the
                                // transport-stream sync pattern follows, so strict demuxers start on a packet boundary.
                                let offset = 0;
                                for (let i = 1; i <= Math.min(combined.length - 376, 2048); i++) {
                                    if (combined[i] === 0x47 && combined[i + 188] === 0x47 && combined[i + 376] === 0x47) {
                                        offset = i;
                                        break;
                                    }
                                }
                                controller.enqueue(offset ? combined.subarray(offset) : combined);
                            } else {
                                controller.enqueue(combined);
                            }
                            stripped = true;
                            leftover = null;
                            return;
                        } else {
                            leftover = combined;
                        }
                    } else {
                        controller.enqueue(value);
                        return;
                    }
                }
            }
        });

        return new Response(stream, {
            headers: {
                ...CORS_HEADERS,
                'Content-Type': 'video/mp2t',
                'Cache-Control': 'public, max-age=86400, s-maxage=86400, immutable',
                'CDN-Cache-Control': 'public, max-age=86400'
            }
        });
    } catch (err) {
        return new Response(`Proxy error: ${err.message}`, { status: 502, headers: CORS_HEADERS });
    }
}

// VSMOV segment: PNG-wrapped MPEG-TS on *.streamvsmov.com. Streams the body, dropping everything before the TS payload.
async function handleVsmovSegment(rawUrl) {
    let target;
    try { target = new URL(rawUrl); } catch (e) { return new Response('Bad url', { status: 400, headers: CORS_HEADERS }); }
    if (target.protocol !== 'https:' || !vsmov.isVsmovHost(target.hostname)) {
        return new Response('Host not allowed', { status: 403, headers: CORS_HEADERS });
    }
    try {
        const upstream = await fetch(target.href, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                'Referer': 'https://v2.streamvsmov.com/',
                'Origin': 'https://v2.streamvsmov.com',
                'Accept': '*/*'
            },
            cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 86400, '300-599': 0 } }
        });
        if (!upstream.ok) return new Response(`Upstream error: ${upstream.status}`, { status: upstream.status, headers: CORS_HEADERS });

        const reader = upstream.body.getReader();
        let head = new Uint8Array(0);
        let started = false;
        const stream = new ReadableStream({
            async pull(controller) {
                while (true) {
                    const { done, value } = await reader.read();
                    if (started) {
                        if (done) { controller.close(); return; }
                        controller.enqueue(value);
                        return;
                    }
                    if (value) {
                        const merged = new Uint8Array(head.length + value.length);
                        merged.set(head);
                        merged.set(value, head.length);
                        head = merged;
                    }
                    const off = vsmov.payloadOffset(head, done);
                    if (off >= 0) {
                        started = true;
                        if (head.length > off) controller.enqueue(head.subarray(off));
                        head = null;
                        if (done) { controller.close(); return; }
                        return;
                    }
                    if (head.length > 262144) { controller.error(new Error('PNG wrapper too large')); return; }
                }
            },
            cancel() { try { reader.cancel(); } catch (e) {} }
        });
        return new Response(stream, {
            headers: {
                ...CORS_HEADERS,
                'Content-Type': 'video/mp2t',
                'Cache-Control': 'public, max-age=86400, s-maxage=86400, immutable'
            }
        });
    } catch (err) {
        return new Response(`Proxy error: ${err.message}`, { status: 502, headers: CORS_HEADERS });
    }
}

let lastRenderWarm = 0;

export default {
    async fetch(request, env, ctx) {
        if (request.method === 'OPTIONS') {
            return new Response(null, { headers: CORS_HEADERS });
        }

        const url = new URL(request.url);
        const host = url.host;
        const pathname = url.pathname;

        // Wake Render in the background while the user is just browsing (it sleeps on the free plan)
        if (IS_CF_WORKER && ctx && ctx.waitUntil && /\/(catalog|meta|stream)\//.test(pathname) && Date.now() - lastRenderWarm > 240000) {
            lastRenderWarm = Date.now();
            ctx.waitUntil(fetch(`${RENDER_BASE}/ping`, { headers: { 'User-Agent': 'Mozilla/5.0' } }).catch(() => {}));
        }

        // 1. Static / Favicon / Logo
        // 0. Keepalive ping endpoint (used by GitHub Actions cron to prevent Render.com from sleeping)
        if (pathname === '/ping') {
            return new Response(JSON.stringify({ status: 'ok', ts: Date.now() }), {
                headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
            });
        }

        if (pathname === '/logo.png') {
            return Response.redirect('https://raw.githubusercontent.com/hoguom28790/nuvio-stremio-addon/master/logo.png', 302);
        }

        // 2. Configure page: /, /configure, /:config/configure
        if (pathname === '/' || pathname === '/configure' || pathname.endsWith('/configure')) {
            let configParam = null;
            const parts = pathname.split('/').filter(Boolean);
            if (parts.length >= 2 && parts[parts.length - 1] === 'configure') {
                configParam = parts[0];
            }
            const config = parseConfig(configParam);
            const html = renderConfigPage(host, config);
            return new Response(html, {
                headers: {
                    ...CORS_HEADERS,
                    'Content-Type': 'text/html; charset=utf-8'
                }
            });
        }

        // 3. Manifest: /manifest.json or /:config/manifest.json
        if (pathname === '/manifest.json' || pathname.endsWith('/manifest.json')) {
            let configParam = null;
            const parts = pathname.split('/').filter(Boolean);
            if (parts.length >= 2 && parts[parts.length - 1] === 'manifest.json') {
                configParam = parts[0];
            }
            const config = parseConfig(configParam);
            const manifest = getManifest(config);
            return new Response(JSON.stringify(manifest), {
                headers: {
                    ...CORS_HEADERS,
                    'Content-Type': 'application/json; charset=utf-8',
                    'Cache-Control': 'max-age=300, stale-while-revalidate=600, public'
                }
            });
        }

        // 4. JavHD Segment Unwrapper (Direct Cloudflare Edge streaming with PNG-header unwrapping)
        if (pathname === '/javhd/segment.ts') {
            const segUrl = url.searchParams.get('url');
            const res = await handleSegmentProxy(segUrl, 'https://javhdz.tv/');
            const ref = url.searchParams.get('r');
            if (res.status < 400 || !ref) return res;
            // Signed tiktokcdn URL expired -> fresh playlist (via VN proxy) -> same segment index
            const fresh = await refreshSegmentUrl('javhd', ref, segUrl, ([slug, quality]) =>
                javhd.getM3u8(slug, quality, host, env, { ...VN_FETCH, fresh: true }));
            return fresh ? handleSegmentProxy(fresh, 'https://javhdz.tv/') : res;
        }

        // 4b. JavHD Poster Proxy (Edge cached with 7 days TTL, CORS enabled, bypasses ISP blocks)
        if (pathname.startsWith('/javhd/poster/')) {
            const filename = pathname.replace('/javhd/poster/', '');
            const targetUrl = `https://javhdz.tv/data/${filename}`;
            try {
                const upstream = await fetch(targetUrl, {
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                        'Referer': 'https://javhdz.tv/'
                    },
                    cf: {
                        cacheEverything: true,
                        cacheTtl: 604800
                    }
                });
                if (upstream.ok) {
                    return new Response(upstream.body, {
                        headers: {
                            ...CORS_HEADERS,
                            'Content-Type': upstream.headers.get('content-type') || 'image/jpeg',
                            'Cache-Control': 'public, max-age=604800, immutable',
                            'CDN-Cache-Control': 'public, max-age=604800'
                        }
                    });
                }
            } catch (err) {}
            return Response.redirect(targetUrl, 302);
        }

        // 4c. Javtiful Poster Proxy (Edge cached 7 days, sends the site Referer)
        if (pathname.startsWith('/javtiful/poster/')) {
            const rel = pathname.replace('/javtiful/poster/', '');
            if (!/^[A-Za-z0-9_\-./]+\.(?:jpg|jpeg|png|webp)$/i.test(rel) || rel.includes('..')) {
                return new Response('Bad poster path', { status: 400, headers: CORS_HEADERS });
            }
            const targetUrl = `https://javtiful.com/uploads/uploads/${rel}`;
            try {
                const upstream = await fetch(targetUrl, {
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                        'Referer': 'https://javtiful.com/'
                    },
                    cf: { cacheEverything: true, cacheTtl: 604800 }
                });
                if (upstream.ok) {
                    return new Response(upstream.body, {
                        headers: {
                            ...CORS_HEADERS,
                            'Content-Type': upstream.headers.get('content-type') || 'image/jpeg',
                            'Cache-Control': 'public, max-age=604800, immutable',
                            'CDN-Cache-Control': 'public, max-age=604800'
                        }
                    });
                }
                return new Response(`Upstream ${upstream.status}`, { status: 502, headers: CORS_HEADERS });
            } catch (err) {
                return new Response(`Poster error: ${err.message}`, { status: 502, headers: CORS_HEADERS });
            }
        }

        // 4d. HoHoJ Poster Proxy (Edge cached 7 days)
        if (pathname.startsWith('/hohoj/poster/')) {
            const rel = pathname.replace('/hohoj/poster/', '');
            if (!/^[A-Za-z0-9_\-./]+\.(?:jpg|jpeg|png|webp)$/i.test(rel) || rel.includes('..')) {
                return new Response('Bad poster path', { status: 400, headers: CORS_HEADERS });
            }
            const targetUrl = `https://cdn-1.ggjav.com/media/${rel}`;
            try {
                const upstream = await fetch(targetUrl, {
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                        'Referer': 'https://hohoj.tv/'
                    },
                    cf: { cacheEverything: true, cacheTtl: 604800 }
                });
                if (upstream.ok) {
                    return new Response(upstream.body, {
                        headers: {
                            ...CORS_HEADERS,
                            'Content-Type': upstream.headers.get('content-type') || 'image/jpeg',
                            'Cache-Control': 'public, max-age=604800, immutable',
                            'CDN-Cache-Control': 'public, max-age=604800'
                        }
                    });
                }
                return new Response(`Upstream ${upstream.status}`, { status: 502, headers: CORS_HEADERS });
            } catch (err) {
                return new Response(`Poster error: ${err.message}`, { status: 502, headers: CORS_HEADERS });
            }
        }

        // 4e. Sex Mụp Xinh: poster proxy, rewritten playlist, PNG-header unwrapper (segments limited to the site's own CDNs)
        if (pathname.startsWith('/sexmup/poster/')) {
            const slug = pathname.replace('/sexmup/poster/', '').replace(/\.jpg$/i, '');
            if (!/^[A-Za-z0-9_-]+$/.test(slug)) return new Response('Bad poster path', { status: 400, headers: CORS_HEADERS });
            const targetUrl = `https://sexmupxinh.cc/file/cover/${slug}.jpg`;
            try {
                const upstream = await fetch(targetUrl, {
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                        'Referer': 'https://sexmupxinh.cc/'
                    },
                    cf: { cacheEverything: true, cacheTtl: 604800 }
                });
                if (upstream.ok) {
                    return new Response(upstream.body, {
                        headers: {
                            ...CORS_HEADERS,
                            'Content-Type': upstream.headers.get('content-type') || 'image/jpeg',
                            'Cache-Control': 'public, max-age=604800, immutable',
                            'CDN-Cache-Control': 'public, max-age=604800'
                        }
                    });
                }
                return new Response(`Upstream ${upstream.status}`, { status: 502, headers: CORS_HEADERS });
            } catch (err) {
                return new Response(`Poster error: ${err.message}`, { status: 502, headers: CORS_HEADERS });
            }
        }

        if (pathname === '/sexmup/play.m3u8') {
            const slug = url.searchParams.get('slug') || '';
            if (!/^[A-Za-z0-9_-]+$/.test(slug)) return new Response('Bad slug', { status: 400, headers: CORS_HEADERS });
            try {
                const body = await sexmup.getM3u8(slug, host);
                return new Response(body, {
                    headers: { ...CORS_HEADERS, 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8', 'Cache-Control': 'no-store' }
                });
            } catch (err) {
                return new Response(`Sexmup playlist error: ${err.message}`, { status: 502, headers: CORS_HEADERS });
            }
        }

        if (pathname === '/sexmup/segment.ts') {
            const segUrl = url.searchParams.get('url') || '';
            let segHost = '';
            try { segHost = new URL(segUrl).hostname; } catch (e) { /* invalid */ }
            if (!/(^|\.)(sanstreamplay\.xyz|vnsanstreamplay\.xyz|sanplaystream\.(com|org))$/i.test(segHost)) {
                return new Response('Segment host not allowed', { status: 403, headers: CORS_HEADERS });
            }
            return handleSegmentProxy(segUrl, 'https://v1.sanplaystream.com/');
        }

        // 4f. JavHay: poster proxy (.jpg/.webp first, .avif as fallback), rewritten playlist, PNG-header unwrapper
        if (pathname.startsWith('/javhay/poster/')) {
            const rel = pathname.replace('/javhay/poster/', '');
            const names = javhayPosterNames(rel);
            if (!names.length) return new Response('Bad poster path', { status: 400, headers: CORS_HEADERS });
            const headers = {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                'Referer': 'https://javhay.buzz/'
            };
            for (const name of names) {
                const original = `https://javhay.buzz/wp-content/uploads/${name}`;
                try {
                    const upstream = await fetch(original, { headers, cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 604800, '404': 600, '500-599': 0 } } });
                    const type = upstream.headers.get('content-type') || '';
                    if (upstream.ok && /^image\//i.test(type)) {
                        return new Response(upstream.body, {
                            headers: {
                                ...CORS_HEADERS,
                                'Content-Type': type,
                                'Cache-Control': 'public, max-age=604800, immutable',
                                'CDN-Cache-Control': 'public, max-age=604800'
                            }
                        });
                    }
                } catch (err) { /* try the next name */ }
            }
            return new Response('Poster not found', { status: 404, headers: { ...CORS_HEADERS, 'Cache-Control': 'public, max-age=300' } });
        }

        if (pathname === '/javhay/play.m3u8') {
            const slug = url.searchParams.get('slug') || '';
            if (!/^[A-Za-z0-9_-]+$/.test(slug)) return new Response('Bad slug', { status: 400, headers: CORS_HEADERS });
            try {
                // The video CDN (tiktokcdn.com) answers Cloudflare Workers' IPs with a decoy JPEG instead of the video, so the
                // edge cannot stream the segments. The device fetches them itself: this route only resolves the playlist
                // (the site's player API) and redirects to it. `?proxy=1` keeps the old edge-rewritten playlist for diagnostics.
                if (url.searchParams.get('proxy') !== '1') {
                    const playlist = await javhay.resolvePlaylist(slug);
                    return new Response(null, { status: 302, headers: { ...CORS_HEADERS, 'Location': playlist, 'Cache-Control': 'no-store' } });
                }
                const body = await javhay.getM3u8(slug, host);
                return new Response(body, {
                    headers: { ...CORS_HEADERS, 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8', 'Cache-Control': 'no-store' }
                });
            } catch (err) {
                return new Response(`JavHay playlist error: ${err.message}`, { status: 502, headers: CORS_HEADERS });
            }
        }

        if (pathname === '/javhay/segment.ts') {
            const segUrl = url.searchParams.get('url') || '';
            let segHost = '';
            try { segHost = new URL(segUrl).hostname; } catch (e) { /* invalid */ }
            if (!JAVHAY_SEGMENT_HOSTS.test(segHost)) {
                return new Response('Segment host not allowed', { status: 403, headers: CORS_HEADERS });
            }
            return handleSegmentProxy(segUrl, 'https://javhay.buzz/');
        }

        // 5. VLXX Segment Unwrapper
        if (pathname === '/vlxx/segment.ts') {
            return handleSegmentProxy(url.searchParams.get('url'), 'https://vlxx.luxe/');
        }

        // 5c. AVDB Segment Proxy
        //  - default: playlist was minted by this Worker -> fetch helvid directly at the edge (0 Render bandwidth)
        //  - via=render: playlist was minted by Render -> helvid token is bound to Render's IP -> bridge through Render
        if (pathname === '/avdb/segment.ts') {
            const rawTarget = url.searchParams.get('url');
            if (!rawTarget) return new Response('Missing url parameter', { status: 400, headers: CORS_HEADERS });
            if (url.searchParams.get('via') === 'render' && IS_CF_WORKER) {
                const res = await proxyViaRender(`${RENDER_BASE}/avdb/segment.ts?stream=1&url=${encodeURIComponent(rawTarget)}`);
                const ref = url.searchParams.get('r');
                if (res.status < 400 || !ref) return res;
                // helvid token expired -> re-mint on Render (bypassing caches) -> same segment index
                const fresh = await refreshSegmentUrl('avdb', ref, rawTarget, async ([slug, avdbId]) => {
                    const r = await fetch(`${RENDER_BASE}/avdb/stream/${encodeURIComponent(slug)}.m3u8?cfhost=${encodeURIComponent(host)}&fresh=1${avdbId ? `&id=${encodeURIComponent(avdbId)}` : ''}`, {
                        headers: { 'User-Agent': 'Mozilla/5.0' },
                        signal: AbortSignal.timeout ? AbortSignal.timeout(25000) : undefined
                    });
                    const text = r.ok ? await r.text() : '';
                    return text.includes('#EXTM3U') ? text : null;
                });
                return fresh ? proxyViaRender(`${RENDER_BASE}/avdb/segment.ts?stream=1&url=${encodeURIComponent(fresh)}`) : res;
            }
            return handleSegmentProxy(rawTarget, 'https://upload18.com/');
        }


        // 5e. HentaiZ Segment (PNG-wrapped TS on c1.animez.top: needs haiten.org Referer, no CORS upstream)
        if (pathname === '/hentaiz/segment.ts') {
            const rawUrl = url.searchParams.get('url');
            if (!rawUrl) return new Response('Missing url parameter', { status: 400, headers: CORS_HEADERS });
            let target;
            try { target = new URL(rawUrl); } catch (e) { return new Response('Bad url', { status: 400, headers: CORS_HEADERS }); }
            if (!(target.hostname === 'animez.top' || target.hostname.endsWith('.animez.top'))) {
                return new Response('Host not allowed', { status: 403, headers: CORS_HEADERS });
            }
            const o = url.searchParams.get('o');
            const l = url.searchParams.get('l');
            const hasRange = o !== null && l !== null;
            const tsHeaders = {
                ...CORS_HEADERS,
                'Content-Type': 'video/mp2t',
                'Cache-Control': 'public, max-age=86400, s-maxage=86400, immutable'
            };
            try {
                const upstream = await fetch(rawUrl, {
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                        'Referer': 'https://x.haiten.org/',
                        'Origin': 'https://x.haiten.org'
                    },
                    cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 86400, '300-599': 0 } }
                });
                if (upstream.ok) {
                    const buf = new Uint8Array(await upstream.arrayBuffer());
                    let start = 0;
                    let end = buf.length;
                    if (hasRange) {
                        start = parseInt(o, 10);
                        end = Math.min(buf.length, start + parseInt(l, 10));
                    } else {
                        // No byte-range: skip the PNG wrapper (everything up to and including the IEND chunk CRC)
                        for (let i = 0; i < buf.length - 8; i++) {
                            if (buf[i] === 0x49 && buf[i + 1] === 0x45 && buf[i + 2] === 0x4e && buf[i + 3] === 0x44) { start = i + 8; break; }
                        }
                    }
                    if (start < end && buf[start] === 0x47) {
                        return new Response(buf.slice(start, end), { status: 200, headers: tsHeaders });
                    }
                }
            } catch (e) {}
            // Edge blocked / rate limited by c1.animez.top -> bridge through Render (different IP), cached at the edge
            let renderUrl = `${RENDER_BASE}/hentaiz/segment.ts?stream=1&url=${encodeURIComponent(rawUrl)}`;
            if (hasRange) renderUrl += `&o=${o}&l=${l}`;
            return proxyViaRender(renderUrl);
        }


        // JavHD diagnostics: reports each stage from the Worker (page, CDN playlist direct, VN proxies, Render)
        if (pathname === '/javhd/debug') {
            const diag = { stages: {} };
            const hdr = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 'Referer': 'https://javhdz.tv/' };
            const probe = async (label, fn) => {
                const t0 = Date.now();
                try { diag.stages[label] = { ...(await fn()), ms: Date.now() - t0 }; }
                catch (e) { diag.stages[label] = { error: e.message, ms: Date.now() - t0 }; }
            };
            const brief = async (u, init = {}) => {
                const r = await fetch(u, { ...init, headers: hdr, signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
                const t = await r.text();
                return { status: r.status, len: t.length, head: t.slice(0, 160).replace(/\s+/g, ' ') };
            };
            let slug = url.searchParams.get('slug');
            try {
                await javhd.ensureStaticCatalog();
                const cat = await javhd.getCatalog('javhd-latest', 'movie', {});
                diag.catalogCount = cat.length;
                if (!slug && cat[0]) slug = String(cat[0].id).replace(/^javhd:/, '');
                const raw = await javhd.ensureStaticCatalog();
                const item = raw.find(x => x.slug === slug);
                diag.hasStaticStreamUrl = !!(item && item.streamUrl);
                if (item && item.streamUrl) diag.masterUrl = item.streamUrl;
            } catch (e) { diag.catalogError = e.message; }
            diag.slug = slug;
            let master = url.searchParams.get('m3u8') || diag.masterUrl;
            if (!master && slug) {
                const st = await javhd.getStream(`javhd:${slug}`, 'movie', host);
                diag.streamsCount = st.length;
            }
            await probe('page', () => brief(`https://javhdz.tv/${slug}.html`));
            if (master) {
                await probe('cdnDirect', () => brief(master));
                if (IS_CF_WORKER) await probe('vnProxies', async () => ({ results: await vnProbe(master, { headers: hdr }) }));
            }
            await probe('render', () => brief(`${RENDER_BASE}/javhd/stream/${slug}/1080.m3u8?cfhost=${encodeURIComponent(host)}`));
            await probe('playlist', async () => {
                const p = await javhd.getM3u8(slug, '1080', host, env, { ...VN_FETCH, fresh: true });
                return { len: p.length, head: p.slice(0, 200) };
            });
            return new Response(JSON.stringify(diag, null, 2), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } });
        }

        // 6. JavHD M3U8 Stream
        const javhdMatch = pathname.match(/^\/javhd\/stream\/([^/]+)\/([^/]+)\.m3u8$/);
        if (javhdMatch) {
            const [, slug, quality] = javhdMatch;
            const resolveHost = host;

            // Signed tiktokcdn segment URLs expire ~2h after issue -> keep the playlist cache short
            return edgeCached(request, ctx, 600, async () => {
                // 1. Local resolution: tiktokcdn.top refuses Cloudflare IPs, so the playlist text goes through the VN proxy (~0.4s)
                try {
                    const playlist = await javhd.getM3u8(slug, quality, resolveHost, env, VN_FETCH);
                    if (playlist && playlist.includes('#EXTM3U')) return playlistResponse(playlist, 600);
                } catch (err) {
                    console.warn('[JavHD Local M3U8 Error]:', err.message);
                }

                // 2. Fallback: delegate to Render (slow, ~20s)
                const renderUrl = `${RENDER_BASE}/javhd/stream/${slug}/${quality}.m3u8?cfhost=${encodeURIComponent(resolveHost)}`;
                if (IS_CF_WORKER) try {
                    const renderRes = await fetch(renderUrl, {
                        headers: { 'User-Agent': 'Mozilla/5.0' },
                        signal: AbortSignal.timeout ? AbortSignal.timeout(25000) : undefined
                    });
                    if (renderRes.ok) {
                        const renderText = await renderRes.text();
                        if (renderText && renderText.includes('#EXTM3U')) return playlistResponse(renderText, 600);
                    }
                } catch (renderErr) {
                    console.warn('[JavHD Render Delegation Error]:', renderErr.message);
                }
                return new Response('Error generating playlist: Could not retrieve JavHD stream playlist', { status: 502, headers: CORS_HEADERS });
            });
        }

        // VLXX diagnostics: the player chain of one video (ajax.php -> embed page -> playlist -> first segment)
        if (pathname === '/vlxx/debug') {
            const vid = (url.searchParams.get('id') || '3256').replace(/\D/g, '');
            const server = (url.searchParams.get('server') || '1').replace(/\D/g, '') || '1';
            const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
            const out = { vid, server };
            const tmo = () => (AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined);
            try {
                const r = await fetch('https://vlxx.luxe/ajax.php', { method: 'POST', headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest', 'Referer': 'https://vlxx.luxe/' }, body: new URLSearchParams({ vlxx_server: '1', id: vid, server }).toString(), signal: tmo() });
                const t = await r.text();
                out.ajax = { status: r.status, head: t.slice(0, 500) };
                let player = ''; try { player = JSON.parse(t).player || ''; } catch (e) { /* not json */ }
                const embed = (player.match(/src=["']([^"']+)["']/i) || [])[1];
                out.embed = embed || null;
                if (embed) {
                    const er = await fetch(embed, { headers: { 'User-Agent': UA, 'Referer': 'https://vlxx.luxe/' }, signal: tmo() });
                    const et = await er.text();
                    out.embedPage = { status: er.status, length: et.length, src: (et.match(/window\.__SRC\s*=\s*(\[[\s\S]*?\]);/) || [])[1], head: et.slice(0, 200) };
                    let file = ''; try { file = JSON.parse(out.embedPage.src)[0].file; } catch (e) { /* no src */ }
                    out.file = file || null;
                    if (file) {
                        const pr = await fetch(file, { headers: { 'User-Agent': UA, 'Referer': new URL(embed).origin + '/' }, signal: tmo() });
                        const pt = await pr.text();
                        out.playlist = { status: pr.status, type: pr.headers.get('content-type'), head: pt.slice(0, 400) };
                        const seg = pt.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#'));
                        if (seg) {
                            const sr = await fetch(new URL(seg, file).href, { headers: { 'User-Agent': UA, 'Referer': 'https://play.vlstream.net/', 'Range': 'bytes=0-511' }, signal: tmo() });
                            const u8 = new Uint8Array(await sr.arrayBuffer());
                            out.segment = { url: new URL(seg, file).href.slice(0, 160), status: sr.status, type: sr.headers.get('content-type'), first16: [...u8.slice(0, 16)].map(b => b.toString(16).padStart(2, '0')).join(' ') };
                        }
                    }
                }
            } catch (e) { out.error = e.message; }
            return new Response(JSON.stringify(out, null, 2), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
        }

        // 7. VLXX M3U8 Stream
        const vlxxMatch = pathname.match(/^\/vlxx\/stream\/([^/]+)\/([^/]+)\.m3u8$/);
        if (vlxxMatch) {
            const [, vid, server] = vlxxMatch;
            const resolveHost = host;

            // 1. Try local resolution first
            try {
                const playlist = await vlxx.getM3u8(vid, server, resolveHost);
                if (playlist && playlist.includes('#EXTM3U')) {
                    return new Response(playlist, {
                        headers: {
                            ...CORS_HEADERS,
                            'Content-Type': 'application/vnd.apple.mpegurl',
                            'Cache-Control': 'max-age=600, stale-while-revalidate=1200, public'
                        }
                    });
                }
            } catch (err) {
                console.warn('[VLXX Local M3U8 Error]:', err.message);
            }

            // 2. Fallback to Render delegation
            const renderUrl = `https://nuvio-stremio-addon-1.onrender.com/vlxx/stream/${vid}/${server}.m3u8?cfhost=${encodeURIComponent(resolveHost)}`;
            if (IS_CF_WORKER) try {
                const renderRes = await fetch(renderUrl, {
                    headers: { 'User-Agent': 'Mozilla/5.0' },
                    signal: AbortSignal.timeout ? AbortSignal.timeout(2500) : undefined
                });
                if (renderRes.ok) {
                    const renderText = await renderRes.text();
                    if (renderText && renderText.includes('#EXTM3U')) {
                        return new Response(renderText, {
                            headers: {
                                ...CORS_HEADERS,
                                'Content-Type': 'application/vnd.apple.mpegurl',
                                'Cache-Control': 'max-age=600, stale-while-revalidate=1200, public'
                            }
                        });
                    }
                }
            } catch (renderErr) {
                console.warn('[VLXX Render Delegation Error]:', renderErr.message);
            }

            return new Response('Error generating playlist', { status: 500, headers: CORS_HEADERS });
        }

        // 8. HentaiZ M3U8 Stream
        const hentaizMatch = pathname.match(/^\/hentaiz\/stream\/([^/]+)\/([^/]+)\.m3u8$/);
        if (hentaizMatch) {
            const [, videoId, quality] = hentaizMatch;
            try {
                const playlist = await hentaiz.getM3u8(videoId, quality, host);
                return new Response(playlist, {
                    headers: {
                        ...CORS_HEADERS,
                        'Content-Type': 'application/vnd.apple.mpegurl',
                        'Cache-Control': 'max-age=1800, public'
                    }
                });
            } catch (err) {
                return new Response('Error generating playlist: ' + err.message, { status: 500, headers: CORS_HEADERS });
            }
        }

        // fs1.app (Jable clone) diagnostics: page -> hlsUrl -> playlist from the Worker
        if (pathname === '/fs1/debug') {
            const slug = url.searchParams.get('slug') || 'start-617';
            const hdr = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 'Referer': 'https://fs1.app/' };
            const out = { slug };
            try {
                const pr = await fetch(`https://fs1.app/videos/${encodeURIComponent(slug)}/`, { headers: hdr, signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
                const html = await pr.text();
                out.page = { status: pr.status, length: html.length };
                const m = html.match(/var\s+hlsUrl\s*=\s*['"]([^'"]+)['"]/);
                out.hlsUrl = m ? m[1] : null;
                const t = html.match(/<title>([^<]*)<\/title>/);
                out.title = t ? t[1] : null;
                if (out.hlsUrl) {
                    const mr = await fetch(out.hlsUrl, { headers: hdr, signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
                    const mt = await mr.text();
                    out.playlist = { status: mr.status, length: mt.length, contentType: mr.headers.get('content-type'), cors: mr.headers.get('access-control-allow-origin'), head: mt.slice(0, 400) };
                    const mr2 = await fetch(out.hlsUrl, { headers: { 'User-Agent': hdr['User-Agent'] }, signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
                    out.playlistNoReferer = { status: mr2.status };
                }
            } catch (e) { out.error = e.message; }
            return new Response(JSON.stringify(out, null, 2), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
        }

        // Generic page scanner: fetch a URL from the Worker and list only player-related findings (keeps output small)
        if (pathname === '/debug/scan') {
            const target = url.searchParams.get('url');
            if (!target) return new Response('Missing url parameter', { status: 400, headers: CORS_HEADERS });
            try {
                const r = await fetch(target, {
                    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 'Referer': url.searchParams.get('referer') || new URL(target).origin + '/' },
                    signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined
                });
                const html = await r.text();
                const uniq = (arr) => [...new Set(arr)].slice(0, 25);
                const media = uniq(html.match(/(?:https?:)?\\?\/\\?\/[^"'\s<>\\]+\.(?:m3u8|mp4|mpd)[^"'\s<>\\]*/g) || []);
                const iframes = uniq([...html.matchAll(/<iframe[^>]+src=["']([^"']+)["']/gi)].map(m => m[1]));
                let keys = /m3u8|\.mp4|video_url|video_embed|data-src-video|player|source|stream|embed|hls|file["']?\s*:/i;
                const q = url.searchParams.get('q');
                if (q) { try { keys = new RegExp(q, 'i'); } catch (e) {} }
                const lines = html.split('\n').map(l => l.trim()).filter(l => l && keys.test(l) && !/^<(link|meta|style)/i.test(l) && !/embed-responsive/.test(l)).map(l => { const m = l.match(keys); const i = Math.max(0, (m ? m.index : 0) - 120); return l.slice(i, i + 320); }).slice(0, 40);
                const rawN = Math.min(20000, Math.max(0, parseInt(url.searchParams.get('raw') || '0', 10) || 0)); const rawFrom = Math.max(0, parseInt(url.searchParams.get('from') || '0', 10) || 0);
                return new Response(JSON.stringify({ target, status: r.status, length: html.length, media, iframes, lines, ...(rawN ? { raw: html.slice(rawFrom, rawFrom + rawN) } : {}) }, null, 2), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
            } catch (e) {
                return new Response(JSON.stringify({ target, error: e.message }), { status: 500, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } });
            }
        }

        // Javtiful media diagnostics: the sources the site hands out and how its media link answers different headers
        if (pathname === '/javtiful/media-probe') {
            const vid = (url.searchParams.get('vid') || '116808').replace(/\D/g, '');
            const slug = (url.searchParams.get('slug') || 'fsdss-948-reducing-mosaic').replace(/[^A-Za-z0-9_-]/g, '');
            const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
            const out = { vid, slug };
            try {
                const { sources, pageUrl, cookie } = await javtiful.fetchSources(vid, slug);
                out.cookieNames = String(cookie).split('; ').map(c => c.split('=')[0]);
                out.sources = sources.map(s => JSON.parse(JSON.stringify(s, (k, v) => (typeof v === 'string' && v.length > 200 ? v.slice(0, 200) + '…(' + v.length + ')' : v))));
                const src = sources[0] && sources[0].src;
                out.tries = {};
                if (src) {
                    const attempt = async (name, headers, init = {}) => {
                        try {
                            const r = await fetch(src, { headers: { 'User-Agent': UA, ...headers }, redirect: 'manual', ...init, signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
                            const loc = r.headers.get('location');
                            if (loc && name === 'referer+cookie+range') { const lu = new URL(loc, src).href; out.redirectUrlShape = lu.replace(/([?&][^=]+=)[^&]{12,}/g, '$1…'); const follow = {}; for (const [n, h] of [['noReferer', {}], ['pageReferer', { Referer: pageUrl }], ['siteReferer', { Referer: 'https://javtiful.com/' }]]) { try { const fr = await fetch(lu, { headers: { 'User-Agent': UA, Range: 'bytes=0-1023', ...h }, redirect: 'manual', signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined }); const fb = new Uint8Array(await fr.arrayBuffer()); follow[n] = { status: fr.status, type: fr.headers.get('content-type'), range: fr.headers.get('content-range'), first12: [...fb.slice(0, 12)].map(x => x.toString(16).padStart(2, '0')).join(' '), text: fr.status >= 400 ? new TextDecoder().decode(fb.slice(0, 100)) : undefined }; } catch (e) { follow[n] = { error: e.message }; } } out.followRedirect = follow; out.locationHost = new URL(lu).host; }
                            const b = new Uint8Array(await r.arrayBuffer());
                            out.tries[name] = { status: r.status, type: r.headers.get('content-type'), length: r.headers.get('content-length'), range: r.headers.get('content-range'), locationHost: loc ? new URL(loc, src).host : undefined, first12: [...b.slice(0, 12)].map(x => x.toString(16).padStart(2, '0')).join(' '), text: r.status >= 400 ? new TextDecoder().decode(b.slice(0, 120)) : undefined };
                        } catch (e) { out.tries[name] = { error: e.message }; }
                    };
                    await attempt('plain', {});
                    await attempt('referer', { Referer: pageUrl });
                    await attempt('referer+cookie', { Referer: pageUrl, Cookie: cookie });
                    await attempt('referer+cookie+range', { Referer: pageUrl, Cookie: cookie, Range: 'bytes=0-1023' });
                    await attempt('video-headers', { Referer: pageUrl, Cookie: cookie, Range: 'bytes=0-', Accept: '*/*', 'Sec-Fetch-Dest': 'video', 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Site': 'same-origin' });
                }
            } catch (e) { out.error = e.message; }
            return new Response(JSON.stringify(out, null, 2), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
        }

        // Javtiful: the edge asks the site for a fresh playback link and streams the MP4 (the link is tied to the asker)
        if (pathname.startsWith('/javtiful/play/')) {
            const m = pathname.match(/^\/javtiful\/play\/(\d+)\/([A-Za-z0-9_-]+)\.mp4$/);
            if (!m) return new Response('Bad request', { status: 400, headers: CORS_HEADERS });
            try {
                const media = await javtiful.resolveMedia(m[1], m[2]);
                if (!media) return new Response('Video not available', { status: 404, headers: CORS_HEADERS });
                const headers = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 'Referer': media.pageUrl };
                if (media.cookie) headers['Cookie'] = media.cookie;
                const range = request.headers.get('Range');
                if (range) headers['Range'] = range;
                const upstream = await fetch(media.src, { method: request.method === 'HEAD' ? 'HEAD' : 'GET', headers, redirect: 'follow' });
                if (!upstream.ok && upstream.status !== 206) return new Response(`Upstream error: ${upstream.status}`, { status: upstream.status === 416 ? 416 : 502, headers: CORS_HEADERS });
                const out = { ...CORS_HEADERS, 'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges', 'Content-Type': upstream.headers.get('content-type') && /video|octet/.test(upstream.headers.get('content-type')) ? upstream.headers.get('content-type') : 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
                for (const h of ['content-length', 'content-range']) { const v = upstream.headers.get(h); if (v) out[h] = v; }
                return new Response(request.method === 'HEAD' ? null : upstream.body, { status: upstream.status, headers: out });
            } catch (err) {
                return new Response(`Javtiful error: ${err.message}`, { status: 502, headers: CORS_HEADERS });
            }
        }

        // HoHoJ: playlist served through the edge (the video CDN may be unreachable from some networks) + segment pass-through
        if (pathname.startsWith('/hohoj/play/')) {
            const m = pathname.match(/^\/hohoj\/play\/(\d+)\.m3u8$/);
            if (!m) return new Response('Bad request', { status: 400, headers: CORS_HEADERS });
            try {
                const body = await hohoj.getM3u8(m[1], url.origin);
                return new Response(body, { headers: { ...CORS_HEADERS, 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8', 'Cache-Control': 'no-store' } });
            } catch (err) {
                return new Response(`HoHoJ playlist error: ${err.message}`, { status: 502, headers: CORS_HEADERS });
            }
        }
        if (pathname === '/hohoj/segment.ts') {
            const target = url.searchParams.get('u') || '';
            if (!hohoj.allowedMedia(target)) return new Response('Segment host not allowed', { status: 403, headers: CORS_HEADERS });
            return handleSegmentProxy(target, 'https://hohoj.tv/');
        }

        // VSPhim: cover proxy, rewritten playlist (CORS + .ts-ending URLs) and segment pass-through
        if (pathname.startsWith('/vsphim/poster/')) {
            const rel = pathname.replace('/vsphim/poster/', '');
            if (!/^[A-Za-z0-9_\/.-]+\.(?:jpe?g|png|webp)$/i.test(rel) || rel.includes('..')) return new Response('Bad poster path', { status: 400, headers: CORS_HEADERS });
            try {
                const upstream = await fetch(`https://nguon.vsphim.com/storage/images/${rel}`, {
                    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36', 'Referer': 'https://nguon.vsphim.com/' },
                    cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 604800, '404': 600, '500-599': 0 } }
                });
                const type = upstream.headers.get('content-type') || '';
                if (!upstream.ok || !/^image\//i.test(type)) return new Response('Poster not found', { status: upstream.status === 200 ? 404 : upstream.status, headers: { ...CORS_HEADERS, 'Cache-Control': 'public, max-age=300' } });
                return new Response(upstream.body, { headers: { ...CORS_HEADERS, 'Content-Type': type, 'Cache-Control': 'public, max-age=604800, immutable', 'CDN-Cache-Control': 'public, max-age=604800' } });
            } catch (err) {
                return new Response(`Poster error: ${err.message}`, { status: 502, headers: CORS_HEADERS });
            }
        }
        if (pathname.startsWith('/vsphim/play/')) {
            const m = pathname.match(/^\/vsphim\/play\/([A-Za-z0-9_-]+)\/(\d{1,3})\.m3u8$/);
            if (!m) return new Response('Bad request', { status: 400, headers: CORS_HEADERS });
            try {
                const body = await vsphim.getM3u8(m[1], m[2], url.origin);
                return new Response(body, { headers: { ...CORS_HEADERS, 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8', 'Cache-Control': 'no-store' } });
            } catch (err) {
                return new Response(`VSPhim playlist error: ${err.message}`, { status: 502, headers: CORS_HEADERS });
            }
        }
        if (pathname === '/vsphim/segment.ts') {
            const target = url.searchParams.get('u') || '';
            if (!vsphim.allowedMedia(target)) return new Response('Segment host not allowed', { status: 403, headers: CORS_HEADERS });
            return handleSegmentProxy(target, 'https://sv2.streamvsphim.top/');
        }

        // HeoAV: cover proxy, rewritten playlist (CORS + .ts-ending URLs) and segment pass-through
        if (pathname.startsWith('/heoav/poster/')) {
            const slug = pathname.replace('/heoav/poster/', '').replace(/\.jpg$/i, '');
            if (!heoav.SLUG_RE.test(slug)) return new Response('Bad poster path', { status: 400, headers: CORS_HEADERS });
            try {
                const upstream = await fetch(`https://heoav.xyz/poster_thumb/${slug}.jpg`, {
                    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36', 'Referer': 'https://heoav.xyz/' },
                    cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 604800, '404': 600, '500-599': 0 } }
                });
                const type = upstream.headers.get('content-type') || '';
                if (!upstream.ok || !/^image\//i.test(type)) return new Response('Poster not found', { status: upstream.status === 200 ? 404 : upstream.status, headers: { ...CORS_HEADERS, 'Cache-Control': 'public, max-age=300' } });
                return new Response(upstream.body, { headers: { ...CORS_HEADERS, 'Content-Type': type, 'Cache-Control': 'public, max-age=604800, immutable', 'CDN-Cache-Control': 'public, max-age=604800' } });
            } catch (err) {
                return new Response(`Poster error: ${err.message}`, { status: 502, headers: CORS_HEADERS });
            }
        }
        if (pathname.startsWith('/heoav/play/')) {
            const m = pathname.match(/^\/heoav\/play\/([A-Za-z0-9_-]+)\.m3u8$/);
            if (!m) return new Response('Bad request', { status: 400, headers: CORS_HEADERS });
            try {
                const body = await heoav.getM3u8(m[1], url.origin);
                return new Response(body, { headers: { ...CORS_HEADERS, 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8', 'Cache-Control': 'no-store' } });
            } catch (err) {
                return new Response(`HeoAV playlist error: ${err.message}`, { status: 502, headers: CORS_HEADERS });
            }
        }
        if (pathname === '/heoav/segment.ts') {
            const id = url.searchParams.get('id') || '';
            const ts = url.searchParams.get('ts') || '';
            if (!heoav.SLUG_RE.test(id) || !/^[a-f0-9]{8,64}$/i.test(ts)) return new Response('Bad segment', { status: 400, headers: CORS_HEADERS });
            return handleSegmentProxy(`https://heoav.xyz/data.php?id=${encodeURIComponent(id)}&ts=${ts}`, `https://heoav.xyz/player/?id=${id}`);
        }

        // VLXX AI: cover proxy (the site's thumbs, fetched with its Referer, cached at the edge)
        if (pathname.startsWith('/vlxxai/poster/')) {
            const name = pathname.replace('/vlxxai/poster/', '');
            if (!/^[A-Za-z0-9_.-]+\.(?:webp|jpe?g|png)$/i.test(name)) return new Response('Bad poster path', { status: 400, headers: CORS_HEADERS });
            try {
                const upstream = await fetch(`https://vlxxai.com/uploads/thumbs/${name}`, {
                    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36', 'Referer': 'https://vlxxai.com/' },
                    cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 604800, '404': 600, '500-599': 0 } }
                });
                const type = upstream.headers.get('content-type') || '';
                if (!upstream.ok || !/^image\//i.test(type)) return new Response('Poster not found', { status: upstream.status === 200 ? 404 : upstream.status, headers: { ...CORS_HEADERS, 'Cache-Control': 'public, max-age=300' } });
                return new Response(upstream.body, { headers: { ...CORS_HEADERS, 'Content-Type': type, 'Cache-Control': 'public, max-age=604800, immutable', 'CDN-Cache-Control': 'public, max-age=604800' } });
            } catch (err) {
                return new Response(`Poster error: ${err.message}`, { status: 502, headers: CORS_HEADERS });
            }
        }

        // VLXX AI: playlist of one episode, served through this Worker for every client (the CDN has no CORS and its
        // .png-named segments confuse FFmpeg-based players); its segment/playlist URLs point back here.
        const vlxxaiHls = async (target) => {
            let host2 = '';
            try { host2 = new URL(target).hostname; } catch (e) { /* invalid */ }
            if (!vlxxai.HOST_RE.test(host2)) return new Response('Host not allowed', { status: 403, headers: CORS_HEADERS });
            const r = await fetch(target, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 'Referer': 'https://vlxxai.com/' } });
            if (!r.ok) return new Response(`Upstream error: ${r.status}`, { status: r.status, headers: CORS_HEADERS });
            const body = vlxxai.rewritePlaylist(await r.text(), target, url.origin);
            return new Response(body, { headers: { ...CORS_HEADERS, 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8', 'Cache-Control': 'no-store' } });
        };
        if (pathname.startsWith('/vlxxai/play/')) {
            const m = pathname.match(/^\/vlxxai\/play\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)\.m3u8$/);
            if (!m) return new Response('Bad request', { status: 400, headers: CORS_HEADERS });
            try {
                const target = await vlxxai.resolveEpisode(m[1], m[2]);
                if (!target) return new Response('Episode not found', { status: 404, headers: CORS_HEADERS });
                if (url.searchParams.get('direct') === '1') return new Response(null, { status: 302, headers: { ...CORS_HEADERS, 'Location': target, 'Cache-Control': 'no-store' } });
                return await vlxxaiHls(target);
            } catch (e) {
                return new Response(`Error: ${e.message}`, { status: 502, headers: CORS_HEADERS });
            }
        }
        if (pathname === '/vlxxai/hls.m3u8') {
            try { return await vlxxaiHls(url.searchParams.get('url') || ''); } catch (e) { return new Response(`Error: ${e.message}`, { status: 502, headers: CORS_HEADERS }); }
        }
        if (pathname === '/vlxxai/segment.ts') {
            const segUrl = url.searchParams.get('url') || '';
            let segHost = '';
            try { segHost = new URL(segUrl).hostname; } catch (e) { /* invalid */ }
            if (!vlxxai.HOST_RE.test(segHost)) return new Response('Segment host not allowed', { status: 403, headers: CORS_HEADERS });
            return handleSegmentProxy(segUrl, 'https://vlxxai.com/');
        }

        // VLXX AI diagnostics: the site's own player call (POST ?get_player=1) for one episode, and a probe of what it returns
        if (pathname === '/vlxxai/debug') {
            const slug = url.searchParams.get('slug') || 'muoi-nam-den-sach-van-phai-o-re-noi-nhuc-cua-chang-re-hau-phu-kinh-thanh';
            const ep = parseInt(url.searchParams.get('ep') || '1', 10) || 1;
            const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
            const out = { slug, ep };
            try {
                const meta = await vlxxai.getMeta('movie', `vlxxai:${slug}`, host);
                out.meta = meta ? { name: meta.name, poster: meta.poster, description: meta.description } : null;
                const player = await vlxxai.fetchPlayer(slug, parseInt(url.searchParams.get('index') || '0', 10) || 0);
                out.player = player ? JSON.parse(JSON.stringify(player, (k, v) => (typeof v === 'string' && v.length > 300 ? v.slice(0, 300) + '…' : v))) : null;
                out.sources = vlxxai.pickSources(player);
                const target = out.sources.length ? out.sources[0].url : null;
                if (target) {
                    for (const withRef of [true, false]) {
                        try {
                            const r = await fetch(target, { headers: { 'User-Agent': UA, ...(withRef ? { 'Referer': 'https://vlxxai.com/' } : {}), 'Range': 'bytes=0-1023' }, signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
                            const buf = new Uint8Array(await r.arrayBuffer());
                            out[withRef ? 'withReferer' : 'noReferer'] = { status: r.status, type: r.headers.get('content-type'), range: r.headers.get('content-range'), length: r.headers.get('content-length'), cors: r.headers.get('access-control-allow-origin'), first16: [...buf.slice(0, 16)].map(b => b.toString(16).padStart(2, '0')).join(' '), text: /^#EXTM3U/.test(new TextDecoder().decode(buf.slice(0, 7))) ? new TextDecoder().decode(buf.slice(0, 300)) : undefined };
                        } catch (e) { out[withRef ? 'withReferer' : 'noReferer'] = { error: e.message }; }
                    }
                }
                out.streams = await vlxxai.getStream(`vlxxai:${slug}`, 'movie', host);
            } catch (e) { out.error = e.message; }
            return new Response(JSON.stringify(out, null, 2), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
        }

        // Hohoj diagnostics: embed m3u8 + playlist/segment probe, plus list-page structure
        if (pathname === '/hohoj/debug') {
            const id = url.searchParams.get('id') || '60919';
            const listPath = url.searchParams.get('list') || '/';
            const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
            const out = { id };
            const get = async (u, headers = {}) => fetch(u, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
            try {
                const er = await get(`https://hohoj.tv/embed?id=${encodeURIComponent(id)}`, { 'Referer': `https://hohoj.tv/video?id=${encodeURIComponent(id)}` });
                const eh = await er.text();
                out.embedStatus = er.status;
                const m = eh.match(/var\s+videoSrc\s*=\s*["']([^"']+)["']/);
                out.videoSrc = m ? m[1] : null;
                if (out.videoSrc) {
                    const probe = async (headers) => {
                        try {
                            const pr = await get(out.videoSrc, headers);
                            const txt = await pr.text();
                            const h = (n) => pr.headers.get(n);
                            const lines = txt.split('\n').map(l => l.trim()).filter(Boolean);
                            const seg = lines.find(l => !l.startsWith('#'));
                            return { status: pr.status, type: h('content-type'), cors: h('access-control-allow-origin'), head: txt.slice(0, 500), firstUri: seg, lineCount: lines.length };
                        } catch (e) { return { error: e.message }; }
                    };
                    out.playlistWithReferer = await probe({ 'Referer': 'https://hohoj.tv/' });
                    out.playlistNoReferer = await probe({});
                    const first = out.playlistNoReferer.firstUri || out.playlistWithReferer.firstUri;
                    if (first) {
                        const segUrl = new URL(first, out.videoSrc).href;
                        out.segmentUrl = segUrl;
                        try {
                            const sr = await get(segUrl, { 'Range': 'bytes=0-511' });
                            const buf = await sr.arrayBuffer();
                            out.segment = { status: sr.status, type: sr.headers.get('content-type'), bytes: buf.byteLength, cors: sr.headers.get('access-control-allow-origin') };
                        } catch (e) { out.segment = { error: e.message }; }
                        try {
                            const sr = await get(segUrl, { 'Range': 'bytes=0-511', 'Referer': 'https://hohoj.tv/' });
                            out.segmentWithReferer = { status: sr.status };
                        } catch (e) { out.segmentWithReferer = { error: e.message }; }
                    }
                }
            } catch (e) { out.error = e.message; }
            try {
                const lr = await get(new URL(listPath, 'https://hohoj.tv').href, { 'Referer': 'https://hohoj.tv/' });
                const html = await lr.text();
                const nth = Math.max(0, parseInt(url.searchParams.get('nth') || '0', 10) || 0);
                const idxs = [...html.matchAll(/video\?id=\d+/g)].map(m => m.index);
                const vi = idxs.length ? idxs[Math.min(nth, idxs.length - 1)] : -1;
                out.list = {
                    totalVideoLinks: idxs.length,
                    status: lr.status,
                    title: (html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1],
                    sample: vi >= 0 ? html.slice(Math.max(0, vi - 500), vi + 1100) : null,
                    pagination: [...new Set([...html.matchAll(/href="([^"#]*[?&]page=\d+[^"]*)"/g)].map(m => m[1]))].slice(0, 8),
                    menu: [...new Set([...html.matchAll(/href="(\/[^"#]*)"/g)].map(m => m[1]))].filter(h => !/video\?id=|resources|^\/embed/.test(h)).slice(0, 50),
                    searchForms: [...html.matchAll(/<form[^>]*>[\s\S]{0,300}/gi)].map(m => m[0].replace(/\s+/g, ' ').slice(0, 300)).filter(f => /search|keyword|query/i.test(f)).slice(0, 3),
                    searchScript: (() => { const a = html.indexOf('#search-input'); return a >= 0 ? html.slice(Math.max(0, a - 1500), a + 1000).replace(/\s+/g, ' ') : null; })(),
                    searchFn: (() => { const a = html.search(/function\s+search\s*\(/); return a >= 0 ? html.slice(a, a + 900).replace(/\s+/g, ' ') : null; })(),
                    extraInfo: (() => { const a = html.indexOf('/extra_info'); return a >= 0 ? html.slice(Math.max(0, a - 50), a + 500).replace(/\s+/g, ' ') : null; })(),
                    searchInput: (html.match(/<input[^>]*id="search-input"[^>]*>/i) || [])[0],
                    pageLinks: [...new Set([...html.matchAll(/href="([^"#]*(?:page|p|pg)=\d+[^"]*)"/g)].map(m => m[1]))].slice(0, 8)
                };
            } catch (e) { out.list = { error: e.message }; }
            return new Response(JSON.stringify(out, null, 2), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
        }

        // JavHay self-test: runs the whole playback chain inside the Worker and reports each stage
        if (pathname === '/javhay/selftest') {
            const slug = url.searchParams.get('slug') || 'co-thu-ky-xinh-xan-vua-goi-chong-vua-bi-sep-du';
            const out = { slug, host, stages: {} };
            const stage = async (name, fn) => {
                const t0 = Date.now();
                try { out.stages[name] = { ok: true, ...(await fn()), ms: Date.now() - t0 }; }
                catch (e) { out.stages[name] = { ok: false, error: e.message, ms: Date.now() - t0 }; }
            };
            await stage('playerApi', async () => {
                const { pid, raw } = await javhay.fetchPlayerApi(slug);
                const text = String(raw);
                const i = text.indexOf('.m3u8');
                return { pid, bytes: text.length, head: text.slice(0, 400), aroundM3u8: i >= 0 ? text.slice(Math.max(0, i - 120), i + 40) : null, found: javhay.findM3u8(text) };
            });
            let playlist = null;
            await stage('resolvePlaylist', async () => { playlist = await javhay.resolvePlaylist(slug); return { playlist }; });
            let rewritten = null;
            await stage('getM3u8', async () => {
                rewritten = await javhay.getM3u8(slug, host);
                const lines = rewritten.split('\n').filter(Boolean);
                return { lines: lines.length, head: rewritten.slice(0, 500), firstSegment: lines.find(l => !l.startsWith('#')) };
            });
            await stage('segment', async () => {
                const first = rewritten && rewritten.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#'));
                if (!first) throw new Error('no segment line');
                const segUrl = new URL(first).searchParams.get('url');
                const segHostAllowed = JAVHAY_SEGMENT_HOSTS.test(new URL(segUrl).hostname);
                if (!segHostAllowed) throw new Error(`segment host ${new URL(segUrl).hostname} is not in the allowlist`);
                const res = await handleSegmentProxy(segUrl, 'https://javhay.buzz/');
                const buf = new Uint8Array(await res.arrayBuffer());
                const sync = [];
                for (let i = 0; i + 376 < buf.length && sync.length < 3; i++) { if (buf[i] === 0x47 && buf[i + 188] === 0x47 && buf[i + 376] === 0x47) sync.push(i); }
                return { status: res.status, contentType: res.headers.get('content-type'), bytes: buf.length, first8: [...buf.slice(0, 8)].map(b => b.toString(16).padStart(2, '0')).join(' '), startsWithTs: buf[0] === 0x47, tsSyncAt: sync, error: res.ok ? undefined : new TextDecoder().decode(buf.slice(0, 200)) };
            });
            return new Response(JSON.stringify(out, null, 2), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
        }

        // Javhay diagnostics: /wp-json/fb/v1/player/ answer for a post id and server
        if (pathname === '/javhay/debug') {
            const id = url.searchParams.get('id') || '4722';
            const page = url.searchParams.get('page') || 'https://javhay.buzz/co-thu-ky-xinh-xan-vua-goi-chong-vua-bi-sep-du/';
            const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
            const out = { id };
            const brief = async (label, u, init) => {
                try {
                    const r = await fetch(u, { ...init, signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
                    const txt = await r.text();
                    out[label] = { status: r.status, type: r.headers.get('content-type'), len: txt.length, body: txt.slice(0, 1800) };
                } catch (e) { out[label] = { error: e.message }; }
            };
            const base = { 'User-Agent': UA, 'Referer': page, 'X-Requested-With': 'XMLHttpRequest' };
            for (const server of ['1', '2']) {
                await brief(`get_server${server}`, `https://javhay.buzz/wp-json/fb/v1/player/?id=${encodeURIComponent(id)}&server=${server}`, { headers: base });
                await brief(`post_server${server}`, 'https://javhay.buzz/wp-json/fb/v1/player/', { method: 'POST', headers: { ...base, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' }, body: new URLSearchParams({ id, server }).toString() });
            }
            return new Response(JSON.stringify(out, null, 2), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
        }

        // Site health: why does a source not load? Runs list -> detail -> stream the way the scrapers do and reports each step
        if (pathname === '/debug/sites') {
            const ids = (url.searchParams.get('ids') || 'javtiful,javhay,javhd').split(',').map(x => x.trim()).filter(Boolean);
            const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
            const BLOCK = /Attention Required|Just a moment|cf-chl|cf-error|Access denied|Checking your browser|challenge-platform|Enable JavaScript and cookies/i;
            const timed = async (fn) => { const t0 = Date.now(); try { return { ...(await fn()), ms: Date.now() - t0 }; } catch (e) { return { error: e.message, ms: Date.now() - t0 }; } };
            const page = async (u, referer) => {
                const r = await fetch(u, { headers: { 'User-Agent': UA, 'Referer': referer, 'Accept': 'text/html,application/xhtml+xml' }, redirect: 'follow', signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
                const html = await r.text();
                return { r, html, info: { status: r.status, finalUrl: r.url, type: r.headers.get('content-type'), length: html.length, title: ((html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '').replace(/\s+/g, ' ').trim().slice(0, 120), blocked: BLOCK.test(html) || [403, 429, 503].includes(r.status) } };
            };
            const out = {};
            for (const id of ids) {
                const row = out[id] = {};
                if (id === 'javtiful') {
                    const listUrl = 'https://javtiful.com/vi/videos';
                    let items = [];
                    row.list = await timed(async () => {
                        const { html, info } = await page(listUrl, 'https://javtiful.com/');
                        items = javtiful.parseList(html);
                        return { ...info, parsedItems: items.length, cardMarkers: (html.match(/<article class="video-card/g) || []).length, sampleCard: items.length ? undefined : (html.match(/<article class="video-card[\s\S]{0,1200}/) || [])[0], head: items.length ? undefined : html.replace(/\s+/g, ' ').slice(0, 300), videoLinks: items.length ? undefined : [...new Set([...html.matchAll(/href="([^"#]*\/video\/[^"#]*)"/g)].map(m => m[1]))].slice(0, 5) };
                    });
                    if (items[0]) {
                        const detail = `https://javtiful.com/vi/video/${items[0].vid}/${items[0].slug}`;
                        let src = null;
                        row.detail = await timed(async () => {
                            const { html, info } = await page(detail, listUrl);
                            const sources = javtiful.parseSources(html);
                            src = sources[0] && sources[0].src;
                            const vi = html.search(/<video\b/i);
                            const hints = sources.length ? undefined : [...new Set((html.match(/.{0,100}(?:playerSources|fast-stream|stream-url|data-stream|data-hls|data-source|\/api\/|player-config|\.m3u8|manifest).{0,140}/gi) || []).map(x => x.replace(/\s+/g, ' ')))].slice(0, 10);
                            return { ...info, url: detail, sources: sources.length, firstSourceHost: src ? new URL(src).host : null, videoSample: sources.length || vi < 0 ? undefined : html.slice(Math.max(0, vi - 200), vi + 1500), scriptHints: hints, previewOnlyMp4: sources.length ? undefined : (html.match(/https?:\/\/[^"'\s]+\.mp4/g) || []).filter(u => !/preview/i.test(u)).slice(0, 4) };
                        });
                        if (src) {
                            row.stream = await timed(async () => {
                                const r = await fetch(src, { headers: { 'User-Agent': UA, 'Range': 'bytes=0-1023' }, signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
                                const buf = await r.arrayBuffer();
                                return { status: r.status, type: r.headers.get('content-type'), bytes: buf.byteLength };
                            });
                        }
                    }
                } else if (id === 'javhay') {
                    const listUrl = 'https://javhay.buzz/';
                    let items = [];
                    let guessSlug = null;
                    row.list = await timed(async () => {
                        const { html, info } = await page(listUrl, 'https://javhay.buzz/');
                        items = javhay.parseList(html);
                        // a theme change breaks the card parser: find permalinks (/<slug>/ with several hyphens) another way
                        const SKIP = /^(page|tag|category|dien-vien|wp-content|wp-json|wp-includes|feed|phim-sex-|sex-|jav-|lien-he|sitemap)/;
                        const permalinks = [...new Set([...html.matchAll(/href="https?:\/\/javhay\.buzz\/([a-z0-9]+(?:-[a-z0-9]+){3,})\/"/g)].map(m => m[1]))].filter(sl => !SKIP.test(sl));
                        if (!items.length && permalinks.length) guessSlug = permalinks[0];
                        const at = guessSlug ? html.indexOf(`/${guessSlug}/`) : -1;
                        return { ...info, parsedItems: items.length, cardMarkers: (html.match(/class="thumbBlock"/g) || []).length, permalinkCandidates: permalinks.slice(0, 5), sampleAroundFirstPermalink: at >= 0 ? html.slice(Math.max(0, at - 700), at + 900) : undefined, categoryLinks: items.length ? undefined : [...new Set([...html.matchAll(/href="(https?:\/\/javhay\.buzz\/[a-z0-9-]+\/)"/g)].map(m => m[1]))].filter(u => /\/(?:phim-sex|sex-|jav-)/.test(u)).slice(0, 12), head: items.length ? undefined : html.replace(/\s+/g, ' ').slice(0, 200) };
                    });
                    row.posters = await timed(async () => {
                        const out2 = [];
                        for (const it of items.slice(0, 8)) {
                            const pm = String(it.poster || '').match(/\/wp-content\/uploads\/(.+)$/);
                            const entry = { slug: it.slug.slice(0, 40), poster: pm ? pm[1] : it.poster, tried: [] };
                            for (const name of pm ? javhayPosterNames(pm[1]) : []) {
                                try {
                                    const pr = await fetch(`https://javhay.buzz/wp-content/uploads/${name}`, { headers: { 'User-Agent': UA, 'Referer': 'https://javhay.buzz/' }, signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
                                    const type = pr.headers.get('content-type') || '';
                                    entry.tried.push(`${name.split('/').pop()} -> ${pr.status} ${type.split(';')[0]}`);
                                    if (pr.ok && /^image\//i.test(type)) { entry.ok = true; break; }
                                } catch (e) { entry.tried.push(`${name.split('/').pop()} -> ${e.message}`); }
                            }
                            out2.push(entry);
                        }
                        return { items: out2, failing: out2.filter(e => !e.ok).length, avifOnly: out2.filter(e => e.ok && /avif ->/.test(e.tried[e.tried.length - 1] || '')).length };
                    });
                    if (items[0] || guessSlug) {
                        const slug = items[0] ? items[0].slug : guessSlug;
                        row.detail = await timed(async () => {
                            const { html, info } = await page(`https://javhay.buzz/${slug}/`, listUrl);
                            return { ...info, slug, dataIds: [...html.matchAll(/data-id="(\d+)"/g)].map(m => m[1]).slice(0, 4), hasPlayerDiv: /id="video-player"/.test(html) };
                        });
                        let playlist = null;
                        row.playerApi = await timed(async () => {
                            const { pid, raw } = await javhay.fetchPlayerApi(slug);
                            const text = String(raw);
                            playlist = javhay.findM3u8(text);
                            return { pid, bytes: text.length, head: text.slice(0, 200), foundPlaylist: playlist };
                        });
                        if (playlist) {
                            row.playlist = await timed(async () => {
                                const r = await fetch(playlist, { headers: { 'User-Agent': UA, 'Referer': 'https://javhay.buzz/' }, signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
                                const txt = await r.text();
                                const seg = txt.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#'));
                                let segment = null;
                                if (seg) {
                                    try {
                                        const sr = await fetch(new URL(seg, playlist).href, { headers: { 'User-Agent': UA, 'Referer': 'https://javhay.buzz/', 'Range': 'bytes=0-511' }, signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
                                        const b = new Uint8Array(await sr.arrayBuffer());
                                        segment = { host: new URL(seg, playlist).host, status: sr.status, first4: [...b.slice(0, 4)].map(x => x.toString(16).padStart(2, '0')).join(' ') };
                                    } catch (e) { segment = { error: e.message }; }
                                }
                                return { status: r.status, host: new URL(playlist).host, head: txt.slice(0, 120), segment };
                            });
                        }
                    }
                } else if (id === 'javhd') {
                    // JavHD, read with an ordinary browser User-Agent only: does the site answer it, do the posters load,
                    // does the page still carry the base64 stream (`window.atob`), does the playlist answer
                    const base = 'https://javhdz.tv';
                    const get = async (u) => {
                        const r = await fetch(u, { headers: { 'User-Agent': UA, 'Referer': `${base}/`, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'vi,en-US;q=0.9,en;q=0.8' }, redirect: 'follow', signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
                        return { r, html: await r.text() };
                    };
                    let items = [];
                    row.list = await timed(async () => {
                        const { r, html } = await get(`${base}/video/`);
                        items = javhd.parseMovieCards(html, host);
                        return {
                            status: r.status, finalUrl: r.url, length: html.length,
                            title: ((html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '').replace(/\s+/g, ' ').trim().slice(0, 100),
                            blocked: BLOCK.test(html) || [403, 429, 503].includes(r.status),
                            parsedItems: items.length, hasMovieItem: html.includes('movie-item'),
                            head: items.length ? undefined : html.replace(/\s+/g, ' ').slice(0, 250),
                            htmlLinks: items.length ? undefined : [...new Set([...html.matchAll(/href="([^"#]+\.html)"/g)].map(m => m[1]))].slice(0, 5),
                            sampleAroundFirstHtmlLink: items.length ? undefined : (() => { const i = html.search(/href="[^"#]+\.html"/); return i >= 0 ? html.slice(Math.max(0, i - 300), i + 700) : undefined; })()
                        };
                    });
                    // when the site refuses the Worker, fall back to what the auto-updated catalog knows
                    let first = items[0] || null;
                    if (!first) {
                        row.staticCatalog = await timed(async () => {
                            await javhd.ensureStaticCatalog();
                            const cat = await javhd.getCatalog('javhd-latest', 'movie', {}, host);
                            return { items: cat.length, firstId: cat[0] && cat[0].id, firstPoster: cat[0] && cat[0].poster };
                        });
                    }
                    if (first) {
                        const slug = first.id.replace(/^javhd:/, '');
                        row.poster = await timed(async () => {
                            const m = String(first.poster).match(/\/data\/(.+)$/);
                            const res = { posterUrl: first.poster };
                            if (m) {
                                const pr = await fetch(`${base}/data/${m[1]}`, { headers: { 'User-Agent': UA, 'Referer': `${base}/` }, signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
                                const b = new Uint8Array(await pr.arrayBuffer());
                                res.fromSite = { status: pr.status, type: pr.headers.get('content-type'), bytes: b.length, first4: [...b.slice(0, 4)].map(x => x.toString(16).padStart(2, '0')).join(' ') };
                            }
                            return res;
                        });
                        let master = null;
                        row.detail = await timed(async () => {
                            const { r, html } = await get(`${base}/${slug}.html`);
                            const am = html.match(/window\.atob\(["']([^"']+)["']\)/i);
                            if (am) { try { master = atob(am[1].trim()).trim(); } catch (e) { /* bad base64 */ } }
                            return {
                                url: `${base}/${slug}.html`, status: r.status, blocked: BLOCK.test(html) || [403, 429, 503].includes(r.status), length: html.length,
                                hasAtob: !!am, masterHost: master ? (() => { try { return new URL(master).host; } catch (e) { return 'invalid'; } })() : null,
                                playerHints: am ? undefined : [...new Set((html.match(/.{0,80}(?:m3u8|playlist|atob|embed|iframe).{0,120}/gi) || []).map(x => x.replace(/\s+/g, ' ')))].slice(0, 8)
                            };
                        });
                        if (master && /^https?:/.test(master)) {
                            row.playlist = await timed(async () => {
                                const pr = await fetch(master, { headers: { 'User-Agent': UA, 'Referer': `${base}/` }, signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
                                const txt = await pr.text();
                                const seg = txt.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#'));
                                let segment = null;
                                if (seg) {
                                    try {
                                        const su = new URL(seg, master).href;
                                        const sr = await fetch(su, { headers: { 'User-Agent': UA, 'Referer': `${base}/`, 'Range': 'bytes=0-511' }, signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
                                        const b = new Uint8Array(await sr.arrayBuffer());
                                        segment = { host: new URL(su).host, status: sr.status, first4: [...b.slice(0, 4)].map(x => x.toString(16).padStart(2, '0')).join(' ') };
                                    } catch (e) { segment = { error: e.message }; }
                                }
                                return { status: pr.status, head: txt.slice(0, 160).replace(/\s+/g, ' '), segment };
                            });
                        }
                    }
                } else {
                    row.error = 'unknown id (use javtiful, javhay or javhd)';
                }
            }
            return new Response(JSON.stringify(out, null, 1), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
        }

        // Paging audit: walks catalogs the way Stremio does (skip += items received) and counts repeated movies
        if (pathname === '/debug/paging') {
            const ids = (url.searchParams.get('ids') || 'fs1-movie,javtiful-movie,hohoj-movie,sexmup-movie,javhay-movie').split(',').map(x => x.trim()).filter(Boolean);
            const calls = Math.min(5, Math.max(1, parseInt(url.searchParams.get('pages') || '3', 10) || 3));
            const genre = url.searchParams.get('genre') || undefined;
            const search = url.searchParams.get('search') || undefined;
            const report = [];
            for (const id of ids) {
                const type = (id === 'hentaiz-anime' || id.endsWith('-series')) ? 'series' : 'movie';
                const row = { id, type, calls: [] };
                const seen = new Set();
                let skip = 0, repeated = 0, total = 0;
                for (let i = 0; i < calls; i++) {
                    const t0 = Date.now();
                    try {
                        const extra = { skip: String(skip) };
                        if (genre) extra.genre = genre;
                        if (search) extra.search = search;
                        const resp = await addonInterface.get('catalog', type, id, extra, { host });
                        const metas = (resp && resp.metas) || [];
                        const dup = metas.filter(m => seen.has(m.id)).length;
                        metas.forEach(m => seen.add(m.id));
                        repeated += dup; total += metas.length;
                        row.calls.push({ skip, count: metas.length, repeatedInThisCall: dup, first: metas[0] && metas[0].name, ms: Date.now() - t0 });
                        if (!metas.length) break;
                        skip += metas.length;
                    } catch (e) {
                        row.calls.push({ skip, error: e.message, ms: Date.now() - t0 });
                        break;
                    }
                }
                row.total = total; row.unique = seen.size; row.repeated = repeated;
                row.verdict = row.calls.some(c => c.error) ? 'ERROR' : (total === 0 ? 'EMPTY' : (repeated > 0 ? 'REPEATS' : 'OK'));
                report.push(row);
            }
            return new Response(JSON.stringify(report, null, 1), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
        }

        // Generic list-page structure probe: sample around a needle, pagination links, menu links, search forms
        if (pathname === '/debug/list') {
            const target = url.searchParams.get('url');
            if (!target) return new Response('Missing url parameter', { status: 400, headers: CORS_HEADERS });
            let needle;
            try { needle = new RegExp(url.searchParams.get('needle') || 'href="[^"]*/phim/', 'g'); } catch (e) { needle = /href="[^"]*\/phim\//g; }
            const nth = Math.max(0, parseInt(url.searchParams.get('nth') || '0', 10) || 0);
            try {
                const r = await fetch(target, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 'Referer': new URL(target).origin + '/' }, signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
                const html = await r.text();
                const idxs = [...html.matchAll(needle)].map(m => m.index);
                const at = idxs.length ? idxs[Math.min(nth, idxs.length - 1)] : -1;
                const hrefs = [...new Set([...html.matchAll(/href="([^"#]+)"/g)].map(m => m[1]))];
                const out = {
                    target, finalUrl: r.url, status: r.status, length: html.length,
                    title: (html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1],
                    matches: idxs.length,
                    sample: at >= 0 ? html.slice(Math.max(0, at - 400), at + 1300) : null,
                    pageLinks: hrefs.filter(h => /[?&](?:page|p|paged)=\d+|\/page\/\d+|\/trang[-/]?\d+|\/p\d+/i.test(h)).slice(0, 10),
                    menu: hrefs.filter(h => !/\.(?:css|js|jpg|png|svg|ico|webp)/i.test(h)).slice(0, 60),
                    forms: [...html.matchAll(/<form[^>]*>[\s\S]{0,350}/gi)].map(m => m[0].replace(/\s+/g, ' ').slice(0, 350)).filter(f => /search|tim|keyword|query|name="s"|name="q"/i.test(f)).slice(0, 3)
                };
                return new Response(JSON.stringify(out, null, 2), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
            } catch (e) {
                return new Response(JSON.stringify({ target, error: e.message }), { status: 500, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } });
            }
        }

        // Generic HLS probe: master -> variant -> first segment, with/without Referer
        if (pathname === '/debug/hls') {
            const target = url.searchParams.get('url');
            if (!target) return new Response('Missing url parameter', { status: 400, headers: CORS_HEADERS });
            const referer = url.searchParams.get('referer');
            const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
            const out = { target };
            const get = (u, headers = {}) => fetch(u, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
            const firstUri = (txt) => txt.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#'));
            try {
                for (const withRef of [true, false]) {
                    if (withRef && !referer) continue;
                    const key = withRef ? 'withReferer' : 'noReferer';
                    const h = withRef ? { Referer: referer } : {};
                    const step = {};
                    try {
                        const mr = await get(target, h);
                        const mt = await mr.text();
                        step.master = { status: mr.status, type: mr.headers.get('content-type'), cors: mr.headers.get('access-control-allow-origin'), head: mt.slice(0, 400) };
                        const v = firstUri(mt);
                        if (mr.ok && v) {
                            const vUrl = new URL(v, target).href;
                            step.variantUrl = vUrl.slice(0, 200);
                            const isMedia = /#EXTINF/.test(mt);
                            let segSrc = isMedia ? mt : null, base = target;
                            if (!isMedia) {
                                const vr = await get(vUrl, h);
                                const vt = await vr.text();
                                step.variant = { status: vr.status, cors: vr.headers.get('access-control-allow-origin'), head: vt.slice(0, 400), lines: vt.split('\n').length };
                                segSrc = vt; base = vUrl;
                            }
                            const sv = segSrc && firstUri(segSrc);
                            if (sv) {
                                const segUrl = new URL(sv, base).href;
                                step.segmentUrl = segUrl.slice(0, 200);
                                const sr = await get(segUrl, { Range: 'bytes=0-511', ...h });
                                const buf = await sr.arrayBuffer();
                                const u8 = new Uint8Array(buf);
                                const hex = [...u8.slice(0, 16)].map(b => b.toString(16).padStart(2, '0')).join(' ');
                                const sync = []; for (let i = 0; i + 188 < u8.length && sync.length < 3; i++) { if (u8[i] === 0x47 && u8[i + 188] === 0x47) sync.push(i); }
                                step.segment = { status: sr.status, type: sr.headers.get('content-type'), bytes: buf.byteLength, cors: sr.headers.get('access-control-allow-origin'), first16: hex, tsSyncAt: sync, range: sr.headers.get('content-range') };
                            }
                        }
                    } catch (e) { step.error = e.message; }
                    out[key] = step;
                }
            } catch (e) { out.error = e.message; }
            return new Response(JSON.stringify(out, null, 2), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
        }

        // Sexmupxinh diagnostics: pid of a movie page + the /player-proxy.php answer
        if (pathname === '/sexmup/debug') {
            const target = url.searchParams.get('url') || 'https://sexmupxinh.cc/phim/tinh-vung-trom-de-me-voi-me-dam-ban-than';
            const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
            const out = { target };
            try {
                const r = await fetch(target, { headers: { 'User-Agent': UA, 'Referer': 'https://sexmupxinh.cc/' }, signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
                const html = await r.text();
                out.status = r.status;
                const pidLines = html.split('\n').map(l => l.trim()).filter(l => /\bpid\b/.test(l)).map(l => l.slice(0, 300)).slice(0, 8);
                out.pidLines = pidLines;
                const pm = html.match(/\bpid\s*=\s*['"]?([\w-]+)['"]?/) || html.match(/data-(?:pid|id)=["']([\w-]+)["']/);
                out.pid = url.searchParams.get('pid') || (pm && pm[1]) || null;
                if (out.pid) {
                    const pr = await fetch(`https://sexmupxinh.cc/player-proxy.php?id=${encodeURIComponent(out.pid)}&_ts=${Date.now()}`, { headers: { 'User-Agent': UA, 'Referer': target, 'X-Requested-With': 'XMLHttpRequest' }, signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
                    const txt = await pr.text();
                    out.proxy = { status: pr.status, type: pr.headers.get('content-type'), len: txt.length, body: txt.slice(0, 1500) };
                }
            } catch (e) { out.error = e.message; }
            return new Response(JSON.stringify(out, null, 2), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
        }

        // Hohoj URL variants: which list/search URLs does the site answer to the Worker?
        if (pathname === '/hohoj/variants') {
            const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
            const paths = (url.searchParams.get('paths') || '').split('|').filter(Boolean);
            const defaults = [
                '/lang_en/?p=2',
                '/lang_en/main_ctg?id=1&p=2',
                '/lang_en/search?type=uncensored',
                '/lang_en/search?text=AVSA',
                '/lang_en/model?id=43',
                '/lang_en/extra_info',
                '/extra_info'
            ];
            const BROWSER = { 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9', 'Upgrade-Insecure-Requests': '1' };
            const results = [];
            for (const path of (paths.length ? paths : defaults)) {
                for (const variant of ['plain', 'browserAccept']) {
                    try {
                        const r = await fetch(new URL(path, 'https://hohoj.tv').href, { headers: { 'User-Agent': UA, 'Referer': 'https://hohoj.tv/', ...(variant === 'browserAccept' ? BROWSER : {}) }, signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
                        const html = await r.text();
                        const ids = [...html.matchAll(/video\?id=(\d+)/g)].map(m => m[1]);
                        results.push({ path, variant, status: r.status, type: r.headers.get('content-type'), len: html.length, videoLinks: ids.length, firstIds: ids.slice(0, 3), head: ids.length ? undefined : html.replace(/\s+/g, ' ').slice(0, 160) });
                    } catch (e) { results.push({ path, variant, error: e.message }); }
                }
            }
            return new Response(JSON.stringify(results, null, 1), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
        }

        // Javtiful playback probe: page -> playback ticket -> POST /<lang>/video/<id>/playback, exactly as the site's player does
        if (pathname === '/javtiful/probe') {
            const target = url.searchParams.get('url') || 'https://javtiful.com/vi/video/115304/hikr-082';
            const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
            const out = { target };
            try {
                const r = await fetch(target, { headers: { 'User-Agent': UA, 'Referer': 'https://javtiful.com/' }, signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
                const html = await r.text();
                out.page = { status: r.status, length: html.length };
                const setCookie = r.headers.get('set-cookie') || '';
                const cookies = setCookie.split(/,(?=\s*[A-Za-z0-9_.-]+=)/).map(c => c.split(';')[0].trim()).filter(Boolean);
                out.cookieNames = cookies.map(c => c.split('=')[0]);
                const pm = html.match(/"playback":\{"endpoint":"([^"]+)","ticket":"([^"]+)"/);
                if (!pm) { out.error = 'playback config not found in the page'; out.hint = (html.match(/.{0,80}playback.{0,160}/gi) || []).slice(0, 4); }
                else {
                    const endpoint = new URL(pm[1].replace(/\\\//g, '/'), 'https://javtiful.com').href;
                    out.endpoint = endpoint;
                    out.ticketShape = pm[2].split('.').map((x, i) => (i < 4 ? x : `${x.slice(0, 6)}…(${x.length})`)).join('.');
                    const post = async (ticket) => {
                        const pr = await fetch(endpoint, {
                            method: 'POST',
                            headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest', 'Referer': target, 'Origin': 'https://javtiful.com', ...(cookies.length ? { 'Cookie': cookies.join('; ') } : {}) },
                            body: 'ticket=' + encodeURIComponent(ticket),
                            signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined
                        });
                        const txt = await pr.text();
                        let json = null; try { json = JSON.parse(txt); } catch (e) { /* not JSON */ }
                        return { status: pr.status, type: pr.headers.get('content-type'), length: txt.length, json: json ? redact(json) : undefined, body: json ? undefined : txt.slice(0, 600) };
                    };
                    const redact = (o) => JSON.parse(JSON.stringify(o, (k, v) => (typeof v === 'string' && v.length > 300 ? `${v.slice(0, 300)}…(${v.length})` : v)));
                    out.post = await post(pm[2]);
                    const renew = out.post.json && (out.post.json.renewTicket || (out.post.json.data && out.post.json.data.renewTicket));
                    if (out.post.status === 409 && renew) out.postAfterRenew = await post(String(renew));
                    const src = ((out.postAfterRenew || out.post).json || {}).sources;
                    if (Array.isArray(src) && src[0] && src[0].src) {
                        // does the signed MP4 link answer the Worker, and does it redirect to a CDN?
                        const mediaUrl = new URL(src[0].src, 'https://javtiful.com').href;
                        const media = async (headers) => {
                            try {
                                const mr = await fetch(mediaUrl, { headers: { 'User-Agent': UA, 'Range': 'bytes=0-1023', ...headers }, redirect: 'manual', signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
                                const loc = mr.headers.get('location');
                                const row = { status: mr.status, type: mr.headers.get('content-type'), length: mr.headers.get('content-length'), range: mr.headers.get('content-range'), accept: mr.headers.get('accept-ranges'), cors: mr.headers.get('access-control-allow-origin'), locationHost: loc ? new URL(loc, mediaUrl).host : undefined };
                                if (loc) {
                                    const fr = await fetch(new URL(loc, mediaUrl).href, { headers: { 'User-Agent': UA, 'Range': 'bytes=0-1023', ...headers }, redirect: 'manual', signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
                                    const b = new Uint8Array(await fr.arrayBuffer());
                                    row.afterRedirect = { status: fr.status, type: fr.headers.get('content-type'), range: fr.headers.get('content-range'), first12: [...b.slice(0, 12)].map(x => x.toString(16).padStart(2, '0')).join(' ') };
                                } else {
                                    const b = new Uint8Array(await mr.arrayBuffer());
                                    row.first12 = [...b.slice(0, 12)].map(x => x.toString(16).padStart(2, '0')).join(' ');
                                }
                                return row;
                            } catch (e) { return { error: e.message }; }
                        };
                        out.mediaHost = new URL(mediaUrl).host;
                        out.mediaWithReferer = await media({ 'Referer': 'https://javtiful.com/' });
                        out.mediaNoReferer = await media({});
                    }
                }
            } catch (e) { out.error = e.message; }
            return new Response(JSON.stringify(out, null, 2), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
        }

        // Javtiful list structure: sample cards, pagination, menu links, search form
        if (pathname === '/javtiful/list') {
            const target = url.searchParams.get('url') || 'https://javtiful.com/vi/videos';
            try {
                const r = await fetch(target, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 'Referer': 'https://javtiful.com/' }, signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
                const html = await r.text();
                const parts = html.split(/(?=<[a-z]+[^>]*class="[^"]*\bvideo-card\b[^"]*")/).slice(1, 3).map(s => s.slice(0, 1800));
                const hrefs = [...new Set([...html.matchAll(/href="([^"#]+)"/g)].map(m => m[1]))];
                const pag = hrefs.filter(h => /[?&]page=|\/page\/|\/\d+$/.test(h) && !/video\//.test(h)).slice(0, 12);
                const menu = hrefs.filter(h => /^\/([a-z]{2})?\/?(videos|categories|category|genre|tag|search|trending|popular|new|latest|hot|top)/i.test(h) || /\/(categories|category|search|trending|popular|newest|latest|hot|top)/i.test(h)).slice(0, 60);
                const forms = [...html.matchAll(/<form[^>]*>[\s\S]{0,400}/gi)].map(m => m[0].replace(/\s+/g, ' ').slice(0, 400)).filter(f => /search/i.test(f)).slice(0, 3);
                const cardCount = (html.match(/<article class="video-card/g) || []).length;
                const title = (html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1];
                const head = parts.length ? undefined : html.replace(/\s+/g, ' ').slice(0, 600);
                const videoLinks = [...new Set([...html.matchAll(/href="(\/(?:[a-z]{2}\/)?video\/\d+\/[^"]+)"/g)].map(m => m[1]))].slice(0, 10);
                const vi = html.search(/\/(?:[a-z]{2}\/)?video\/\d+\//);
                const sample = vi >= 0 ? html.slice(Math.max(0, vi - 300), vi + 1200) : undefined;
                const noResult = (html.match(/[^>]{0,80}(?:không tìm thấy|no results?|not found|0 kết quả)[^<]{0,80}/i) || [])[0];
                return new Response(JSON.stringify({ target, finalUrl: r.url, status: r.status, length: html.length, title, cardCount, videoLinks, noResult, sample, cards: parts, head: parts.length || sample ? undefined : head, pagination: pag, menu, searchForms: forms }, null, 2), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
            } catch (e) {
                return new Response(JSON.stringify({ target, error: e.message }), { status: 500, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } });
            }
        }

        // Javtiful diagnostics: <video id="front-player"> + playerSources of a movie page, then probe the first source
        if (pathname === '/javtiful/debug') {
            const target = url.searchParams.get('url') || 'https://javtiful.com/vi/video/114709/tikb-229';
            const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
            const out = { target };
            try {
                const r = await fetch(target, { headers: { 'User-Agent': UA, 'Referer': 'https://javtiful.com/' }, signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
                const html = await r.text();
                out.status = r.status;
                const vm = html.match(/<video[^>]*id="front-player"[\s\S]*?<\/video>/i);
                out.videoTag = vm ? vm[0].slice(0, 3000) : null;
                let sources = null;
                const i = html.indexOf('"playerSources"');
                if (i >= 0) {
                    const a = html.indexOf('[', i);
                    let depth = 0, end = -1;
                    for (let k = a; k < html.length && k < a + 20000; k++) {
                        const ch = html[k];
                        if (ch === '[') depth++;
                        else if (ch === ']') { depth--; if (depth === 0) { end = k; break; } }
                    }
                    if (a >= 0 && end > a) { try { sources = JSON.parse(html.slice(a, end + 1)); } catch (e) { out.parseError = e.message; out.raw = html.slice(a, a + 1500); } }
                }
                out.playerSources = sources ? sources.slice(0, 6) : null;
                const first = sources && sources[0] && sources[0].src;
                if (first) {
                    const probe = async (headers) => {
                        try {
                            const pr = await fetch(first, { headers: { 'User-Agent': UA, 'Range': 'bytes=0-1023', ...headers }, signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
                            const buf = await pr.arrayBuffer();
                            const txt = new TextDecoder().decode(buf.slice(0, 300));
                            const h = (n) => pr.headers.get(n);
                            return { status: pr.status, type: h('content-type'), len: h('content-length'), range: h('content-range'), accept: h('accept-ranges'), cors: h('access-control-allow-origin'), head: /^#EXTM3U/.test(txt) ? txt : txt.replace(/[^\x20-\x7e]/g, '.').slice(0, 80) };
                        } catch (e) { return { error: e.message }; }
                    };
                    out.probeWithReferer = await probe({ 'Referer': 'https://javtiful.com/' });
                    out.probeNoReferer = await probe({});
                }
            } catch (e) { out.error = e.message; }
            return new Response(JSON.stringify(out, null, 2), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
        }

        // HAYAV diagnostics: inline player-loader script + source tokens of a movie page
        if (pathname === '/hayav/debug') {
            const target = url.searchParams.get('url') || 'https://hayav.com/video/chinese-subtitles/abf-375c/';
            try {
                const r = await fetch(target, {
                    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 'Referer': 'https://hayav.com/' },
                    signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined
                });
                const html = await r.text();
                const sm = html.match(/<script id="hayav-player-pilot-script"[^>]*>([\s\S]*?)<\/script>/i);
                const tokens = [...html.matchAll(/<[^>]*data-hayav-player-token=["'][^>]*>/gi)].map(m => m[0].slice(0, 400)).slice(0, 10);
                if (url.searchParams.get('probe')) {
                    const toks = [...new Set([...html.matchAll(/data-hayav-player-token=["']([^"']+)["']/g)].map(m => m[1]))].slice(0, 6);
                    const sources = [];
                    for (const token of toks) {
                        try {
                            const pr = await fetch('https://hayav.com/wp-admin/admin-ajax.php', {
                                method: 'POST',
                                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', 'Referer': target, 'Origin': 'https://hayav.com' },
                                body: new URLSearchParams({ action: 'hayav_player_pilot_source', token }).toString(),
                                signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined
                            });
                            const txt = await pr.text();
                            let h = txt;
                            try { const j = JSON.parse(txt); h = (j && j.data && j.data.html) || txt; } catch (e) {}
                            sources.push({ status: pr.status, html: String(h).slice(0, 1200) });
                        } catch (e) { sources.push({ error: e.message }); }
                    }
                    return new Response(JSON.stringify({ target, status: r.status, sources }, null, 2), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
                }
                return new Response(JSON.stringify({ target, status: r.status, script: sm ? sm[1].slice(0, 6000) : null, tokens }, null, 2), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
            } catch (e) {
                return new Response(JSON.stringify({ target, error: e.message }), { status: 500, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } });
            }
        }

        // AVDB diagnostics: API item, 18plusok mirror, upload18 embed from the Worker, Render
        if (pathname === '/avdb/debug') {
            const id = url.searchParams.get('id') || '';
            const diag = { stages: {} };
            const probe = async (label, fn) => {
                const t0 = Date.now();
                try { diag.stages[label] = { ...(await fn()), ms: Date.now() - t0 }; }
                catch (e) { diag.stages[label] = { error: e.message, ms: Date.now() - t0 }; }
            };
            const brief = async (u, headers = { 'User-Agent': 'Mozilla/5.0' }) => {
                const r = await fetch(u, { headers, signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
                const t = await r.text();
                return { status: r.status, len: t.length, head: t.slice(0, 200).replace(/\s+/g, ' '), ...(headers['X-Body'] ? {} : { body: t.length < 6000 ? t.replace(/\s+/g, ' ').slice(0, 1800) : undefined }) };
            };
            let item = null;
            await probe('api', async () => {
                const r = await fetch(`https://avdbapi.com/api.php/provide/vod?ac=detail&ids=${encodeURIComponent(id)}`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
                const j = await r.json();
                item = j && j.list && j.list[0];
                return { status: r.status, found: !!item, episodes: item && item.episodes, keys: item && Object.keys(item) };
            });
            const ep = item && item.episodes && item.episodes.server_data && Object.values(item.episodes.server_data)[0];
            const slug = ep && ep.link_embed ? ep.link_embed.split('/').pop() : (item && item.slug) || '';
            await probe('provide1', async () => {
                const r = await fetch(`https://avdbapi.com/api.php/provide1/vod?ac=detail&ids=${encodeURIComponent(id)}`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
                const j = await r.json();
                const it = j && j.list && j.list[0];
                return { status: r.status, vod_play_from: it && it.vod_play_from, vod_play_url: it && it.vod_play_url };
            });
            await probe('mirror', async () => {
                const r = await fetch(`https://18plusok.vercel.app/eyJoaWRlRnJvbUhvbWUiOnRydWV9/stream/movie/avdb:${encodeURIComponent(id)}.json`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
                const j = await r.json();
                const s0 = j && j.streams && j.streams[0];
                diag.mirrorStream = s0 || null;
                return { status: r.status, streams: (j.streams || []).length };
            });
            if (diag.mirrorStream && diag.mirrorStream.url) {
                const ph = (diag.mirrorStream.behaviorHints && diag.mirrorStream.behaviorHints.proxyHeaders && diag.mirrorStream.behaviorHints.proxyHeaders.request) || { 'Referer': 'https://upload18.org/' };
                await probe('helvidFromWorker', () => brief(diag.mirrorStream.url, { 'User-Agent': 'Mozilla/5.0', ...ph }));
                await probe('helvidNoHeaders', () => brief(diag.mirrorStream.url, { 'User-Agent': 'Mozilla/5.0' }));
            }
            if (ep && ep.link_embed) await probe('apiEmbed', () => brief(ep.link_embed));
            if (ep && ep.link_embed) await probe('innerEmbed', async () => {
                // the wrapper page names the real player page in its iframe; read that page the way a browser would (Referer = wrapper)
                const w = await (await fetch(ep.link_embed, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined })).text();
                const inner = (w.match(/<iframe[^>]+src="([^"]+)"/) || [])[1];
                if (!inner) return { error: 'no iframe in the wrapper' };
                const innerUrl = inner.replace(/&amp;/g, '&');
                const r = await fetch(innerUrl, { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': new URL(ep.link_embed).origin + '/' }, signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
                const t = await r.text();
                const m3u8s = [...new Set((t.match(/https?:[^"'\s<>]+\.m3u8[^"'\s<>]*/g) || []).map(x => x.replace(/\\\//g, '/')))].slice(0, 3).map(x => x.replace(/([?&][^=]+=)[^&]{10,}/g, '$1…'));
                return { innerHost: new URL(innerUrl).host, status: r.status, len: t.length, challenge: /Just a moment|challenge-platform/i.test(t), m3u8s, jsonM3u8: (t.match(/"m3u8"\s*:\s*"([^"]{0,60})/) || [])[1], head: t.slice(0, 300).replace(/\s+/g, ' ') };
            });
            if (slug) {
                await probe('embedCom', () => brief(`https://upload18.com/play/index/${slug}`));
                await probe('embedOrg', () => brief(`https://upload18.org/play/index/${slug}`));
            }
            await probe('render', () => brief(`${RENDER_BASE}/avdb/stream/${encodeURIComponent(slug)}.m3u8?cfhost=${encodeURIComponent(host)}&id=${encodeURIComponent(id)}`));
            return new Response(JSON.stringify(diag, null, 2), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
        }

        // 8c. AVDB M3U8 Stream
        const avdbMatch = pathname.match(/^\/avdb\/stream\/([^/]+)\.m3u8$/);
        if (avdbMatch) {
            const slug = decodeURIComponent(avdbMatch[1]);
            const resolveHost = host;
            const avdbId = url.searchParams.get('id');
            const fresh = url.searchParams.get('fresh') === '1';

            // helvid refuses Cloudflare IPs entirely -> the playlist (and its segments, via=render) come from Render.
            // helvid tokens last ~2h -> short edge cache. fresh=1 (expired-token refresh) bypasses every cache.
            const build = async () => {
                const renderUrl = `${RENDER_BASE}/avdb/stream/${encodeURIComponent(slug)}.m3u8?cfhost=${encodeURIComponent(resolveHost)}${avdbId ? `&id=${encodeURIComponent(avdbId)}` : ''}${fresh ? '&fresh=1' : ''}`;
                if (IS_CF_WORKER) try {
                    const renderRes = await fetch(renderUrl, {
                        headers: { 'User-Agent': 'Mozilla/5.0' },
                        signal: AbortSignal.timeout ? AbortSignal.timeout(28000) : undefined
                    });
                    if (renderRes.ok) {
                        const renderText = await renderRes.text();
                        if (renderText && renderText.includes('#EXTM3U')) return playlistResponse(renderText, 600);
                    }
                } catch (renderErr) {
                    console.warn('[AVDB Render Delegation Error]:', renderErr.message);
                }

                // On Render: mint here (mirror URL first), segments come back through Render (via=render).
                // On Cloudflare this fallback only works if upload18/helvid stop blocking Cloudflare IPs.
                try {
                    const mirror = !IS_CF_WORKER && avdbId ? await avdb.fetchMirrorStream(avdbId) : null;
                    const playlist = await avdb.getM3u8(slug, resolveHost, mirror ? mirror.url : null, env,
                        IS_CF_WORKER ? 'edge' : 'render', { avdbId: avdbId || '', fresh });
                    return playlistResponse(playlist, 600);
                } catch (err) {
                    return new Response('Error generating playlist: ' + err.message, { status: 502, headers: CORS_HEADERS });
                }
            };
            return fresh ? build() : edgeCached(request, ctx, 600, build);
        }

        // 8c3. VSMOV playlist: resolve the embed page's signed master at play time, route segments through /vsmov/seg.ts
        if (pathname === '/vsmov/playlist.m3u8') {
            const embed = url.searchParams.get('e');
            if (!embed) return new Response('Missing e parameter', { status: 400, headers: CORS_HEADERS });
            const res = await edgeCached(request, ctx, 1800, async () => {
                try {
                    return playlistResponse(await vsmov.buildPlaylist(embed, `${url.protocol}//${host}`), 1800);
                } catch (err) {
                    console.warn('[VSMOV Playlist Error]:', err.message);
                    return null;
                }
            });
            return res || new Response('Cannot resolve VSMOV playlist', { status: 502, headers: CORS_HEADERS });
        }
        if (pathname === '/vsmov/seg.ts') {
            return handleVsmovSegment(url.searchParams.get('u'));
        }

        // 8c2. VSMOV diagnostics: embed page -> signed master -> variant -> first segment (status, CORS, PNG wrapper?)
        if (pathname === '/vsmov/debug') {
            const slug = url.searchParams.get('slug');
            if (!slug) return new Response('Missing slug query parameter', { status: 400, headers: CORS_HEADERS });
            try {
                const report = await vsmov.debugStream(slug);
                return new Response(JSON.stringify(report, null, 2), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
            } catch (e) {
                return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } });
            }
        }

        // 8d. KKPhim diagnostics: shows which stage (direct / VN proxy) works for a playlist URL and how many ads are cut
        if (pathname === '/kkphim/debug') {
            const targetUrl = url.searchParams.get('url');
            if (!targetUrl) return new Response('Missing url query parameter', { status: 400, headers: CORS_HEADERS });
            const hdrs = { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://player.phimapi.com/', 'Origin': 'https://player.phimapi.com' };
            const report = { url: targetUrl, isWorker: IS_CF_WORKER };
            const t0 = Date.now();
            try {
                const r = await fetch(targetUrl, { headers: hdrs, signal: AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined });
                const txt = await r.text();
                report.direct = { status: r.status, m3u8: txt.includes('#EXTM3U'), ms: Date.now() - t0 };
            } catch (e) { report.direct = { error: e.message, ms: Date.now() - t0 }; }
            const t1 = Date.now();
            let raw = '';
            try {
                raw = IS_CF_WORKER ? await vnFetchText(targetUrl, { headers: hdrs }) : '';
                report.vnProxy = { ok: !!raw, ms: Date.now() - t1 };
            } catch (e) { report.vnProxy = { error: e.message, ms: Date.now() - t1 }; }
            if (raw) {
                report.isMaster = raw.includes('#EXT-X-STREAM-INF');
                if (report.isMaster) {
                    // look into the variants: block layout (DISCONTINUITY-separated) shows where the ads sit
                    const variants = kkphim.listVariants(raw, targetUrl);
                    report.variants = variants;
                    const wanted = url.searchParams.get('variant');
                    const vUrl = (wanted && variants.find(v => v.includes(wanted))) || variants[0];
                    if (vUrl) {
                        try {
                            const vText = IS_CF_WORKER ? await vnFetchText(vUrl, { headers: hdrs }) : '';
                            report.variant = { url: vUrl, ok: !!vText };
                            if (vText) {
                                report.layout = kkphim.describeBlocks(vText, vUrl);
                                // what the player gets vs. the original: tag kinds, first lines, relative URIs in tags
                                const tagKinds = {};
                                vText.split(/\r?\n/).forEach(l => { if (l.startsWith('#')) { const k = l.split(/[:,]/)[0]; tagKinds[k] = (tagKinds[k] || 0) + 1; } });
                                const cleanedText = kkphim.cleanM3u8(vText, vUrl);
                                report.tagKinds = tagKinds;
                                report.tagUriLines = [...new Set(vText.split(/\r?\n/).filter(l => l.startsWith('#') && l.includes('URI=')))].slice(0, 6);
                                report.rawHead = vText.split(/\r?\n/).slice(0, 14);
                                report.cleanedHead = cleanedText.split(/\r?\n/).slice(0, 14);
                                report.cleanedSegments = cleanedText.split(/\r?\n/).filter(l => l && !l.startsWith('#')).length;
                                if (url.searchParams.get('raw') === '1') report.variantText = vText.slice(0, 20000);
                            }
                        } catch (e) { report.variant = { url: vUrl, error: e.message }; }
                    }
                }
                if (!report.isMaster) {
                    const before = raw.split('\n').filter(l => l.trim() && !l.startsWith('#')).length;
                    const cleaned = kkphim.cleanM3u8(raw, targetUrl);
                    const after = cleaned.split('\n').filter(l => l.trim() && !l.startsWith('#')).length;
                    report.segments = { before, after, removed: before - after };
                    report.layout = kkphim.describeBlocks(raw, targetUrl);
                }
            }
            return new Response(JSON.stringify(report, null, 2), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } });
        }

        // 8e. KKPhim Clean M3U8 Stream (Filter out 15:00 and 3:00 SSAI ads with auto-fallback)
        if (pathname === '/kkphim/clean.m3u8') {
            const targetUrl = url.searchParams.get('url');
            if (!targetUrl) return new Response('Missing url query parameter', { status: 400, headers: CORS_HEADERS });

            // 1. Clean at the edge. The CDNs geo-block non-VN IPs, so the playlist TEXT is fetched through the VN proxy
            //    pool; segments stay direct CDN -> client. Only a really cleaned playlist is edge-cached (6h, VOD).
            const cleanedRes = await edgeCached(request, ctx, 21600, async () => {
                try {
                    const playlist = await kkphim.getCleanM3u8(targetUrl, host, VN_FETCH);
                    // cleaned media playlist, or a master whose variants were rewritten to /kkphim/clean.m3u8
                    if (playlist && (playlist.includes('#EXTINF') || playlist.includes('/kkphim/clean.m3u8?url='))) {
                        // Master: warm the cleaned variant playlists so the player's next request is an edge-cache hit
                        if (!playlist.includes('#EXTINF') && ctx && ctx.waitUntil && IS_CF_WORKER) {
                            playlist.split('\n').filter(l => l.includes('/kkphim/clean.m3u8?url=')).slice(0, 4)
                                .forEach(l => ctx.waitUntil(fetch(l.trim()).then(r => r.arrayBuffer()).catch(() => {})));
                        }
                        return playlistResponse(playlist, 21600);
                    }
                } catch (err) {
                    console.warn('[KKPhim Clean M3U8 Local Error]:', err.message);
                }
                return null;
            });
            if (cleanedRes) return cleanedRes;

            // 2. Delegate to Render (Render can bypass Vietnam CDN geo-blocking on s5.phim1280.tv / a.kvp726.com)
            const renderCleanUrl = `https://nuvio-stremio-addon-1.onrender.com/kkphim/clean.m3u8?url=${encodeURIComponent(targetUrl)}&cfhost=${encodeURIComponent(host)}`;
            if (IS_CF_WORKER) try {
                const renderRes = await fetch(renderCleanUrl, {
                    headers: { 'User-Agent': 'Mozilla/5.0' },
                    signal: AbortSignal.timeout ? AbortSignal.timeout(2000) : undefined
                });
                if (renderRes.ok) {
                    const renderText = await renderRes.text();
                    if (renderText && renderText.includes('#EXTM3U')) {
                        return new Response(renderText, {
                            headers: {
                                ...CORS_HEADERS,
                                'Content-Type': 'application/vnd.apple.mpegurl',
                                'Cache-Control': 'public, max-age=7200, s-maxage=14400'
                            }
                        });
                    }
                }
            } catch (renderErr) {
                console.warn('[KKPhim Clean M3U8 Render Delegation Error]:', renderErr.message);
            }

            // 3. If local and Render failed, try optional Google Apps Script proxy if configured
            const gasProxyUrl = env?.KKPHIM_GAS_PROXY_URL || env?.GAS_PROXY_URL;
            if (gasProxyUrl) {
                try {
                    const gasRes = await fetch(`${gasProxyUrl}?url=${encodeURIComponent(targetUrl)}&referer=${encodeURIComponent('https://player.phimapi.com/')}`, {
                        signal: AbortSignal.timeout ? AbortSignal.timeout(1500) : undefined
                    });
                    if (gasRes.ok) {
                        const rawGasText = await gasRes.text();
                        if (rawGasText && rawGasText.includes('#EXTM3U')) {
                            const cleanedPlaylist = kkphim.processCleanM3u8(rawGasText, targetUrl, host);
                            if (cleanedPlaylist) {
                                return new Response(cleanedPlaylist, {
                                    headers: {
                                        ...CORS_HEADERS,
                                        'Content-Type': 'application/vnd.apple.mpegurl',
                                        'Cache-Control': 'public, max-age=7200, s-maxage=14400'
                                    }
                                });
                            }
                        }
                    }
                } catch (gasErr) {
                    console.warn('[KKPhim Clean M3U8 GAS Delegation Error]:', gasErr.message);
                }
            }

            // 4. Fallback: If cleaning failed (e.g. geo-blocked), DO NOT return 302 Redirect because it triggers CORS preflight (OPTIONS 405) on some clients.
            // Instead, return a virtual master playlist pointing to the raw URL. Nuvio Web will fetch it directly and clean it client-side.
            return new Response(`#EXTM3U\n#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=3000000\n${targetUrl}\n`, {
                status: 200,
                headers: {
                    ...CORS_HEADERS,
                    'Content-Type': 'application/vnd.apple.mpegurl',
                    'Cache-Control': 'no-cache'
                }
            });
        }

        if (pathname === '/debug/test-render') {
            const target = url.searchParams.get('url') || 'https://javhdz.tv/';
            const customReferer = url.searchParams.get('referer');
            const customUa = url.searchParams.get('ua');
            const customOrigin = url.searchParams.get('origin');
            const reqHeaders = {
                'User-Agent': customUa || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': '*/*'
            };
            if (customReferer) reqHeaders['Referer'] = customReferer;
            if (customOrigin) reqHeaders['Origin'] = customOrigin;

            try {
                const t0 = Date.now();
                const res = await fetch(target, {
                    headers: reqHeaders,
                    signal: AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined
                });
                const elapsed = Date.now() - t0;
                const text = await res.text();
                return new Response(JSON.stringify({
                    target,
                    status: res.status,
                    ok: res.ok,
                    elapsedMs: elapsed,
                    bodyLength: text.length,
                    headers: Object.fromEntries(res.headers.entries()),
                    body: text
                }, null, 2), {
                    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
                });
            } catch (err) {
                return new Response(JSON.stringify({
                    target,
                    error: err.message,
                    stack: err.stack
                }, null, 2), { status: 500, headers: CORS_HEADERS });
            }
        }

        if (pathname === '/debug/javhd') {
            const diag = {};
            try {
                const cat = await javhd.getCatalog('javhd-latest', 'movie', {});
                diag.catalogCount = cat.length;
                diag.sampleItems = cat.slice(0, 3);
                diag.status = 'success';
                return new Response(JSON.stringify(diag, null, 2), {
                    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
                });
            } catch (e) {
                return new Response(JSON.stringify({ error: e.message, stack: e.stack }), { status: 500, headers: CORS_HEADERS });
            }
        }

        // 10. Stremio Resources: /:config?/:resource/:type/:id/:extra?.json
        const cleanPath = pathname.replace(/\.json$/, '');
        const segments = cleanPath.split('/').filter(Boolean);
        const resourceIdx = segments.findIndex(s => ['catalog', 'stream', 'meta', 'subtitles'].includes(s));
        if (resourceIdx !== -1) {
            const configParam = resourceIdx > 0 ? segments[0] : null;
            const resource = segments[resourceIdx];
            const type = segments[resourceIdx + 1];
            const rawId = segments[resourceIdx + 2];
            let id = rawId;
            if (id) {
                try {
                    id = decodeURIComponent(id);
                } catch (e) {}
            }
            const extraStr = segments.slice(resourceIdx + 3).join('/');

            const config = parseConfig(configParam);
            config.host = host;

            let extra = {};
            if (extraStr) {
                // Support both /genre=X/skip=Y and /genre=X&skip=Y formats across various Stremio/Nuvio clients
                const parts = extraStr.split('/');
                for (const part of parts) {
                    let searchParams = null;
                    try {
                        searchParams = new URLSearchParams(part);
                    } catch (e) {
                        try { searchParams = new URLSearchParams(decodeURIComponent(part)); } catch (err) {}
                    }
                    if (searchParams) {
                        for (const [k, v] of searchParams.entries()) {
                            let val = v;
                            if (typeof val === 'string' && /phim\s+18(?:\s+|$)/i.test(val)) {
                                val = val.replace(/phim\s+18(?:\s+|$)/i, 'Phim 18+');
                            }
                            extra[k] = val;
                        }
                    }
                }
            }


            let resp = null;
            try {
                resp = await addonInterface.get(resource, type, id, extra, config);
            } catch (err) {
                if (err && err.noHandler) {
                    return new Response(JSON.stringify({ err: 'not found' }), { status: 404, headers: CORS_HEADERS });
                }
            }

            // Fallback / Delegation to Render for adult resources that may be blocked on Cloudflare edge IPs (JavHD, VLXX, AVDB)
            const isAdultSource = id && (id.startsWith('javhd') || id.startsWith('vlxx') || id.startsWith('avdb'));
            const isEmpty = !resp || 
                (resource === 'catalog' && (!resp.metas || resp.metas.length === 0)) ||
                (resource === 'meta' && (!resp.meta || !resp.meta.name)) ||
                (resource === 'stream' && (!resp.streams || resp.streams.length === 0));

            if (isAdultSource && isEmpty) {
                const renderResourceUrl = `https://nuvio-stremio-addon-1.onrender.com${pathname}`;
                if (IS_CF_WORKER) try {
                    const rRes = await fetch(renderResourceUrl, {
                        headers: {
                            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                            'x-forwarded-host': host
                        },
                        signal: AbortSignal.timeout ? AbortSignal.timeout(18000) : undefined
                    });
                    if (rRes.ok) {
                        const rJson = await rRes.json();
                        if (rJson && ((rJson.metas && rJson.metas.length > 0) || (rJson.meta && rJson.meta.name) || (rJson.streams && rJson.streams.length > 0))) {
                            resp = rJson;
                        }
                    }
                } catch (rErr) {
                    console.warn('[Render Resource Delegation Error]:', rErr.message);
                }
            }

            // KKPhim: warm the "Lọc QC" playlists while the user is still picking a stream
            if (resource === 'stream' && IS_CF_WORKER && ctx && ctx.waitUntil && resp && Array.isArray(resp.streams)) {
                resp.streams.filter(st => st && st.url && st.url.includes('/kkphim/clean.m3u8?url=')).slice(0, 2)
                    .forEach(st => ctx.waitUntil(fetch(st.url).then(r => r.arrayBuffer()).catch(() => {})));
            }

            const defaultFallback = resource === 'stream' ? { streams: [] } : resource === 'meta' ? { meta: null } : { metas: [] };
            return new Response(JSON.stringify(resp || defaultFallback), {
                headers: {
                    ...CORS_HEADERS,
                    'Content-Type': 'application/json; charset=utf-8',
                    'Cache-Control': 'max-age=120, stale-while-revalidate=600, public'
                }
            });
        }

        return new Response('Not Found', { status: 404, headers: CORS_HEADERS });
    }
};
