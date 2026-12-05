'use strict';

/* LAN Drop 前端：房间 / WebRTC 直传 / HTTP 中继兜底 / 界面 */

const CHUNK = 64 * 1024; // DataChannel 单条消息上限，不能按文件大小放大
const P2P_TIMEOUT = 8000;
// iPadOS 13+ 会伪装成 Mac，用触点数兜底识别
const IS_MOBILE = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
  (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
// 背压水位随内存自适应：大内存机器允许更多数据在途，减少等待次数
const MEM_GB = navigator.deviceMemory || (IS_MOBILE ? 4 : 8);
const BIG_MEM = MEM_GB >= 8;
const HIGH_WATER = (BIG_MEM ? 32 : 8) * 1024 * 1024;
const LOW_WATER = (BIG_MEM ? 16 : 4) * 1024 * 1024;
// 读取块随文件大小自适应：小文件一次读完，大文件分块读，减少异步往返又不爆内存
function readSizeFor(size) {
  const cap = BIG_MEM ? 16 * 1024 * 1024 : 4 * 1024 * 1024;
  if (size <= cap) return Math.max(size, 1);
  if (size <= 256 * 1024 * 1024) return cap;
  return cap * 2; // 超大文件用更大块，异步次数再减半
}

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
const fmtTime = () => new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
const hueOf = (id) => { let h = 0; for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) % 360; return h; };
const randomId = () => (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
  : Math.random().toString(36).slice(2) + Date.now().toString(36));

const S = {
  id: sessionStorage.getItem('landrop.id') || randomId(),
  name: localStorage.getItem('landrop.name') || defaultName(),
  addresses: [],
  qrIndex: 0,
  peers: new Map(),
  selected: new Set(),
  es: null,
  online: false,
  seq: 0,
  incoming: new Map(),
  downloads: [],
  saveQueue: [],
  messages: [],
  outbound: [],
  queue: [],
  qseq: 0,
  sending: false,
  autoDownload: localStorage.getItem('landrop.auto') !== '0'
};
sessionStorage.setItem('landrop.id', S.id);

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
    setStatus(false, navigator.onLine === false ? '离线 · 缓存页面' : '重连中…');
  };

  es.addEventListener('hello', (e) => {
    const d = JSON.parse(e.data);
    S.id = d.id;
    sessionStorage.setItem('landrop.id', S.id);
    S.name = d.name;
    S.addresses = d.addresses || [];
    $('#myName').value = S.name;
    renderAddresses();
  });

  es.addEventListener('roster', (e) => {
    const d = JSON.parse(e.data);
    // 重连后重建房间：先释放旧的 P2P 连接
    for (const p of S.peers.values()) {
      try { if (p.dc) p.dc.close(); } catch (_) { /* ignore */ }
      try { if (p.pc) p.pc.close(); } catch (_) { /* ignore */ }
      clearTimeout(p.timer);
    }
    S.peers.clear();
    (d.peers || []).forEach((p) => { if (p.id !== S.id) addPeer(p); });
    // 默认选中全部在线设备
    for (const p of S.peers.keys()) S.selected.add(p);
    renderPeers();
  });

  es.addEventListener('peer-joined', (e) => {
    const p = JSON.parse(e.data).peer;
    if (p.id === S.id) return;
    const isNew = !S.peers.has(p.id);
    addPeer(p);
    if (isNew) S.selected.add(p.id); // 新设备默认纳入群发
    renderPeers();
    toast(p.name + ' 加入了');
  });

  es.addEventListener('peer-updated', (e) => {
    const d = JSON.parse(e.data);
    const p = S.peers.get(d.id);
    if (p) { p.name = d.name; renderPeers(); }
  });

  es.addEventListener('peer-left', (e) => {
    const id = JSON.parse(e.data).id;
    const p = S.peers.get(id);
    if (p) {
      try { if (p.dc) p.dc.close(); } catch (_) { /* ignore */ }
      try { if (p.pc) p.pc.close(); } catch (_) { /* ignore */ }
      S.peers.delete(id);
    }
    S.selected.delete(id);
    renderPeers();
  });

  es.addEventListener('signal', (e) => {
    const d = JSON.parse(e.data);
    handleSignal(d.from, d.data).catch(() => { /* ignore */ });
  });

  es.addEventListener('relay-start', (e) => {
    receiveRelayStream(JSON.parse(e.data)).catch(() => { /* ignore */ });
  });

  es.addEventListener('relay-file', (e) => {
    const d = JSON.parse(e.data);
    const rec = {
      name: d.name, size: d.size, url: d.url, download: d.name,
      fromName: d.fromName, via: 'relay', time: fmtTime()
    };
    addDownload(rec);
    // 移动端系统分享需要 File，提前异步取 blob，不阻塞界面
    if (IS_MOBILE && navigator.canShare) {
      fetch(d.url).then((r) => r.blob()).then((b) => { rec.blob = b; }).catch(() => { /* ignore */ });
    }
    toast('收到文件：' + d.name, 'good');
  });

  es.addEventListener('text-message', (e) => {
    const d = JSON.parse(e.data);
    addMessage({ text: d.text, fromName: d.fromName, mine: false, time: d.time });
    toast('收到 ' + d.fromName + ' 的消息', 'good');
  });
}

