'use strict';

/* LAN Flow 前端：房间 / 文件中继 / 界面 */

// iPadOS 13+ 会伪装成 Mac，用触点数兜底识别
const IS_MOBILE = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
  (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
// 窄屏 / 触屏没有拖拽上传：与 CSS 用同一个条件收敛界面和文案
const SIMPLE_UI = window.matchMedia('(max-width: 900px), (pointer: coarse)').matches;
const noSelHint = SIMPLE_UI ? '请先选择接收设备' : '请先在左侧选择接收设备';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (m) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
const fmtSize = (n) => {
  if (!n && n !== 0) return '-';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (i === 0 ? v : v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)) + ' ' + u[i];
};
const fmtSpeed = (n) => n > 0 ? fmtSize(n) + '/s' : '';
const pctOf = (a, b) => b ? Math.min(100, a / b * 100).toFixed(0) : 0;
const fmtTime = () => new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
const hueOf = (id) => { let h = 0; for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) % 360; return h; };
const randomId = () => (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
  : Math.random().toString(36).slice(2) + Date.now().toString(36));
// 手机端几百 MB 的单次 XHR 很容易整包中断：分片大小由服务端 config.json 下发
let CHUNK_UPLOAD_SIZE = 16 * 1024 * 1024;
let CHUNK_UPLOAD_MIN = 16 * 1024 * 1024;
let CHUNK_RETRIES = 6;

// 我在本轮会话里主动取消勾选的设备：只记"排除项"，刷新后依然保持屏蔽
const blockedFromStore = (() => {
  try {
    const v = JSON.parse(sessionStorage.getItem('lan-flow.blocked') || '[]');
    return Array.isArray(v) ? v : [];
  } catch (_) { return []; }
})();

// 用户点"清理已完成"的任务不再被刷新快照 / 服务端状态重新加回来
const clearedTaskStore = (() => {
  try {
    const v = JSON.parse(localStorage.getItem('lan-flow.cleared') || '[]');
    return Array.isArray(v) ? v : [];
  } catch (_) { return []; }
})();
const clearedTasks = new Set(clearedTaskStore.filter((x) => typeof x === 'string'));
function markTaskCleared(r) {
  if (!r || !r.fid) return;
  clearedTasks.add(r.fid);
  try {
    localStorage.setItem('lan-flow.cleared', JSON.stringify([...clearedTasks].slice(-200)));
  } catch (_) { /* 隐私模式忽略 */ }
}
const wasTaskCleared = (r) => !!(r && r.fid && clearedTasks.has(r.fid));

const S = {
  id: sessionStorage.getItem('lan-flow.id') || randomId(),
  name: localStorage.getItem('lan-flow.name') || defaultName(),
  addresses: [],
  qrIndex: 0,
  peers: new Map(),
  selected: new Set(),
  blocked: new Set(blockedFromStore),
  es: null,
  online: false,
  rosterReady: false,
  downloads: [],
  saveQueue: [],
  messages: [],
  outbound: [],
  queue: [],
  qseq: 0,
  sending: false,
  autoDownload: localStorage.getItem('lan-flow.auto') !== '0'
};
sessionStorage.setItem('lan-flow.id', S.id);
// 首次生成的默认名也要落地：否则每次刷新都会换一个新随机名，
// 别的设备看到的就是"他一刷新名字就变了"。
try {
  if (!localStorage.getItem('lan-flow.name')) localStorage.setItem('lan-flow.name', S.name);
} catch (_) { /* 隐私模式下不可写，忽略 */ }

function defaultName() {
  const ua = navigator.userAgent;
  const os = /iPhone|iPad|iPod/.test(ua) ? 'iPhone'
    : /Android/.test(ua) ? 'Android'
      : /Macintosh|Mac OS/.test(ua) ? 'Mac'
        : /Windows/.test(ua) ? 'Windows' : '设备';
  return os + '-' + Math.random().toString(36).slice(2, 6).toUpperCase();
}

function toast(text, kind) {
  const el = document.createElement('div');
  el.className = 'toast' + (kind ? ' ' + kind : '');
  el.textContent = text;
  $('#toast').appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 260); }, 3200);
}

function setStatus(ok, text) {
  const d = $('#netDot');
  d.className = 'dot ' + (ok ? 'ok' : 'warn');
  $('#netText').textContent = text;
}

// ---------------------------------------------------------------- 接入地址 / 二维码
function renderAddresses() {
  const list = $('#addrList');
  const addrs = S.addresses;
  if (!addrs.length) {
    list.innerHTML = '<div class="addr-empty">未检测到局域网地址，请检查 Wi-Fi</div>';
    $('#qrBox').innerHTML = '';
    $('#copyAddr').disabled = true;
    return;
  }
  if (S.qrIndex >= addrs.length) S.qrIndex = 0;
  list.innerHTML = addrs.map((a, i) =>
    '<button class="addr' + (i === S.qrIndex ? ' active' : '') + '" data-i="' + i + '">' +
    '<span class="addr-url">' + esc(a.url) + '</span>' +
    '<span class="addr-iface">' + esc(a.iface) + '</span></button>'
  ).join('');
  list.querySelectorAll('.addr').forEach((b) => b.addEventListener('click', () => {
    S.qrIndex = Number(b.dataset.i);
    renderAddresses();
  }));
  const url = addrs[S.qrIndex].url + '/';
  $('#qrBox').innerHTML = (typeof QR !== 'undefined') ? QR.svg(url, 176) : '';
  $('#qrUrl').textContent = url;
  $('#copyAddr').disabled = false;
}

$('#copyAddr').addEventListener('click', async () => {
  if (!S.addresses.length) return;
  const text = S.addresses[S.qrIndex].url + '/';
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制：' + text);
  } catch (_) {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    document.execCommand('copy'); ta.remove();
    toast('已复制：' + text);
  }
});

