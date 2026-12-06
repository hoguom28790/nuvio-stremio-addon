// AVDB streams: the API gives an embed page (not a playlist) -> an externalUrl stream; a `s=` m3u8 stays a direct stream: node test/avdb_stream_unit.js
const assert = require('assert');
const axios = require('axios');

let item;
axios.get = async () => ({ data: { list: [item] } });
const a = require('../src/scrapers/avdb');

(async () => {
    item = { id: 667206, name: 'MFYD-180 title', movie_code: 'MFYD-180', slug: 'mfyd-180-sub', type_name: 'English subtitle', episodes: { server_name: 'VIP #1', server_data: { Full: { slug: 'full', link_embed: 'https://playrandom.click/play/index/mfyd-180-sub' } } } };
    let st = await a.getStream('avdb:667206', 'movie', 'w.dev');
    assert.deepStrictEqual(st.map(s => [s.externalUrl, s.url]), [['https://playrandom.click/play/index/mfyd-180-sub', undefined]]);
    assert.ok(st[0].name.includes('AVDB'));

    item.episodes.server_data.Full.link_embed = 'https://x.example/play/index/a?s=' + encodeURIComponent('https://cdn.example/a/index.m3u8');
    st = await a.getStream('avdb:667206', 'movie', 'w.dev');
    assert.deepStrictEqual(st.map(s => s.url || s.externalUrl), ['https://cdn.example/a/index.m3u8', item.episodes.server_data.Full.link_embed]);

    item = null; // not found
    assert.deepStrictEqual(await a.getStream('avdb:1', 'movie', 'w.dev'), []);
    console.log('avdb_stream_unit OK');
})().catch(e => { console.error(e); process.exit(1); });