// 流式中继接收：边收边显示进度，收完组装 blob
async function receiveRelayStream(d) {
  const t = {
    meta: { fid: d.fid, name: d.name, size: d.size },
    chunks: [], got: 0, start: Date.now(),
    fromName: d.fromName || '某台设备', via: 'relay'
  };
  S.incoming.set(d.fid, t);
  renderInboxProgress();
  try {
    const res = await fetch(d.url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const reader = res.body.getReader();
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      t.chunks.push(r.value);
      t.got += r.value.byteLength;
      renderInboxProgress();
    }
    const mime = res.headers.get('Content-Type') || 'application/octet-stream';
    const blob = new Blob(t.chunks, { type: mime });
    t.chunks = [];
    if (t.meta.size && blob.size !== t.meta.size) throw new Error('数据不完整');
    const rec = {
      name: t.meta.name, size: t.meta.size, url: URL.createObjectURL(blob),
      download: t.meta.name, fromName: t.fromName, via: 'relay', time: fmtTime(),
      blob
    };
    addDownload(rec);
    toast('收到文件：' + t.meta.name, 'good');
  } catch (_) {
    toast('接收中断：' + t.meta.name, 'warn');
  } finally {
    S.incoming.delete(d.fid);
    renderInboxProgress();
  }
}

// ---------------------------------------------------------------- 设备列表
function addPeer(info) {
  let p = S.peers.get(info.id);
  if (p) { p.name = info.name; return p; }
  p = {
    id: info.id, name: info.name, joinedAt: info.joinedAt,
    mode: 'connecting', pc: null, dc: null, active: null,
    iceQueue: [], timer: null
  };
  S.peers.set(info.id, p);
  // 只有 id 较小的一方发起 offer，避免双方同时协商
  if (typeof RTCPeerConnection === 'undefined') { setMode(p, 'relay'); return p; }
  if (S.id < info.id) createOffer(p);
  p.timer = setTimeout(() => {
    if (!p.dc || p.dc.readyState !== 'open') setMode(p, 'relay');
  }, P2P_TIMEOUT);
  return p;
}

function setMode(p, mode) {
  if (p.mode === mode) return;
  p.mode = mode;
  renderPeers();
}

