// VSPhim: catalog requests, meta, streams, embed -> playlist -> edge rewrite: node test/vsphim_unit.js
const assert = require('assert');
const axios = require('axios');

const ITEM = (i) => ({ _id: 49000 + i, country: 'Nhật Bản', episode_current: 'Full', name: `ABC-${i} - Phim ${i}`, origin_name: `(Uncensored Leaked) ABC-${i} English title`, poster_url: `https://nguon.vsphim.com/storage/images/localized/c8/c87f${i}.jpg`, slug: `abc-${i}-phim-${i}`, thumb_url: 'x', type: 'single', year: 2026 });
const LIST = (n, from = 0) => ({ items: Array.from({ length: n }, (_, i) => ITEM(from + i)), pagination: { currentPage: 1, totalItems: 100, totalItemsPerPage: 24, totalPages: 5 }, status: true });
const DETAIL = { episodes: [{ server_name: 'VIP', server_data: [{ filename: 'Full', link_embed: 'https://sv2.streamvsphim.top/video/4eb02a7a-f4d4', name: 'Full', slug: 'full' }] }], movie: { name: 'ABC-1 - Phim 1', origin_name: '(Uncensored Leaked) ABC-1 T', content: 'Nội dung phim', poster_url: 'https://nguon.vsphim.com/storage/images/localized/c8/c87f1.jpg', category: [{ name: 'JAV' }], country: [{ name: 'Nhật Bản' }], lang: 'VietSub', quality: 'FHD', year: 2026 } };
const EMBED = '<script>const vid = "x"; const url = `https://sv2.streamvsphim.top/video/4eb02a7a-f4d4/master-b2.m3u8`; const pic = url;</script>';
const PLAYLIST = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:8\n#EXTINF:8.34,\nhttps://p23.streamvsphim.top/file/ZnVja3lvdQ/4eb02a7a/file_1.png\n#EXTINF:8.34,\nhttps://p23.streamvsphim.top/file/ZnVja3lvdQ/4eb02a7a/file_2.png\n#EXTINF:5,\nhttps://evil.example/file_3.png\n#EXT-X-ENDLIST\n';

const reqs = [];
axios.get = async (u) => {
    reqs.push(u);
    if (u.includes('/api/phim/abc-1-phim-1')) return { data: DETAIL };
    if (u.includes('/api/phim/none')) return { data: { status: false } };
    if (u.includes('/video/4eb02a7a-f4d4/master-b2.m3u8')) return { data: PLAYLIST };
    if (u.includes('/video/4eb02a7a-f4d4')) return { data: EMBED };
    if (u.includes('/api/tim-kiem')) return { data: LIST(5) };
    if (u.includes('page=2')) return { data: LIST(24, 24) };
    if (u.includes('/api/')) return { data: LIST(24) };
    throw new Error('unexpected ' + u);
};
const v = require('../src/scrapers/vsphim');

(async () => {
    const cat = await v.getCatalog('vsphim-movie', 'movie', {}, 'w.dev');
    assert.strictEqual(cat.length, 24);
    assert.strictEqual(cat[0].id, 'vsphim:abc-0-phim-0');
    assert.strictEqual(cat[0].poster, 'https://w.dev/vsphim/poster/localized/c8/c87f0.jpg');
    assert.ok(cat[0].description.includes('ABC-0 English title') && !cat[0].description.includes('Uncensored Leaked'));
    assert.ok(reqs[0].endsWith('/api/danh-sach/phim-moi-cap-nhat?page=1'));

    const p2 = await v.getCatalog('vsphim-movie', 'movie', { skip: '24' }, 'w.dev');
    assert.strictEqual(p2[0].id, 'vsphim:abc-24-phim-24');
    assert.ok(reqs.some(r => r.endsWith('?page=2')));

    await v.getCatalog('vsphim-movie', 'movie', { genre: 'Thể loại: Không Che' }, 'w.dev');
    assert.ok(reqs.some(r => r.includes('/api/the-loai/khong-che?page=1')));
    await v.getCatalog('vsphim-movie', 'movie', { genre: 'Quốc gia: Việt Nam' }, 'w.dev');
    assert.ok(reqs.some(r => r.includes('/api/quoc-gia/viet-nam?page=1')));
    const found = await v.getCatalog('vsphim-movie', 'movie', { search: 'ABC 1' }, 'w.dev');
    assert.strictEqual(found.length, 5);
    assert.ok(reqs.some(r => r.includes('/api/tim-kiem?keyword=ABC%201&limit=24&page=1')));
    assert.ok(v.CATALOG_OPTIONS.includes('Mới Cập Nhật') && v.CATALOG_OPTIONS.includes('Thể loại: JAV'));

    const meta = await v.getMeta('movie', 'vsphim:abc-1-phim-1', 'w.dev');
    assert.strictEqual(meta.name, 'ABC-1 - Phim 1');
    assert.deepStrictEqual(meta.genres, ['18+', 'JAV', 'Nhật Bản']);
    assert.ok(meta.description.includes('Nội dung phim') && meta.description.includes('VietSub • FHD'));
    assert.strictEqual(await v.getMeta('movie', 'vsphim:none', 'w.dev'), null);

    const st = await v.getStream('vsphim:abc-1-phim-1', 'movie', 'w.dev');
    assert.deepStrictEqual(st.map(s => [s.name, s.url]), [['🔞 VSPhim [VIP]', 'https://w.dev/vsphim/play/abc-1-phim-1/0.m3u8']]);
    assert.deepStrictEqual(await v.getStream('vsphim:none', 'movie', 'w.dev'), []);
    assert.deepStrictEqual(await v.getStream('vsphim:abc-1-phim-1', 'movie'), []);

    // embed page -> playlist -> segments through the edge, only the site's media hosts
    const pl = await v.getM3u8('abc-1-phim-1', '0', 'w.dev');
    const segs = pl.split('\n').filter(l => l && !l.startsWith('#'));
    assert.deepStrictEqual(segs, [
        `https://w.dev/vsphim/segment.ts?u=${encodeURIComponent('https://p23.streamvsphim.top/file/ZnVja3lvdQ/4eb02a7a/file_1.png')}&f=seg.ts`,
        `https://w.dev/vsphim/segment.ts?u=${encodeURIComponent('https://p23.streamvsphim.top/file/ZnVja3lvdQ/4eb02a7a/file_2.png')}&f=seg.ts`
    ]);
    assert.ok(segs.every(s => s.endsWith('.ts')) && pl.includes('#EXT-X-ENDLIST'));
    await assert.rejects(v.getM3u8('abc-1-phim-1', '5', 'w.dev'), /not available/);
    await assert.rejects(v.getM3u8('../x', '0', 'w.dev'), /bad id/);

    assert.strictEqual(v.playlistFromEmbed(EMBED), 'https://sv2.streamvsphim.top/video/4eb02a7a-f4d4/master-b2.m3u8');
    assert.strictEqual(v.playlistFromEmbed('<video src="https://x.streamvsphim.top/a.m3u8?t=1">'), 'https://x.streamvsphim.top/a.m3u8?t=1');
    assert.ok(v.allowedMedia('https://p23.streamvsphim.top/x') && !v.allowedMedia('https://evil.example/x') && !v.allowedMedia('http://p23.streamvsphim.top/x') && !v.allowedMedia('https://streamvsphim.top.evil.example/x'));
    console.log('vsphim_unit OK');
})().catch(e => { console.error(e); process.exit(1); });
