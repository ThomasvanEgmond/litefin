/**
 * Litefin perf lab — mock Jellyfin server.
 *
 * Serves a deterministic fake library (movies, series, seasons, episodes) with
 * generated PNG artwork, so the client can be benchmarked in a desktop browser
 * without touching a real server. Unknown endpoints answer with an empty result
 * and are logged, so missing routes are easy to spot.
 *
 * Usage: node tools/perf-lab/mock-server.mjs [--port 8097] [--app <dist dir>] [--app <name>=<dist dir> ...]
 *   --app serves a built client (e.g. dist/modern) at http://127.0.0.1:<port>/app/ ; named builds are
 *   served at /app/<name>/ (same origin, so a login is shared between builds).
 */
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';

const args = process.argv.slice(2);
const argOf = (name, def) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : def;
};
const PORT = Number(argOf('--port', 8097));
const APPS = {};
args.forEach((a, i) => {
    if (a !== '--app') return;
    const v = args[i + 1];
    const eq = v.indexOf('=');
    if (eq > 1) APPS[v.slice(0, eq)] = v.slice(eq + 1);
    else APPS[''] = v;
});
const QUIET = args.includes('--quiet');

const SERVER_ID = 'f00dfeed000000000000000000000001';
const USER_ID = 'a11ce000000000000000000000000001';
const TOKEN = 'perflabtoken';
const TICKS_PER_MIN = 600000000;
const BLURHASHES = [
    'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
    'LGF5]+Yk^6#M@-5c,1J5@[or[Q6.',
    'L6PZfSi_.AyE_3t7t7R**0o#DgR4',
    'LKO2?U%2Tw=w]~RBVZRi};RPxuwH',
    'LDA,FEw]0KIo%MRjE1R*~qRkIoWB'
];

// ---------------------------------------------------------------------------
// Deterministic data set
// ---------------------------------------------------------------------------
const hex = (n) => n.toString(16).padStart(32, '0');
let idSeq = 1;
const nextId = () => hex(0x1000 + idSeq++);
const words = [
    'Silent',
    'Crimson',
    'Last',
    'Hidden',
    'Golden',
    'Broken',
    'Distant',
    'Electric',
    'Frozen',
    'Midnight',
    'Paper',
    'Iron',
    'Wild',
    'Quiet',
    'Lost',
    'Northern',
    'Hollow',
    'Bright',
    'Velvet',
    'Neon'
];
const nouns = [
    'River',
    'Empire',
    'Garden',
    'Signal',
    'Harbor',
    'Machine',
    'Summer',
    'Kingdom',
    'Orbit',
    'Shadow',
    'Letter',
    'Station',
    'Forest',
    'Mirror',
    'Voyage',
    'Island',
    'Circuit',
    'Crown',
    'Frontier',
    'Lantern'
];
const title = (i) =>
    `${words[i % words.length]} ${nouns[(i * 7 + 3) % nouns.length]}${i >= 40 ? ' ' + (Math.floor(i / 40) + 1) : ''}`;
const genresAll = ['Action', 'Drama', 'Comedy', 'Sci-Fi', 'Thriller', 'Animation', 'Documentary', 'Fantasy'];

const items = new Map();
const views = [];
function add(item) {
    items.set(item.Id, item);
    return item;
}
function baseItem(type, name, i, extra = {}) {
    const id = nextId();
    return {
        Id: id,
        ServerId: SERVER_ID,
        Name: name,
        Type: type,
        IsFolder: type === 'Series' || type === 'Season' || type === 'CollectionFolder',
        MediaType: type === 'Movie' || type === 'Episode' ? 'Video' : undefined,
        ProductionYear: 1990 + (i % 35),
        PremiereDate: `${1990 + (i % 35)}-0${(i % 9) + 1}-1${i % 9}T00:00:00.0000000Z`,
        DateCreated: new Date(Date.UTC(2026, 10, 30) - i * 86400000).toISOString(),
        CommunityRating: 5 + ((i * 37) % 45) / 10,
        OfficialRating: ['PG', 'PG-13', 'R', '12', '16'][i % 5],
        CriticRating: 40 + ((i * 13) % 60),
        Overview: `${name} is a generated perf-lab title. `.repeat(4),
        Genres: [genresAll[i % genresAll.length], genresAll[(i + 3) % genresAll.length]],
        GenreItems: [],
        Studios: [{ Name: 'Perf Studio', Id: hex(0x9000 + (i % 5)) }],
        RunTimeTicks: (90 + (i % 60)) * TICKS_PER_MIN,
        ImageTags: { Primary: `p${i}`, Logo: `l${i}`, Thumb: `t${i}` },
        BackdropImageTags: [`b${i}`],
        ImageBlurHashes: {
            Primary: { [`p${i}`]: BLURHASHES[i % 5] },
            Backdrop: { [`b${i}`]: BLURHASHES[(i + 2) % 5] },
            Thumb: { [`t${i}`]: BLURHASHES[(i + 1) % 5] }
        },
        PrimaryImageAspectRatio: 0.6667,
        UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: i % 11 === 0, Played: i % 7 === 0, Key: id },
        LocationType: 'FileSystem',
        ...extra
    };
}