function renderPeers() {
  const box = $('#peerList');
  $('#peerCount').textContent = S.peers.size;
  $('#onlineNum').textContent = S.peers.size + 1;
  const peers = [...S.peers.values()].sort((a, b) => a.joinedAt - b.joinedAt);
  if (!peers.length) {
    box.innerHTML = '<div class="empty small">还没有其他设备接入<br><span>用手机扫左侧二维码，或在另一台电脑打开同一地址</span></div>';
  } else {
    box.innerHTML = peers.map((p) => {
      const h = hueOf(p.id);
      const sel = S.selected.has(p.id);
      const tags = {
        p2p: '<span class="tag p2p">直连 · 快</span>',
        relay: '<span class="tag relay">中继</span>',
        connecting: '<span class="tag wait">连接中</span>'
      };
      return '<button class="peer' + (sel ? ' selected' : '') + '" data-id="' + esc(p.id) + '">' +
        '<span class="avatar" style="background:hsl(' + h + ' 55% 90%);color:hsl(' + h + ' 45% 30%)">' +
        esc(p.name.slice(0, 1).toUpperCase()) + '</span>' +
        '<span class="peer-info"><span class="peer-name">' + esc(p.name) + '</span>' +
        tags[p.mode] + '</span>' +
        '<span class="check">' + (sel ? '✓' : '') + '</span></button>';
    }).join('');
    box.querySelectorAll('.peer').forEach((b) => b.addEventListener('click', () => {
      const id = b.dataset.id;
      if (S.selected.has(id)) S.selected.delete(id); else S.selected.add(id);
      renderPeers();
    }));
  }
  updateTargetBar();
}

function updateTargetBar() {
  const n = [...S.selected].filter((id) => S.peers.has(id)).length;
  $('#selInfo').textContent = n === 0 ? '未选择接收设备'
    : n === S.peers.size && S.peers.size > 0 ? '发给全部 ' + n + ' 台设备'
      : '发给 ' + n + ' 台设备';
  $('#sendHint').textContent = n === 0 ? '请先在左侧选择接收设备'
    : n === S.peers.size && S.peers.size > 0 ? '将发送给所有在线设备' : '将发送给选中的 ' + n + ' 台设备';
  $('#textHint').textContent = n === 0 ? '请先在左侧选择接收设备'
    : n === S.peers.size && S.peers.size > 0 ? '将发给所有在线设备' : '将发给选中的 ' + n + ' 台设备';
}

function targets() {
  return [...S.selected].filter((id) => S.peers.has(id));
}

$('#selAll').addEventListener('click', () => {
  if (S.peers.size === 0) return;
  const all = [...S.peers.keys()].every((id) => S.selected.has(id));
  S.selected = new Set(all ? [] : S.peers.keys());
  renderPeers();
});

// ---------------------------------------------------------------- WebRTC 直连
function signal(to, data) {
  return fetch('/api/signal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ to, from: S.id, data })
  }).catch(() => { /* 对方可能刚离线 */ });
}

function newPC(p, initiator) {
  const pc = new RTCPeerConnection({ iceServers: [], iceCandidatePoolSize: 0 });
  p.pc = pc;
  if (initiator) bindDC(p, pc.createDataChannel('landrop', { ordered: true }));
  pc.ondatachannel = (e) => bindDC(p, e.channel);
  pc.onicecandidate = (e) => {
    if (e.candidate) signal(p.id, { t: 'ice', c: e.candidate.toJSON() });
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      if (!p.dc || p.dc.readyState !== 'open') setMode(p, 'relay');
    }
  };
  return pc;
}

function bindDC(p, dc) {
  p.dc = dc;
  dc.binaryType = 'arraybuffer';
  dc.bufferedAmountLowThreshold = LOW_WATER;
  dc.onopen = () => {
    clearTimeout(p.timer);
    // 单条消息上限按 SCTP 协商值自适应：Chromium 之间可协商到 256KB，
    // 突破旧固定 64KB 的限制，块数和开销直接降 4 倍
    const max = dc.maxMessageSize || CHUNK;
    p.chunk = Math.max(16384, Math.min(256 * 1024, max));
    setMode(p, 'p2p');
  };
  dc.onclose = () => {
    if (p.active) {
      S.incoming.delete(p.active.meta.fid);
      p.active = null;
      renderInboxProgress();
    }
    setMode(p, 'relay');
  };
  dc.onerror = () => setMode(p, 'relay');
  dc.onmessage = (e) => handleData(p, e.data);
}

