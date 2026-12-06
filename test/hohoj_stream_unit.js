// HoHoJ playback through the edge: embed -> CDN playlist -> segments through /hohoj/segment.ts: node test/hohoj_stream_unit.js
const assert = require('assert');
const axios = require('axios');

const EMBED = '<html><title>JUR-910 title HoHoJ.TV Player</title><script>var videoSrc = "https://video-7.ggjav.com/video_1/203420-JUR-910.mp4/index.m3u8";</script></html>';
const FLAT = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:4.000,\nhttps://video-7.ggjav.com/video_1/x/seg-1-v1-a1.ts\n#EXTINF:4.000,\nseg-2-v1-a1.ts\n#EXTINF:4.000,\nhttps://evil.example/seg-3.ts\n#EXT-X-ENDLIST\n';
const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2800000\nhigh/index.m3u8\n';
let mode = 'flat';
const client = {
    get: async (u) => {
        if (u.startsWith('/embed?id=1')) return { data: mode === 'none' ? '<html></html>' : EMBED };
        if (u.endsWith('/index.m3u8') && mode === 'master' && u.includes('203420-JUR-910.mp4/index.m3u8')) return { data: MASTER };
        if (u.includes('/high/index.m3u8')) return { data: FLAT.replace('seg-2', 'seg-HIGH-2') };
        if (u.includes('/index.m3u8')) return { data: FLAT };
        return { data: '' };
    }
};
axios.create = () => client;
const cache = require('../src/utils/cache');
const h = require('../src/scrapers/hohoj');

(async () => {
    let st = await h.getStream('hohoj:1', 'movie', 'w.dev');
    assert.deepStrictEqual(st.map(s => s.url), ['https://w.dev/hohoj/play/1.m3u8']);
    cache.clear();
    st = await h.getStream('hohoj:1', 'movie'); // no edge host: the CDN playlist itself
    assert.deepStrictEqual(st.map(s => s.url), ['https://video-7.ggjav.com/video_1/203420-JUR-910.mp4/index.m3u8']);
    cache.clear(); mode = 'none';
    assert.deepStrictEqual(await h.getStream('hohoj:1', 'movie', 'w.dev'), []);

    mode = 'flat';
    const pl = await h.getM3u8('1', 'w.dev');
    const segs = pl.split('\n').filter(l => l && !l.startsWith('#'));
    assert.deepStrictEqual(segs, [
        `https://w.dev/hohoj/segment.ts?u=${encodeURIComponent('https://video-7.ggjav.com/video_1/x/seg-1-v1-a1.ts')}&f=seg.ts`,
        `https://w.dev/hohoj/segment.ts?u=${encodeURIComponent('https://video-7.ggjav.com/video_1/203420-JUR-910.mp4/seg-2-v1-a1.ts')}&f=seg.ts`
    ]);
    assert.ok(segs.every(s => s.endsWith('.ts')) && pl.includes('#EXT-X-ENDLIST'));

    mode = 'master'; // master playlist: the best variant, segments relative to it
    const pm = await h.getM3u8('1', 'w.dev');
    assert.ok(pm.includes(encodeURIComponent('https://video-7.ggjav.com/video_1/203420-JUR-910.mp4/high/seg-HIGH-2-v1-a1.ts')), pm);

    mode = 'none';
    await assert.rejects(h.getM3u8('1', 'w.dev'), /not available/);
    await assert.rejects(h.getM3u8('x1', 'w.dev'), /bad id/);
    assert.ok(h.allowedMedia('https://video-7.ggjav.com/a') && !h.allowedMedia('https://evil.example/a') && !h.allowedMedia('http://video-7.ggjav.com/a') && !h.allowedMedia('https://ggjav.com.evil.example/a'));
    console.log('hohoj_stream_unit OK');
})().catch(e => { console.error(e); process.exit(1); });