const moviesView = add(
    baseItem('CollectionFolder', 'Movies', 0, {
        CollectionType: 'movies',
        ImageTags: { Primary: 'v0' },
        BackdropImageTags: []
    })
);
const showsView = add(
    baseItem('CollectionFolder', 'Shows', 1, {
        CollectionType: 'tvshows',
        ImageTags: { Primary: 'v1' },
        BackdropImageTags: []
    })
);
moviesView.UserData.Played = false;
showsView.UserData.Played = false;
views.push(moviesView, showsView);

const movies = [];
for (let i = 0; i < 160; i++) {
    movies.push(
        add(
            baseItem('Movie', title(i), i, {
                ParentId: moviesView.Id,
                MediaSources: [],
                Container: 'mkv',
                Width: 1920,
                Height: 1080
            })
        )
    );
}
const series = [];
const episodes = [];
for (let s = 0; s < 40; s++) {
    const ser = add(
        baseItem('Series', title(s + 11), s + 300, {
            ParentId: showsView.Id,
            Status: 'Continuing',
            ChildCount: 3,
            RunTimeTicks: 45 * TICKS_PER_MIN
        })
    );
    ser.UserData.UnplayedItemCount = 12;
    series.push(ser);
    for (let n = 1; n <= 3; n++) {
        const season = add(
            baseItem('Season', `Season ${n}`, s * 10 + n, {
                SeriesId: ser.Id,
                SeriesName: ser.Name,
                ParentId: ser.Id,
                IndexNumber: n,
                ImageTags: { Primary: `p${s}` }
            })
        );
        for (let e = 1; e <= 10; e++) {
            const ep = add(
                baseItem('Episode', `Episode ${e} of ${ser.Name}`, s * 100 + n * 10 + e, {
                    SeriesId: ser.Id,
                    SeriesName: ser.Name,
                    SeasonId: season.Id,
                    SeasonName: season.Name,
                    ParentId: season.Id,
                    ParentIndexNumber: n,
                    IndexNumber: e,
                    RunTimeTicks: 45 * TICKS_PER_MIN,
                    ParentBackdropItemId: ser.Id,
                    ParentBackdropImageTags: ser.BackdropImageTags,
                    ParentThumbItemId: ser.Id,
                    ParentThumbImageTag: ser.ImageTags.Thumb,
                    SeriesPrimaryImageTag: ser.ImageTags.Primary,
                    PrimaryImageAspectRatio: 1.7778
                })
            );
            ep.UserData.Played = false;
            episodes.push(ep);
        }
    }
}
// Continue watching: partially played movies and episodes
const resume = [];
for (let i = 0; i < 14; i++) {
    const it = i % 2 === 0 ? movies[i * 3 + 1] : episodes[i * 30 + 4];
    it.UserData.PlaybackPositionTicks = Math.floor(it.RunTimeTicks * (0.2 + (i % 5) * 0.12));
    it.UserData.PlayedPercentage = (it.UserData.PlaybackPositionTicks / it.RunTimeTicks) * 100;
    it.UserData.LastPlayedDate = new Date(Date.UTC(2026, 10, 30, 20) - i * 3600000).toISOString();
    it.UserData.Played = false;
    resume.push(it);
}
const nextUp = series.slice(0, 16).map((s, i) => episodes[series.indexOf(s) * 30 + 10 + (i % 5)]);

const user = {
    Name: 'perflab',
    ServerId: SERVER_ID,
    Id: USER_ID,
    HasPassword: false,
    HasConfiguredPassword: false,
    EnableAutoLogin: true,
    Configuration: {
        PlayDefaultAudioTrack: true,
        SubtitleMode: 'Default',
        OrderedViews: [],
        LatestItemsExcludes: [],
        MyMediaExcludes: [],
        HidePlayedInLatest: false,
        GroupedFolders: []
    },
    Policy: {
        IsAdministrator: false,
        EnableMediaPlayback: true,
        EnableContentDownloading: false,
        IsHidden: false,
        IsDisabled: false,
        EnableAllFolders: true
    }
};