async function createOffer(p) {
  try {
    const pc = newPC(p, true);
    await pc.setLocalDescription(await pc.createOffer());
    signal(p.id, { t: 'offer', sdp: pc.localDescription });
  } catch (_) {
    setMode(p, 'relay');
  }
}

async function flushIce(p, pc) {
  const q = p.iceQueue.splice(0);
  for (const c of q) {
    try { await pc.addIceCandidate(c); } catch (_) { /* ignore */ }
  }
}

async function handleSignal(from, data) {
  let p = S.peers.get(from);
  if (!p) {
    p = addPeer({ id: from, name: '设备', joinedAt: Date.now() });
    S.selected.add(from);
    renderPeers();
  }
  try {
    if (data.t === 'offer') {
      const pc = (p.pc && p.pc.signalingState !== 'closed') ? p.pc : newPC(p, false);
      await pc.setRemoteDescription(data.sdp);
      await flushIce(p, pc);
      await pc.setLocalDescription(await pc.createAnswer());
      signal(from, { t: 'answer', sdp: pc.localDescription });
    } else if (data.t === 'answer') {
      if (p.pc && p.pc.signalingState === 'have-local-offer') {
        await p.pc.setRemoteDescription(data.sdp);
        await flushIce(p, p.pc);
      }
    } else if (data.t === 'ice') {
      if (p.pc && p.pc.remoteDescription) {
        try { await p.pc.addIceCandidate(data.c); } catch (_) { /* ignore */ }
      } else p.iceQueue.push(data.c);
    }
  } catch (_) {
    setMode(p, 'relay');
  }
}

function waitDrain(dc) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      dc.removeEventListener('bufferedamountlow', finish);
      clearTimeout(timer);
      resolve();
    };
    dc.addEventListener('bufferedamountlow', finish, { once: true });
    const timer = setTimeout(finish, 16);
  });
}

// ---------------------------------------------------------------- 接收到的数据
function handleData(p, data) {
  if (typeof data === 'string') {
    let msg;
    try { msg = JSON.parse(data); } catch (_) { return; }
    if (msg.t === 'meta') {
      const t = {
        meta: msg, chunks: [], got: 0, start: Date.now(),
        fromName: msg.fromName || '某台设备'
      };
      S.incoming.set(msg.fid, t);
      p.active = t;
      renderInboxProgress();
    } else if (msg.t === 'end' || msg.t === 'abort') {
      const t = p.active;
      if (!t) return;
      p.active = null;
      S.incoming.delete(t.meta.fid);
      if (msg.t === 'end') {
        const mime = t.meta.mime || 'application/octet-stream';
        const blob = new Blob(t.chunks, { type: mime });
        t.chunks = [];
        if (t.meta.size && blob.size !== t.meta.size) {
          toast('文件不完整，传输中断：' + t.meta.name, 'warn');
          renderInboxProgress();
          return;
        }
        // 移动端直接持有 File，供系统分享/保存到「文件」使用
        const rec = {
          name: t.meta.name, size: t.meta.size, url: URL.createObjectURL(blob),
          download: t.meta.name, fromName: t.fromName, via: 'p2p', time: fmtTime(),
          file: new File([blob], t.meta.name, { type: mime })
        };
        addDownload(rec);
        toast('收到文件：' + t.meta.name, 'good');
      }
      renderInboxProgress();
    }
    return;
  }
  const t = p.active;
  if (!t) return;
  const buf = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer || data);
  t.chunks.push(buf);
  t.got += buf.byteLength;
  renderInboxProgress();
}

