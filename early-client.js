// ST Read Delta early client 1.4.0 · protocol 1
// 由服务端组件读取后内联进酒馆首页，在酒馆自身脚本之前运行。
// 修改这个文件只需更新前端扩展；协议号变化时才需要同时更新服务端。
(function () {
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
(function browserClient() {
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
})();
})();