// ---------------------------------------------------------------------------
// PNG artwork (gradient + mild noise so decode cost is realistic)
// ---------------------------------------------------------------------------
const crcTable = new Int32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c;
});
function crc32(buf) {
    let c = -1;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
}
function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
}
const pngCache = new Map();
function makePng(w, h, seed, alpha = false) {
    const key = `${w}x${h}:${seed}:${alpha}`;
    if (pngCache.has(key)) return pngCache.get(key);
    const ch = alpha ? 4 : 3;
    const raw = Buffer.alloc((w * ch + 1) * h);
    const hue = (seed * 47) % 360;
    const base = [
        Math.abs(Math.sin(hue)) * 200 + 30,
        Math.abs(Math.sin(hue + 2)) * 200 + 30,
        Math.abs(Math.sin(hue + 4)) * 200 + 30
    ];
    let rnd = seed * 9301 + 49297;
    for (let y = 0; y < h; y++) {
        const row = y * (w * ch + 1);
        raw[row] = 0;
        for (let x = 0; x < w; x++) {
            rnd = (rnd * 1103515245 + 12345) & 0x7fffffff;
            const noise = (rnd >> 16) & 15;
            const o = row + 1 + x * ch;
            const fy = y / h;
            const fx = x / w;
            raw[o] = Math.min(255, base[0] * (1 - fy * 0.6) + fx * 40 + noise);
            raw[o + 1] = Math.min(255, base[1] * (1 - fy * 0.5) + noise);
            raw[o + 2] = Math.min(255, base[2] * (0.6 + fy * 0.4) + noise);
            if (alpha) raw[o + 3] = x > w * 0.1 && x < w * 0.9 && y > h * 0.3 && y < h * 0.7 ? 255 : 0;
        }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8;
    ihdr[9] = alpha ? 6 : 2;
    const png = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(raw, { level: 1 })),
        chunk('IEND', Buffer.alloc(0))
    ]);
    if (pngCache.size > 3000) pngCache.clear();
    pngCache.set(key, png);
    return png;
}
function imageSize(type, q) {
    const n = (k) => (q.get(k) ? Math.round(Number(q.get(k))) : 0);
    const defaults = {
        Primary: [400, 600],
        Backdrop: [1920, 1080],
        Thumb: [640, 360],
        Logo: [800, 310],
        Banner: [1000, 185]
    };
    const [dw, dh] = defaults[type] || [400, 600];
    let w = n('fillWidth') || n('maxWidth') || n('width') || dw;
    let h = n('fillHeight') || n('maxHeight') || n('height') || Math.round((w * dh) / dw);
    w = Math.max(8, Math.min(w, 2880));
    h = Math.max(8, Math.min(h, 2160));
    return [w, h];
}

// ---------------------------------------------------------------------------
// Query helpers
// ---------------------------------------------------------------------------
function page(list, q) {
    const start = Number(q.get('StartIndex') || 0);
    const limit = q.get('Limit') ? Number(q.get('Limit')) : list.length;
    return { Items: list.slice(start, start + limit), TotalRecordCount: list.length, StartIndex: start };
}
function queryItems(q) {
    const ids = q.get('Ids');
    if (ids)
        return ids
            .split(',')
            .map((id) => items.get(id))
            .filter(Boolean);
    const types = (q.get('IncludeItemTypes') || '').split(',').filter(Boolean);
    const parentId = q.get('ParentId');
    let list;
    if (parentId === moviesView.Id) list = movies;
    else if (parentId === showsView.Id) list = types.includes('Episode') ? episodes : series;
    else if (parentId && items.get(parentId)) {
        const p = items.get(parentId);
        list = [...items.values()].filter((it) => it.ParentId === p.Id);
    } else if (types.length) list = [...items.values()].filter((it) => types.includes(it.Type));
    else list = [...movies, ...series];
    if (types.length) list = list.filter((it) => types.includes(it.Type));
    const filters = q.get('Filters') || '';
    if (filters.includes('IsFavorite') || q.get('IsFavorite') === 'true')
        list = list.filter((it) => it.UserData.IsFavorite);
    if (filters.includes('IsResumable')) list = resume;
    if (filters.includes('IsUnplayed') || q.get('IsPlayed') === 'false')
        list = list.filter((it) => !it.UserData.Played);
    const sort = q.get('SortBy') || '';
    if (/DateCreated/i.test(sort)) list = [...list].sort((a, b) => b.DateCreated.localeCompare(a.DateCreated));
    else if (/SortName|Name/i.test(sort)) list = [...list].sort((a, b) => a.Name.localeCompare(b.Name));
    else if (/Random/i.test(sort)) list = [...list].sort((a, b) => (a.Id < b.Id ? 1 : -1));
    if (q.get('SortOrder') === 'Descending' && /SortName|Name/i.test(sort)) list = [...list].reverse();
    return list;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
const MIME = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.ttf': 'font/ttf',
    '.mp4': 'video/mp4',
    '.wasm': 'application/wasm',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon'
};
const unknown = new Map();

