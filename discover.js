// ============================================================
// DISCOVER — fresh, per-visit album recommendations
//
// Spotify removed its recommendations / related-artists endpoints for new apps
// (Nov 2024), so similarity comes from Deezer's public API instead: free, no key,
// no account. Each Discover visit:
//   1. Seeds   — artists you've played recently on Spotify (if connected) plus
//                artists you rated highly at Shibuya. A random subset is used
//                each visit so recommendations rotate.
//   2. Expand  — Deezer "related artists" for every seed.
//   3. Albums  — each candidate artist's most-loved album (by Deezer fans).
// The client then scores candidates with the same engine as the calendar
// (Vibe sliders + history), so the final ranking reflects all three signals.
//
// Deezer lookups are cached in memory for 24h (artist catalogs change slowly);
// Spotify recent activity is read fresh on every request.
// ============================================================
const fetch = require('node-fetch');
const { ARTIST_GENRES } = require('./genres');

const lc = s => (s || '').toLowerCase().trim();
const DEEZER = 'https://api.deezer.com';
const TTL = 24 * 60 * 60 * 1000;
const cache = new Map(); // url -> { at, data }

// Deezer allows ~50 requests / 5s; keep concurrency low and cache aggressively.
let active = 0;
const queue = [];
const MAX_CONCURRENT = 6;
function limited(fn) {
    return new Promise((resolve, reject) => {
        const run = () => {
            active++;
            fn().then(resolve, reject).finally(() => { active--; queue.length && queue.shift()(); });
        };
        active < MAX_CONCURRENT ? run() : queue.push(run);
    });
}

async function deezer(pathAndQuery) {
    const url = DEEZER + pathAndQuery;
    const hit = cache.get(url);
    if (hit && Date.now() - hit.at < TTL) return hit.data;
    const data = await limited(async () => {
        const res = await fetch(url, { timeout: 8000 });
        if (!res.ok) throw new Error(`Deezer ${res.status}`);
        const json = await res.json();
        if (json.error) throw new Error(`Deezer: ${json.error.message || 'error'}`);
        return json;
    });
    cache.set(url, { at: Date.now(), data });
    if (cache.size > 5000) cache.delete(cache.keys().next().value); // crude LRU-ish cap
    return data;
}

// Deezer's coarse genre ids -> the vocabulary our scoring engine understands
const DEEZER_GENRES = {
    132: ['pop'], 116: ['hip-hop'], 152: ['rock'], 113: ['dance', 'electronic'],
    165: ['r&b'], 85: ['alternative'], 106: ['electronic'], 466: ['folk'],
    144: ['reggae'], 129: ['jazz'], 84: ['country'], 98: ['classical'],
    173: ['soundtrack', 'cinematic'], 464: ['metal'], 169: ['soul', 'funk'],
    2: ['afrobeat'], 153: ['blues'], 75: ['brazilian'], 197: ['latin'],
};

async function findArtist(name) {
    const data = await deezer(`/search/artist?q=${encodeURIComponent(name)}&limit=5`);
    const items = data.data || [];
    // Prefer an exact name match; otherwise the top (most popular) hit
    return items.find(a => lc(a.name) === lc(name)) || items[0] || null;
}

async function relatedArtists(artistId) {
    const data = await deezer(`/artist/${artistId}/related?limit=12`);
    return data.data || [];
}

// The candidate artist's most-loved full album that isn't in `exclude`
async function bestAlbum(artistId, exclude) {
    const data = await deezer(`/artist/${artistId}/albums?limit=50`);
    const albums = (data.data || [])
        .filter(a => a.record_type === 'album' && !exclude.has(lc(cleanTitle(a.title))))
        // skip obvious compilations / live / deluxe duplicates
        .filter(a => !/\b(live|greatest hits|best of|collection|anthology|remix(es)?|essential|presents|mixed|compilation|sampler)\b/i.test(a.title))
        .sort((a, b) => (b.fans || 0) - (a.fans || 0));
    return albums[0] || null;
}

// "Houses of the Holy (Remaster)" -> "Houses of the Holy"
const cleanTitle = t => String(t || '')
    .replace(/\s*[\(\[][^\)\]]*\b(remaster(ed)?|deluxe|expanded|anniversary|edition|bonus)\b[^\)\]]*[\)\]]/gi, '')
    .replace(/\s+-\s+.*\b(remaster(ed)?|deluxe|edition)\b.*$/i, '')
    .trim() || String(t || '');