let lastInboxPaint = 0;
let lastInboxKey = '';
function renderInboxProgress() {
  const box = $('#inboxProgress');
  const list = [...S.incoming.values()];
  // 仅当进行中的文件集合变化（新文件 / 完成 / 中断）才立即渲染，chunks 期间按 100ms 节流
  const key = list.map((t) => t.meta.fid).join('|');
  const now = performance.now();
  if (key === lastInboxKey && now - lastInboxPaint < 100) return;
  lastInboxKey = key;
  lastInboxPaint = now;
  box.innerHTML = list.map((t) => {
    const pct = t.meta.size ? Math.min(100, t.got / t.meta.size * 100) : 0;
    return '<div class="task"><div class="task-icon in">↓</div><div class="task-main">' +
      '<div class="task-top"><span class="task-name">' + esc(t.meta.name) + '</span>' +
      '<span class="task-state">接收中 ' + pct.toFixed(0) + '%</span></div>' +
      '<div class="task-meta">来自 ' + esc(t.fromName) + ' · ' + (t.via === 'relay' ? '中继' : '直连') + ' · ' + fmtSize(t.got) + ' / ' + fmtSize(t.meta.size) + '</div>' +
      '<div class="bar"><i style="width:' + pct + '%"></i></div></div></div>';
  }).join('');
  box.style.display = list.length ? '' : 'none';
}

// ---------------------------------------------------------------- 下载列表
function addDownload(d) {
  S.downloads.unshift(d);
  renderDownloads();
  if (!S.autoDownload) return;
  if (IS_MOBILE) {
    // 移动端静默 a.click() 会被浏览器拦截；改由用户点保存条触发
    S.saveQueue.push(d);
    renderSaveDock();
  } else {
    triggerDownload(d);
  }
}

function makeFile(d) {
  if (d.file) return d.file;
  if (d.blob) return new File([d.blob], d.download || d.name, { type: d.blob.type || 'application/octet-stream' });
  return null;
}