// ---------------------------------------------------------------- 房间 / SSE
function connect() {
  const params = new URLSearchParams({ id: S.id, name: S.name });
  const es = new EventSource('/api/join?' + params.toString());
  S.es = es;

  es.onopen = () => { S.online = true; setStatus(true, '已连接'); };

  es.onerror = () => {
    S.online = false;
    setStatus(false, navigator.onLine === false ? '离线' : '重连中…');
  };

  es.addEventListener('hello', (e) => {
    const d = JSON.parse(e.data);
    S.id = d.id;
    sessionStorage.setItem('lan-flow.id', S.id);
    S.name = d.name;
    S.addresses = d.addresses || [];
    acceptKey = ''; // 新会话：白名单需要重新上报（服务端可能重启过）
    $('#myName').value = S.name;
    renderAddresses();
  });

  es.addEventListener('roster', (e) => {
    applyRoster(JSON.parse(e.data).peers);
    syncRelayState(); // 花名册就绪后再校准，逐人进度才能显示设备名
  });

  es.addEventListener('peer-joined', (e) => {
    const p = JSON.parse(e.data).peer;
    if (p.id === S.id) return;
    const isNew = !S.peers.has(p.id);
    addPeer(p);
    if (isNew) { syncSelection(); toast(p.name + ' 加入了'); } // 新设备默认纳入互传
    renderPeers();
  });

  es.addEventListener('peer-updated', (e) => {
    const d = JSON.parse(e.data);
    if (d.id === S.id) return;
    const p = S.peers.get(d.id);
    if (p) { p.name = d.name; renderPeers(); }
  });

  // 对方更新了"允许谁发给我"的名单：发送端据此实时提示，不必等发送失败
  es.addEventListener('peer-prefs', (e) => {
    const d = JSON.parse(e.data);
    const p = S.peers.get(d.id);
    if (!p) return;
    p.allow = d.allow;
    renderPeers();
  });

  es.addEventListener('peer-left', (e) => {
    const id = JSON.parse(e.data).id;
    S.peers.delete(id);
    syncSelection();
    renderPeers();
  });

  es.addEventListener('relay-file', (e) => {
    const d = JSON.parse(e.data);
    if (!acceptIncoming(d.from)) return;
    const old = S.downloads.find((x) => x.fid === d.fid);
    if (old) { // 重新发送：同一文件不重复建条目，重置为可下载
      if (old.ctl) old.ctl.abort();
      if (old.url.startsWith('blob:')) URL.revokeObjectURL(old.url);
      Object.assign(old, { url: d.url, state: 'idle', got: 0, error: '', ctl: null, parts: [], chunks: [] });
      renderDownloads();
      if (S.autoDownload) startDownload(old, true);
    } else {
      addDownload({
        fid: d.fid, name: d.name, size: d.size, url: d.url, download: d.name,
        fromName: d.fromName, time: fmtTime(), state: 'idle', got: 0
      });
    }
    toast('收到文件：' + d.name, 'good');
  });

  // 每个接收方各自的下载进度：发送端按人同步，不再取最大值
  es.addEventListener('relay-download', (e) => {
    const d = JSON.parse(e.data);
    const rec = findRelayRec(d);
    if (!rec) return;
    rec.progress = rec.progress || {};
    if (d.by) rec.progress[d.by] = { got: d.got, size: d.size, stopped: false, paused: false };
    if (['sending', 'waiting', 'downloading'].includes(rec.state)) {
      rec.state = peerState(rec, peerRows(rec));
    }
    updateRec(rec, true);
  });

  // 任一端取消：收件箱移除并中断下载，发送端同步任务状态
  es.addEventListener('relay-cancel', (e) => {
    const d = JSON.parse(e.data);
    const items = S.downloads.filter((x) => x.fid === d.fid);
    for (const it of items) cancelDownload(it, false);
    const rec = findRelayRec(d);
    if (rec) rec.live = false; // 文件已撤回，不能再重新发送
    if (d.by === S.id) return; // 自己发起的，本地已处理
    if (rec && !rec.cancelled && rec.state !== 'done') {
      rec.state = 'cancelled';
      rec.note = '对方已取消接收，文件已撤回';
      updateRec(rec, true);
    }
    if (items.length || rec) toast('对方已取消传输：' + d.name, 'warn');
  });

  // 某个接收方停止 / 掉线：只更新它那一行，其它接收方与整体任务不受影响
  es.addEventListener('relay-download-stop', (e) => {
    const d = JSON.parse(e.data);
    const rec = findRelayRec(d);
    if (!rec || rec.cancelled || rec.state === 'done' || rec.state === 'cancelled') return;
    rec.progress = rec.progress || {};
    if (d.by) rec.progress[d.by] = {
      got: Math.max(d.got || 0, (rec.progress[d.by] || {}).got || 0),
      size: d.size || rec.size, stopped: !!d.stopped, paused: !d.stopped
    };
    const rows = peerRows(rec);
    const n = rows.filter((r) => r.stopped).length;
    rec.note = n ? n + ' 台已停止接收' : '';
    if (['sending', 'waiting', 'downloading'].includes(rec.state)) {
      rec.state = peerState(rec, rows);
    }
    updateRec(rec, true);
  });

  // 重新发送成功：清掉这些人的拒收 / 进度，重新等待他们下载
  es.addEventListener('relay-resent', (e) => {
    const d = JSON.parse(e.data);
    const rec = findRelayRec(d);
    if (!rec) return;
    rec.progress = rec.progress || {};
    for (const id of d.to || []) delete rec.progress[id];
    rec.note = '';
    if (['waiting', 'downloading', 'cancelled', 'done'].includes(rec.state)) {
      rec.state = peerState(rec, peerRows(rec));
    }
    updateRec(rec, true);
  });

  // 部分接收方关闭接收：文件仍已发给其它人，只提示不判失败
  es.addEventListener('relay-declined', () => {
    toast('有设备已关闭接收，本次未发给它', 'warn');
  });

  // 中继侧中止（写入失败 / 上传不完整）：如实报错
  es.addEventListener('relay-abort', (e) => {
    const d = JSON.parse(e.data);
    const rec = findRelayRec(d);
    if (!rec || rec.cancelled || rec.state === 'done' || rec.state === 'cancelled') return;
    rec.frozen = true;
    rec.state = 'error';
    rec.error = d.reason === 'receiver-gone' ? '接收方已断开'
      : d.reason === 'incomplete' ? '文件未传完，已丢弃'
        : d.reason === 'disk' ? '中继写入失败（磁盘空间？）' : '传输中断';
    updateRec(rec, true);
  });

  es.addEventListener('text-message', (e) => {
    const d = JSON.parse(e.data);
    if (!acceptIncoming(d.from)) return;
    addMessage({ text: d.text, fromName: d.fromName, mine: false, time: d.time });
    toast('收到 ' + d.fromName + ' 的消息', 'good');
  });
}

// 我是否愿意接收某台设备发来的数据（= 我勾选中的设备）
function acceptIncoming(fromId) {
  if (!fromId) return true; // 老服务端不带 from：不做限制，保持兼容
  if (S.selected.has(fromId)) return true;
  const p = S.peers.get(fromId);
  toast((p ? p.name : '某台设备') + ' 不在接收列表，已拒收', 'warn');
  return false;
}

// fid 由服务端权威生成；通知先于上传响应到达时按文件名/状态兜底关联
function findRelayRec(d) {
  const active = (r) => ['sending', 'waiting', 'downloading'].includes(r.state);
  return S.outbound.find((r) => r.fid && r.fid === d.fid) ||
    S.outbound.find((r) => r.name === d.name && active(r));
}

// 增量应用花名册：只新增/更新真正变化的设备，SSE 重连不重建状态。
function applyRoster(list) {
  let changed = false;
  const seen = new Set();
  for (const info of list || []) {
    if (!info || !info.id || info.id === S.id) continue;
    seen.add(info.id);
    const p = S.peers.get(info.id);
    if (!p) {
      addPeer(info);
      changed = true;
    } else if (p.name !== info.name || JSON.stringify(p.allow) !== JSON.stringify(info.allow)) {
      p.name = info.name;
      p.allow = info.allow === undefined ? null : info.allow;
      changed = true;
    }
  }
  for (const id of [...S.peers.keys()]) {
    if (seen.has(id)) continue;
    S.peers.delete(id);
    changed = true;
  }
  S.rosterReady = true;
  syncAccept(); // 重连后白名单需要重新上报
  if (changed) { syncSelection(); renderPeers(); }
}

function applyUploadConfig(u) {
  if (!u) return;
  if (Number.isFinite(u.chunkSize) && u.chunkSize > 0) CHUNK_UPLOAD_SIZE = u.chunkSize;
  if (Number.isFinite(u.chunkThreshold) && u.chunkThreshold > 0) CHUNK_UPLOAD_MIN = u.chunkThreshold;
  if (Number.isFinite(u.chunkRetries) && u.chunkRetries >= 0) CHUNK_RETRIES = u.chunkRetries;
}

