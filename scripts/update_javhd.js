const fs = require('fs');
const path = require('path');

// The site keeps changing its domain (javhdz.one -> .page -> .shop -> .tv; the old names redirect) and its video CDN only
// answers the Referer of the CURRENT domain. Each run follows the redirect of the last known domain and records the
// current one in src/data/javhd_site.json, which the addon reads at run time.
const SEED_BASES = ['https://javhdz.tv', 'https://javhdz.shop', 'https://javhdz.page', 'https://javhdz.one'];
let BASE_URL = SEED_BASES[0];
// Movies without a stream link that are filled in per run (newest first)
const MAX_BACKFILL_PER_RUN = 120;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

async function fetchHtml(url) {
    const res = await fetch(url, {
        headers: {
            'User-Agent': USER_AGENT,
            'Referer': `${BASE_URL}/`
        },
        signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} on ${url}`);
    return await res.text();
}

function parseCards(html) {
    const cards = [];
    const cardRegex = /<li[^>]*>\s*<a\s+class="movie-item[\s\S]*?<\/li>/gi;
    let match;

    while ((match = cardRegex.exec(html)) !== null) {
        const fullCard = match[0];
        const slugMatch = fullCard.match(/href="(?:\/)?([^"\/]+)\.html"/i);
        if (!slugMatch || !slugMatch[1]) continue;
        const slug = slugMatch[1].trim();

        const titleMatch = fullCard.match(/title="([^"]*)"/i);
        let title = (titleMatch && titleMatch[1]) ? titleMatch[1].trim() : slug;

        let poster = '';
        const imgMatch = fullCard.match(/(?:data-src|src)="([^"]+)"/i);
        if (imgMatch && imgMatch[1]) {
            poster = imgMatch[1].trim();
            if (poster.startsWith('//')) poster = 'https:' + poster;
            else if (poster.startsWith('/')) poster = BASE_URL + poster;
            else if (!poster.startsWith('http')) poster = `${BASE_URL}/${poster}`;
        }

        let subBadge = '';
        const subMatch = fullCard.match(/<span class="meta-sub">([^<]*)<\/span>/i);
        if (subMatch && subMatch[1]) subBadge = subMatch[1].trim();

        title = title.replace(/&amp;/g, '&')
                     .replace(/&quot;/g, '"')
                     .replace(/&#039;/g, "'")
                     .replace(/&lt;/g, '<')
                     .replace(/&gt;/g, '>');

        cards.push({ slug, title, poster, subBadge });
    }
    return cards;
}

async function scrapeDetail(slug) {
    try {
        const url = `${BASE_URL}/${slug}.html`;
        const html = await fetchHtml(url);

        const atobMatch = html.match(/window\.atob\(["']([^"']+)["']\)/i);
        let streamUrl = '';
        if (atobMatch && atobMatch[1]) {
            streamUrl = Buffer.from(atobMatch[1].trim(), 'base64').toString('utf8').trim();
        }

        const genres = [];
        const tagRegex = /<a\s+class="tag-link"[^>]*>([^<]+)<\/a>/gi;
        let tagMatch;
        const seen = new Set();
        while ((tagMatch = tagRegex.exec(html)) !== null) {
            const tag = tagMatch[1].trim();
            if (tag && !seen.has(tag.toLowerCase())) {
                seen.add(tag.toLowerCase());
                genres.push(tag);
            }
        }

        return { streamUrl, genres };
    } catch (e) {
        return { streamUrl: '', genres: [] };
    }
}

async function detectBase(sitePath) {
    let stored = '';
    try { stored = JSON.parse(fs.readFileSync(sitePath, 'utf8')).base || ''; } catch (e) { /* first run */ }
    for (const seed of [...new Set([stored, ...SEED_BASES].filter(Boolean))]) {
        try {
            const res = await fetch(`${seed}/video/`, { headers: { 'User-Agent': USER_AGENT }, redirect: 'follow', signal: AbortSignal.timeout(10000) });
            const html = res.ok ? await res.text() : '';
            if (!/movie-item/.test(html)) continue;
            const origin = new URL(res.url).origin;
            if (/^https:\/\/javhdz\.[a-z0-9]+$/.test(origin)) return { base: origin, stored };
        } catch (e) { /* try the next one */ }
    }
    return { base: stored || SEED_BASES[0], stored };
}

async function updateCatalog() {
    const sitePath = path.join(__dirname, '..', 'src', 'data', 'javhd_site.json');
    const found = await detectBase(sitePath);
    BASE_URL = found.base;
    console.log(`Site domain: ${BASE_URL}${found.stored && found.stored !== BASE_URL ? ` (was ${found.stored})` : ''}`);
    if (found.stored !== BASE_URL) fs.writeFileSync(sitePath, JSON.stringify({ base: BASE_URL }, null, 2) + '\n', 'utf8');

    const catalogPath = path.join(__dirname, '..', 'src', 'data', 'javhd_catalog.json');
    let existingMovies = [];
    if (fs.existsSync(catalogPath)) {
        try {
            const raw = fs.readFileSync(catalogPath, 'utf8');
            const clean = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw;
            existingMovies = JSON.parse(clean);
        } catch (e) {
            console.error('Error reading existing catalog:', e.message);
        }
    }

    const existingMap = new Map();
    for (const m of existingMovies) {
        existingMap.set(m.slug, m);
    }
    console.log(`Loaded ${existingMovies.length} existing movies.`);

    // Scrape top 5 pages (90 newest movies)
    const scanPages = 5;
    const discoveredCards = [];
    const seenNewSlugs = new Set();

    for (let p = 1; p <= scanPages; p++) {
        try {
            const url = `${BASE_URL}/video/page/${p}/`;
            const html = await fetchHtml(url);
            const cards = parseCards(html);
            for (const c of cards) {
                if (!seenNewSlugs.has(c.slug)) {
                    seenNewSlugs.add(c.slug);
                    discoveredCards.push(c);
                }
            }
        } catch (e) {
            console.error(`Error scanning page ${p}:`, e.message);
        }
    }

    console.log(`Discovered ${discoveredCards.length} movies from latest ${scanPages} pages.`);

    const newlyAdded = [];
    for (const card of discoveredCards) {
        if (!existingMap.has(card.slug)) {
            console.log(`New movie detected: [${card.slug}] ${card.title}. Fetching stream...`);
            const detail = await scrapeDetail(card.slug);
            const movieItem = {
                id: `javhd:${card.slug}`,
                slug: card.slug,
                type: 'movie',
                name: card.title,
                poster: card.poster,
                background: card.poster,
                posterShape: 'poster',
                subBadge: card.subBadge,
                genres: detail.genres.length > 0 ? detail.genres : ['JavHD', 'Vietsub', '18+'],
                streamUrl: detail.streamUrl,
                description: `JavHD • ${card.subBadge ? '[' + card.subBadge + '] ' : ''}${card.title}\n⚡ Định tuyến: TikTok CDN Tốc Độ Cao (1080p Full HD)\nNhật Bản Vietsub 18+`
            };
            newlyAdded.push(movieItem);
            existingMap.set(card.slug, movieItem);
        }
    }

    // Movies stored without a stream link (the page could not be read at the time) are never retried by the loop above, yet
    // the addon can only play a movie that has one: when the live site is closed to the Worker this catalog is all it has.
    // Fill the newest ones in on every run, a bounded number so a run stays short.
    const missing = [...newlyAdded, ...existingMovies].filter(m => !m.streamUrl).slice(0, MAX_BACKFILL_PER_RUN);
    let backfilled = 0;
    for (const m of missing) {
        const detail = await scrapeDetail(m.slug);
        if (detail.streamUrl) {
            m.streamUrl = detail.streamUrl;
            if (detail.genres.length > 0 && (!m.genres || m.genres.length <= 3)) m.genres = detail.genres;
            backfilled++;
        }
    }
    if (missing.length > 0) console.log(`Stream link backfill: ${backfilled}/${missing.length} movies filled in.`);

    if (newlyAdded.length > 0 || backfilled > 0) {
        const updatedList = [...newlyAdded, ...existingMovies];
        console.log(`Adding ${newlyAdded.length} new movies to top of catalog (${backfilled} stream links backfilled)...`);
        fs.writeFileSync(catalogPath, JSON.stringify(updatedList, null, 2), 'utf8');
        console.log(`Successfully updated ${catalogPath}. Total movies: ${updatedList.length}`);
    } else {
        console.log('No new movies found. Catalog is up to date.');
    }
}

updateCatalog().catch(console.error);