// 用户手势中触发：移动端优先系统分享（iOS「存储到文件」/ Android 保存到下载），桌面直接下载
function triggerDownload(d) {
  const file = makeFile(d);
  if (IS_MOBILE && file && navigator.share && navigator.canShare) {
    try {
      if (navigator.canShare({ files: [file] })) {
        navigator.share({ files: [file], title: d.name }).catch(() => { /* 用户取消 */ });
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
    '<div class="sd-sub">' + fmtSize(d.size) + ' · ' + (S.saveQueue.length > 1 ? '还有 ' + (S.saveQueue.length - 1) + ' 个待保存' : '来自 ' + esc(d.fromName)) + '</div></div>' +
    '<button class="sd-save">保存</button><button class="sd-skip">稍后</button>';
  dock.querySelector('.sd-save').addEventListener('click', () => {
    triggerDownload(d);
    S.saveQueue.pop();
    renderSaveDock();
  });
  dock.querySelector('.sd-skip').addEventListener('click', () => {
    S.saveQueue.shift();
    renderSaveDock();
  });
}

function renderDownloads() {
  const box = $('#inboxList');
  if (!S.downloads.length) {
    box.innerHTML = '<div class="empty small">还没有收到文件<br><span>其他设备发来的文件会出现在这里</span></div>';
    return;
  }
  box.innerHTML = S.downloads.map((d, i) =>
    '<div class="file-card">' +
    '<span class="file-icon">' + esc((d.name.split('.').pop() || 'FILE').slice(0, 4).toUpperCase()) + '</span>' +
    '<span class="file-info"><span class="file-name">' + esc(d.name) + '</span>' +
    '<span class="file-sub">' + fmtSize(d.size) + ' · 来自 ' + esc(d.fromName) + ' · ' + esc(d.time) +
    ' · <em class="' + d.via + '">' + (d.via === 'p2p' ? '直连' : '中继') + '</em></span></span>' +
    '<button class="dl" data-i="' + i + '">' + (IS_MOBILE ? '保存' : '下载') + '</button></div>'
  ).join('');
  box.querySelectorAll('.dl').forEach((b) => b.addEventListener('click', () => {
    triggerDownload(S.downloads[Number(b.dataset.i)]);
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
    '<div class="msg-head"><b>' + esc(m.mine ? '我 → ' + m.toName : m.fromName || '某台设备') + '</b>' +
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

async function sendText() {
  const input = $('#textInput');
  const text = input.value.replace(/\r/g, '').trim();
  if (!text) { toast('请输入文字', 'warn'); return; }
  const ts = targets();
  if (!ts.length) { toast('请先在左侧选择接收设备', 'warn'); return; }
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
    toast(all ? '已发给所有人' : '已发给 ' + d.sent + ' 台设备', 'good');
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
    '<div class="task-top"><span class="task-name"></span><span class="task-state"></span></div>' +
    '<div class="task-meta"></div><div class="bar"><i></i></div></div>' +
    '<button class="task-cancel" title="取消">×</button>';
  el.querySelector('.task-name').textContent = rec.name;
  rec.el = el;
  rec.lastPaint = 0;
  rec.lastBytes = 0;
  rec.lastTick = performance.now();
  rec.speed = 0;
  el.querySelector('.task-cancel').addEventListener('click', () => cancelRec(rec));
  $('#transferList').prepend(el);
  $('#transferCount').textContent = S.outbound.length + 1;
  S.outbound.push(rec);
  $('#emptyTasks').style.display = 'none';
  updateRec(rec, true);
  return rec;
}

function cancelRec(rec) {
  rec.cancelled = true;
  rec.state = 'cancelled';
  if (rec.xhr) { try { rec.xhr.abort(); } catch (_) { /* ignore */ } }
  updateRec(rec, true);
}

function updateRec(rec, force) {
  if (!rec.el) return;
  const now = performance.now();
  if (!force && now - rec.lastPaint < 40) return;
  const dt = (now - rec.lastTick) / 1000;
  if (dt > 0.25) {
    rec.speed = (rec.sent - rec.lastBytes) / dt;
    rec.lastBytes = rec.sent;
    rec.lastTick = now;
  }
  rec.lastPaint = now;
  const pct = rec.size ? Math.min(100, rec.sent / rec.size * 100) : 0;
  const q = (s) => rec.el.querySelector(s);
  const labels = {
    sending: rec.via === 'relay' ? '中继上传 ' + pct.toFixed(0) + '%' : '直连发送 ' + pct.toFixed(0) + '%',
    done: '已完成', error: '失败', cancelled: '已取消', retry: '切换中继…'
  };
  q('.task-state').textContent = labels[rec.state] || '准备中';
  q('.task-state').className = 'task-state ' + rec.state;
  q('.task-meta').textContent = '→ ' + rec.toName + ' · ' + fmtSize(rec.sent) + ' / ' + fmtSize(rec.size) +
    (rec.state === 'sending' ? ' · ' + fmtSpeed(rec.speed) : '') +
    (rec.error ? ' · ' + rec.error : '');
  q('.bar i').style.width = pct + '%';
  q('.bar').className = 'bar ' + rec.state;
  q('.task-cancel').style.display = (rec.state === 'sending' || rec.state === 'retry') ? '' : 'none';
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
      '<span class="queue-sub">' + fmtSize(it.size) + ' · 发给 ' + it.targetCount + ' 台</span>' +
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
  if (!ts.length) { toast('请先在左侧选择接收设备', 'warn'); return; }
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
  const tids = item.targetIds.filter((id) => S.peers.has(id));
  if (!tids.length) { toast('接收设备已离线，已跳过：' + item.name, 'warn'); return; }
  const p2p = tids.filter((id) => {
    const p = S.peers.get(id);
    return p && p.dc && p.dc.readyState === 'open';
  });
  const relay = tids.filter((id) => !p2p.includes(id));

  // 多设备并行发送：不再逐个等待，总耗时取决于最慢的一条链路
  const jobs = [];
  for (const id of p2p) {
    const p = S.peers.get(id);
    const rec = addOutbound({
      name: file.name, size: file.size, sent: 0, state: 'sending',
      via: 'p2p', toName: p.name, error: '', speed: 0
    });
    jobs.push(sendP2P(file, p, rec));
  }
  if (relay.length) {
    const all = relay.length === S.peers.size && S.peers.size > 0;
    const toName = all ? '所有人' : relay.map((id) => S.peers.get(id)?.name || '设备').join('、');
    const rec = addOutbound({
      name: file.name, size: file.size, sent: 0, state: 'sending',
      via: 'relay', toName, error: '', speed: 0
    });
    jobs.push(sendRelay(file, all ? '*' : relay.join(','), rec));
  }
  await Promise.all(jobs);
}

async function sendP2P(file, p, rec) {
  const dc = p.dc;
  const fid = 'f' + (++S.seq) + '-' + Date.now().toString(36);
  try {
    const pay = p.chunk || CHUNK;
    dc.send(JSON.stringify({
      t: 'meta', fid, name: file.name, size: file.size,
      mime: file.type || '', cs: pay, from: S.id, fromName: S.name
    }));
    const readSize = readSizeFor(file.size);
    let off = 0;
    while (off < file.size) {
      if (rec.cancelled) throw new Error('cancelled');
      if (dc.readyState !== 'open') throw new Error('连接中断');
      // 一次异步读取大块，之后在内存中切块同步发送，避免每块一次异步往返
      const end = Math.min(off + readSize, file.size);
      const big = await file.slice(off, end).arrayBuffer();
      let pos = 0;
      while (pos < big.byteLength) {
        if (rec.cancelled) throw new Error('cancelled');
        if (dc.readyState !== 'open') throw new Error('连接中断');
        let waited = 0;
        while (dc.bufferedAmount > HIGH_WATER) {
          if (rec.cancelled || dc.readyState !== 'open') throw new Error('连接中断');
          if (waited > 15000) throw new Error('连接无响应');
          const t = Date.now();
          await waitDrain(dc);
          waited += Date.now() - t;
          if (dc.bufferedAmount <= HIGH_WATER) waited = 0;
        }
        if (rec.cancelled) throw new Error('cancelled');
        const len = Math.min(pay, big.byteLength - pos);
        // send() 按规范在调用时复制数据，传视图即可，避免 slice 再拷一次
        dc.send(new Uint8Array(big, pos, len));
        pos += len;
        rec.sent = off + pos; // 块内也更新，进度随发送连续推进
        updateRec(rec);
      }
      off = end;
      rec.sent = off;
      updateRec(rec);
    }
    dc.send(JSON.stringify({ t: 'end', fid }));
    rec.sent = file.size;
    rec.state = 'done';
  } catch (e) {
    try {
      if (dc.readyState === 'open') dc.send(JSON.stringify({ t: 'abort', fid }));
    } catch (_) { /* ignore */ }
    if (rec.cancelled) {
      rec.state = 'cancelled';
    } else {
      // 直连中途断开：改用中继重发整个文件，仍只发给原接收方
      rec.state = 'retry'; rec.sent = 0; rec.via = 'relay';
      rec.toName = p.name;
      updateRec(rec, true);
      try { await sendRelay(file, p.id, rec); } catch (e2) { rec.state = 'error'; rec.error = e2.message; }
    }
  }
  updateRec(rec, true);
}

function sendRelay(file, to, rec) {
  return new Promise((resolve, reject) => {
    const params = new URLSearchParams({
      to, name: file.name, from: S.id, fromName: S.name, size: file.size
    });
    const xhr = new XMLHttpRequest();
    rec.xhr = xhr;
    // 流式中继：服务端把上传流实时转发给接收方，不落盘不等待
    xhr.open('POST', '/api/relay/stream?' + params.toString(), true);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => {
      rec.sent = e.loaded;
      rec.state = 'sending';
      updateRec(rec);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        rec.sent = file.size;
        rec.state = 'done';
        updateRec(rec, true);
        resolve();
      } else reject(new Error('中继上传失败 ' + xhr.status));
    };
    xhr.onerror = () => reject(new Error('网络中断'));
    xhr.onabort = () => reject(new Error('cancelled'));
    xhr.send(file);
  }).catch((e) => {
    rec.state = rec.cancelled ? 'cancelled' : 'error';
    rec.error = rec.cancelled ? '' : e.message;
    updateRec(rec, true);
  });
}

// ---------------------------------------------------------------- 交互绑定
const drop = $('#drop');
const fileInput = $('#fileInput');

$('#pickBtn').addEventListener('click', (e) => { e.stopPropagation(); fileInput.click(); });
drop.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  if (fileInput.files.length) enqueue([...fileInput.files]);
  fileInput.value = '';
});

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
    localStorage.setItem('landrop.name', S.name);
    fetch('/api/rename', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: S.id, name: S.name })
    }).catch(() => { /* 离线时忽略 */ });
  }, 400);
});