// 页面刚打开就取一次配置，不能等 45 秒后的花名册对账
async function loadUploadConfig() {
  try {
    const r = await fetch('/api/info', { cache: 'no-store' });
    if (!r.ok) return;
    const d = await r.json();
    if (d && d.ok) {
      applyUploadConfig(d.uploadConfig);
      if (d.version) {
        const badge = document.getElementById('appVersion');
        if (badge) badge.textContent = 'v' + d.version;
      }
    }
  } catch (_) { /* 离线时保留默认值 */ }
}

// 兜底对账：SSE 偶发漏事件时（比如名字/在线状态没同步过来），
// 每 45 秒拉一次服务端花名册校正，切回页面时也拉一次。
async function pullPeers() {
  if (document.hidden) return;
  try {
    const r = await fetch('/api/info', { cache: 'no-store' });
    if (!r.ok) return;
    const d = await r.json();
    if (!d.ok || !Array.isArray(d.roster)) return;
    applyRoster(d.roster);
    applyUploadConfig(d.uploadConfig);
  } catch (_) { /* 离线时忽略 */ }
}

// ---------------------------------------------------------------- 设备列表
function addPeer(info) {
  let p = S.peers.get(info.id);
  if (p) {
    p.name = info.name;
    if (info.allow !== undefined) p.allow = info.allow;
    return p;
  }
  p = {
    id: info.id, name: info.name, joinedAt: info.joinedAt,
    // 对方允许谁发给他：null = 还没上报，按允许处理
    allow: info.allow === undefined ? null : info.allow
  };
  S.peers.set(info.id, p);
  return p;
}

// 勾选 = 双向：既是我发送的对象，也是唯一允许发给我的一批设备。
// 用"排除项"存状态，刷新后屏蔽关系还在。
function syncSelection() {
  S.selected = new Set([...S.peers.keys()].filter((id) => !S.blocked.has(id)));
}

function saveBlocked() {
  try { sessionStorage.setItem('lan-flow.blocked', JSON.stringify([...S.blocked])); } catch (_) { /* ignore */ }
}

// 对方是否允许我发给他
function peerAcceptsMe(p) {
  if (!p) return false;
  if (!Array.isArray(p.allow)) return true;
  return p.allow.includes('*') || p.allow.includes(S.id);
}

// 把我这边的接收名单上报给服务端（服务端据此拒绝没被选中的设备）
let acceptKey = '';
let acceptOff = false; // 后端没这个接口（旧 Bun 版的构建）时不再重试
function syncAccept() {
  if (!S.rosterReady || acceptOff) return;
  // 没有排除任何人时直接报通配符：之后新接入的设备也能立刻互传，不用等下次上报
  const allow = S.blocked.size === 0
    ? ['*']
    : [...S.selected].filter((id) => S.peers.has(id)).sort();
  const key = allow.join(',');
  if (key === acceptKey) return;
  acceptKey = key;
  fetch('/api/accept', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: S.id, allow })
  }).then((r) => {
    if (r.status === 404 || r.status === 405) acceptOff = true;
  }).catch(() => { acceptKey = ''; });
}

function renderPeers() {
  const box = $('#peerList');
  $('#peerCount').textContent = S.peers.size;
  $('#onlineNum').textContent = S.peers.size + 1;
  const peers = [...S.peers.values()].sort((a, b) => a.joinedAt - b.joinedAt);
  if (!peers.length) {
    box.innerHTML = '<div class="empty small">还没有其他设备接入<br><span>扫描二维码，或在另一台设备打开同一地址</span></div>';
  } else {
    box.innerHTML = peers.map((p) => {
      const h = hueOf(p.id);
      const sel = S.selected.has(p.id);
      const reach = peerAcceptsMe(p);
      return '<button class="peer' + (sel ? ' selected' : '') + (reach ? '' : ' muted') +
        '" data-id="' + esc(p.id) + '">' +
        '<span class="avatar" style="background:hsl(' + h + ' 55% 90%);color:hsl(' + h + ' 45% 30%)">' +
        esc(p.name.slice(0, 1).toUpperCase()) + '</span>' +
        '<span class="peer-info"><span class="peer-name">' + esc(p.name) + '</span>' +
        (reach ? '<span class="tag ok">可接收</span>' : '<span class="tag lock">已关闭接收</span>') + '</span>' +
        '<span class="check">' + (sel ? '✓' : '') + '</span></button>';
    }).join('');
    box.querySelectorAll('.peer').forEach((b) => b.addEventListener('click', () => {
      const id = b.dataset.id;
      if (S.blocked.has(id)) S.blocked.delete(id); else S.blocked.add(id);
      saveBlocked();
      syncSelection();
      renderPeers();
    }));
  }
  updateTargetBar();
  syncAccept();
}

function updateTargetBar() {
  const sel = [...S.selected].filter((id) => S.peers.has(id));
  const ok = sel.filter((id) => peerAcceptsMe(S.peers.get(id)));
  const blocked = sel.length - ok.length;
  const all = ok.length > 0 && ok.length === S.peers.size;
  const tail = blocked ? '（' + blocked + ' 台已关闭接收）' : '';
  const info = ok.length === 0
    ? (blocked ? '所选设备已关闭接收' : '未选择接收设备')
    : all ? '发给全部 ' + ok.length + ' 台设备' + tail : '发给 ' + ok.length + ' 台设备' + tail;
  $('#selInfo').textContent = info;
  const hint = ok.length === 0
    ? (blocked ? '对方已关闭接收，请换一台设备' : noSelHint)
    : all ? '将发送给所有在线设备' : '将发送给选中的 ' + ok.length + ' 台设备';
  $('#sendHint').textContent = hint;
  $('#textHint').textContent = ok.length === 0
    ? (blocked ? '对方已关闭接收，请换一台设备' : noSelHint)
    : all ? '将发给所有在线设备' : '将发给选中的 ' + ok.length + ' 台设备';
}

// 可发送目标：已勾选 + 在线 + 对方允许我发送
function targets() {
  return [...S.selected].filter((id) => peerAcceptsMe(S.peers.get(id)));
}

$('#selAll').addEventListener('click', () => {
  if (S.peers.size === 0) return;
  const all = [...S.peers.keys()].every((id) => S.selected.has(id));
  S.blocked = all ? new Set(S.peers.keys()) : new Set();
  saveBlocked();
  syncSelection();
  renderPeers();
});

// ---------------------------------------------------------------- 收件箱 / 下载
function addDownload(d) {
  S.downloads.unshift(d);
  renderDownloads();
  if (S.autoDownload) startDownload(d, true);
}

// 流式取文件：每 8MB 合并成 Blob；暂停后按 Range 从已下载字节接着取
async function fetchBlob(d, onProgress, signal) {
  const start = d.got || 0;
  const res = await fetch(d.url, { signal, headers: start ? { Range: 'bytes=' + start + '-' } : undefined });
  if (!res.ok) throw new Error('下载失败 HTTP ' + res.status);
  if (start && (res.status !== 206 || !res.body)) throw new Error('下载失败：中继不支持续传');
  if (!res.body) {
    const blob = await res.blob();
    onProgress(blob.size);
    return blob;
  }
  d.parts = d.parts || []; d.chunks = d.chunks || [];
  const reader = res.body.getReader();
  let pending = 0, got = start;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    d.chunks.push(value);
    got += value.byteLength;
    pending += value.byteLength;
    if (pending >= 8 * 1024 * 1024) {
      d.parts.push(new Blob(d.chunks)); d.chunks = []; pending = 0;
    }
    onProgress(got);
  }
  return new Blob([...d.parts, ...d.chunks], { type: res.headers.get('Content-Type') || '' });
}

