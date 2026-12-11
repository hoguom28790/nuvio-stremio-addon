// Sex Mụp Xinh playlist: segments go through the edge, URLs end in .ts, hosts of the player CDN: node test/sexmup_unit.js
const assert = require('assert');

const PLAYER = 'https://v1.sanplaystream.com';
const MASTER = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nhttps://play.vnsanstreamplay.xyz/storage/abc/file_1.html\n#EXTINF:4.0,\nhttps://play.vnsanstreamplay.xyz/storage/abc/file_2.html\n#EXT-X-ENDLIST\n';
const PAGE = 'var pid = 2732;';
const axiosCalls = [];
const client = { get: async (u) => { axiosCalls.push(u); if (u.startsWith('/phim/')) return { data: PAGE }; if (u.startsWith('/player-proxy.php')) return { data: `${PLAYER}/video/cddf143c-a1bd?cdn=r2` }; return { data: '' }; } };
require('axios').create = () => client;
global.fetch = async (u) => ({ ok: true, status: 200, text: async () => (String(u).includes('/master.m3u8') ? MASTER : '') });

const s = require('../src/scrapers/sexmup');
(async () => {
    assert.ok(axiosCalls.length === 0);
    const pl = await s.getM3u8('some-slug', 'w.dev');
    const segs = pl.split('\n').filter(l => l && !l.startsWith('#'));
    assert.deepStrictEqual(segs, [
        `https://w.dev/sexmup/segment.ts?url=${encodeURIComponent('https://play.vnsanstreamplay.xyz/storage/abc/file_1.html')}&f=seg.ts`,
        `https://w.dev/sexmup/segment.ts?url=${encodeURIComponent('https://play.vnsanstreamplay.xyz/storage/abc/file_2.html')}&f=seg.ts`
    ]);
    assert.ok(segs.every(x => x.endsWith('.ts')));
    assert.ok(axiosCalls.some(u => u === '/phim/some-slug/'), axiosCalls.join(' '));
    console.log('sexmup_unit OK');
})().catch(e => { console.error(e); process.exit(1); });