function send(res, status, body, type = 'application/json') {
    const data =
        body === undefined ? '' : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, {
        'Content-Type': type,
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Cache-Control': type.startsWith('image/') ? 'max-age=86400' : 'no-store'
    });
    res.end(data);
}

function route(method, p, q) {
    const lp = p.toLowerCase();
    let m;
    if (lp === '/system/info/public' || lp === '/system/info') {
        return {
            ServerName: 'Perf Lab',
            Version: '10.11.0',
            ProductName: 'Jellyfin Server',
            Id: SERVER_ID,
            StartupWizardCompleted: true,
            LocalAddress: `http://127.0.0.1:${PORT}`,
            OperatingSystem: 'Linux'
        };
    }
    if (lp === '/system/ping') return 'Jellyfin Server';
    if (lp === '/users/public') return [user];
    if (lp === '/users/authenticatebyname' || lp === '/users/authenticatewithquickconnect') {
        return {
            User: user,
            AccessToken: TOKEN,
            ServerId: SERVER_ID,
            SessionInfo: { Id: 'session1', UserId: USER_ID, UserName: user.Name }
        };
    }
    if (lp === '/users/me' || lp === `/users/${USER_ID}`) return user;
    if (lp === '/users') return [user];
    if (lp === `/users/${USER_ID}/views` || lp === '/userviews')
        return { Items: views, TotalRecordCount: views.length };
    if (lp === '/userviews/groupingoptions') return [];
    if (lp === `/users/${USER_ID}/items/resume` || lp === '/useritems/resume')
        return page(
            resume.filter((it) => !q.get('ParentId') || it.ParentId === q.get('ParentId') || true),
            q
        );
    if (lp === '/shows/nextup') return page(nextUp, q);
    if (lp === `/users/${USER_ID}/items/latest` || lp === '/items/latest') {
        const parent = q.get('ParentId');
        const list = parent === showsView.Id ? episodes.slice(0, 40) : movies.slice(0, 40);
        return list.slice(0, Number(q.get('Limit') || 20));
    }
    if ((m = lp.match(/^\/shows\/([0-9a-f]{32})\/seasons$/)))
        return page(
            [...items.values()].filter((it) => it.Type === 'Season' && it.SeriesId === m[1]),
            q
        );
    if ((m = lp.match(/^\/shows\/([0-9a-f]{32})\/episodes$/))) {
        const seasonId = q.get('SeasonId');
        return page(
            episodes.filter((e) => e.SeriesId === m[1] && (!seasonId || e.SeasonId === seasonId)),
            q
        );
    }
    if ((m = lp.match(/^\/(?:users\/[0-9a-f]{32}\/)?items\/([0-9a-f]{32})$/))) {
        const it = items.get(m[1]);
        return it ? { ...it, People: [], MediaStreams: [], Chapters: [] } : null;
    }
    if ((m = lp.match(/^\/items\/([0-9a-f]{32})\/similar$/))) return page(movies.slice(10, 30), q);
    if (
        (m = lp.match(
            /^\/items\/([0-9a-f]{32})\/(specialfeatures|localtrailers|thememedia|themesongs|themevideos|ancestors|criticreviews)$/
        ))
    ) {
        return m[2] === 'thememedia'
            ? {
                  ThemeVideosResult: { Items: [] },
                  ThemeSongsResult: { Items: [] },
                  SoundtrackSongsResult: { Items: [] }
              }
            : m[2] === 'themesongs' || m[2] === 'themevideos'
              ? { Items: [], TotalRecordCount: 0 }
              : [];
    }
    if (lp === `/users/${USER_ID}/items` || lp === '/items' || lp === '/useritems') return page(queryItems(q), q);
    if (lp === '/genres' || lp === '/studios' || lp === '/persons' || lp === '/artists') {
        const g = genresAll.map((name, i) => ({ Name: name, Id: hex(0x8000 + i), Type: 'Genre', ImageTags: {} }));
        return page(lp === '/genres' ? g : [], q);
    }
    if (lp.startsWith('/displaypreferences/'))
        return { Id: 'usersettings', CustomPrefs: {}, SortBy: 'SortName', SortOrder: 'Ascending' };
    if (lp === '/plugins' || lp === '/packages' || lp === '/sessions') return [];
    if (lp === '/branding/configuration') return { LoginDisclaimer: '', CustomCss: '', SplashscreenEnabled: false };
    if (lp === '/quickconnect/enabled') return false;
    if (lp.startsWith('/localization/')) return [];
    if (lp === '/livetv/info') return { Services: [], IsEnabled: false, EnabledUsers: [] };
    if (lp === '/livetv/channels' || lp === '/livetv/programs' || lp === '/livetv/recordings')
        return { Items: [], TotalRecordCount: 0 };
    // Played / favourite marks change the data, like a real server
    if ((m = lp.match(/^\/(?:users\/[0-9a-f]{32}\/)?(?:userplayeditems|playeditems)\/([0-9a-f]{32})$/))) {
        const it = items.get(m[1]);
        if (it) {
            it.UserData.Played = method === 'POST';
            if (it.UserData.Played) it.UserData.PlaybackPositionTicks = 0;
            return { ...it.UserData };
        }
    }
    if ((m = lp.match(/^\/(?:users\/[0-9a-f]{32}\/)?(?:userfavoriteitems|favoriteitems)\/([0-9a-f]{32})$/))) {
        const it = items.get(m[1]);
        if (it) {
            it.UserData.IsFavorite = method === 'POST';
            return { ...it.UserData };
        }
    }
    if (lp.startsWith('/litefin/') || lp.startsWith('/web/')) return 404;
    if (method !== 'GET') return 204;
    return undefined;
}