// auto = 备好文件后自动保存；移动端走保存条，保证系统分享发生在用户手势里
async function startDownload(d, auto, resume = false) {
  if (d.state === 'loading') return;
  const ctl = new AbortController();
  d.ctl = ctl;
  d.state = 'loading';
  if (!resume) { d.got = 0; d.parts = []; d.chunks = []; }
  d.speed = 0; d.error = '';
  let lastBytes = d.got || 0, lastAt = performance.now(), lastPaint = 0;
  renderDownloads();
  try {
    const blob = await fetchBlob(d, (got) => {
      d.got = got;
      const now = performance.now();
      const dt = (now - lastAt) / 1000;
      if (dt > 0.3) { d.speed = (got - lastBytes) / dt; lastBytes = got; lastAt = now; }
      if (now - lastPaint > 120) { lastPaint = now; renderDownloads(); }
    }, ctl.signal);
    if (d.url.startsWith('blob:')) URL.revokeObjectURL(d.url);
    d.file = new File([blob], d.download || d.name, { type: blob.type || 'application/octet-stream' });
    d.url = URL.createObjectURL(blob);
    d.state = 'ready'; d.parts = []; d.chunks = [];
  } catch (e) {
    if (ctl.signal.aborted) return; // 暂停或关闭：状态已由调用方处理
    // 服务端撤回 / 连接被切断：文件已不可用，直接移除，别留个"重试"假象
    if (!/^下载失败 HTTP|^下载失败：/.test(e.message || '')) {
      cancelDownload(d, false);
      toast('传输已中断：' + d.name, 'warn');
      return;
    }
    d.state = 'error';
    d.error = e.message;
  }
  d.ctl = null;
  renderDownloads();
  if (d.state !== 'ready' || !auto) return;
  if (IS_MOBILE) { S.saveQueue.push(d); renderSaveDock(); }
  else triggerDownload(d);
}

// 暂停：只断本地下载，保留条目与已下载分片，点「继续」从断点接着取
function pauseDownload(d) {
  if (d.ctl) d.ctl.abort();
  d.ctl = null;
  d.state = 'paused';
  renderDownloads();
  toast('已暂停：' + d.name);
}

// 直接关闭并拒收：本地 abort + 通知服务端只停自己；发送方撤回才会影响其它端
function cancelDownload(d, notify = true) {
  if (!d) return;
  if (d.ctl) d.ctl.abort();
  d.parts = []; d.chunks = [];
  if (d.url.startsWith('blob:')) URL.revokeObjectURL(d.url);
  S.downloads = S.downloads.filter((x) => x !== d);
  S.saveQueue = S.saveQueue.filter((x) => x !== d);
  renderSaveDock();
  renderDownloads();
  // 直接关闭=拒收：无论是否已下完都告知服务端，刷新后不再回到收件箱
  if (notify) {
    revokeRelay(d);
    toast('已关闭并拒收：' + d.name);
  }
}

// 用户手势中触发：移动端优先系统分享（iOS「存储到文件」/ Android 保存到下载），桌面直接下载
function triggerDownload(d) {
  if (IS_MOBILE && d.file && navigator.share && navigator.canShare) {
    try {
      if (navigator.canShare({ files: [d.file] })) {
        navigator.share({ files: [d.file], title: d.name }).catch(() => { /* 用户取消 */ });
        return;
      }
    } catch (_) { /* 不支持则回退 */ }
  }
  const a = document.createElement('a');
  a.href = d.url;
  a.download = d.download;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function renderSaveDock() {
  const dock = $('#saveDock');
  const d = S.saveQueue[S.saveQueue.length - 1];
  if (!d) { dock.hidden = true; dock.innerHTML = ''; return; }
  dock.hidden = false;
  dock.innerHTML =
    '<div class="sd-info"><div class="sd-name">' + esc(d.name) + '</div>' +
    '<div class="sd-sub">' + fmtSize(d.size) + ' · ' + (S.saveQueue.length > 1 ? '还有 ' + (S.saveQueue.length - 1) + ' 个待保存' : esc(d.fromName) + ' → 我') + '</div></div>' +
    '<button class="sd-save">保存</button><button class="sd-skip">稍后</button>';
  dock.querySelector('.sd-save').addEventListener('click', () => {
    triggerDownload(d);
    S.saveQueue.pop();
    renderSaveDock();
  });
  dock.querySelector('.sd-skip').addEventListener('click', () => {
    S.saveQueue.pop();
    renderSaveDock();
  });
}

const extOf = (name) => (name.split('.').pop() || 'FILE').slice(0, 4).toUpperCase();

function renderDownloads() {
  const box = $('#inboxList');
  if (!S.downloads.length) {
    box.innerHTML = '<div class="empty small">还没有收到文件<br><span>其他设备发来的文件会出现在这里</span></div>';
    return;
  }
  box.innerHTML = S.downloads.map((d, i) => {
    const busy = d.state === 'loading';
    const failed = d.state === 'error';
    const paused = d.state === 'paused';
    const pct = pctOf(d.got || 0, d.size);
    const text = busy ? '下载中 ' + pct + '% · ' + fmtSize(d.got) + ' / ' + fmtSize(d.size) +
      (d.speed ? ' · ' + fmtSpeed(d.speed) : '')
      : paused ? '已暂停 ' + pct + '% · ' + fmtSize(d.got) + ' / ' + fmtSize(d.size)
        : esc(d.error);
    const progress = (busy || failed || paused)
      ? '<div class="file-progress"><div class="bar' + (paused ? ' paused' : '') +
        '"><i style="width:' + pct + '%"></i></div>' +
        '<span class="file-progress-text">' + text + '</span></div>'
      : '';
    return '<div class="file-card">' +
      '<span class="file-icon">' + esc(extOf(d.name)) + '</span>' +
      '<div class="file-info"><div class="file-name">' + esc(d.name) + '</div>' +
      '<div class="file-sub">' + fmtSize(d.size) + ' · 来自 ' + esc(d.fromName) + ' · ' + esc(d.time) + '</div>' +
      progress + '</div>' +
      '<div class="file-actions">' +
      '<button class="dl" data-i="' + i + '">' +
      (busy ? '暂停' : paused ? '继续' : failed ? '重试' : (IS_MOBILE ? '保存' : '下载')) + '</button>' +
      '<button class="file-remove" data-remove="' + i + '" title="直接关闭并拒收">×</button>' +
      '</div></div>';
  }).join('');
  box.querySelectorAll('.dl').forEach((b) => b.addEventListener('click', () => {
    const d = S.downloads[Number(b.dataset.i)];
    if (d.state === 'loading') pauseDownload(d);
    else if (d.state === 'paused') startDownload(d, true, true);
    else if (d.state === 'ready') triggerDownload(d);
    else startDownload(d, true);
  }));
  box.querySelectorAll('.file-remove').forEach((b) => b.addEventListener('click', () => {
    cancelDownload(S.downloads[Number(b.dataset.remove)]);
  }));
}

// ---------------------------------------------------------------- 文本消息
function addMessage(m) {
  S.messages.push(m);
  if (S.messages.length > 200) S.messages.shift();
  renderMessages();
}

function renderMessages() {
  const box = $('#messageList');
  if (!S.messages.length) {
    box.innerHTML = '<div class="empty small">还没有文本消息<br><span>其他设备发来的文字会显示在这里</span></div>';
    return;
  }
  box.innerHTML = S.messages.map((m, i) =>
    '<div class="msg' + (m.mine ? ' mine' : '') + '">' +
    '<div class="msg-head"><b>' + esc(m.mine ? '我 → ' + m.toName : (m.fromName || '某台设备') + ' → 我') + '</b>' +
    '<span>' + esc(m.time ? new Date(m.time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '') + '</span>' +
    '<button class="msg-copy" data-i="' + i + '">复制</button></div>' +
    '<div class="msg-body">' + esc(m.text) + '</div></div>'
  ).join('');
  box.querySelectorAll('.msg-copy').forEach((b) => b.addEventListener('click', () => {
    copyText(S.messages[Number(b.dataset.i)].text);
  }));
  box.scrollTop = box.scrollHeight;
}

function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => toast('已复制文本', 'good'))
      .catch(() => fallbackCopy(text));
  } else fallbackCopy(text);
}

function fallbackCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); toast('已复制文本', 'good'); }
  catch (_) { toast('复制失败，请手动选择', 'warn'); }
  ta.remove();
}

// 没有可发送目标时的提示：区分"没选"和"对方关了接收"
function noTargetMsg() {
  const sel = [...S.selected].filter((id) => S.peers.has(id));
  if (sel.length && !sel.some((id) => peerAcceptsMe(S.peers.get(id)))) return '对方已关闭接收，发不出去';
  return noSelHint;
}

async function sendText() {
  const input = $('#textInput');
  const text = input.value.replace(/\r/g, '').trim();
  if (!text) { toast('请输入文字', 'warn'); return; }
  const ts = targets();
  if (!ts.length) { toast(noTargetMsg(), 'warn'); return; }
  const all = ts.length === S.peers.size && S.peers.size > 0;
  const to = all ? '*' : ts.join(',');
  const toName = all ? '所有人' : ts.map((id) => S.peers.get(id)?.name || '设备').join('、');
  const btn = $('#textSend');
  btn.disabled = true;
  try {
    const res = await fetch('/api/text', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, to, from: S.id, fromName: S.name })
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || !d.ok) throw new Error(d.error || ('HTTP ' + res.status));
    addMessage({ text, fromName: S.name, mine: true, toName, time: Date.now() });
    input.value = '';
    toast(all ? '已发给所有人' : '已发给 ' + d.sent + ' 台设备' + (d.declined ? '，' + d.declined + ' 台已关闭接收' : ''),
      d.sent ? 'good' : 'warn');
  } catch (e) {
    toast('发送失败：' + e.message, 'warn');
  } finally {
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------- 发送任务
function addOutbound(rec) {
  const el = document.createElement('div');
  el.className = 'task';
  el.innerHTML = '<div class="task-icon out">↑</div><div class="task-main">' +
    '<div class="task-top"><span class="task-name"></span><span class="task-state"></span>' +
    '<button class="task-resend" hidden>重新发送</button>' +
    '<button class="task-retry" hidden>重试</button></div>' +
    '<div class="task-meta"></div><div class="bar"><i></i></div>' +
    '<div class="bar rx" hidden><i></i></div><div class="rx-list"></div></div>' +
    '<button class="task-cancel" title="取消">×</button>';
  el.querySelector('.task-name').textContent = rec.name;
  rec.el = el;
  rec.progress = rec.progress || {};
  rec.lastPaint = 0;
  rec.lastBytes = 0;
  rec.lastTick = performance.now();
  rec.speed = 0;
  el.querySelector('.task-cancel').addEventListener('click', () => cancelRec(rec));
  el.querySelector('.task-resend').addEventListener('click', () => resendRelay(rec));
  el.querySelector('.task-retry').addEventListener('click', () => retryUpload(rec));
  $('#transferList').prepend(el);
  $('#transferCount').textContent = S.outbound.length + 1;
  S.outbound.push(rec);
  $('#emptyTasks').style.display = 'none';
  updateRec(rec, true);
  return rec;
}

function cancelRec(rec) {
  rec.cancelled = true;
  rec.live = false;
  rec.state = 'cancelled';
  clearTimeout(rec.chunkTimer);
  // 先让服务端掐断在途上传 / 撤回已落盘文件，再断本地连接，避免撤回找不到目标
  // 上传响应可能还没回来（文件其实已落盘），用文件名兜底一起撤回
  revokeRelay(rec).then(() => {
    if (rec.xhr) { try { rec.xhr.abort(); } catch (_) { /* ignore */ } rec.xhr = null; }
  });
  updateRec(rec, true);
  toast('已取消发送：' + rec.name);
}

// 上传失败后重试：复用已选文件，不必重新走文件选择器（移动端尤其重要）
function retryUpload(rec) {
  if (!rec.file || rec.state !== 'error') return;
  // 服务端已丢弃旧会话就从头再来；普通网络中断保留已完成分片
  const restart = !!rec.frozen;
  if (restart) { rec.chunkState = null; rec.fid = ''; }
  rec.state = 'sending'; rec.error = ''; rec.frozen = false;
  updateRec(rec, true);
  sendRelay(rec.file, rec.to || '*', rec).catch(() => {});
}

// 文件还在中继上：把误取消 / 离线的接收方重新加回本次传输
async function resendRelay(rec) {
  const need = (rec.toIds || []).filter((id) => {
    const p = (rec.progress || {})[id];
    return !p || p.stopped || p.paused || p.got < (p.size || rec.size);
  });
  try {
    const r = await fetch('/api/relay/resend', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fid: rec.fid, by: S.id, to: need.length ? need : rec.toIds })
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || '中继文件已过期');
    toast((data.sent || []).length ? '已重新发送给 ' + data.sent.length + ' 台设备'
      : '已重新开放，对方刷新后可在收件箱看到');
  } catch (err) {
    toast('重新发送失败：' + err.message, 'warn');
  }
}

// 任一端都可撤回：服务端删文件、断开所有下载连接并广播；落盘竞态时重试一次
function revokeRelay(d) {
  const post = () => fetch('/api/relay/cancel', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fid: d.fid, name: d.name, by: S.id })
  }).then((r) => r.ok).catch(() => false);
  return post().then((ok) => ok || new Promise((r) => setTimeout(() => r(post()), 300)));
}

// 每个接收方一份进度；多人时不再用"最快的那个人"代表整体
function peerRows(rec) {
  return (rec.toIds || []).map((id) => {
    const p = (rec.progress || {})[id] || {};
    const size = p.size || rec.size;
    const got = Math.min(size, p.got || 0);
    return { name: S.peers.get(id)?.name || id.slice(0, 6), size, got,
      pct: pctOf(got, size), stopped: !!p.stopped, paused: !!p.paused };
  });
}

