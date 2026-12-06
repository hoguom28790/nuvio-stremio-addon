// Read-only: mint a Javtiful playback link and fetch its first KB from the SAME machine, hop by hop.
// node scripts/probe_javtiful_flow.js [vid slug]
const j = require('../src/scrapers/javtiful');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
(async () => {
    const vid = process.argv[2] || '116808';
    const slug = process.argv[3] || 'fsdss-948-reducing-mosaic';
    const { sources, pageUrl, cookie } = await j.fetchSources(vid, slug);
    console.log('sources:', sources.length, sources.map(s => `${s.size}p ${new URL(s.src).host}${new URL(s.src).pathname.slice(0, 18)}…`).join(' | '));
    if (!sources.length) return;
    let u = sources[0].src;
    for (let hop = 0; hop < 4 && u; hop++) {
        const r = await fetch(u, { headers: { 'User-Agent': UA, Referer: pageUrl, ...(hop === 0 && cookie ? { Cookie: cookie } : {}), Range: 'bytes=0-1023' }, redirect: 'manual', signal: AbortSignal.timeout(20000) });
        const b = new Uint8Array(await r.arrayBuffer());
        const loc = r.headers.get('location');
        console.log(`hop ${hop}: ${new URL(u).host} -> ${r.status} ${r.headers.get('content-type')} range=${r.headers.get('content-range')} first12=${[...b.slice(0, 12)].map(x => x.toString(16).padStart(2, '0')).join(' ')}${loc ? ' location=' + new URL(loc, u).host : ''}`);
        u = loc ? new URL(loc, u).href : null;
    }
})().catch(e => console.log('probe error:', e.message));
