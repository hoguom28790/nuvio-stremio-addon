// Read-only: GET the first KB of a media URL (following redirects by hand) and print each hop's status.
// node scripts/probe_media.js <url> [referer]
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
(async () => {
    let u = process.argv[2];
    const referer = process.argv[3];
    for (let hop = 0; hop < 4 && u; hop++) {
        const r = await fetch(u, { headers: { 'User-Agent': UA, Range: 'bytes=0-1023', ...(referer ? { Referer: referer } : {}) }, redirect: 'manual', signal: AbortSignal.timeout(20000) });
        const b = new Uint8Array(await r.arrayBuffer());
        const loc = r.headers.get('location');
        console.log(`hop ${hop}: ${new URL(u).host} -> ${r.status} ${r.headers.get('content-type')} range=${r.headers.get('content-range')} first12=${[...b.slice(0, 12)].map(x => x.toString(16).padStart(2, '0')).join(' ')}${r.status >= 400 ? ' text=' + new TextDecoder().decode(b.slice(0, 80)) : ''}${loc ? ' location=' + new URL(loc, u).host : ''}`);
        u = loc ? new URL(loc, u).href : null;
    }
})().catch(e => { console.log('probe error:', e.message); });