function peerState(rec, rows) {
  if (!rows.length) return 'waiting';
  if (rows.every((r) => r.size > 0 && r.got >= r.size)) return 'done';
  if (rows.some((r) => r.got > 0 && !r.stopped && !r.paused)) return 'downloading';
  // 全部停止 / 暂停时文件仍在服务器：保持可撤回状态，别把整个任务判成已取消
  return 'waiting';
}

function updateRec(rec, force) {
  if (!rec.el) return;
  const now = performance.now();
  if (!force && now - rec.lastPaint < 40) return;
  const dt = (now - rec.lastTick) / 1000;
  if (dt > 0.25) {
    rec.speed = Math.max(0, (rec.sent - rec.lastBytes) / dt);
    rec.lastBytes = rec.sent;
    rec.lastTick = now;
  }
  rec.lastPaint = now;
  const pct = pctOf(rec.sent, rec.size);
  const rows = peerRows(rec);
  const many = rows.length > 1;
  const doneN = rows.filter((r) => r.size > 0 && r.got >= r.size).length;
  const activeRows = rows.filter((r) => !r.stopped && !r.paused && r.got < r.size);
  const slowPct = activeRows.length ? Math.min(...activeRows.map((r) => Number(r.pct))) : null;
  const labels = {
    sending: '上传中 ' + pct + '%',
    waiting: rows.some((r) => r.stopped) ? '已上传 · 有设备停止接收'
      : rows.some((r) => r.paused) ? '已上传 · 有设备暂停' : '已上传 · 等待对方下载',
    downloading: many ? '已接收 ' + doneN + '/' + rows.length +
      (slowPct === null ? '' : ' · 最慢 ' + slowPct + '%')
      : '对方下载中 ' + (rows[0] ? rows[0].pct : 0) + '%',
    done: '已完成', error: '失败', cancelled: '已取消'
  };
  const meta = {
    sending: fmtSize(rec.sent) + ' / ' + fmtSize(rec.size) + (rec.speed ? ' · ' + fmtSpeed(rec.speed) : ''),
    waiting: '已存入服务器，等待对方下载',
    downloading: many ? doneN + '/' + rows.length + ' 台已接收'
      : '对方已下载 ' + fmtSize(rows[0] ? rows[0].got : 0) + ' / ' + fmtSize(rec.size),
    done: many ? rows.length + ' 台已全部接收' : '对方已下载完成',
    cancelled: '已取消'
  };
  const q = (s) => rec.el.querySelector(s);
  q('.task-state').textContent = labels[rec.state] || '准备中';
  q('.task-state').className = 'task-state ' + rec.state;
  q('.task-meta').textContent = '我 → ' + rec.toName + ' · ' + (meta[rec.state] || '') +
    (rec.note ? ' · ' + rec.note : '') + (rec.error ? ' · ' + rec.error : '');
  q('.bar i').style.width = pct + '%';
  q('.bar').className = 'bar ' + rec.state;
  const peer = q('.bar.rx');
  peer.hidden = many || !rows.length || !rows[0].got;
  if (!peer.hidden) peer.querySelector('i').style.width = rows[0].pct + '%';
  q('.rx-list').innerHTML = many && rec.state !== 'error' ? rows.map((r) =>
    '<div class="rx-row"><span class="rx-name">' + esc(r.name) + ' · ' +
    (r.stopped ? '已停止' : r.paused ? '已暂停' : r.pct + '%') + '</span>' +
    '<div class="bar rx' + (r.stopped || r.paused ? ' stopped' : '') +
    '"><i style="width:' + r.pct + '%"></i></div></div>'
  ).join('') : '';
  q('.task-cancel').style.display = ['sending', 'waiting', 'downloading'].includes(rec.state) ? '' : 'none';
  q('.task-resend').hidden = !rec.live || rec.state === 'sending';
  q('.task-retry').hidden = rec.state !== 'error' || !rec.file;
}

// 待传输队列：入队即可见，逐项发送，可移出
function renderQueue() {
  const box = $('#queueBox');
  const list = $('#queueList');
  $('#queueCount').textContent = S.queue.length;
  box.style.display = S.queue.length ? '' : 'none';
  $('#emptyTasks').style.display = (S.queue.length || S.outbound.length) ? 'none' : '';
  if (!S.queue.length) { list.innerHTML = ''; return; }
  list.innerHTML = S.queue.map((it, i) =>
    '<div class="queue-item" data-qid="' + esc(it.id) + '">' +
      '<span class="queue-no">' + (i + 1) + '</span>' +
      '<span class="queue-name">' + esc(it.name) + '</span>' +
      '<span class="queue-sub">' + fmtSize(it.size) + ' · 我 → ' + esc(it.toName) + '</span>' +
      '<button class="queue-cancel" title="移出队列">×</button>' +
    '</div>'
  ).join('');
  list.querySelectorAll('.queue-cancel').forEach((b) => b.addEventListener('click', () => {
    const qid = b.closest('.queue-item').dataset.qid;
    const i = S.queue.findIndex((x) => x.id === qid);
    if (i >= 0) { S.queue.splice(i, 1); renderQueue(); toast('已移出队列'); }
  }));
}

async function enqueue(files) {
  const ts = targets();
  if (!ts.length) { toast(noTargetMsg(), 'warn'); return; }
  const all = ts.length === S.peers.size && S.peers.size > 0;
  const toName = all ? '所有人' : ts.map((id) => S.peers.get(id)?.name || '设备').join('、');
  for (const f of files) {
    S.queue.push({
      id: 'q' + (++S.qseq),
      file: f, name: f.name, size: f.size,
      targetIds: ts.slice(), targetCount: ts.length, toName
    });
  }
  renderQueue();
  toast('已加入 ' + files.length + ' 个文件，队列共 ' + S.queue.length + ' 个');
  if (S.sending) return;
  S.sending = true;
  while (S.queue.length) {
    const item = S.queue.shift();
    renderQueue();
    try { await dispatch(item); } catch (e) { toast('发送失败：' + e.message, 'warn'); }
  }
  S.sending = false;
}

async function dispatch(item) {
  const file = item.file;
  const online = item.targetIds.filter((id) => S.peers.has(id));
  // 对方关闭了接收/已取消勾选：不发，直接说明原因
  const tids = online.filter((id) => peerAcceptsMe(S.peers.get(id)));
  const decline = online.length - tids.length;
  if (!tids.length) {
    toast((decline ? '对方已关闭接收' : '接收设备已离线') + '，已跳过：' + item.name, 'warn');
    return;
  }
  if (decline) toast(decline + ' 台设备已关闭接收，本次不发：' + item.name, 'warn');
  const all = tids.length === S.peers.size && S.peers.size > 0;
  const toName = all ? '所有人' : tids.map((id) => S.peers.get(id)?.name || '设备').join('、');
  const to = all ? '*' : tids.join(',');
  const rec = addOutbound({
    name: file.name, size: file.size, sent: 0, state: 'sending', toName, toIds: tids,
    file, to, error: ''
  });
  await sendRelay(file, to, rec);
}

// 大文件走分片：单次 XHR 越短越容易在手机网络里恢复
function sendRelay(file, to, rec) {
  return file.size >= CHUNK_UPLOAD_MIN ? sendRelayChunks(file, to, rec) : sendRelayWhole(file, to, rec);
}