$('#autoDl').addEventListener('change', (e) => {
  S.autoDownload = e.target.checked;
  localStorage.setItem('landrop.auto', e.target.checked ? '1' : '0');
});

$('#clearDone').addEventListener('click', () => {
  S.outbound = S.outbound.filter((r) => {
    const done = (r.state === 'done' || r.state === 'error' || r.state === 'cancelled');
    if (done && r.el) r.el.remove();
    return !done;
  });
  $('#transferCount').textContent = S.outbound.length;
  $('#emptyTasks').style.display = S.outbound.length ? 'none' : '';
});

// ---------------------------------------------------------------- PWA
let installPrompt = null;
const inStandalone = () =>
  (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
  navigator.standalone === true;

function setupPwa() {
  const hint = $('#installHint');
  if (inStandalone()) {
    hint.textContent = '已以应用模式运行，离线也能打开页面。';
    return;
  }
  const iOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
  if (!window.isSecureContext) {
    hint.textContent = iOS
      ? '当前地址不是安全上下文；iPhone 可用 Safari「分享 → 添加到主屏幕」全屏打开。'
      : '当前地址不能安装应用。本机改用 http://localhost:' + location.port + ' 打开即可安装，无需 HTTPS 或证书。';
    return;
  }
  if (iOS) {
    hint.textContent = 'iPhone / iPad：点 Safari 分享按钮 →「添加到主屏幕」，即可全屏打开。';
    return;
  }
  hint.textContent = '可安装为独立应用：全屏窗口、桌面图标，离线也能打开页面。';
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  $('#installBtn').hidden = false;
});

