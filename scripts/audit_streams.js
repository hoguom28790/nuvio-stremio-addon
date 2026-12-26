// Read-only audit of every catalog of the live addon: sample titles -> streams -> follow the playback chain by hand
// (redirects, master/media playlist, first segment) with the headers the stream asks for, and classify what arrives.
//   WORKER_URL=https://... [AUDIT_SAMPLES=3] [AUDIT_ONLY=javhd,sexmup] node scripts/audit_streams.js
// Prints one `AUDIT|...` line per stream plus a summary. Changes nothing.
const W = (process.env.WORKER_URL || 'https://hophimaddon.hophim-4g6qbubt.workers.dev').replace(/\/$/, '');
const SAMPLES = parseInt(process.env.AUDIT_SAMPLES || '3', 10);
const ONLY = (process.env.AUDIT_ONLY || '').split(',').map(s => s.trim()).filter(Boolean);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const rows = [];
const emit = (source, title, stream, verdict, detail) => {
    rows.push({ source, verdict });
    console.log(`AUDIT|${source}|${String(title).slice(0, 38)}|${String(stream).slice(0, 34)}|${verdict}|${detail}`);
};

async function get(url, headers = {}, opts = {}) {
    const r = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, redirect: 'manual', signal: AbortSignal.timeout(opts.timeout || 30000) });
    const buf = new Uint8Array(await r.arrayBuffer());
    return { status: r.status, type: r.headers.get('content-type') || '', loc: r.headers.get('location'), range: r.headers.get('content-range'), len: r.headers.get('content-length'), buf };
}
async function json(url) { const r = await fetch(url, { signal: AbortSignal.timeout(60000) }); return r.ok ? r.json() : null; }
const text = (b) => new TextDecoder().decode(b);

/** What is in the first bytes of a media segment / file. */
function payload(b) {
    const sync = []; for (let i = 0; i + 376 < b.length && sync.length < 1; i++) if (b[i] === 0x47 && b[i + 188] === 0x47 && b[i + 376] === 0x47) sync.push(i);
    if (b.length >= 4 && b[0] === 0x47 && sync[0] === 0) return { kind: 'TS', note: 'MPEG-TS at byte 0' };
    if (b.length >= 8 && text(b.slice(4, 8)) === 'ftyp') return { kind: 'MP4', note: 'MP4 (ftyp)' };
    if (b[0] === 0x89 && b[1] === 0x50 && sync.length) return { kind: 'WRAPPED', note: `PNG-wrapped TS, video starts at byte ${sync[0]}` };
    if (b[0] === 0xff && b[1] === 0xd8) return { kind: 'DECOY', note: 'JPEG image instead of video' };
    if (b[0] === 0x89 && b[1] === 0x50) return { kind: 'DECOY', note: 'PNG image without video' };
    if (b[0] === 0x3c) return { kind: 'HTML', note: text(b.slice(0, 80)).replace(/\s+/g, ' ') };
    if (sync.length) return { kind: 'WRAPPED', note: `TS starts at byte ${sync[0]}` };
    return { kind: 'OTHER', note: [...b.slice(0, 8)].map(x => x.toString(16).padStart(2, '0')).join(' ') };
}

/** Follow redirects by hand (max 5), same headers on every hop. */
async function follow(url, headers, range) {
    let u = url, hops = 0, last = null;
    for (; hops < 6; hops++) {
        last = await get(u, { ...headers, ...(range ? { Range: range } : {}) });
        if (last.loc && last.status >= 300 && last.status < 400) { u = new URL(last.loc, u).href; continue; }
        break;
    }
    return { ...last, url: u, hops };
}