function requestUploadChunk(blob, fields, rec, onProgress) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) params.set(k, String(v));
  return new Promise((resolve, reject) => {
    let attempt = 0;
    const send = () => {
      if (rec.cancelled) return reject(new Error('cancelled'));
      clearTimeout(rec.chunkTimer);
      rec.chunkTimer = null;
      const xhr = new XMLHttpRequest();
      rec.xhr = xhr;
      xhr.open('POST', '/api/relay/upload-chunk?' + params.toString(), true);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (e) => { if (!rec.cancelled) onProgress(e.loaded); };
      const retry = (msg) => {
        attempt++;
        rec.xhr = null;
        if (rec.cancelled) return reject(new Error('cancelled'));
        if (attempt >= CHUNK_RETRIES) return reject(new Error(msg));
        rec.chunkTimer = setTimeout(send, Math.min(2000, 250 * (2 ** (attempt - 1))));
      };
      xhr.onload = () => {
        rec.xhr = null;
        let d = {};
        try { d = JSON.parse(xhr.responseText) || {}; } catch (_) { d = {}; }
        if (xhr.status >= 200 && xhr.status < 300) {
          if (!d.ok) return retry(d.error || '分片上传失败');
          return resolve(d);
        }
        if (xhr.status === 403) {
          return reject(new Error(d.error === 'declined' ? '对方已关闭接收' : (d.error || '无权上传')));
        }
        if (xhr.status === 409) {
          if (d.error === 'expired' || d.error === 'cancelled') {
            rec.chunkState = null;
            rec.fid = '';
          }
          return reject(new Error(d.error === 'expired' ? '上传会话已过期，请重试' : (d.error || '会话冲突')));
        }
        retry('中继上传失败 ' + xhr.status);
      };
      xhr.onerror = () => retry('网络中断');
      xhr.onabort = () => { rec.xhr = null; reject(new Error('cancelled')); };
      xhr.send(blob);
    };
    send();
  });
}

function chunkDoneBytes(st, size) {
  let n = 0;
  for (const i of st.done) n += Math.min(st.chunkSize, size - i * st.chunkSize);
  return n;
}

async function sendRelayChunks(file, to, rec) {
  const total = Math.ceil(file.size / CHUNK_UPLOAD_SIZE);
  if (!rec.chunkState || rec.chunkState.total !== total || rec.chunkState.chunkSize !== CHUNK_UPLOAD_SIZE ||
      rec.chunkState.name !== file.name || rec.chunkState.size !== file.size) {
    rec.chunkState = { fid: rec.fid || randomId(), total, chunkSize: CHUNK_UPLOAD_SIZE,
      name: file.name, size: file.size, done: new Set() };
  }
  const st = rec.chunkState;
  rec.fid = st.fid;
  rec.sent = chunkDoneBytes(st, file.size);
  updateRec(rec, true);
  try {
    for (let i = 0; i < total; i++) {
      if (rec.cancelled || rec.frozen) return;
      if (st.done.has(i)) continue;
      const start = i * st.chunkSize;
      const end = Math.min(file.size, start + st.chunkSize);
      const base = chunkDoneBytes(st, file.size);
      const data = await requestUploadChunk(
        file.slice(start, end),
        { fid: st.fid, to, name: file.name, from: S.id, fromName: S.name,
          size: file.size, index: i, chunks: total },
        rec,
        (loaded) => {
          rec.sent = Math.min(file.size, base + loaded);
          updateRec(rec);
        }
      );
      st.done.add(i);
      for (const n of data.received || []) st.done.add(n);
      rec.sent = chunkDoneBytes(st, file.size);
      updateRec(rec, true);
    }
  } catch (e) {
    if (rec.frozen) { updateRec(rec, true); return; }
    rec.state = rec.cancelled ? 'cancelled' : 'error';
    rec.error = rec.cancelled ? '' : e.message;
    updateRec(rec, true);
    return;
  }
  if (rec.cancelled || rec.frozen) return;
  rec.live = true;
  rec.xhr = null;
  rec.sent = file.size;
  rec.state = peerState(rec, peerRows(rec));
  updateRec(rec, true);
}

// 小文件仍走整包上传；进度条表示上传到服务器，对方下载进度由 SSE 单独回传
function sendRelayWhole(file, to, rec) {
  return new Promise((resolve, reject) => {
    const params = new URLSearchParams({
      to, name: file.name, from: S.id, fromName: S.name, size: file.size
    });
    const xhr = new XMLHttpRequest();
    rec.xhr = xhr;
    xhr.open('POST', '/api/relay/upload?' + params.toString(), true);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => {
      if (e.loaded > rec.sent) { rec.sent = e.loaded; updateRec(rec); }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        let done = {};
        try { done = JSON.parse(xhr.responseText) || {}; } catch (_) { done = {}; }
        rec.fid = done.fid || rec.fid; // 服务端权威 fid，便于后续事件关联
        rec.live = true; // 文件已在中继上，可以重新发送
        rec.xhr = null;
        rec.sent = file.size;
        // 服务端已判定失败（relay-abort）时，别用"上传完成"覆盖真实错误
        if (!rec.frozen) rec.state = peerState(rec, peerRows(rec));
        updateRec(rec, true);
        resolve();
      } else if (xhr.status === 403) {
        reject(new Error('对方已关闭接收'));
      } else reject(new Error('中继上传失败 ' + xhr.status));
    };
    xhr.onerror = () => reject(new Error('网络中断'));
    xhr.onabort = () => reject(new Error('cancelled'));
    xhr.send(file);
  }).catch((e) => {
    // 服务端/对端已明确拒收或已经报过错误时，别用"网络中断"覆盖真实原因
    if (rec.frozen) { updateRec(rec, true); return; }
    rec.state = rec.cancelled ? 'cancelled' : 'error';
    rec.error = rec.cancelled ? '' : e.message;
    updateRec(rec, true);
  });
}

// ---------------------------------------------------------------- 交互绑定
const drop = $('#drop');
const fileInput = $('#fileInput');
const inNeutralinoShell = window.parent !== window;

function pickFiles() {
  if (inNeutralinoShell) {
    window.parent.postMessage({ type: 'lan-flow:pick-files' }, '*');
  } else {
    // iOS Safari 在选中后立刻清空 input.value 会让已取出的 File 失效，
    // 上传时表现为 XHR "网络中断"。改为下次选择前才清空。
    fileInput.value = '';
    fileInput.click();
  }
}

if (inNeutralinoShell) {
  window.parent.postMessage({ type: 'lan-flow:ping' }, '*');
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d) return;
    if (d.type === 'lan-flow:pick-error') {
      toast('选择文件失败：' + d.message, 'warn');
      return;
    }
    if (d.type !== 'lan-flow:picked-files') return;
    const files = (d.files || []).map((f) => new File([f.buffer], f.name || 'file'));
    if (files.length) enqueue(files);
  });
}

$('#pickBtn').addEventListener('click', (e) => { e.stopPropagation(); pickFiles(); });
drop.addEventListener('click', () => pickFiles());
fileInput.addEventListener('change', () => {
  if (fileInput.files.length) enqueue([...fileInput.files]);
});

if (!SIMPLE_UI) {
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth++;
    drop.classList.add('over');
  });
  window.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  window.addEventListener('dragleave', (e) => {
    e.preventDefault();
    if (--dragDepth <= 0) { dragDepth = 0; drop.classList.remove('over'); }
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    drop.classList.remove('over');
    if (e.dataTransfer.files.length) enqueue([...e.dataTransfer.files]);
  });
}

