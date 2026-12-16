import { getRequestHeaders, isGenerating, active_character, active_group } from '/script.js';
import { power_user } from '/scripts/power-user.js';
import { eventSource, event_types } from '/scripts/events.js';
import { openai_settings, openai_setting_names } from '/scripts/openai.js';

const VERSION = '1.4.0';
import { isAdmin } from '/scripts/user.js';
import { callGenericPopup, POPUP_RESULT, POPUP_TYPE } from '/scripts/popup.js';

const backend = '/api/plugins/st-read-delta';
const pref = 'st-read-delta.merge';
const reads = new Map([
    ['/api/settings/get', '设置'],
    ['/api/plugins/baibaoku/v1/settings/fast-get', '设置'],
    ['/api/chats/get', '单人聊天'],
    ['/api/chats/group/get', '群聊'],
    ['/api/characters/get', '角色卡'],
    ['/api/characters/all', '角色列表'],
    ['/api/plugins/baibaoku/v1/characters/fast-all', '角色列表'],
    ['/api/chats/recent', '最近聊天'],
    ['/api/plugins/baibaoku/v1/chats/fast-recent', '最近聊天'],
]);

async function uninstallPlan() {
    const match = new URL(import.meta.url).pathname.match(/^\/scripts\/extensions\/third-party\/([^/]+)\/index\.js$/);
    if (!match) throw new Error('无法识别当前扩展的安装位置，未执行卸载。');
    const extensionName = decodeURIComponent(match[1]);
    const [list, status] = await Promise.all([
        fetch('/api/extensions/discover', { cache: 'no-store' }),
        fetch(backend + '/status', { cache: 'no-store' }),
    ]);
    if (!list.ok) throw new Error('读取酒馆扩展列表失败，请重试。');
    const item = (await list.json()).find(e => e.name === 'third-party/' + extensionName);
    if (!item || !['local', 'global'].includes(item.type)) throw new Error('未找到当前扩展，请刷新页面。');
    const global = item.type === 'global';
    if (global && !isAdmin()) throw new Error('当前扩展为全局安装，请由酒馆管理员卸载。');
    if (!status.ok && status.status !== 404) throw new Error('无法确认服务端组件状态，请重试。');
    const server = status.ok ? await status.json() : null;
    const removeServer = server?.id === 'st-read-delta' && server.installed && server.canUninstall;
    let retained = '';
    if (document.querySelector('script[src="/st-read-delta.js"]')) {
        retained = '现有源码补丁独立安装，将保留。';
    } else if (server && server.installed !== false && !removeServer) {
        retained = !isAdmin() ? '共享服务端仅管理员可以移除，本次将保留。'
            : '旧版或非标准安装的服务端将保留。如需一起卸载，请先更新为 1.4.0 单文件版并重启。';
    }
    return { extensionName, global, removeServer, retained };
}

function clearDatabase() {
    if (!('indexedDB' in window)) return Promise.resolve();
    return new Promise(resolve => {
        const req = indexedDB.deleteDatabase('st-read-delta');
        req.onsuccess = req.onerror = () => resolve();
        // Another tab may still hold it open; it closes on versionchange.
        req.onblocked = () => setTimeout(resolve, 1500);
    });
}

async function removeServerPlugin() {
    const result = await fetch(backend + '/uninstall', {
        method: 'POST', headers: getRequestHeaders(), body: JSON.stringify({ confirm: 'st-read-delta' }),
    });
    const data = await result.json();
    if (!result.ok || !data.removed) throw new Error(data.error || '服务端卸载失败。');
}

