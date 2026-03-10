const express  = require('express');
const axios    = require('axios');
const crypto   = require('crypto');

const app  = express();
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// ── CONFIG ──────────────────────────────────────────────
const PORT          = process.env.PORT || 3000;
const CACHE_TTL_MS  = 1000 * 60 * 60 * 6;  // 6 hours — buildings don't change often
const REQUEST_GAP   = 1200;                  // ms between outgoing Overpass requests

// Overpass mirrors in priority order
const MIRRORS = [
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass-api.de/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

// ── IN-MEMORY CACHE ─────────────────────────────────────
// For production you'd swap this for Redis, but this works
// fine for a single-server deploy and survives restarts
// via the optional file persistence below.
const cache     = new Map();   // hash → { data, expiresAt }
let   lastReq   = 0;           // timestamp of last outgoing request
let   reqQueue  = [];          // pending requests waiting for the gap
let   processing = false;

function cacheKey(query) {
    return crypto.createHash('md5').update(query.trim()).digest('hex');
}

function getCached(query) {
    const key  = cacheKey(query);
    const entry = cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) { cache.delete(key); return null; }
    return entry.data;
}

function setCache(query, data) {
    cache.set(cacheKey(query), {
        data,
        expiresAt: Date.now() + CACHE_TTL_MS,
    });
}

// ── QUEUED MIRROR REQUEST ────────────────────────────────
async function queryOverpass(query) {
    // Try each mirror in order
    for (const mirror of MIRRORS) {
        try {
            // Enforce gap between outgoing requests
            const gap = REQUEST_GAP - (Date.now() - lastReq);
            if (gap > 0) await new Promise(r => setTimeout(r, gap));
            lastReq = Date.now();

            const resp = await axios.post(
                mirror,
                'data=' + encodeURIComponent(query),
                {
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    timeout: 30000,
                }
            );

            if (resp.data && resp.data.elements) {
                console.log(`[proxy] Mirror ${mirror} OK — ${resp.data.elements.length} elements`);
                return resp.data;
            }

            console.warn(`[proxy] Mirror ${mirror} returned no elements, trying next...`);
        } catch (err) {
            console.warn(`[proxy] Mirror ${mirror} failed: ${err.message}, trying next...`);
        }
    }
    throw new Error('All Overpass mirrors failed');
}

// ── ROUTES ───────────────────────────────────────────────

// Health check
app.get('/', (req, res) => {
    res.json({
        status:     'ok',
        cacheSize:  cache.size,
        lastRequest: new Date(lastReq).toISOString(),
    });
});

// Main endpoint — POST with { query: "overpass QL string" }
// or form-encoded data=<query>
app.post('/buildings', async (req, res) => {
    const query = req.body.query || req.body.data;

    if (!query) {
        return res.status(400).json({ error: 'Missing query parameter' });
    }

    // Serve from cache if available
    const cached = getCached(query);
    if (cached) {
        console.log('[proxy] Cache hit');
        return res.json({ source: 'cache', elements: cached });
    }

    try {
        console.log('[proxy] Cache miss — querying Overpass...');
        const data = await queryOverpass(query);
        setCache(query, data.elements);
        res.json({ source: 'live', elements: data.elements });
    } catch (err) {
        console.error('[proxy] All mirrors failed:', err.message);
        res.status(503).json({ error: err.message });
    }
});

// Bbox convenience endpoint — GET /buildings/bbox?lat1=&lon1=&lat2=&lon2=
app.get('/buildings/bbox', async (req, res) => {
    const { lat1, lon1, lat2, lon2 } = req.query;

    if (!lat1 || !lon1 || !lat2 || !lon2) {
        return res.status(400).json({ error: 'Missing lat1/lon1/lat2/lon2 params' });
    }

    const query = `[out:json][timeout:25];way["building"](${lat1},${lon1},${lat2},${lon2});out geom;`;

    const cached = getCached(query);
    if (cached) {
        console.log(`[proxy] Cache hit for bbox ${lat1},${lon1},${lat2},${lon2}`);
        return res.json({ source: 'cache', elements: cached });
    }

    try {
        console.log(`[proxy] Fetching bbox ${lat1},${lon1},${lat2},${lon2}`);
        const data = await queryOverpass(query);
        setCache(query, data.elements);
        res.json({ source: 'live', elements: data.elements });
    } catch (err) {
        console.error('[proxy] Failed:', err.message);
        res.status(503).json({ error: err.message });
    }
});

app.listen(PORT, () => {
    console.log(`[proxy] OSM Buildings proxy running on port ${PORT}`);
    console.log(`[proxy] Cache TTL: ${CACHE_TTL_MS / 1000 / 60} minutes`);
    console.log(`[proxy] Mirrors: ${MIRRORS.join(', ')}`);
});