function shuffle(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

// Weighted sample without replacement: items with higher .weight are more
// likely to be picked, but every visit draws a different mix.
function weightedSample(items, n) {
    const pool = [...items];
    const out = [];
    while (pool.length && out.length < n) {
        const total = pool.reduce((s, x) => s + x.weight, 0);
        let r = Math.random() * total;
        let i = 0;
        while (i < pool.length - 1 && (r -= pool[i].weight) > 0) i++;
        out.push(pool.splice(i, 1)[0]);
    }
    return out;
}

/**
 * Build fresh Discover candidates.
 * @param {object} opts
 * @param {Array<{name:string, plays?:number, rank?:number}>} opts.recentArtists  Spotify recent/short-term artists
 * @param {Array<{artist,album,genres,rating}>} opts.history  Shibuya ratings
 * @param {number} [opts.seedCount=8]
 */
async function buildCandidates({ recentArtists = [], history = [], seedCount = 8 }) {
    // --- 1. seeds ---
    const ratedByArtist = {};
    history.forEach(h => {
        const k = lc(h.artist);
        (ratedByArtist[k] = ratedByArtist[k] || { name: h.artist, ratings: [], genres: new Set(), albums: new Set() });
        ratedByArtist[k].ratings.push(h.rating);
        (h.genres || []).filter(g => g && g !== 'unknown').forEach(g => ratedByArtist[k].genres.add(g));
        ratedByArtist[k].albums.add(lc(h.album));
    });
    const dislikedArtists = new Set(Object.entries(ratedByArtist)
        .filter(([, v]) => Math.max(...v.ratings) <= 2).map(([k]) => k));

    const seeds = [];
    recentArtists.forEach(a => {
        if (!a?.name || dislikedArtists.has(lc(a.name))) return;
        seeds.push({ name: a.name, source: 'recent', weight: 2 + Math.min(4, a.plays || 0), genres: ARTIST_GENRES[lc(a.name)] || [] });
    });
    Object.values(ratedByArtist).forEach(v => {
        const best = Math.max(...v.ratings);
        if (best < 4) return;
        const genres = [...v.genres].length ? [...v.genres] : (ARTIST_GENRES[lc(v.name)] || []);
        const existing = seeds.find(s => lc(s.name) === lc(v.name));
        if (existing) { existing.source = 'both'; existing.weight += best; existing.genres = existing.genres.length ? existing.genres : genres; return; }
        seeds.push({ name: v.name, source: 'loved', rating: best, weight: best === 5 ? 5 : 3, genres });
    });
    const picked = weightedSample(seeds, seedCount);
    if (!picked.length) return { seeds: [], candidates: [] };

    // --- 2. expand via Deezer related artists ---
    const seedArtistKeys = new Set(seeds.map(s => lc(s.name)));
    const byArtist = new Map(); // lcName -> { artist, id, because:[seed], genres:Set, hits }
    await Promise.all(picked.map(async seed => {
        try {
            const found = await findArtist(seed.name);
            if (!found) return;
            seed.deezerId = found.id;
            const related = await relatedArtists(found.id);
            related.forEach(r => {
                const k = lc(r.name);
                if (seedArtistKeys.has(k) || dislikedArtists.has(k) || ratedByArtist[k]) return;
                const c = byArtist.get(k) || { artist: r.name, id: r.id, because: [], genres: new Set(), hits: 0, fans: r.nb_fan || 0 };
                c.hits += seed.weight;
                c.because.push({ name: seed.name, source: seed.source });
                (ARTIST_GENRES[k] || seed.genres).forEach(g => c.genres.add(g));
                byArtist.set(k, c);
            });
        } catch (err) {
            console.error(`Discover seed "${seed.name}" failed:`, err.message);
        }
    }));

    // Favor artists that multiple seeds point to, with jitter for variety
    const ranked = shuffle([...byArtist.values()])
        .map(c => ({ ...c, weight: c.hits * (c.because.length > 1 ? 1.5 : 1) * (0.7 + Math.random() * 0.6) }))
        .sort((a, b) => b.weight - a.weight)
        .slice(0, 24);

    // --- 3. each candidate's best album ---
    const candidates = (await Promise.all(ranked.map(async c => {
        try {
            const album = await bestAlbum(c.id, ratedByArtist[lc(c.artist)]?.albums || new Set());
            if (!album) return null;
            const genres = new Set(c.genres);
            (DEEZER_GENRES[album.genre_id] || []).forEach(g => genres.add(g));
            return {
                artist: c.artist,
                title: cleanTitle(album.title),
                year: (album.release_date || '').slice(0, 4),
                genres: [...genres].slice(0, 6),
                image: album.cover_medium || album.cover || null,
                link: album.link || null,
                because: c.because.slice(0, 3),
                overlap: c.because.length,
                dynamic: true,
            };
        } catch (err) {
            console.error(`Discover album for "${c.artist}" failed:`, err.message);
            return null;
        }
    }))).filter(Boolean);

    return {
        seeds: picked.map(s => ({ name: s.name, source: s.source })),
        candidates,
    };
}

// Album art fallback (used when Spotify isn't connected or has no match)
async function albumArt(artist, album) {
    try {
        const data = await deezer(`/search/album?q=${encodeURIComponent(`artist:"${artist}" album:"${album}"`)}&limit=1`);
        let item = data.data?.[0];
        if (!item) item = (await deezer(`/search/album?q=${encodeURIComponent(`${artist} ${album}`)}&limit=1`)).data?.[0];
        return item?.cover_medium || null;
    } catch { return null; }
}

// Free-text album resolve fallback (used to add history while disconnected)
async function resolveAlbum(q) {
    try {
        const item = (await deezer(`/search/album?q=${encodeURIComponent(q)}&limit=1`)).data?.[0];
        if (!item) return null;
        const artist = item.artist?.name || '';
        const genres = ARTIST_GENRES[lc(artist)] || DEEZER_GENRES[item.genre_id] || [];
        return { artist, album: cleanTitle(item.title), genres: genres.slice(0, 5), image: item.cover_medium || null };
    } catch { return null; }
}

module.exports = { buildCandidates, albumArt, resolveAlbum };