function start() {
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host || document.getElementById('st-rd-panel')) return;
    const panel = document.createElement('div');
    panel.id = 'st-rd-panel';
    panel.className = 'extension_container';
    panel.innerHTML = `
      <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
          <b>酒馆读取加速</b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
          <div class="rd-body">
          <div class="rd-hero">
            <div class="rd-status" data-status><i class="rd-dot"></i><b data-mode></b></div>
            <span class="rd-version">v${VERSION}</span>
          </div>
          <small class="rd-muted" data-hint></small>

          <div class="rd-stats">
            <div class="rd-stat"><span>本页节省流量</span><b data-saved>—</b></div>
            <div class="rd-stat"><span>本次打开用时</span><b data-ready-time>—</b></div>
            <div class="rd-stat"><span>合并重复请求</span><b data-count>0 次</b></div>
            <div class="rd-stat" data-retry-row hidden><span>断线自动重试</span><b data-retries>0 次</b></div>
          </div>

          <div class="rd-card">
            <label class="checkbox_label"><input type="checkbox" data-merge>合并同时发出的相同读取请求</label>
            <label class="checkbox_label"><input type="checkbox" data-prefetch>打开酒馆时提前加载上次的聊天</label>
            <small class="rd-muted" data-prefetch-hint></small>
            <label class="checkbox_label"><input type="checkbox" data-preload>并行预加载程序文件</label>
            <small class="rd-muted" data-preload-hint></small>
          </div>

          <div class="rd-card" data-delta-box hidden>
            <div class="rd-card-title"><i class="fa-solid fa-bolt"></i>增量传输</div>
            <div class="rd-row rd-heading"><span>类型</span><span>完整大小</span><span>实际传输</span></div>
            <div data-deltas></div>
            <small class="rd-muted">实际传输按压缩前计算，网络上的真实流量通常还会更小。</small>
          </div>

          <div class="rd-card">
            <div class="rd-card-title"><i class="fa-solid fa-arrow-down"></i>最近读取</div>
            <div class="rd-row rd-heading"><span>类型</span><span>下载量</span><span>耗时</span></div>
            <div data-entries></div>
            <small class="rd-muted">每类最近一次请求的压缩后大小和耗时，不包含页面渲染。</small>
          </div>

          <details class="rd-card rd-fold" data-speed-box>
            <summary><i class="fa-solid fa-gauge-high"></i>测速记录<span>每次打开花了多久</span></summary>
            <div class="rd-mode"><span>本次打开方式</span><b data-speed-mode></b></div>
            <div data-speed-phases><small class="rd-muted">等待酒馆加载完成…</small></div>
            <div data-speed-summary></div>
            <div data-speed-list></div>
            <div class="rd-buttons">
              <button type="button" class="menu_button" data-speed-plain>下次打开不加速（对照）</button>
              <button type="button" class="menu_button" data-speed-clear>清空记录</button>
            </div>
            <small class="rd-muted" data-speed-hint>想看加速效果，请在同一时间段里交替测试：点「下次打开不加速」后刷新一次，再正常刷新一次，重复几轮。网速随时在变，隔几个小时的数据不好直接比较。</small>
          </details>

          <details class="rd-card rd-fold" data-health-box>
            <summary><i class="fa-solid fa-stethoscope"></i>体检<span>看看是什么拖慢了加载</span></summary>
            <p class="rd-muted">列出最占空间的预设、扩展数据和角色卡。它们越大，每次打开酒馆要下载的就越多。</p>
            <button type="button" class="menu_button" data-health-run>开始体检</button>
            <div data-health></div>
          </details>

          <details class="rd-card rd-fold">
            <summary><i class="fa-solid fa-server"></i>服务端组件<span>开启跨刷新增量传输</span></summary>
            <p>由服务器管理员在服务器上运行下面这一行即可。脚本会自己找到酒馆目录，复制服务端文件、打开 <span class="rd-code">enableServerPlugins</span> 并自动重启酒馆。完成后从首页重新打开。</p>
            <div class="rd-cmd" data-install-cmd></div>
            <div class="rd-buttons">
              <button type="button" class="menu_button" data-copy-admin>复制给服务器管理员</button>
              <a class="menu_button" data-download download="st-read-delta.mjs">下载服务端文件</a>
            </div>
            <small class="rd-muted" data-copy-result></small>
            <textarea data-copy-fallback class="text_pole" rows="8" readonly hidden></textarea>
            <p class="rd-muted">也可以手动安装：把服务端文件放进酒馆根目录的 <span class="rd-code">plugins/</span>，在 <span class="rd-code">config.yaml</span> 设置 <span class="rd-code">enableServerPlugins: true</span>，重启后刷新首页。HTTP 和 HTTPS 访问都可以使用。</p>
          </details>

          <div class="rd-footer">
            <button type="button" data-uninstall class="menu_button menu_button_icon">
              <i class="fa-solid fa-trash-can" aria-hidden="true"></i>一键完整卸载
            </button>
            <small role="status" class="rd-muted" data-result>移除本扩展及其专用缓存，不删除聊天、预设或其他扩展。</small>
          </div>
          </div>
        </div>
      </div>`;
    host.append(panel);
    const el = name => panel.querySelector('[data-' + name + ']');
    el('download').href = new URL('./server/st-read-delta.mjs', import.meta.url).href;
    const folder = decodeURIComponent((new URL(import.meta.url).pathname.match(/\/third-party\/([^/]+)\//) || [])[1] || 'ST-Read-Delta');
    let localCmd = 'cd 酒馆目录 && bash data/*/extensions/' + folder + '/install.sh';
    let remoteCmd = '';
    let repoPage = '';
    const showCmd = () => { el('install-cmd').textContent = remoteCmd || localCmd; };
    showCmd();
    (async () => {
        const list = await fetch('/api/extensions/discover', { cache: 'no-store' }).then(r => r.ok ? r.json() : []);
        const global = list.find(e => e.name === 'third-party/' + folder)?.type === 'global';
        if (global) localCmd = 'cd 酒馆目录 && bash public/scripts/extensions/third-party/' + folder + '/install.sh';
        const info = await fetch('/api/extensions/version', {
            method: 'POST', headers: getRequestHeaders(), body: JSON.stringify({ extensionName: folder, global }),
        }).then(r => r.ok ? r.json() : {});
        const m = String(info.remoteUrl || '').match(/github\.com[/:]([^/]+)\/([^/.]+?)(?:\.git)?\/?$/);
        if (m) {
            const repo = m[1] + '/' + m[2];
            const branch = info.currentBranchName || 'main';
            repoPage = 'https://github.com/' + repo;
            remoteCmd = 'curl -fsSL https://raw.githubusercontent.com/' + repo + '/' + branch + '/install.sh | RD_REPO=' + repo +
                (branch !== 'main' ? ' RD_BRANCH=' + branch : '') + ' bash';
        }
        showCmd();
    })().catch(() => {});
    el('copy-admin').addEventListener('click', async () => {
        const text = [
            '你好，我想在酒馆里启用「酒馆读取加速」的服务端组件，麻烦在服务器上运行下面这一行：',
            '',
            remoteCmd || localCmd,
            '',
            '脚本会自动找到酒馆目录，把插件文件复制到 plugins/，把 config.yaml 的 enableServerPlugins 设为 true（会先备份原文件），然后重启酒馆。不会改动聊天、设置和角色卡。插件运行时不访问外网，服务器内存占用视聊天大小一般为几十 MB。卸载时删除 plugins/st-read-delta.mjs 并重启即可。',
            ...(remoteCmd ? ['', '如果服务器访问不了 GitHub，可以改为运行：', localCmd] : []),
            ...(repoPage ? ['', '项目说明：' + repoPage] : []),
        ].join('\n');
        try {
            await navigator.clipboard.writeText(text);
            el('copy-result').textContent = '已复制，可以直接发给服务器管理员。';
        } catch {
            const box = el('copy-fallback');
            box.hidden = false;
            box.value = text;
            box.select();
            el('copy-result').textContent = '浏览器不允许自动复制，请在下面的框里长按全选后复制。';
        }
    });
    const early = document.querySelector('script#st-read-delta, script[src="/st-read-delta.js"]');
    const client = window.stReadDelta;
    const available = 'indexedDB' in window;
    el('mode').textContent = early && available ? (client?.bypass ? '本次未加速（对照测试）' : '加速已开启') : '前端模式';
    el('status').dataset.state = !early || !available ? 'idle' : client?.bypass ? 'idle' : !client || early.dataset.source !== 'extension' ? 'warn' : 'ok';
    el('hint').textContent = !early
        ? '当前可合并并发读取。跨刷新增量传输需要服务端插件。'
        : !available ? '浏览器不支持 IndexedDB，无法缓存增量基准。'
        : !client ? '检测到旧版服务端，建议更新服务端：支持 HTTP、群聊、多聊天缓存和断线重试。'
        : early.dataset.source !== 'extension' ? '启动脚本来自服务端内置的 ' + client.version + '。服务端更新到 1.4.0 后会改用前端扩展里的版本，之后大部分更新只需更新前端。'
        : '首次完整下载，之后每次只传变化部分。下方开关只控制前端请求合并。';

    const pending = new Map();
    const toggle = el('merge');
    let count = 0;
    try { toggle.checked = localStorage.getItem(pref) !== 'off'; }
    catch { toggle.checked = true; }
    toggle.addEventListener('change', () => {
        pending.clear();
        try { localStorage.setItem(pref, toggle.checked ? 'on' : 'off'); }
        catch { el('hint').textContent = '无法保存浏览器偏好，本次开关仅在当前页面生效。'; }
    });
    const raw = window.fetch.bind(window);
    // Speed-test baseline: the early client consumes the flag when present.
    let bypass = !!client?.bypass;
    if (!client) {
        try {
            if (localStorage.getItem('st-read-delta.bypass-next')) {
                localStorage.removeItem('st-read-delta.bypass-next');
                bypass = true;
            }
        } catch { /* ignore */ }
    }
    let stopped = bypass;
    let retries = 0;
    function showRetries() {
        el('retry-row').hidden = false;
        el('retries').textContent = retries + ' 次';
    }
    // Without the early client (no server plugin) the panel retries dropped
    // reads itself. With it, the early client already does, so never twice.
    async function send(input, init) {
        if (client) return raw(input, init);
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
                retries++;
                showRetries();
                console.warn('[read-delta]', input + ':', error.message, 'retry', attempt + 1);
                await new Promise(ok => setTimeout(ok, delays[attempt]));
            }
        }
    }
    // ---- Prefetch of the last opened chat --------------------------------
    const chatRoutes = new Set(['/api/chats/get', '/api/chats/group/get']);
    const prefetchPref = 'st-read-delta.prefetch';
    const lastChatKey = 'st-read-delta.last-chat';
    const prefetched = new Map();
    const prefetchToggle = el('prefetch');
    const prefetchHint = text => { el('prefetch-hint').textContent = text; };
    try { prefetchToggle.checked = localStorage.getItem(prefetchPref) !== 'off'; } catch { prefetchToggle.checked = true; }
    prefetchToggle.addEventListener('change', () => {
        prefetched.clear();
        try { localStorage.setItem(prefetchPref, prefetchToggle.checked ? 'on' : 'off'); } catch { /* page only */ }
        prefetchHint(prefetchToggle.checked ? '下次打开酒馆时生效。' : '');
    });
    // Remember only the chat that is actually open, not chats read by search.
    function rememberChat(input, body) {
        try {
            const ctx = window.SillyTavern?.getContext?.();
            const b = JSON.parse(body);
            let entity;
            if (input === '/api/chats/get') {
                const ch = ctx?.characters?.[ctx.characterId];
                if (!ch || ch.avatar !== b.avatar_url || ch.chat !== b.file_name) return;
                entity = ch.avatar;
            } else {
                const g = ctx?.groups?.find(x => x.id === ctx.groupId);
                if (!g || g.chat_id !== b.id) return;
                entity = g.id;
            }
            localStorage.setItem(lastChatKey, JSON.stringify({ input, body, entity }));
        } catch { /* ignore */ }
    }

    window.fetch = function mergeReads(input, init) {
        if (stopped) return raw(input, init);
        const method = init?.method ?? input?.method ?? 'GET';
        if (method === 'GET' || method === 'HEAD') return raw(input, init);
        if (method !== 'POST' || !reads.has(input)) {
            // Never share an earlier read across a possible write.
            pending.clear();
            // A prefetched chat is dropped only when chats or characters change.
            const url = typeof input === 'string' ? input : String(input?.url || '');
            if (/^\/api\/chats\//.test(url) || /^\/api\/characters\/(edit|rename|delete|merge|import|create|duplicate)/.test(url)) {
                prefetched.clear();
            }
            return raw(input, init);
        }
        if (typeof init.body !== 'string') return raw(input, init);
        if (chatRoutes.has(input)) {
            rememberChat(input, init.body);
            const hit = prefetched.get(input + '\n' + init.body);
            if (hit && Date.now() - hit.time < 60000) {
                prefetched.delete(input + '\n' + init.body);
                prefetchHint('本次打开已提前加载上次的聊天。');
                return hit.promise.then(response => response.clone());
            }
        }
        if (!toggle.checked || init.signal) return send(input, init);
        const key = JSON.stringify([input, init.body, [...new Headers(init.headers)], init.credentials, init.mode, init.cache, init.redirect]);
        const inFlight = pending.get(key);
        if (inFlight) {
            count++;
            el('count').textContent = count + ' 次';
            return inFlight.then(response => response.clone());
        }
        const task = send(input, init).finally(() => {
            if (pending.get(key) === task) pending.delete(key);
        });
        pending.set(key, task);
        // Schedule the first consumer after the waiting response clones.
        return task.then(response => response);
    };

    // Start the download while SillyTavern is still loading the character list.
    // Only when SillyTavern will open that same chat by itself.
    (function prefetchLastChat() {
        if (!prefetchToggle.checked || bypass) return;
        if (!power_user.auto_load_chat) {
            prefetchHint('需要在「用户设置」中开启「自动加载上次的聊天」才会生效。');
            return;
        }
        let last;
        try { last = JSON.parse(localStorage.getItem(lastChatKey) || 'null'); } catch { last = null; }
        const entity = active_character || active_group;
        if (!last || !entity || last.entity !== entity || !chatRoutes.has(last.input)) return;
        const key = last.input + '\n' + last.body;
        const promise = window.fetch(last.input, {
            method: 'POST', headers: getRequestHeaders(), body: last.body, cache: 'no-cache',
        });
        prefetched.set(key, { promise, time: Date.now() });
        promise.catch(() => prefetched.delete(key));
        // Drop it if SillyTavern opens something else.
        setTimeout(() => prefetched.delete(key), 60000);
    })();

    const seenEntries = [];
    try { performance.setResourceTimingBufferSize(3000); } catch { /* unsupported */ }
    const rows = new Map();
    const format = n => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KiB' : (n / 1048576).toFixed(2) + ' MiB';
    const list = el('entries');
    list.textContent = '等待读取记录';
    function record(items) {
        for (const item of items) {
            const url = new URL(item.name);
            const label = reads.get(url.pathname);
            if (!label || url.origin !== location.origin) continue;
            if (!rows.size) list.replaceChildren();
            let row = rows.get(label);
            if (!row) {
                row = document.createElement('div');
                row.className = 'rd-row';
                row.innerHTML = '<span></span><span></span><span></span>';
                list.append(row);
                rows.set(label, row);
            }
            row.children[0].textContent = label;
            row.children[1].textContent = item.encodedBodySize ? format(item.encodedBodySize) : '—';
            row.children[2].textContent = (item.duration / 1000).toFixed(2) + ' 秒';
        }
    }
    let observer;
    if ('PerformanceObserver' in window) {
        observer = new PerformanceObserver(batch => {
            const items = batch.getEntries();
            seenEntries.push(...items);
            record(items);
        });
        observer.observe({ type: 'resource', buffered: true });
    } else {
        list.textContent = '当前浏览器无法显示网络计时';
    }

    const deltaRows = new Map();
    const deltaList = el('deltas');
    const kindLabel = { settings: '设置', chat: '聊天' };
    const modeLabel = { delta: '增量', full: '完整', skip: '未启用', off: '未启用' };
    let savedBytes = 0;
    function reasonText(entry) {
        switch (entry.mode === 'full' || entry.mode === 'skip' || entry.mode === 'off' ? entry.reason : '') {
            case 'first': return '首次下载，已建立基准，下次起走增量。';
            case 'expired': return '服务器重启过或快照已被淘汰，已重新建立基准。';
            case 'fallback': return '拼接校验未通过（' + (entry.detail || '未知原因') + '），已自动改为完整下载。';
            case 'small': return '小于 128 KiB，直接传输更快，不做增量。';
            case 'too-large': return '大小 ' + format(entry.full) + '，超过上限 ' + format(entry.limit) +
                '，未启用增量。可清理不用的预设，或在服务器 plugins/st-read-delta.json 里调高 ' +
                (entry.kind === 'settings' ? 'settingsLimitMB' : 'chatLimitMB') + '。';
            case 'binary': case 'not-json': case 'no-user': return '这次响应的格式不支持增量（' + entry.reason + '）。';
            case 'storage': return '浏览器存储没有响应，本页已暂停增量，直接正常加载。' + (entry.detail ? '（' + entry.detail + '）' : '');
            case 'no-server': return '服务端插件没有处理这次请求，可能已被移除或尚未重启。';
            default: return '';
        }
    }
    function showDelta(entry) {
        if (entry.mode === 'retry') {
            retries++;
            showRetries();
            return;
        }
        el('delta-box').hidden = false;
        if (entry.mode === 'delta') savedBytes += Math.max(0, entry.full - entry.sent);
        el('saved').textContent = format(savedBytes);
        let item = deltaRows.get(entry.kind);
        if (!item) {
            item = document.createElement('div');
            item.innerHTML = '<div class="rd-row"><span></span><span></span><span></span></div><small class="rd-reason"></small>';
            deltaList.append(item);
            deltaRows.set(entry.kind, item);
        }
        const row = item.firstElementChild;
        const pct = entry.full ? Math.round((1 - entry.sent / entry.full) * 1000) / 10 : 0;
        row.children[0].textContent = (kindLabel[entry.kind] || entry.kind) + ' · ' + (modeLabel[entry.mode] || entry.mode);
        row.children[1].textContent = entry.full ? format(entry.full) : '—';
        row.children[2].textContent = entry.mode === 'delta' ? format(entry.sent) + '（-' + pct + '%）'
            : entry.sent ? format(entry.sent) : '—';
        const reason = reasonText(entry);
        item.lastElementChild.textContent = reason;
        item.lastElementChild.hidden = !reason;
    }
    client?.entries.forEach(showDelta);
    const onStat = event => showDelta(event.detail);
    window.addEventListener('st-read-delta:stat', onStat);

    // ---- Speed log ----------------------------------------------------------
    const speedKey = 'st-read-delta.speed-log';
    const mode = bypass ? 'plain' : client ? 'accel' : 'front';
    const modeName = { accel: '加速', 'accel-full': '加速·首次', plain: '不加速', front: '仅前端' };
    el('speed-mode').textContent = modeName[mode] + (bypass ? '（对照测试）' : '');
    const marks = {};
    // Extension activation moments: from the early client, or from here on without it.
    const extTimes = client?.extTimes || [];
    if (!client?.extTimes) {
        try {
            const debug = console.debug;
            console.debug = function (...args) {
                if (args[0] === 'Activating extension' && extTimes.length < 500) extTimes.push([String(args[1]), performance.now()]);
                return debug.apply(this, args);
            };
        } catch { /* ignore */ }
    }
    const extNames = { 'third-party/JS-Slash-Runner': '酒馆助手', 'third-party/ST-BaiBai-Book': '柏宝书', 'third-party/ST-Read-Delta': '酒馆读取加速' };
    const extLabel = name => extNames[name] || name.replace(/^third-party\//, '');
    function extensionDurations() {
        const end = marks.extEnd || marks.apply || performance.now();
        return extTimes.map(([name, t], i) => ({ name: extLabel(name), size: Math.max(0, (extTimes[i + 1]?.[1] ?? end) - t) }));
    }
    function externalRequests() {
        const until = marks.ready || performance.now();
        const hosts = new Map();
        for (const e of [...performance.getEntriesByType('resource'), ...seenEntries]) {
            let url;
            try { url = new URL(e.name); } catch { continue; }
            if (url.origin === location.origin || e.startTime > until) continue;
            const h = hosts.get(url.host) || { name: url.host, count: 0, start: Infinity, end: 0, seen: new Set() };
            const id = e.name + '|' + e.startTime;
            if (h.seen.has(id)) continue;
            h.seen.add(id);
            h.count++;
            h.start = Math.min(h.start, e.startTime);
            h.end = Math.max(h.end, e.responseEnd || e.startTime);
            hosts.set(url.host, h);
        }
        return [...hosts.values()].map(h => ({ name: h.name + '（' + h.count + ' 个请求）', size: h.end - h.start }));
    }
    let speedRec = null;
    const sec = ms => (ms / 1000).toFixed(ms < 10000 ? 2 : 1) + ' 秒';
    const loadLog = () => { try { return JSON.parse(localStorage.getItem(speedKey) || '[]'); } catch { return []; } };
    const saveLog = log => { try { localStorage.setItem(speedKey, JSON.stringify(log.slice(0, 40))); } catch { /* full */ } };
    function resourceInfo() {
        const all = new Map();
        for (const e of [...performance.getEntriesByType('resource'), ...seenEntries]) all.set(e.name + '|' + e.startTime, e);
        const list = [...all.values()].filter(e => e.name.startsWith(location.origin));
        const path = e => new URL(e.name).pathname;
        const first = re => list.filter(e => re.test(path(e))).sort((a, b) => a.startTime - b.startTime)[0];
        const api = list.filter(e => path(e).startsWith('/api/'));
        const files = list.filter(e => !path(e).startsWith('/api/'));
        return {
            settings: first(/^\/api\/(settings\/get|plugins\/baibaoku\/v1\/settings\/fast-get)$/),
            chars: first(/^\/api\/(characters\/all|plugins\/baibaoku\/v1\/characters\/fast-all)$/),
            apiBytes: api.reduce((n, e) => n + (e.encodedBodySize || 0), 0),
            files: files.length,
        };
    }
    function finishRecord() {
        if (!marks.ready) return;
        const info = resourceInfo();
        speedRec ??= { at: Date.now(), mode };
        speedRec.ready = marks.ready;
        el('ready-time').textContent = sec(marks.ready);
        // An accelerated load that had no base yet is a full download; keep it out of the comparison.
        if (mode === 'accel') speedRec.mode = (client?.entries || []).some(e => e.mode === 'delta') ? 'accel' : 'accel-full';
        speedRec.chat = marks.chat || null;
        speedRec.apiBytes = info.apiBytes;
        speedRec.files = info.files;
        const s = info.settings;
        speedRec.phases = s ? {
            page: s.startTime,
            settings: s.responseEnd - s.startTime,
            apply: marks.apply ? Math.max(0, marks.apply - s.responseEnd) : null,
            init: marks.apply ? Math.max(0, marks.ready - marks.apply) : null,
            chars: info.chars ? info.chars.responseEnd - info.chars.startTime : null,
            chat: marks.chat && marks.chat > marks.ready ? marks.chat - marks.ready : null,
        } : null;
        const log = loadLog().filter(x => x.at !== speedRec.at);
        log.unshift(speedRec);
        saveLog(log);
        renderSpeed();
    }
    const median = values => {
        const v = values.slice().sort((a, b) => a - b);
        return v.length ? (v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2) : null;
    };
    function renderSpeed() {
        const phasesBox = el('speed-phases');
        if (speedRec?.phases) {
            const p = speedRec.phases;
            const rows = [
                ['加载页面和程序文件', p.page],
                ['下载设置', p.settings],
                ['应用设置、加载扩展', p.apply, (() => {
                    const slow = extensionDurations().sort((x, y) => y.size - x.size).filter(x => x.size >= 1000).slice(0, 3);
                    return slow.length ? '其中较慢：' + slow.map(x => x.name + ' ' + sec(x.size)).join('、') : '';
                })()],
                ['角色列表及其他初始化', p.init, p.chars !== null ? '其中角色列表 ' + sec(p.chars) : ''],
                ['自动打开上次的聊天', p.chat],
            ].filter(r => r[1] !== null && r[1] !== undefined);
            const end = speedRec.chat && speedRec.chat > speedRec.ready ? speedRec.chat : speedRec.ready;
            phasesBox.replaceChildren();
            for (const [label, ms, note] of rows) {
                const row = document.createElement('div');
                row.className = 'rd-phase';
                row.innerHTML = '<span></span><span class="rd-bar"><i></i></span><b></b>';
                row.children[0].textContent = label;
                row.querySelector('i').style.width = Math.max(1, Math.min(100, ms / end * 100)) + '%';
                row.children[2].textContent = sec(ms);
                if (note) row.title = note;
                phasesBox.append(row);
                if (note) {
                    const small = document.createElement('small');
                    small.className = 'rd-reason';
                    small.textContent = note;
                    phasesBox.append(small);
                }
            }
            const total = document.createElement('div');
            total.className = 'rd-total';
            const chips = [['可以使用', sec(speedRec.ready)]];
            if (speedRec.chat) chips.push(['聊天打开', sec(Math.max(speedRec.chat, speedRec.ready))]);
            chips.push(['下载数据', format(speedRec.apiBytes)]);
            for (const [label, value] of chips) {
                const chip = document.createElement('div');
                chip.innerHTML = '<span></span><b></b>';
                chip.children[0].textContent = label;
                chip.children[1].textContent = value;
                total.append(chip);
            }
            phasesBox.append(total);
        }
        const log = loadLog();
        const pick = m => log.filter(x => x.mode === m).slice(0, 10).map(x => x.ready);
        const a = median(pick('accel'));
        const b = median(pick('plain'));
        const summary = el('speed-summary');
        summary.className = 'rd-reason';
        if (a !== null && b !== null) {
            const diff = b - a;
            const verdict = Math.abs(diff) < b * 0.05 ? '基本相同（本地酒馆或网络很快时正常）'
                : diff > 0 ? '快了 ' + sec(diff) + '（' + Math.round(diff / b * 100) + '%）' : '慢了 ' + sec(-diff);
            summary.textContent = '加速 ' + sec(a) + '（' + pick('accel').length + ' 次中位数）· 不加速 ' + sec(b) + '（' + pick('plain').length + ' 次）· ' + verdict;
        } else {
            summary.textContent = log.length ? '再测几次「不加速」的对照，这里会显示平均快了多少。' : '';
        }
        const list = el('speed-list');
        list.replaceChildren();
        for (const x of log.slice(0, 8)) {
            const row = document.createElement('div');
            row.className = 'rd-row';
            row.innerHTML = '<span></span><span></span><span></span>';
            const d = new Date(x.at);
            const today = d.toDateString() === new Date().toDateString();
            row.children[0].textContent = (today ? '' : (d.getMonth() + 1) + '/' + d.getDate() + ' ') +
                String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ' ' + (modeName[x.mode] || x.mode);
            row.children[1].textContent = sec(x.ready) + (x.chat && x.chat > x.ready ? ' / ' + sec(x.chat) : '');
            row.children[2].textContent = format(x.apiBytes || 0);
            list.append(row);
        }
        if (log.length) {
            const head = document.createElement('div');
            head.className = 'rd-row rd-heading';
            head.innerHTML = '<span>最近几次</span><span>可用 / 聊天打开</span><span>数据</span>';
            list.prepend(head);
        }
    }
    // ---- Parallel preload list ---------------------------------------------
    const preloadToggle = el('preload');
    const preloadHint = text => { el('preload-hint').textContent = text; };
    try { preloadToggle.checked = localStorage.getItem('st-read-delta.preload-pref') !== 'off'; } catch { preloadToggle.checked = true; }
    preloadToggle.addEventListener('change', () => {
        try { localStorage.setItem('st-read-delta.preload-pref', preloadToggle.checked ? 'on' : 'off'); } catch { /* ignore */ }
        preloadHint(preloadToggle.checked ? '下次打开酒馆时生效。' : '已关闭，下次打开时不再预加载。');
    });
    if (!early) preloadHint('需要服务端组件才能在酒馆启动前开始预加载。');
    else if (bypass) preloadHint('本次是对照测试，没有预加载。');
    else if (client?.preloaded) preloadHint('本次提前并行加载了 ' + client.preloaded + ' 个程序文件。');
    else if (preloadToggle.checked) preloadHint('已记下本次用到的程序文件，下次打开时会并行预加载。');
    // Remember which module scripts and stylesheets this visit needed.
    function savePreloadList() {
        if (!early || bypass) return;
        try {
            const classic = new Set([...document.querySelectorAll('script[src]:not([type="module"])')].map(x => x.src));
            const kindOf = (url, initiator) => {
                const p = url.pathname;
                if (/\.m?js$/.test(p) && !classic.has(url.href) && ['script', 'other', 'link'].includes(initiator)) return 'm';
                if (/\.css$/.test(p) && ['link', 'css'].includes(initiator)) return 's';
                if (/\.html$/.test(p) && !url.search && ['xmlhttprequest', 'fetch', 'link'].includes(initiator)) return 'f';
                return null;
            };
            const seen = new Map();
            const all = [...performance.getEntriesByType('resource'), ...seenEntries].sort((a, b) => a.startTime - b.startTime);
            for (const e of all) {
                if (e.startTime > (marks.ready || Infinity)) continue;
                let url;
                try { url = new URL(e.name); } catch { continue; }
                if (url.origin !== location.origin || url.pathname.startsWith('/api/')) continue;
                const path = url.pathname + url.search;
                const kind = kindOf(url, e.initiatorType);
                if (kind && !seen.has(path)) seen.set(path, kind);
            }
            // Files served straight from a preload show up differently, so carry the
            // previous list over, except files of extensions that did not load this time.
            const active = extTimes.map(([name]) => '/scripts/extensions/' + name + '/');
            let previous = [];
            try { previous = JSON.parse(localStorage.getItem('st-read-delta.preload') || '[]'); } catch { previous = []; }
            for (const item of Array.isArray(previous) ? previous : []) {
                if (!Array.isArray(item) || seen.has(item[0])) continue;
                const inExtension = item[0].startsWith('/scripts/extensions/');
                if (!inExtension || active.some(prefix => item[0].startsWith(prefix))) seen.set(item[0], item[1]);
            }
            const list = [...seen].slice(0, 1200);
            if (list.length) localStorage.setItem('st-read-delta.preload', JSON.stringify(list));
        } catch { /* storage full or unavailable */ }
    }

    eventSource.on(event_types.SETTINGS_LOADED, () => { marks.apply ??= performance.now(); });
    eventSource.on(event_types.EXTENSION_SETTINGS_LOADED, () => { marks.extEnd ??= performance.now(); });
    eventSource.on(event_types.CHAT_LOADED, () => {
        if (marks.chat) return;
        if (marks.ready && performance.now() - marks.ready > 60000) return;
        marks.chat = performance.now();
        finishRecord();
    });
    eventSource.on(event_types.APP_READY, () => {
        if (marks.ready) return;
        marks.ready = performance.now();
        finishRecord();
        setTimeout(savePreloadList, 1500);
    });
    renderSpeed();
    el('speed-plain').addEventListener('click', () => {
        try { localStorage.setItem('st-read-delta.bypass-next', '1'); } catch { /* ignore */ }
        el('speed-hint').textContent = '已设置：现在刷新页面，这一次打开将完全不使用加速，作为对照。';
    });
    el('speed-clear').addEventListener('click', () => {
        saveLog(speedRec ? [speedRec] : []);
        renderSpeed();
    });

    // ---- Health check -------------------------------------------------------
    el('health-run').addEventListener('click', () => {
        const box = el('health');
        box.textContent = '正在统计…';
        setTimeout(() => {
            const size = value => {
                try { return new Blob([JSON.stringify(value) ?? '']).size; } catch { return 0; }
            };
            const ctx = window.SillyTavern?.getContext?.() || {};
            const sections = [];
            const presets = Object.entries(openai_setting_names || {})
                .map(([name, index]) => ({ name, size: size(openai_settings?.[index]) }));
            sections.push({
                title: '对话补全预设', items: presets,
                tip: '每次打开酒馆都会下载全部预设。不用的旧版本可以在预设下拉框里删除，或请管理员移出 OpenAI Settings 文件夹。',
            });
            const ext = Object.entries(ctx.extensionSettings || {}).map(([name, value]) => ({ name, size: size(value) }));
            sections.push({
                title: '扩展存在设置里的数据', items: ext,
                tip: '这些数据保存在设置文件里，会随设置一起下载。可以到对应扩展里清理不用的脚本、正则或记录。',
            });
            const chars = (ctx.characters || []).map(c => ({ name: c.name || c.avatar, size: size(c) }));
            const shallow = (ctx.characters || []).some(c => c.shallow);
            sections.push({
                title: '角色卡', items: chars,
                tip: shallow ? '已开启角色卡懒加载，这里是精简后的大小。'
                    : '启动时会下载所有角色卡的完整内容。角色卡很多或内嵌大世界书时，可请管理员在 config.yaml 开启 performance.lazyLoadCharacters。',
            });
            const extItems = extensionDurations();
            const extTotal = extItems.reduce((n, x) => n + x.size, 0);
            sections.unshift(
                {
                    title: '扩展加载用时', items: extItems, time: true, total: extTotal,
                    tip: extItems.length ? '酒馆按顺序一个个加载扩展，前一个没加载完，后面的都要等。不常用又很慢的扩展，可以在「管理扩展程序」里先关掉。'
                        : '没有记录到扩展加载过程（需要服务端组件，或本扩展加载得比较晚）。',
                },
                {
                    title: '连接外网的请求', items: externalRequests(), time: true, spanOnly: true,
                    tip: '这些是扩展或主题从外部网站下载的内容。国内访问 jsdelivr、GitHub 等网站时可能很慢，看看相关扩展能否换镜像或关闭对应功能。',
                },
            );
            box.replaceChildren();
            for (const section of sections) {
                const total = section.total ?? section.items.reduce((sum, item) => sum + item.size, 0);
                const show = section.time ? sec : format;
                const head = document.createElement('div');
                head.className = 'rd-mode';
                head.innerHTML = '<b></b><span></span>';
                head.children[0].textContent = section.title + '（' + section.items.length + ' 个）';
                head.children[1].textContent = section.spanOnly ? (section.items.length ? '' : '无') : '共 ' + show(total);
                box.append(head);
                for (const item of section.items.sort((a, b) => b.size - a.size).slice(0, 5)) {
                    const row = document.createElement('div');
                    row.className = 'rd-row rd-health-row';
                    row.innerHTML = '<span></span><span></span>';
                    row.children[0].textContent = item.name;
                    row.children[1].textContent = show(item.size);
                    box.append(row);
                }
                const tip = document.createElement('small');
                tip.className = 'rd-reason';
                tip.textContent = section.tip;
                box.append(tip);
            }
        }, 30);
    });

    const button = el('uninstall');
    const result = el('result');
    const channel = 'BroadcastChannel' in window ? new BroadcastChannel('st-read-delta:uninstall') : null;
    function stopPanel() {
        stopped = true;
        observer?.disconnect();
        window.removeEventListener('st-read-delta:stat', onStat);
        pending.clear();
        toggle.disabled = true;
        button.disabled = true;
        result.textContent = '扩展已卸载，刷新后面板将消失。';
    }
    if (channel) channel.onmessage = event => {
        if (event.data === import.meta.url) stopPanel();
    };
    button.addEventListener('click', async () => {
        button.disabled = true;
        const done = [];
        try {
            if (isGenerating()) throw new Error('正在生成回复，请等生成和保存完成后再卸载。');
            result.textContent = '正在确认安装范围…';
            const plan = await uninstallPlan();
            const scope = plan.global ? '全局前端扩展（影响所有用户）' : '当前账号的前端扩展';
            const prompt = [
                '<h3>卸载酒馆读取加速？</h3>',
                '将移除' + scope + '，并清除当前浏览器中本扩展的缓存和开关偏好。',
                plan.removeServer ? '<b>同时移除服务端组件并停止增量传输，影响此酒馆的所有用户。</b>' : '',
                plan.retained,
                '不删除聊天、预设、脚本或其他扩展。请先保存草稿，完成后页面将刷新。',
            ].filter(Boolean).join('<br><br>');
            const answer = await callGenericPopup(prompt, POPUP_TYPE.CONFIRM, '', {
                okButton: plan.retained ? '确认卸载前端' : '确认卸载', cancelButton: '取消',
            });
            if (answer !== POPUP_RESULT.AFFIRMATIVE) {
                result.textContent = '已取消，未做任何更改。';
                return;
            }
            if (isGenerating()) throw new Error('正在生成回复，请稍后再试。');
            result.textContent = '正在卸载…';
            if (plan.removeServer) {
                await removeServerPlugin();
                done.push('服务端已移除');
                window.dispatchEvent(new Event('st-read-delta:stop'));
                channel?.postMessage('server');
            }
            // Stop the early client in this tab so it releases its database.
            window.dispatchEvent(new Event('st-read-delta:stop'));
            if ('caches' in window) await caches.delete('st-read-delta-v1').catch(() => {});
            await clearDatabase();
            localStorage.removeItem(pref);
            done.push('当前浏览器缓存和偏好已清除');
            const deletion = await fetch('/api/extensions/delete', {
                method: 'POST', headers: getRequestHeaders(),
                body: JSON.stringify({ extensionName: plan.extensionName, global: plan.global }),
            });
            if (!deletion.ok) throw new Error('前端卸载失败（HTTP ' + deletion.status + '），请重试。');
            stopPanel();
            channel?.postMessage(import.meta.url);
            result.textContent = '卸载完成。' + plan.retained + '正在刷新页面…';
            setTimeout(() => location.reload(), 900);
        } catch (error) {
            result.textContent = [...done, error.message].join('。');
        } finally {
            button.disabled = stopped;
        }
    });
}

start();