$('#textSend').addEventListener('click', sendText);
$('#textInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendText(); }
});

let nameTimer = null;
$('#myName').addEventListener('input', (e) => {
  const v = e.target.value.trim().slice(0, 40);
  clearTimeout(nameTimer);
  nameTimer = setTimeout(() => {
    S.name = v || '未命名设备';
    localStorage.setItem('lan-flow.name', S.name);
    fetch('/api/rename', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: S.id, name: S.name })
    }).catch(() => { /* 离线时忽略 */ });
  }, 400);
});

$('#autoDl').addEventListener('change', (e) => {
  S.autoDownload = e.target.checked;
  localStorage.setItem('lan-flow.auto', e.target.checked ? '1' : '0');
});

$('#clearDone').addEventListener('click', () => {
  S.outbound = S.outbound.filter((r) => {
    const rows = (r.toIds || []).map((id) => (r.progress || {})[id] || {});
    const done = r.state === 'done' || r.state === 'error' || r.state === 'cancelled' ||
      (rows.length > 0 && rows.every((p) => p.stopped));
    if (done) {
      markTaskCleared(r);
      if (r.el) r.el.remove();
    }
    return !done;
  });
  $('#transferCount').textContent = S.outbound.length;
  $('#emptyTasks').style.display = S.outbound.length ? 'none' : '';
  saveSnapshot();
});

// ---------------------------------------------------------------- 刷新恢复
// 只存可序列化的展示数据；DOM / XHR / AbortController / blob URL 一律不落盘
function saveSnapshot() {
  try {
    sessionStorage.setItem('lan-flow.snapshot', JSON.stringify({
      tasks: S.outbound.map((r) => ({
        name: r.name, size: r.size, sent: r.sent, state: r.state, fid: r.fid || '',
        toName: r.toName, toIds: r.toIds || [], note: r.note || '', error: r.error || '',
        cancelled: !!r.cancelled, live: !!r.live, progress: r.progress || {}
      })),
      files: S.downloads.map((d) => ({
        fid: d.fid || '', name: d.name, size: d.size, download: d.download || d.name,
        fromName: d.fromName, time: d.time, state: d.state, got: d.got || 0, error: d.error || ''
      }))
    }));
  } catch (_) { /* 隐私模式下不可写 */ }
}

function restoreSnapshot() {
  let snap;
  try { snap = JSON.parse(sessionStorage.getItem('lan-flow.snapshot') || '{}'); } catch (_) { return; }
  for (const r of snap.tasks || []) {
    if (!r || !r.name || wasTaskCleared(r)) continue;
    const task = { ...r, progress: r.progress || {} };
    // 刷新会掐断上传，如实标注而不是让进度凭空消失
    if (task.state === 'sending') { task.state = 'error'; task.error = '页面刷新，上传已中断'; }
    addOutbound(task);
  }
  for (const d of snap.files || []) {
    if (!d || !d.name) continue;
    const item = { ...d, url: d.fid ? '/api/relay/file/' + d.fid + '?by=' + S.id : '', ctl: null };
    // blob URL 与在途 fetch 已失效：回到可下载状态。
    // 只有被刷新打断的在途下载才自动续下；已下载完的（"保存"）不再偷偷重下一遍
    if (item.state === 'loading' || item.state === 'ready' || item.state === 'paused') {
      item.state = 'idle'; item.got = 0;
      if (d.state === 'loading') item.resumed = true;
    }
    S.downloads.push(item);
  }
  renderDownloads();
}

const peerName = (id) => S.peers.get(id)?.name || String(id).slice(0, 6);

// 服务端是权威：刷新期间丢失的撤回 / 完成事件，用状态快照补齐
async function syncRelayState() {
  let data;
  try { data = await (await fetch('/api/relay/state?for=' + encodeURIComponent(S.id))).json(); }
  catch (_) { return; }
  const list = data.files || [];
  const live = new Set(list.map((f) => f.fid));
  for (const f of list) {
    if (f.from === S.id) {
      if (clearedTasks.has(f.fid)) continue; // 用户已清理，不再从服务端状态恢复
      let rec = S.outbound.find((r) => r.fid === f.fid);
      if (!rec) rec = addOutbound({
        name: f.name, size: f.size, sent: f.size, state: 'waiting', fid: f.fid,
        toName: f.to.map(peerName).join('、'), toIds: f.to, error: '', live: true
      });
      rec.sent = f.size; rec.size = f.size; rec.toIds = f.to;
      rec.progress = {};
      for (const [id, got] of f.progress) rec.progress[id] = {
        got, size: f.size, stopped: f.stopped.includes(id), paused: false
      };
      for (const id of f.stopped) {
        if (!rec.progress[id]) rec.progress[id] = { got: 0, size: f.size, stopped: true };
      }
      if (['sending', 'waiting', 'downloading'].includes(rec.state)) {
        rec.state = peerState(rec, peerRows(rec));
      }
    }
    if (f.to.includes(S.id) && !S.downloads.some((d) => d.fid === f.fid)) {
      const d = {
        fid: f.fid, name: f.name, size: f.size, url: f.url, download: f.name,
        fromName: peerName(f.from), time: fmtTime(), state: 'idle', got: 0
      };
      S.downloads.unshift(d);
      if (S.autoDownload) startDownload(d, true);
    }
  }
  // 服务端已无此文件：如实标注，保留历史但不留假进度
  for (const d of S.downloads) {
    if (d.fid && !live.has(d.fid) && d.state !== 'error' && d.state !== 'cancelled') {
      d.state = 'error'; d.error = '文件已过期或已撤回';
    }
    if (d.resumed && d.state === 'idle' && live.has(d.fid) && S.autoDownload) {
      delete d.resumed; startDownload(d, true);
    }
  }
  for (const r of S.outbound) {
    r.live = r.fid ? live.has(r.fid) : false;
    if (r.fid && !live.has(r.fid) && ['waiting', 'downloading'].includes(r.state)) {
      r.state = 'error'; r.error = '文件已过期或已撤回';
    }
    updateRec(r, true);
  }
  renderDownloads();
  saveSnapshot();
}

// ---------------------------------------------------------------- 启动
// 旧版曾注册 Service Worker，这里做一次性清理，避免其缓存继续接管页面
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations()
    .then((regs) => regs.forEach((r) => r.unregister()))
    .catch(() => {});
}
if (window.caches) {
  caches.keys()
    .then((keys) => Promise.all(
      keys.filter((k) => k.startsWith('lan-flow-shell-')).map((k) => caches.delete(k))
    ))
    .catch(() => {});
}
if (SIMPLE_UI) {
  $('#dropTitle').textContent = '选择文件发送';
  $('#textInput').placeholder = '输入文字…';
}
$('#myName').value = S.name;
$('#autoDl').checked = S.autoDownload;
renderPeers();
restoreSnapshot();
renderDownloads();
renderMessages();
renderQueue();
renderSaveDock();
setStatus(false, '连接中…');
connect();
loadUploadConfig();
setInterval(pullPeers, 45000);
setInterval(saveSnapshot, 1000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  pullPeers();
});
window.addEventListener('beforeunload', () => { saveSnapshot(); if (S.es) S.es.close(); });