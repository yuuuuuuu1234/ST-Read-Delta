/**
 * ST Read Delta 1.4.0 · SillyTavern 服务端插件
 * 仅将此文件放进 SillyTavern/plugins/，将 config.yaml 中的
 * enableServerPlugins 设为 true，重启酒馆并刷新首页。无需安装 npm 包。
 * 请勿同时安装文件夹版。首次完整下载后生效，HTTP 与 HTTPS 均可使用。
 * 浏览器在 IndexedDB「st-read-delta」中缓存一份设置和最近 4 个聊天。
 * 管理员可使用同版前端面板完整卸载，也可停服后移出此文件。
 *
 * 可选配置：在同一目录放 st-read-delta.json（酒馆不会把 .json 当插件加载），例如
 *   { "settingsLimitMB": 80, "chatLimitMB": 60 }
 * settingsLimitMB：单份设置最大多少 MB 仍走增量（默认 48）。服务器最多保留
 * 约 2.5 倍的快照内存。chatLimitMB：单个聊天上限（默认 60），聊天总预算为其 2 倍。
 */
import { channel } from 'node:diagnostics_channel';
import { readFile, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import * as zlib from 'node:zlib';

const VERSION = '1.4.0';
const MiB = 1024 * 1024;

// ---------------------------------------------------------------------------
// Snapshot store
//
// Map insertion order doubles as LRU order: a hit is moved to the end.
// For every scope (user + route + chat) at most two versions are kept: the
// newest one and the base the browser used for it, so a browser that failed
// to save the newest version can still fall back on the previous one.
// Each user also keeps only as many chats as the browser has slots for.
// ---------------------------------------------------------------------------
const snapshots = new Map();
// maxBody: the largest single response that still gets a delta.
// budget: total snapshot memory per kind (two versions per scope must fit).
const maxBody = { settings: 48 * MiB, chat: 60 * MiB };
const budget = { settings: 120 * MiB, chat: 120 * MiB };
const configFile = join(dirname(fileURLToPath(import.meta.url)), 'st-read-delta.json');
function loadConfig() {
    let config = {};
    try {
        config = JSON.parse(readFileSync(configFile, 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') console.warn('[st-read-delta] ignoring st-read-delta.json:', error.message);
    }
    const mb = (value, fallback) => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) * MiB : fallback;
    maxBody.settings = mb(config.settingsLimitMB, 48 * MiB);
    maxBody.chat = mb(config.chatLimitMB, 60 * MiB);
    budget.settings = Math.ceil(maxBody.settings * 2.5);
    budget.chat = maxBody.chat * 2;
}
const scopesPerUser = { settings: 2, chat: 4 };
const versionsPerScope = 2;

function clearSnapshots() {
    snapshots.clear();
}

function touch(id) {
    const item = snapshots.get(id);
    if (!item) return;
    snapshots.delete(id);
    snapshots.set(id, item);
}

function remember(user, scope, kind, bytes, keep) {
    for (const [id, item] of snapshots) {
        if (item.scope === scope && item.bytes.equals(bytes)) {
            touch(id);
            return id;
        }
    }
    const token = randomUUID();
    snapshots.set(token, { user, scope, kind, bytes });

    // Newest entries come last, so walk from the end and count.
    const entries = [...snapshots].reverse();
    const versions = new Map();
    const scopes = new Set();
    for (const [id, item] of entries) {
        if (item.kind !== kind) continue;
        if (item.scope === scope) {
            const n = (versions.get(scope) || 0) + 1;
            versions.set(scope, n);
            if (n > versionsPerScope && id !== keep) snapshots.delete(id);
            continue;
        }
        if (item.user !== user) continue;
        scopes.add(item.scope);
        if (scopes.size >= scopesPerUser[kind]) snapshots.delete(id);
    }

    // Global byte budget, oldest first.
    let size = 0;
    for (const item of snapshots.values()) if (item.kind === kind) size += item.bytes.length;
    for (const [id, item] of snapshots) {
        if (size <= budget[kind]) break;
        if (item.kind !== kind || id === token) continue;
        size -= item.bytes.length;
        snapshots.delete(id);
    }
    return token;
}

// ---------------------------------------------------------------------------
// CRC-32 (IEEE). Shared verbatim with the browser client, which verifies
// every reconstructed body before handing it to SillyTavern.
// ---------------------------------------------------------------------------
function crc32(bytes) {
    let table = crc32.table;
    if (!table) {
        table = crc32.table = new Int32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
            table[n] = c;
        }
    }
    let c = -1;
    for (let i = 0; i < bytes.length; i++) c = table[(c ^ bytes[i]) & 255] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
}
const checksum = typeof zlib.crc32 === 'function' ? bytes => zlib.crc32(bytes) >>> 0 : crc32;

// ---------------------------------------------------------------------------
// Delta encoding
// ---------------------------------------------------------------------------

// Compare bytes directly. The index search only suggests a new alignment.
// Every copied range is matched exactly, including non-ASCII and escaped JSON.
function common(a, b, suffix = false) {
    let n = 0;
    for (let step = 65536; step; step >>= 1) {
        while (n + step <= Math.min(a.length, b.length)) {
            const i = suffix ? a.length - n - step : n;
            const j = suffix ? b.length - n - step : n;
            if (!a.subarray(i, i + step).equals(b.subarray(j, j + step))) break;
            n += step;
        }
    }
    return n;
}

function encodeDelta(old, now) {
    const prefix = common(old, now);
    const suffix = common(old.subarray(prefix), now.subarray(prefix), true);
    const end = now.length - suffix;
    const oldEnd = old.length - suffix;
    const parts = [];
    let literalBytes = 0;
    function addLiteral(start, stop) {
        if (stop <= start) return;
        literalBytes += stop - start;
        parts.push(now.subarray(start, stop));
    }
    if (prefix) parts.push([0, prefix]);
    let i = prefix;
    let j = prefix;
    // Bound work on unrelated data. Unmatched regions travel as literal bytes.
    let budget = 96 * MiB;
    while (j + 256 < end && i + 256 < oldEnd && parts.length < 512) {
        const window = old.subarray(i, Math.min(i + 512 * 1024, oldEnd));
        let found = false;
        for (let skip = 64; skip <= 262144 && j + skip + 96 <= end; skip *= 2) {
            if (budget < window.length) break;
            budget -= window.length;
            const pos = window.indexOf(now.subarray(j + skip, j + skip + 96));
            if (pos < 0) continue;
            const start = i + pos;
            const len = common(old.subarray(start, oldEnd), now.subarray(j + skip, end));
            if (len < 256) continue;
            addLiteral(j, j + skip);
            parts.push([start, len]);
            i = start + len;
            j += skip + len;
            found = true;
            break;
        }
        if (!found) break;
    }
    addLiteral(j, end);
    if (suffix) parts.push([oldEnd, suffix]);
    if (literalBytes * 4 / 3 + parts.length * 28 >= now.length * 0.65) return null;
    // A JSON wire format keeps the host's normal HTTP compression active.
    const plan = parts.map(part => Buffer.isBuffer(part) ? part.toString('base64') : part);
    return JSON.stringify([old.length, now.length, plan]);
}

const stats = { full: 0, delta: 0, skipped: 0, bytesFull: 0, bytesSent: 0, encodeMs: 0 };

function attachDelta(req, res, send, path, kind) {
    const base = String(req.headers['x-st-read-base']);
    const skip = (res, reason) => {
        if (!res.headersSent) res.set('X-ST-Read-Skip', reason);
    };
    res.send = function (body) {
        // Express serializes objects through res.json() and re-enters send() with a string.
        if (!observer || this.statusCode !== 200 || body === null || body === undefined ||
            (typeof body === 'object' && !Buffer.isBuffer(body))) {
            return send.call(this, body);
        }
        if (typeof body !== 'string') {
            skip(this, 'binary');
            return send.call(this, body);
        }
        if (body.length < 128 * 1024) {
            skip(this, 'small');
            return send.call(this, body);
        }
        if (!req.user?.profile?.handle) {
            skip(this, 'no-user');
            return send.call(this, body);
        }
        if (!this.get('Content-Type')?.includes('application/json')) {
            skip(this, 'not-json');
            return send.call(this, body);
        }
        const user = req.user.profile.handle;
        const scope = JSON.stringify([user, path, req.body?.avatar_url, req.body?.file_name,
            req.body?.id, req.get('X-Baibaoku-Lazy-Themes')]);
        const bytes = Buffer.from(body);
        if (bytes.length > maxBody[kind]) {
            skip(this, `too-large; size=${bytes.length}; limit=${maxBody[kind]}`);
            stats.skipped++;
            return send.call(this, body);
        }
        this.set('X-ST-Read-Size', String(bytes.length));
        const item = snapshots.get(base);
        if (item && item.scope === scope) {
            const started = performance.now();
            const delta = encodeDelta(item.bytes, bytes);
            stats.encodeMs += performance.now() - started;
            if (delta) {
                // Rebase: the new body becomes the next base, the old one is kept as a fallback.
                const next = remember(user, scope, kind, bytes, base);
                this.set('X-ST-Read-Delta', base);
                this.set('X-ST-Read-Version', next);
                this.set('X-ST-Read-Crc', String(checksum(bytes)));
                stats.delta++;
                stats.bytesFull += bytes.length;
                stats.bytesSent += delta.length;
                return send.call(this, delta);
            }
        }
        this.set('X-ST-Read-Version', remember(user, scope, kind, bytes));
        stats.full++;
        stats.bytesFull += bytes.length;
        stats.bytesSent += bytes.length;
        return send.call(this, body);
    };
}

export const info = {
    id: 'st-read-delta',
    name: 'ST Read Delta',
    description: '增量传输设置、单人聊天和群聊，支持原版酒馆和柏宝库的设置读取。',
};

const start = channel('http.server.request.start');
const routes = new Map([
    ['/api/settings/get', 'settings'],
    ['/api/plugins/baibaoku/v1/settings/fast-get', 'settings'],
    ['/api/chats/get', 'chat'],
    ['/api/chats/group/get', 'chat'],
]);
let observer;
const pluginFile = fileURLToPath(import.meta.url);
const originalFile = readFileSync(pluginFile);
const standardInstall = pluginFile === resolve('plugins', 'st-read-delta.mjs');

// ---------------------------------------------------------------------------
// Early client source. From 1.4.0 the browser side lives in the frontend
// extension as early-client.js, so most improvements ship as a frontend
// update. The copy embedded below is only a fallback for users whose
// extension is missing or older. Each user gets the client from their own
// extension folder; global extensions are checked next.
// ---------------------------------------------------------------------------
const PROTOCOL = 1;
const CLIENT_MARK = 'ST Read Delta early client';
const clientCache = new Map();
function readClient(file) {
    let stat;
    try { stat = statSync(file); } catch { return null; }
    const cached = clientCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.text;
    let text = null;
    try {
        const raw = readFileSync(file, 'utf8');
        const head = raw.slice(0, 400);
        if (head.includes(CLIENT_MARK) && head.includes('protocol ' + PROTOCOL) && raw.length < 512 * 1024) text = raw;
    } catch { /* unreadable */ }
    clientCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, text });
    return text;
}
function findExtensionClient(req) {
    const dirs = [req.user?.directories?.extensions, resolve('public/scripts/extensions/third-party')].filter(Boolean);
    for (const dir of dirs) {
        let names;
        try { names = readdirSync(dir); } catch { continue; }
        for (const name of names) {
            const text = readClient(join(dir, name, 'early-client.js'));
            if (text) return text;
        }
    }
    return null;
}
function scriptTag(source, code) {
    return '<script id="st-read-delta" data-source="' + source + '">\n' + code.replace(/<\/script/gi, '<\\/script') + '\n</script>\n';
}