$('#installBtn').addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  const choice = await installPrompt.userChoice.catch(() => ({ outcome: 'dismissed' }));
  installPrompt = null;
  $('#installBtn').hidden = true;
  toast(choice.outcome === 'accepted' ? '正在安装…' : '已取消安装', choice.outcome === 'accepted' ? 'good' : '');
});

window.addEventListener('appinstalled', () => {
  installPrompt = null;
  $('#installBtn').hidden = true;
  $('#installHint').textContent = '已安装，可从桌面或启动台打开。';
  toast('已安装到本机', 'good');
});

// localhost / 127.0.0.1 属于安全上下文，Service Worker 无需 HTTPS 即可注册
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js').then((reg) => {
    reg.addEventListener('updatefound', () => {
      const sw = reg.installing;
      if (!sw) return;
      sw.addEventListener('statechange', () => {
        if (sw.state === 'installed' && navigator.serviceWorker.controller) {
          toast('页面已更新，刷新后生效', 'good');
        }
      });
    });
  }).catch(() => { /* 不支持时忽略，页面照常可用 */ });
}

// ---------------------------------------------------------------- 启动
setupPwa();
$('#myName').value = S.name;
$('#autoDl').checked = S.autoDownload;
renderPeers();
renderDownloads();
renderMessages();
renderQueue();
renderSaveDock();
setStatus(false, '连接中…');
connect();
window.addEventListener('beforeunload', () => { if (S.es) S.es.close(); });