async function check(stream, source) {
    if (stream.externalUrl) return { verdict: 'EXTERNAL', detail: `opens in a browser: ${new URL(stream.externalUrl).host}` };
    const url = stream.url;
    if (!url) return { verdict: 'FAIL', detail: 'no url' };
    const ph = (stream.behaviorHints && stream.behaviorHints.proxyHeaders && stream.behaviorHints.proxyHeaders.request) || {};
    const headers = { ...ph };
    const first = await follow(url, headers, 'bytes=0-65535');
    if (first.status >= 400) return { verdict: 'FAIL', detail: `${new URL(first.url).host} -> HTTP ${first.status}` };
    let body = first.buf;
    const isPlaylist = /^#EXTM3U/.test(text(body.slice(0, 7)));
    if (!isPlaylist) { const p = payload(body); return { verdict: p.kind === 'TS' || p.kind === 'MP4' ? 'OK' : p.kind === 'WRAPPED' ? 'WRAPPED' : 'FAIL', detail: `direct file: ${p.note}` }; }
    // playlist (master -> best variant -> first segment). Re-read it whole (the first read was a 64 KB range).
    let playlistUrl = first.url, pl = text((await follow(first.url, headers)).buf);
    const note = [];
    for (let level = 0; level < 3 && /#EXT-X-STREAM-INF/.test(pl) && !/#EXTINF/.test(pl); level++) {
        const lines = pl.split(/\r?\n/).map(l => l.trim());
        let best = null, bw = -1;
        lines.forEach((l, i) => { if (!l.startsWith('#EXT-X-STREAM-INF')) return; const b = parseInt((l.match(/BANDWIDTH=(\d+)/) || [])[1] || '0', 10); const n = lines.slice(i + 1).find(x => x && !x.startsWith('#')); if (n && b > bw) { bw = b; best = n; } });
        if (!best) return { verdict: 'FAIL', detail: 'master playlist without variants' };
        playlistUrl = new URL(best, playlistUrl).href;
        const r = await follow(playlistUrl, headers);
        if (r.status >= 400) return { verdict: 'FAIL', detail: `variant ${new URL(playlistUrl).host} -> HTTP ${r.status}` };
        pl = text(r.buf);
    }
    const segs = pl.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
    if (!segs.length) return { verdict: 'FAIL', detail: 'playlist without segments' };
    note.push(`${segs.length} segments`);
    const segUrl = new URL(segs[0], playlistUrl).href;
    const ext = (new URL(segUrl).pathname + new URL(segUrl).search).replace(/&f=seg\.ts$/, '.ts').match(/\.([a-z0-9]+)$/i);
    const s = await follow(segUrl, headers, 'bytes=0-2047');
    if (s.status >= 400) return { verdict: 'FAIL', detail: `segment ${new URL(s.url).host} -> HTTP ${s.status}; ${note.join(', ')}` };
    const p = payload(s.buf);
    const viaEdge = new URL(segUrl).host === new URL(W).host;
    note.push(`segment via ${viaEdge ? 'edge' : new URL(segUrl).host}: ${p.note}`);
    if (ext && ext[1].toLowerCase() !== 'ts' && p.kind === 'TS') note.push(`URL ends .${ext[1]}`);
    const verdict = p.kind === 'TS' || p.kind === 'MP4' ? 'OK' : p.kind === 'WRAPPED' ? 'WRAPPED' : 'FAIL';
    return { verdict, detail: note.join('; ') };
}

async function auditCatalog(cat) {
    const source = cat.id.split('-')[0];
    if (ONLY.length && !ONLY.includes(source)) return;
    const list = await json(`${W}/catalog/${cat.type}/${cat.id}.json`);
    const metas = (list && list.metas) || [];
    if (!metas.length) { emit(source, '(catalog)', '-', 'FAIL', 'catalog is empty'); return; }
    const picks = [0, 1, Math.min(metas.length - 1, 5)].slice(0, SAMPLES).filter((v, i, a) => a.indexOf(v) === i);
    emit(source, `(catalog ${cat.id})`, '-', 'INFO', `${metas.length} titles on page 1`);
    for (const i of picks) {
        const m = metas[i];
        try {
            const poster = m.poster ? await get(m.poster, {}, { timeout: 20000 }).then(r => `${r.status} ${r.type.split(';')[0]}`, e => `error ${e.message}`) : 'none';
            if (!/^200 image\//.test(poster) && poster !== 'none') emit(source, m.name, 'poster', 'WARN', `poster: ${poster}`);
            let vid = m.id;
            if (cat.type === 'series') {
                const meta = await json(`${W}/meta/series/${encodeURIComponent(m.id)}.json`);
                const v = meta && meta.meta && meta.meta.videos && meta.meta.videos[0];
                if (!v) { emit(source, m.name, '-', 'FAIL', 'series meta has no episodes'); continue; }
                vid = v.id;
            }
            const res = await json(`${W}/stream/${cat.type}/${encodeURIComponent(vid)}.json`);
            const streams = (res && res.streams) || [];
            if (!streams.length) { emit(source, m.name, '-', 'FAIL', 'no streams'); continue; }
            for (const st of streams.slice(0, 3)) {
                try { const r = await check(st, source); emit(source, m.name, st.name || '?', r.verdict, r.detail); }
                catch (e) { emit(source, m.name, st.name || '?', 'FAIL', `error ${e.message}`); }
            }
        } catch (e) { emit(source, m.name, '-', 'FAIL', `error ${e.message}`); }
    }
}

(async () => {
    const manifest = await json(`${W}/manifest.json?audit=${Date.now()}`);
    if (!manifest) { console.log('AUDIT|-|-|-|FAIL|manifest not reachable'); process.exitCode = 1; return; }
    console.log(`AUDIT|-|-|-|INFO|addon ${manifest.version}, ${manifest.catalogs.length} catalogs`);
    const queue = [...manifest.catalogs];
    await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) await auditCatalog(queue.shift()); }));
    const by = {};
    for (const r of rows) { if (r.verdict === 'INFO') continue; (by[r.source] = by[r.source] || {})[r.verdict] = ((by[r.source] || {})[r.verdict] || 0) + 1; }
    for (const [s, v] of Object.entries(by).sort()) console.log(`SUMMARY|${s}|${JSON.stringify(v)}`);
})().catch(e => { console.log('AUDIT|-|-|-|FAIL|' + e.message); process.exitCode = 1; });