// The host serves the home page through sendFile after its redirect checks.
// Modify only this response. The file and any existing bridge stay intact.
function attachHome(req, res, sendFile, fallback) {
    res.sendFile = function (file, options, callback) {
        if (file !== 'index.html' || !options?.root || callback) {
            return sendFile.apply(this, arguments);
        }
        const original = () => sendFile.call(this, file, options);
        readFile(join(options.root, file), 'utf8', (err, html) => {
            if (res.destroyed || res.headersSent) return;
            if (!observer || err || html.includes('/st-read-delta.js') || html.includes('id="st-read-delta"')) {
                return original();
            }
            const marker = /<script\b|<\/head\s*>/i;
            if (!marker.test(html)) return original();
            const fromExtension = findExtensionClient(req);
            const script = fromExtension ? scriptTag('extension', fromExtension) : scriptTag('server', fallback);
            res.set('Cache-Control', 'private, no-cache');
            res.type('html').send(html.replace(marker, tag => script + tag));
        });
        return this;
    };
}

function snapshotUsage() {
    const usage = { settings: 0, chat: 0, count: snapshots.size };
    for (const item of snapshots.values()) usage[item.kind] += item.bytes.length;
    return usage;
}

export async function init(router) {
    if (observer) return;
    loadConfig();
    const fallback = '(function () {\n' + crc32.toString() + '\n(' + browserClient.toString() + ')();\n})();';
    const apps = new WeakMap();
    let attached = false;
    router.get('/status', (req, res) => res.set('Cache-Control', 'no-store').json({
        id: info.id, version: VERSION, protocol: PROTOCOL, attached: attached && !!observer, installed: !!observer,
        canUninstall: standardInstall && !!req.user.profile.admin,
        limits: { settingsMB: maxBody.settings / MiB, chatMB: maxBody.chat / MiB },
        stats: req.user.profile.admin ? { ...stats, memory: snapshotUsage() } : undefined,
    }));
    router.post('/uninstall', async (req, res) => {
        if (!req.user.profile.admin) return res.status(403).json({ error: '需要酒馆管理员卸载服务端组件。' });
        if (!standardInstall || req.body?.confirm !== info.id) {
            return res.status(409).json({ error: '请确认当前加载的是标准单文件服务端插件。' });
        }
        if (!observer) return res.json({ removed: true });
        // Only remove the exact file loaded at startup, never a replacement.
        try {
            if (!readFileSync(pluginFile).equals(originalFile)) {
                return res.status(409).json({ error: '服务端文件已更换，请重启酒馆后再卸载。' });
            }
            unlinkSync(pluginFile);
        } catch (error) {
            if (error.code !== 'ENOENT') {
                console.error('[st-read-delta] uninstall:', error);
                return res.status(500).json({ error: '无法移除服务端文件，请检查 plugins 目录的写入权限。' });
            }
        }
        await exit();
        res.json({ removed: true });
    });
    observer = ({ request: req, response: res, server }) => {
        const path = req.url.split('?', 1)[0];
        const home = req.method === 'GET' && path === '/';
        const kind = routes.get(path);
        if (!home && !(req.method === 'POST' && kind && req.headers['x-st-read-base'])) return;

        // Identify only the Express app which mounted this exact plugin router.
        // Never patch the global Express prototype or other HTTP servers.
        let app = apps.get(server);
        if (!app) {
            app = server.listeners('request').find(fn =>
                fn._router?.stack?.some(layer => layer.handle === router));
            if (!app) return;
            apps.set(server, app);
            attached = true;
        }
        if (home) attachHome(req, res, app.response.sendFile, fallback);
        else attachDelta(req, res, app.response.send, path, kind);
    };
    start.subscribe(observer);
    console.log(`[st-read-delta] ${VERSION} loaded (settings ≤ ${maxBody.settings / MiB} MB, chat ≤ ${maxBody.chat / MiB} MB)`);
}

