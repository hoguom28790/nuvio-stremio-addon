// HeoAV: list parsing, search path, meta, playlist rewrite and stream URLs: node test/heoav_unit.js
const assert = require('assert');
const axios = require('axios');

const card = (slug, title, dur = '1:50:42') => `<article data-trailer="/poster_thumb/${slug}.mp4" class="thumb-block video-preview-item"> <a href="/videos/${slug}.html" title="${title}" class="video-link"> <div class="post-thumbnail"><img class="video-main-thumb" src="/poster_thumb/${slug}.jpg" alt="${title}"> <span class="duration">${dur}</span></div></a> <header class="entry-header"><a href="/videos/${slug}.html" class="video-title-link"><span class="title">${title}</span></a></header></article>`;
const LIST = (n, from = 0) => `<div class="videos-list">${Array.from({ length: n }, (_, i) => card(`vid-${from + i}`, `Title &amp; ${from + i}`)).join('')}</div>`;
const MOVIE = `<h1 itemprop="name">NSFS-324 [LTX] Vietsub &amp; mẹ kế</h1><div class="video-tags"><div class="tags-list collapsed" id="tags-list"> <a href="/search/loan-luan/" class="label" title="x"> <svg></svg> Loạn Luân</a><a href="/search/milf/" class="label" title="y"> <svg></svg> Milf</a> <button>more</button></div></div><article class="thumb-block video-preview-item"><a href="/videos/other.html" title="o"></a></article>`;
const PLAYLIST = '#EXTM3U\r\n#EXT-X-VERSION:3\r\n#EXT-X-TARGETDURATION:5\r\n#EXT-X-PLAYLIST-TYPE:VOD\r\n#EXTINF:5.005000,\r\n/data.php?id=nsfs-324-ltx&ts=326fcf228bc257856bc2729dd898f345\r\n#EXTINF:5.005000,\r\n/data.php?id=nsfs-324-ltx&ts=693c36357e7b9cd48ac05a2e6175bd02\r\n#EXTINF:5.0,\r\nhttps://evil.example/data.php?id=x&ts=aaaaaaaaaaaa\r\n#EXT-X-ENDLIST\r\n';

const requests = [];
const client = {
    get: async (u, opts = {}) => {
        requests.push(u);
        if (u.startsWith('/m3u8.php?id=nsfs-324-ltx')) return { data: PLAYLIST };
        if (u.startsWith('/m3u8.php')) return { data: 'deleted' };
        if (u === '/videos/nsfs-324-ltx.html') return { data: MOVIE };
        if (u.startsWith('/search/vo-chong/')) return { data: LIST(16) };
        const page = (u.match(/[?&]page=(\d+)/) || [])[1] || '1';
        return { data: LIST(30, (parseInt(page, 10) - 1) * 30).replace(/vid-(\d+)/g, (m, n) => (parseInt(n, 10) >= 60 ? 'vid-' + (parseInt(n, 10) - 30) : m)) }; // past the end repeats the last page
    }
};
axios.create = () => client;
const h = require('../src/scrapers/heoav');

(async () => {
    const items = h.parseList(LIST(3));
    assert.deepStrictEqual(items.map(i => [i.slug, i.title, i.duration]), [0, 1, 2].map(i => [`vid-${i}`, `Title & ${i}`, '1:50:42']));
    assert.deepStrictEqual(h.parseList('<div>nothing</div>'), []);

    const cat = await h.getCatalog('heoav-movie', 'movie', {}, 'w.dev');
    assert.strictEqual(cat.length, 30);
    assert.strictEqual(cat[0].id, 'heoav:vid-0');
    assert.strictEqual(cat[0].poster, 'https://w.dev/heoav/poster/vid-0.jpg');
    const next = await h.getCatalog('heoav-movie', 'movie', { skip: '30' }, 'w.dev');
    assert.strictEqual(next[0].id, 'heoav:vid-30');
    assert.ok(requests.includes('/phim-moi/'), requests.join(' '));
    assert.ok(requests.some(r => r === '/phim-moi/?page=2'));

    const tag = await h.getCatalog('heoav-movie', 'movie', { genre: 'Không Che' }, 'w.dev');
    assert.ok(requests.includes('/search/uncensored/') && tag.length > 0);
    const found = await h.getCatalog('heoav-movie', 'movie', { search: 'Vợ Chồng' }, 'w.dev');
    assert.strictEqual(found.length, 16);
    assert.ok(requests.includes('/search/vo-chong/'));
    assert.deepStrictEqual(await h.getCatalog('heoav-movie', 'movie', { search: '!!!' }, 'w.dev'), []);

    const meta = await h.getMeta('movie', 'heoav:nsfs-324-ltx', 'w.dev');
    assert.strictEqual(meta.name, 'NSFS-324 [LTX] Vietsub & mẹ kế');
    assert.deepStrictEqual(meta.genres, ['18+', 'Loạn Luân', 'Milf']);
    assert.ok(meta.description.includes('Loạn Luân, Milf'));

    // playlist: segments of the site only, URLs end in .ts
    const pl = await h.getM3u8('nsfs-324-ltx', 'w.dev');
    const segs = pl.split('\n').filter(l => l && !l.startsWith('#'));
    assert.deepStrictEqual(segs, [
        'https://w.dev/heoav/segment.ts?id=nsfs-324-ltx&ts=326fcf228bc257856bc2729dd898f345&f=seg.ts',
        'https://w.dev/heoav/segment.ts?id=nsfs-324-ltx&ts=693c36357e7b9cd48ac05a2e6175bd02&f=seg.ts'
    ]);
    assert.ok(segs.every(s => s.endsWith('.ts')) && pl.includes('#EXT-X-ENDLIST') && !/\r/.test(pl));
    await assert.rejects(h.getM3u8('gone', 'w.dev'), /not available/);
    await assert.rejects(h.getM3u8('../x', 'w.dev'), /bad id/);

    const st = await h.getStream('heoav:nsfs-324-ltx', 'movie', 'w.dev');
    assert.deepStrictEqual(st.map(s => s.url), ['https://w.dev/heoav/play/nsfs-324-ltx.m3u8']);
    assert.deepStrictEqual(await h.getStream('heoav:nsfs-324-ltx', 'movie'), []);
    assert.deepStrictEqual(await h.getStream('nope', 'movie', 'w.dev'), []);
    console.log('heoav_unit OK');
})().catch(e => { console.error(e); process.exit(1); });
