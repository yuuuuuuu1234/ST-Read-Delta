import { getRequestHeaders, isGenerating } from '/script.js';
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
            : '旧版或非标准安装的服务端将保留。如需一起卸载，请先更新为 1.3.1 单文件版并重启。';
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
          <div class="rd-mode"><b data-mode></b><small>v1.3.1</small></div>
          <small data-hint></small>
          <label class="checkbox_label"><input type="checkbox" data-merge>合并同时发出的相同读取请求</label>
          <div class="rd-mode"><span>本页已合并</span><b data-count>0 次</b></div>
          <div class="rd-mode" data-retry-row hidden><span>网络断线自动重试</span><b data-retries>0 次</b></div>
          <div data-delta-box hidden>
            <hr>
            <div class="rd-mode"><span>增量传输本页节省</span><b data-saved>0 B</b></div>
            <div class="rd-row rd-heading"><span>最近读取</span><span>完整大小</span><span>实际传输</span></div>
            <div data-deltas></div>
            <small>实际传输按压缩前计算，网络上的真实流量通常还会更小。</small>
          </div>
          <hr>
          <div class="rd-row rd-heading"><span>最近读取</span><span>下载量</span><span>耗时</span></div>
          <div data-entries></div>
          <small>显示每类最近一次网络请求的压缩后正文大小和耗时，不包含页面渲染。</small>
          <details>
            <summary>如何开启跨刷新增量传输？</summary>
            <p>已有增量脚本的酒馆无需再装。其他酒馆请由管理员把服务端文件放进酒馆根目录的 <code>plugins/</code>，在 <code>config.yaml</code> 设置 <code>enableServerPlugins: true</code>，重启后刷新首页。HTTP 和 HTTPS 访问都可以使用。</p>
            <a class="menu_button" data-download download="st-read-delta.mjs">下载服务端文件</a>
          </details>
          <hr>
          <button type="button" data-uninstall class="menu_button menu_button_icon">
            <i class="fa-solid fa-trash-can" aria-hidden="true"></i>一键完整卸载
          </button>
          <small role="status" data-result>确认后移除本扩展及其专用缓存，不删除聊天、预设或其他扩展。</small>
        </div>
      </div>`;
    host.append(panel);
    const el = name => panel.querySelector('[data-' + name + ']');
    el('download').href = new URL('./server/st-read-delta.mjs', import.meta.url).href;
    const early = document.querySelector('script#st-read-delta, script[src="/st-read-delta.js"]');
    const client = window.stReadDelta;
    const available = 'indexedDB' in window;
    el('mode').textContent = early && available ? '已检测到增量脚本' : '前端模式';
    el('hint').textContent = !early
        ? '当前可合并并发读取。跨刷新增量传输需要服务端插件。'
        : !available ? '浏览器不支持 IndexedDB，无法缓存增量基准。'
        : !client ? '检测到旧版服务端，建议更新为 1.3.1：支持 HTTP、群聊、多聊天缓存和断线重试。'
        : client.version !== '1.3.1' ? '服务端是 ' + client.version + '，与前端 1.3.1 不一致，建议一起更新。'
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
    let stopped = false;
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
    window.fetch = function mergeReads(input, init) {
        if (stopped) return raw(input, init);
        const method = init?.method ?? input?.method ?? 'GET';
        if (method === 'GET' || method === 'HEAD') return raw(input, init);
        if (method !== 'POST' || !reads.has(input)) {
            // Never share an earlier read across a possible write.
            pending.clear();
            return raw(input, init);
        }
        if (typeof init.body !== 'string') return raw(input, init);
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
        observer = new PerformanceObserver(batch => record(batch.getEntries()));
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