export async function exit() {
    if (observer) start.unsubscribe(observer);
    observer = undefined;
    clearSnapshots();
}

// ---------------------------------------------------------------------------
// Browser client. Serialized with toString() and injected into index.html
// before SillyTavern's own scripts, so it sees the very first settings read.
// Runs inside a wrapper that also defines crc32().
// ---------------------------------------------------------------------------
function browserClient() {
    'use strict';
    const raw = window.fetch.bind(window);
    const routes = new Map([
        ['/api/plugins/baibaoku/v1/settings/fast-get', 'settings'],
        ['/api/settings/get', 'settings'],
        ['/api/chats/get', 'chat'],
        ['/api/chats/group/get', 'chat'],
    ]);
    // Reads that change nothing on the server, so resending them after a
    // dropped connection is safe. Saves are never retried.
    const idempotent = new Set([
        ...routes.keys(),
        '/api/characters/all',
        '/api/characters/get',
        '/api/plugins/baibaoku/v1/characters/fast-all',
        '/api/chats/recent',
        '/api/plugins/baibaoku/v1/chats/fast-recent',
    ]);
    const slots = { settings: 1, chat: 4 };
    const dbName = 'st-read-delta';
    const store = 'bases';
    const warn = error => console.warn('[read-delta]', error?.message || error);
    const state = window.stReadDelta = { version: '1.4.0', storage: 'indexeddb', active: true, entries: [], retries: 0, bypass: false };
    // SillyTavern activates extensions one after another and logs each start.
    // Recording those moments shows how long each extension takes to load.
    state.extTimes = [];
    try {
        const debug = console.debug;
        console.debug = function (...args) {
            if (args[0] === 'Activating extension' && state.extTimes.length < 500) {
                state.extTimes.push([String(args[1]), performance.now()]);
            }
            return debug.apply(this, args);
        };
    } catch { /* leave console alone */ }
    // SillyTavern makes 300+ requests on startup; keep timing data for all of them.
    try { performance.setResourceTimingBufferSize(3000); } catch { /* unsupported */ }
    // Speed test baseline: one page load with no acceleration at all.
    try {
        if (localStorage.getItem('st-read-delta.bypass-next')) {
            localStorage.removeItem('st-read-delta.bypass-next');
            state.bypass = true;
            state.active = false;
        }
    } catch { /* storage unavailable */ }
    // Parallel preload: ask the browser to start every program file that the
    // last visit needed right now, instead of discovering them one import at a
    // time. Uses the normal HTTP cache, so nothing extra is stored and files
    // are still revalidated as usual.
    state.preloaded = 0;
    try {
        const list = state.active && localStorage.getItem('st-read-delta.preload-pref') !== 'off'
            ? JSON.parse(localStorage.getItem('st-read-delta.preload') || '[]') : [];
        if (Array.isArray(list) && list.length) {
            const head = document.head || document.documentElement;
            const frag = document.createDocumentFragment();
            for (const item of list.slice(0, 1200)) {
                if (!Array.isArray(item) || typeof item[0] !== 'string' || !item[0].startsWith('/')) continue;
                const link = document.createElement('link');
                if (item[1] === 's') {
                    link.rel = 'preload';
                    link.as = 'style';
                } else if (item[1] === 'f') {
                    link.rel = 'preload';
                    link.as = 'fetch';
                    link.crossOrigin = 'anonymous';
                } else {
                    link.rel = 'modulepreload';
                }
                link.href = item[0];
                frag.append(link);
                state.preloaded++;
            }
            head.append(frag);
        }
    } catch { /* preload is only a hint */ }
    let pendingSettings;
    let chatsInFlight = 0;
    let dbPromise;
    // Safari's IndexedDB can stall without firing success or error. Every
    // storage step is bounded; after one stall the page stops using storage.
    let storageBroken = false;

    function stop() {
        state.active = false;
        pendingSettings = undefined;
        dbPromise?.then(db => db.close(), () => {});
    }
    window.addEventListener('st-read-delta:stop', stop, { once: true });
    if ('BroadcastChannel' in window) {
        const channel = new BroadcastChannel('st-read-delta:uninstall');
        channel.onmessage = event => {
            if (event.data === 'server') stop();
        };
    }
    // 1.2.0 kept its base in Cache Storage. Drop it once; failures do not matter.
    try { if ('caches' in window) caches.delete('st-read-delta-v1').catch(() => {}); } catch { /* ignore */ }

    function report(entry) {
        entry.time = Date.now();
        state.entries.push(entry);
        if (state.entries.length > 50) state.entries.shift();
        window.dispatchEvent(new CustomEvent('st-read-delta:stat', { detail: entry }));
    }

    // ---- Network -------------------------------------------------------------
    const wait = ms => new Promise(ok => setTimeout(ok, ms));
    // Resend a read when the connection drops or the proxy reports the
    // backend as briefly unavailable (for example during a restart).
    async function net(input, init) {
        const delays = [700, 2000];
        for (let attempt = 0; ; attempt++) {
            try {
                const response = await raw(input, init);
                if (attempt < delays.length && [502, 503, 504].includes(response.status)) {
                    throw Object.assign(new Error('HTTP ' + response.status), { retryable: true });
                }
                return response;
            } catch (error) {
                const dropped = error?.retryable || error?.name === 'TypeError';
                if (!dropped || init?.signal?.aborted || attempt >= delays.length) throw error;
                state.retries++;
                report({ kind: 'net', mode: 'retry', path: String(input), reason: error.message });
                warn(`${input}: ${error.message}, retry ${attempt + 1}`);
                await wait(delays[attempt]);
            }
        }
    }

    // ---- IndexedDB -----------------------------------------------------------
    function within(promise, ms, label) {
        let timer;
        return Promise.race([
            promise,
            new Promise((_, fail) => { timer = setTimeout(() => fail(new Error(label + ' timed out')), ms); }),
        ]).finally(() => clearTimeout(timer));
    }
    function request(req) {
        return new Promise((ok, fail) => {
            req.onsuccess = () => ok(req.result);
            req.onerror = () => fail(req.error);
        });
    }
    function done(tx) {
        return new Promise((ok, fail) => {
            tx.oncomplete = ok;
            tx.onerror = () => fail(tx.error);
            tx.onabort = () => fail(tx.error || new Error('aborted'));
        });
    }
    function open() {
        if (!dbPromise) {
            dbPromise = new Promise((ok, fail) => {
                if (!('indexedDB' in window)) throw new Error('IndexedDB unavailable');
                const req = indexedDB.open(dbName, 1);
                req.onupgradeneeded = () => {
                    req.result.createObjectStore(store, { keyPath: 'key' });
                    req.result.createObjectStore('used');
                };
                req.onsuccess = () => {
                    const db = req.result;
                    // Let the uninstaller (or another tab) delete the database.
                    db.onversionchange = () => db.close();
                    ok(db);
                };
                req.onerror = () => fail(req.error);
                req.onblocked = () => fail(new Error('IndexedDB blocked'));
            });
            dbPromise.catch(() => { dbPromise = undefined; });
        }
        return dbPromise;
    }
    async function load(key) {
        const db = await open();
        const item = await request(db.transaction(store).objectStore(store).get(key));
        if (!item) return item;
        // 1.3.0 kept a Blob. Blobs read back from IndexedDB can fail in Safari,
        // so bodies are kept as ArrayBuffer from 1.3.1 on.
        if (!item.data && item.blob) item.data = await item.blob.arrayBuffer();
        if (!(item.data instanceof ArrayBuffer)) return undefined;
        return item;
    }
    // Mark a slot as recently used without rewriting its body.
    async function use(key) {
        if (!state.active || storageBroken) return;
        const db = await within(open(), 3000, 'IndexedDB open');
        const tx = db.transaction('used', 'readwrite');
        tx.objectStore('used').put(Date.now(), key);
        await within(done(tx), 5000, 'IndexedDB write');
    }
    async function save(key, kind, version, data) {
        if (!state.active || storageBroken) return;
        const db = await within(open(), 3000, 'IndexedDB open');
        const tx = db.transaction([store, 'used'], 'readwrite');
        const os = tx.objectStore(store);
        const used = tx.objectStore('used');
        os.put({ key, kind, version, data, size: data.byteLength });
        used.put(Date.now(), key);
        const [all, keys, times] = await Promise.all([
            request(os.getAll()), request(used.getAllKeys()), request(used.getAll()),
        ]);
        const when = new Map(keys.map((k, i) => [k, times[i]]));
        all.filter(item => item.kind === kind)
            .sort((a, b) => (when.get(b.key) || 0) - (when.get(a.key) || 0))
            .slice(slots[kind])
            .forEach(item => { os.delete(item.key); used.delete(item.key); });
        await within(done(tx), 15000, 'IndexedDB write');
    }

    // ---- Delta ---------------------------------------------------------------
    function restore(base, [before, after, plan]) {
        if (before !== base.byteLength) throw new Error('Base size mismatch');
        const body = new Uint8Array(after);
        let at = 0;
        for (const part of plan) {
            let piece;
            if (Array.isArray(part)) {
                const [start, length] = part;
                if (start < 0 || length <= 0 || start + length > before) throw new Error('Invalid copy range');
                piece = new Uint8Array(base, start, length);
            } else if (Uint8Array.fromBase64) {
                piece = Uint8Array.fromBase64(part);
            } else {
                const text = atob(part);
                piece = new Uint8Array(text.length);
                for (let i = 0; i < piece.length; i++) piece[i] = text.charCodeAt(i);
            }
            if (at + piece.length > after) throw new Error('Delta too long');
            body.set(piece, at);
            at += piece.length;
        }
        if (at !== after) throw new Error('Incomplete delta');
        return body;
    }

    async function read(input, init, kind, fresh = '') {
        const key = input + '\n' + init.body;
        let saved;
        if (storageBroken) {
            report({ kind, mode: 'off', reason: 'storage' });
            return net(input, init);
        }
        if (!fresh) {
            try {
                saved = await within(load(key), 2000, 'IndexedDB read');
            } catch (error) {
                storageBroken = true;
                warn(error);
                report({ kind, mode: 'off', reason: 'storage', detail: error.message });
                return net(input, init);
            }
        }
        const headers = new Headers(init.headers);
        headers.set('X-ST-Read-Base', saved?.version || 'new');
        const started = performance.now();
        const response = await net(input, { ...init, headers });
        if (response.status !== 200) return response;
        const id = response.headers.get('X-ST-Read-Delta');
        const next = response.headers.get('X-ST-Read-Version');
        const size = Number(response.headers.get('X-ST-Read-Size'));
        const skipped = response.headers.get('X-ST-Read-Skip');
        if (id) {
            try {
                if (!saved || id !== saved.version) throw new Error('Unexpected base version');
                const text = await response.text();
                const body = restore(saved.data, JSON.parse(text));
                const crc = response.headers.get('X-ST-Read-Crc');
                if (crc && crc32(body) !== Number(crc)) throw new Error('Checksum mismatch');
                (next && next !== saved.version ? save(key, kind, next, body.buffer) : use(key)).catch(error => {
                    storageBroken = true;
                    warn(error);
                });
                report({ kind, mode: 'delta', full: body.length, sent: text.length, ms: performance.now() - started });
                const result = new Headers(response.headers);
                for (const name of ['content-encoding', 'content-length', 'etag', 'x-st-read-delta']) result.delete(name);
                result.set('Content-Type', 'application/json; charset=utf-8');
                return new Response(body, { status: 200, headers: result });
            } catch (error) {
                if (init.signal?.aborted) throw error;
                warn(error);
                // Ask for a full copy that also becomes the new base.
                return read(input, init, kind, error.message);
            }
        }
        if (skipped) {
            const [reason, ...rest] = skipped.split(';').map(x => x.trim());
            const info = Object.fromEntries(rest.map(x => x.split('=')));
            report({ kind, mode: 'skip', reason, full: Number(info.size) || 0, limit: Number(info.limit) || 0 });
        } else if (next && state.active) {
            response.clone().arrayBuffer().then(data => {
                if (data.byteLength !== size) throw new Error('Incomplete base');
                return save(key, kind, next, data);
            }).catch(error => {
                if (/timed out/.test(error?.message)) storageBroken = true;
                warn(error);
            });
            const reason = fresh ? 'fallback' : saved ? 'expired' : 'first';
            report({ kind, mode: 'full', reason, detail: fresh || undefined, full: size, sent: size, ms: performance.now() - started });
        } else if (!next) {
            report({ kind, mode: 'off', reason: 'no-server' });
        }
        return response;
    }

    // Chat search loads many chats at once. Those reads are not worth caching
    // and would push the open chat out of the store, so they pass straight through.
    function readChat(input, init) {
        if (chatsInFlight >= 2) return net(input, init);
        chatsInFlight++;
        return read(input, init, 'chat').finally(() => { chatsInFlight--; });
    }

    // The early bridge can start its prefetch while the main read is starting.
    // Share only identical, concurrent reads, never a completed response.
    function readSettings(input, init) {
        const key = JSON.stringify([input, init.body, [...new Headers(init.headers)], init.credentials, init.cache, init.mode]);
        if (pendingSettings?.key === key) return pendingSettings.promise.then(r => r.clone());
        const promise = read(input, init, 'settings').finally(() => {
            if (pendingSettings?.promise === promise) pendingSettings = undefined;
        });
        pendingSettings = { key, promise };
        // Let queued clones run before the first caller consumes the body.
        return promise.then(r => r);
    }

    window.fetch = function (input, init) {
        if (state.active && typeof input === 'string' && idempotent.has(input)) {
            const method = (init?.method || 'GET').toUpperCase();
            const kind = routes.get(input);
            if (method === 'POST' && typeof init.body === 'string') {
                if (kind === 'settings' && !init.signal) return readSettings(input, init);
                if (kind === 'chat') return readChat(input, init);
                return net(input, init);
            }
        }
        return raw(input, init);
    };
}