const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const p = decodeURIComponent(url.pathname);
    if (req.method === 'OPTIONS') return send(res, 204, '');
    if (p === '/app' || p.startsWith('/app/')) {
        const rest = p.slice(5);
        const first = rest.split('/')[0];
        const name = Object.prototype.hasOwnProperty.call(APPS, first) && first ? first : '';
        const appDir = APPS[name];
        if (!appDir) return send(res, 404, 'no app', 'text/plain');
        let rel = name ? rest.slice(name.length + 1) : rest;
        if (!rel) rel = 'index.html';
        const file = path.resolve(appDir, rel);
        if (!file.startsWith(path.resolve(appDir))) return send(res, 403, '');
        return fs.readFile(file, (err, data) => {
            if (err) return send(res, 404, 'not found', 'text/plain');
            send(res, 200, data, MIME[path.extname(file)] || 'application/octet-stream');
        });
    }
    // Artwork
    const im = p.match(/^\/items\/([0-9a-f]{32})\/images\/([a-z]+)(?:\/(\d+))?$/i);
    if (im) {
        const type = im[2][0].toUpperCase() + im[2].slice(1).toLowerCase();
        const [w, h] = imageSize(type, url.searchParams);
        const seed = parseInt(im[1].slice(-6), 16) + type.length * 131;
        return setTimeout(() => send(res, 200, makePng(w, h, seed, type === 'Logo'), 'image/png'), 15);
    }
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
        const out = route(req.method, p, url.searchParams);
        if (out === undefined) {
            const k = `${req.method} ${p}`;
            if (!unknown.has(k) && !QUIET) console.log(`[mock] unhandled ${k}?${url.searchParams}`);
            unknown.set(k, (unknown.get(k) || 0) + 1);
            return send(res, 200, { Items: [], TotalRecordCount: 0, StartIndex: 0 });
        }
        if (out === 404) return send(res, 404, '');
        if (out === 204) return send(res, 204, '');
        if (out === null) return send(res, 404, '');
        // Small latency like a LAN server
        setTimeout(() => send(res, 200, out, typeof out === 'string' ? 'text/plain' : 'application/json'), 20);
    });
});

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', () => {});
        const t = setInterval(
            () => ws.readyState === 1 && ws.send(JSON.stringify({ MessageType: 'KeepAlive' })),
            30000
        );
        ws.on('close', () => clearInterval(t));
    });
});

server.listen(PORT, '127.0.0.1', () =>
    console.log(
        `[mock] Jellyfin mock on http://127.0.0.1:${PORT}; apps: ${
            Object.entries(APPS)
                .map(([n, d]) => `/app/${n ? n + '/' : ''} <- ${d}`)
                .join(', ') || 'none'
        }`
    )
);
