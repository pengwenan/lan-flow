'use strict';

/* LAN Flow 前端：房间 / WebRTC 直传 / HTTP 中继兜底 / 界面 */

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

// 我在本轮会话里主动取消勾选的设备：只记"排除项"，刷新后依然保持屏蔽
const blockedFromStore = (() => {
  try {
    const v = JSON.parse(sessionStorage.getItem('lan-flow.blocked') || '[]');
    return Array.isArray(v) ? v : [];
  } catch (_) { return []; }
})();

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
  seq: 0,
  incoming: new Map(),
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
    setStatus(false, navigator.onLine === false ? '离线 · 缓存页面' : '重连中…');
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
    applyRoster(JSON.parse(e.data).peers); // 增量更新，保留仍在线的直连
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
    const p = S.peers.get(id);
    if (p) {
      dropActiveIncoming(p);
      try { if (p.dc) p.dc.close(); } catch (_) { /* ignore */ }
      try { if (p.pc) p.pc.close(); } catch (_) { /* ignore */ }
      S.peers.delete(id);
    }
    syncSelection();
    renderPeers();
    renderInboxProgress();
  });

  es.addEventListener('signal', (e) => {
    const d = JSON.parse(e.data);
    handleSignal(d.from, d.data).catch(() => { /* ignore */ });
  });

  es.addEventListener('relay-file', (e) => {
    const d = JSON.parse(e.data);
    if (!acceptIncoming(d.from)) return;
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

  // 接收方拒收：发送端不要假装成功
  es.addEventListener('relay-declined', (e) => {
    const d = JSON.parse(e.data);
    const rec = findRelayRec(d);
    if (!rec) return;
    rec.frozen = true; // 已定性，别让后续"网络中断"覆盖原因
    rec.state = 'error';
    rec.error = (d.byName || '对方') + ' 已关闭接收';
    updateRec(rec, true);
  });

  // 中继侧中止（写入失败 / 上传不完整）：如实报错
  es.addEventListener('relay-abort', (e) => {
    const d = JSON.parse(e.data);
    const rec = findRelayRec(d);
    if (!rec || rec.state === 'done') return;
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
  return S.outbound.find((r) => r.fid === d.fid) ||
    S.outbound.find((r) => r.via === 'relay' && r.name === d.name && r.state === 'sending');
}

// 增量应用花名册：只新增/更新真正变化的设备，绝不在 SSE 重连时
// 无条件关闭仍然在线的 DC/PC（移动端打开文件选择器会触发重连，
// 旧逻辑会把刚建好的直连全部拆掉，选完文件只能走中继）。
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
    const p = S.peers.get(id);
    dropActiveIncoming(p);
    try { if (p.dc) p.dc.close(); } catch (_) { /* ignore */ }
    try { if (p.pc) p.pc.close(); } catch (_) { /* ignore */ }
    clearTimeout(p.timer);
    S.peers.delete(id);
    changed = true;
  }
  S.rosterReady = true;
  syncAccept(); // 重连后白名单需要重新上报
  if (changed) { syncSelection(); renderPeers(); renderInboxProgress(); }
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
    allow: info.allow === undefined ? null : info.allow,
    mode: 'connecting', pc: null, dc: null, active: null,
    iceQueue: [], timer: null, acks: new Map(), earlyAcks: new Map(), progs: new Map(), declined: new Set(),
    // 直连自愈用的状态：openWait 等 onopen+pong，negoP 标记本轮协商，
    // rx 记录接收方真实消费速率（自适应限速用）
    openWait: null, negoP: null, lastP2P: 0, rtimer: null, rx: null
  };
  S.peers.set(info.id, p);
  // 只有 id 较小的一方发起 offer，避免双方同时协商
  if (typeof RTCPeerConnection === 'undefined') { setMode(p, 'relay'); return p; }
  if (S.id < info.id) ensureP2P(p);
  p.timer = setTimeout(() => {
    if (!p.dc || p.dc.readyState !== 'open') setMode(p, 'relay');
  }, P2P_TIMEOUT);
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
      const reach = peerAcceptsMe(p);
      const tags = {
        p2p: '<span class="tag p2p">直连 · 快</span>',
        relay: '<span class="tag relay">中继</span>',
        connecting: '<span class="tag wait">连接中</span>'
      };
      return '<button class="peer' + (sel ? ' selected' : '') + (reach ? '' : ' muted') +
        '" data-id="' + esc(p.id) + '">' +
        '<span class="avatar" style="background:hsl(' + h + ' 55% 90%);color:hsl(' + h + ' 45% 30%)">' +
        esc(p.name.slice(0, 1).toUpperCase()) + '</span>' +
        '<span class="peer-info"><span class="peer-name">' + esc(p.name) + '</span>' +
        (reach ? tags[p.mode] : '<span class="tag lock">已关闭接收</span>') + '</span>' +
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
    ? (blocked ? '对方已关闭接收，请换一台设备' : '请先在左侧选择接收设备')
    : all ? '将发送给所有在线设备' : '将发送给选中的 ' + ok.length + ' 台设备';
  $('#sendHint').textContent = hint;
  $('#textHint').textContent = ok.length === 0
    ? (blocked ? '对方已关闭接收，请换一台设备' : '请先在左侧选择接收设备')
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
  if (initiator) bindDC(p, pc.createDataChannel('lan-flow', { ordered: true }));
  pc.ondatachannel = (e) => bindDC(p, e.channel);
  pc.onicecandidate = (e) => {
    if (e.candidate) signal(p.id, { t: 'ice', c: e.candidate.toJSON() });
  };
  pc.onconnectionstatechange = () => {
    const st = pc.connectionState;
    if (st === 'connected') { clearTimeout(p.rtimer); return; }
    // disconnected 多半是链路抖动/切网：给 4 秒恢复窗口，别立刻判死走中继
    if (st === 'disconnected') {
      clearTimeout(p.rtimer);
      const recheck = () => {
        if (pc.connectionState === 'connected') return;
        // 移动端文件选择器会让页面进后台：后台期间不判死，回前台再给机会
        if (typeof document !== 'undefined' && document.hidden) {
          p.rtimer = setTimeout(recheck, 4000);
          return;
        }
        p.p2pOk = false;
        setMode(p, 'relay');
      };
      p.rtimer = setTimeout(recheck, 4000);
      return;
    }
    if (st === 'failed' || st === 'closed') {
      clearTimeout(p.rtimer);
      if (dropActiveIncoming(p)) renderInboxProgress();
      p.p2pOk = false;
      if (!p.dc || p.dc.readyState !== 'open') setMode(p, 'relay');
    }
  };
  return pc;
}

// 彻底拆掉一对 pc/dc，为下一次重新协商让路（不能留半死的连接）
function cleanupPC(p) {
  clearInterval(p.pingTimer);
  clearTimeout(p.rtimer);
  clearTimeout(p.timer);
  p.pingTimer = null;
  p.rtimer = null;
  p.p2pOk = false;
  const dc = p.dc, pc = p.pc;
  p.dc = null;
  p.pc = null;
  if (dc) {
    dc.onopen = dc.onclose = dc.onerror = dc.onmessage = null;
    try { dc.close(); } catch (_) { /* ignore */ }
  }
  if (pc) {
    pc.onconnectionstatechange = pc.ondatachannel = pc.onicecandidate = null;
    try { pc.close(); } catch (_) { /* ignore */ }
  }
}

// 心跳只在空闲时跑：大文件传输期间 prog/ack 已证明链路双向可达，
// 暂停 600ms 的 ping 可以减少几百条小包与数据抢 SCTP 队列。
function startPing(p, dc) {
  clearInterval(p.pingTimer);
  p.pingTimer = setInterval(() => {
    if (dc.readyState !== 'open') { clearInterval(p.pingTimer); return; }
    try { dc.send(JSON.stringify({ t: 'ping', from: S.id })); } catch (_) { clearInterval(p.pingTimer); }
  }, 600);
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
    // 数据通道可能显示 open 但数据实际送不到（WKWebView 等 WebView 的已知问题），
    // 直接按 open 就当直连会造成"秒100%假成功/文件损坏/无接收进度"。
    // 先探测：ping→pong 收到才认定 P2P 真正可用，否则保持中继模式。
    p.p2pOk = false;
    // 自愈重试期间别把"中继"闪成"连接中"，连上了再由 pong 改回直连
    if (p.mode !== 'relay') setMode(p, 'connecting');
    startPing(p, dc);
    setTimeout(() => {
      clearInterval(p.pingTimer);
      if (!p.p2pOk && p.mode !== 'relay') setMode(p, 'relay');
    }, 5000);
  };
  dc.onclose = () => {
    clearInterval(p.pingTimer);
    if (dropActiveIncoming(p)) renderInboxProgress();
    // 连接关闭：立即让所有等待的回执失败，触发中继降级，不必等超时
    if (p.acks) {
      for (const [, w] of p.acks) { clearInterval(w.timer); w.resolve({ ok: false, reason: '连接断开' }); }
      p.acks.clear();
    }
    if (p.progs) p.progs.clear();
    // ACK 可能刚好在 close 前后到达：留一个宽限期给 waitAck 消费
    if (p.earlyAcks) {
      const pending = p.earlyAcks;
      setTimeout(() => { if (p.earlyAcks === pending) pending.clear(); }, 5000);
    }
    p.p2pOk = false;
    settleOpen(p, false);
    setMode(p, 'relay');
  };
  // onerror 只说明传输层报过错，通道可能还活着：绝不丢弃进行中的接收，
  // 也不因此判定直连不可用（曾导致一次偶发报错就永久中继）
  dc.onerror = () => {
    if (dc.readyState === 'open') return;
    p.p2pOk = false;
    setMode(p, 'relay');
  };
  dc.onmessage = (e) => handleData(p, e.data);
}

async function createOffer(p) {
  try {
    const pc = newPC(p, true);
    await pc.setLocalDescription(await pc.createOffer());
    signal(p.id, { t: 'offer', sdp: pc.localDescription });
  } catch (_) {
    settleOpen(p, false);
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
    syncSelection();
    renderPeers();
  }
  try {
    if (data.t === 'need-offer') {
      // 大 id 一方不能主动协商，只能请小 id 一方重新发 offer
      if (S.id < from) ensureP2P(p);
      return;
    }
    if (data.t === 'offer') {
      // 已经有活着的数据通道：双方在抢着协商（glare），忽略这份 offer
      if (p.dc && p.dc.readyState === 'open' && p.p2pOk) return;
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
    settleOpen(p, false);
    setMode(p, 'relay');
  }
}

function dcSafeSend(dc, data) {
  if (dc && dc.readyState === 'open') { dc.send(data); return true; }
  return false;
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 等本地发送缓冲真正排空（= 对端把队列吃完了）。
// 判死条件不是"花了多久"，而是"接收方的已收字节长时间不涨"——
// 慢链路只是慢，不该被当成失败。
function waitFlush(dc, p, stallMs) {
  // 兼容旧调用：waitFlush(dc, 8000)
  if (typeof p === 'number') { stallMs = p; p = null; }
  if (!stallMs) stallMs = 90000;
  return new Promise((resolve) => {
    let last = dc.bufferedAmount;
    let lastLive = Date.now();
    const tick = () => {
      if (dc.readyState !== 'open') return resolve(false);
      const now = dc.bufferedAmount;
      if (now <= 0) return resolve(true);
      if (now < last || (p && p.rx && Date.now() - p.rx.at < 1500)) {
        last = now;
        lastLive = Date.now();
      }
      if (Date.now() - lastLive > stallMs) return resolve(false);
      setTimeout(tick, 150);
    };
    if (dc.bufferedAmount <= 0) return resolve(true);
    setTimeout(tick, 120);
  });
}

// 等接收方回执（ok + 已收字节数），超时按失败处理。
// 先消费 earlyAcks：大文件 end 的回执可能早于等待者注册。
function waitAck(p, fid, ms) {
  return new Promise((resolve) => {
    const early = p.earlyAcks && p.earlyAcks.get(fid);
    if (early) { p.earlyAcks.delete(fid); resolve(early); return; }
    const waiter = { resolve, timer: null, lastLive: Date.now() };
    const done = (result) => {
      clearInterval(waiter.timer);
      if (p.acks.get(fid) === waiter) p.acks.delete(fid);
      resolve(result);
    };
    waiter.done = done;
    // 大文件不能按固定时长判死：只要接收方的 prog 还在增长就继续等，
    // 只有"连续 ms 毫秒没有任何进展"才算失败（bufferedAmount 在部分 WebView 恒 0）。
    waiter.timer = setInterval(() => {
      // 后台标签页/系统休眠时 JS 被冻结，不能据此判死
      if (typeof document !== 'undefined' && document.hidden) { waiter.lastLive = Date.now(); return; }
      if (Date.now() - waiter.lastLive > ms) done({ ok: false, reason: '回执超时' });
    }, 1000);
    p.acks.set(fid, waiter);
  });
}

// 通道还开着、但之前被判成中继的设备：发文件前快速 ping 一次，
// 能通就继续走直连——避免"失败过一次就永远中继"
function probeP2P(p, ms = 1500) {
  const dc = p.dc;
  if (!dc || dc.readyState !== 'open') return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      p.probe = null;
      if (ok) { p.p2pOk = true; setMode(p, 'p2p'); } else { p.p2pOk = false; }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), ms);
    p.probe = finish;
    try { dcSafeSend(dc, JSON.stringify({ t: 'ping', from: S.id, probe: 1 })); } catch (_) { finish(false); }
  });
}

// ---------------------------------------------------------------- 直连自愈
// 老实现只在 addPeer 时协商一次：一旦第一次没连上、或者中途 dc 断过一次，
// 这台设备在这次会话里就永远走中继了。这是"全部中继"的根因。
// 现在改成：任何时刻都能重新协商，直到直连真的建立起来（或确实不可达）。

function settleOpen(p, ok) {
  const w = p.openWait;
  if (!w) return;
  p.openWait = null;
  clearTimeout(w.timer);
  w.resolve(!!ok);
}

function waitOpen(p, ms) {
  settleOpen(p, false);
  return new Promise((resolve) => {
    const w = { resolve };
    w.timer = setTimeout(() => {
      if (p.openWait !== w) return;
      p.openWait = null;
      // 超时也可能只是 pong 没回来，但通道其实活着：这种情况仍算可用
      resolve(!!(p.p2pOk && p.dc && p.dc.readyState === 'open'));
    }, ms);
    p.openWait = w;
  });
}

// 确保与某台设备有一条可用的直连；必要时重新协商
async function ensureP2P(p, ms = 6000) {
  if (!p || typeof RTCPeerConnection === 'undefined') return false;
  // 正在收文件时不动通道，否则会丢掉半截接收
  if (p.active) return !!(p.dc && p.dc.readyState === 'open' && p.p2pOk);
  if (!S.peers.has(p.id)) return false;

  const dc = p.dc;
  if (dc && dc.readyState === 'open') {
    if (p.p2pOk) return true;
    return probeP2P(p, 1500);
  }
  if (p.negoP) return p.negoP; // 同一轮协商进行中，复用

  p.lastP2P = Date.now();
  const wait = waitOpen(p, ms);
  p.negoP = wait.then((ok) => { p.negoP = null; return ok; }, () => { p.negoP = null; return false; });
  cleanupPC(p);
  if (p.mode !== 'relay') setMode(p, 'connecting');
  if (S.id < p.id) createOffer(p);
  else signal(p.id, { t: 'need-offer' });
  return p.negoP;
}

// 后台自愈：中继模式的设备隔 20 秒再试一次协商，网络恢复后自动回到直连
setInterval(() => {
  if (document.hidden || !S.peers.size) return;
  for (const p of S.peers.values()) {
    if (p.mode === 'p2p' || p.active || p.negoP) continue;
    if (!S.selected.has(p.id)) continue;
    if (Date.now() - (p.lastP2P || 0) < 20000) continue;
    ensureP2P(p, 5000).catch(() => { /* ignore */ });
  }
}, 15000);

// 大文件边收边合并成 Blob：移动端内存里堆几百 MB 的 ArrayBuffer 很容易被系统杀掉标签页，
// 而 Blob 在 Chromium 里会落盘，堆占用只保留最后一段
const COMPACT_AT = (IS_MOBILE ? 20 : 32) * 1024 * 1024;
function pushChunk(t, chunk) {
  t.chunks.push(chunk);
  t.got += chunk.byteLength;
  t.lastGotAt = Date.now();
  t.pending = (t.pending || 0) + chunk.byteLength;
  if (t.pending >= COMPACT_AT) {
    try {
      t.parts = t.parts || [];
      t.parts.push(new Blob(t.chunks, { type: t.meta.mime || '' }));
      t.chunks = [];
      t.pending = 0;
    } catch (_) { /* 合并失败就继续攒着，不影响接收 */ }
  }
}

function blobOf(t, mime) {
  const parts = t.parts && t.parts.length ? [...t.parts, ...t.chunks] : t.chunks;
  t.parts = null;
  t.chunks = [];
  // 只有一个 Blob 且类型一致时直接复用，300MB 文件可省掉最后一次全量复制
  if (parts.length === 1 && parts[0] instanceof Blob && (!mime || parts[0].type === mime)) return parts[0];
  return new Blob(parts, { type: mime });
}

// ---------------------------------------------------------------- 接收到的数据
function handleData(p, data) {
  if (typeof data === 'string') {
    let msg;
    try { msg = JSON.parse(data); } catch (_) { return; }
    if (msg.t === 'ping') {
      // 直连可用性探测：能回 pong 说明数据通道真的双向可达
      try { dcSafeSend(p.dc, JSON.stringify({ t: 'pong', to: msg.from })); } catch (_) { /* ignore */ }
      return;
    }
    if (msg.t === 'pong' && (!msg.to || msg.to === S.id)) {
      p.p2pOk = true;
      clearInterval(p.pingTimer);
      setMode(p, 'p2p');
      settleOpen(p, true); // 重新协商完成：open + 双向可达才算直连成立
      if (p.probe) { p.probe(true); return; } // 发包前的探活回执
      return;
    }
    if (msg.t === 'ack') {
      // 接收方确认：解决发送方 dc.send() 假成功（数据堆在缓冲、对端其实没收到）
      const result = { ok: !!msg.ok, got: typeof msg.got === 'number' ? msg.got : undefined };
      const waiter = p.acks && p.acks.get(msg.fid);
      if (waiter) {
        if (waiter.done) waiter.done(result);
        else { p.acks.delete(msg.fid); clearTimeout(waiter.timer); waiter.resolve(result); }
      } else if (p.earlyAcks) {
        // 大文件：end 的回执可能早于 waitFlush 完成，先存着，等等待者注册时消费
        p.earlyAcks.set(msg.fid, result);
        setTimeout(() => { if (p.earlyAcks.get(msg.fid) === result) p.earlyAcks.delete(msg.fid); }, 60000);
      }
      return;
    }
    if (msg.t === 'prog') {
      // 接收方真实收到字节数回执：发送端进度以对端实测为准，
      // WKWebView 下 bufferedAmount 疑似恒 0，本地进度会假满，必须由接收方驱动
      const r = p.progs && p.progs.get(msg.fid);
      if (typeof msg.got === 'number') {
        // 顺带算出接收方的真实消费速率：发送节奏按它来定，慢就慢慢传
        const now = Date.now();
        const rx = p.rx || (p.rx = { got: 0, at: now, rate: 0 });
        const dt = now - rx.at;
        const dv = msg.got - rx.got;
        if (rx.got > 0 && dt > 60 && dv >= 0) {
          const inst = dv / (dt / 1000);
          rx.rate = rx.rate > 0 ? rx.rate * 0.6 + inst * 0.4 : inst;
        }
        rx.got = msg.got;
        rx.at = now;
      }
      // 接收方还在推进：刷新 ACK 等待的活跃时间，避免大文件被固定超时误判
      const waiter = p.acks && p.acks.get(msg.fid);
      if (waiter) waiter.lastLive = Date.now();
      if (r && typeof msg.got === 'number' && msg.got > r.sent) {
        r.sent = Math.min(msg.got, Math.floor(r.size * 0.96));
        updateRec(r);
      }
      return;
    }
    if (msg.t === 'declined') {
      // 接收方明确拒收（不在他的接收列表里）：通知发送流程立刻停手
      if (p.declined) p.declined.add(msg.fid);
      return;
    }
    if (msg.t === 'meta') {
      // 兜底校验：没被我选中的设备不能往我这儿推文件
      if (!acceptIncoming(msg.from)) {
        try { dcSafeSend(p.dc, JSON.stringify({ t: 'declined', fid: msg.fid })); } catch (_) { /* ignore */ }
        return;
      }
      const t = {
        meta: msg, chunks: [], got: 0, start: Date.now(), lastGotAt: Date.now(),
        lastProg: 0, lastProgAt: 0,
        fromName: msg.fromName || '某台设备'
      };
      S.incoming.set(msg.fid, t);
      p.active = t;
      renderInboxProgress();
    } else if (msg.t === 'end' || msg.t === 'abort') {
      const t = p.active;
      if (!t) {
        // 没收到 meta 就收到 end（或 meta 丢失）：必须回执失败，
        // 否则发送方要等满超时才知道降级，表现为"秒100%然后卡住"。
        if (msg.t === 'end') { try { dcSafeSend(p.dc, JSON.stringify({ t: 'ack', fid: msg.fid, ok: false, got: 0 })); } catch (_) { /* ignore */ } }
        return;
      }
      p.active = null;
      S.incoming.delete(t.meta.fid);
      if (msg.t === 'end') {
        // 关键：立即用 got 计数判定完整性并回执，绝不等 Blob 组装——
        // 组装 300MB 可能数秒，曾导致发送方 ACK 超时误判降级重发 → web 收到两个文件
        const intact = !t.meta.size || t.got === t.meta.size;
        try { dcSafeSend(p.dc, JSON.stringify({ t: 'ack', fid: t.meta.fid, ok: intact, got: t.got })); } catch (_) { /* ignore */ }
        if (!intact) {
          toast('文件不完整，传输中断：' + t.meta.name, 'warn');
          renderInboxProgress();
          return;
        }
        const mime = t.meta.mime || 'application/octet-stream';
        let blob;
        try {
          blob = blobOf(t, mime);
        } catch (_) {
          // 内存不足导致组装失败：别静默卡住，明确告诉用户
          toast('内存不足，无法保存：' + t.meta.name, 'warn');
          renderInboxProgress();
          return;
        }
        // Blob 组装后的二次校验（理论上与 got 一致；不一致提示但不影响已回的 ack）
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
  pushChunk(t, buf);
  // 进度回执节流：每 ~2MB 或每 500ms 上报一次真实接收量，
  // 让发送端进度条反映对端实际收到多少（而不是本地塞了多少缓冲）
  if (t.got - t.lastProg >= 2 * 1024 * 1024 || Date.now() - t.lastProgAt > 500) {
    t.lastProg = t.got; t.lastProgAt = Date.now();
    try { dcSafeSend(p.dc, JSON.stringify({ t: 'prog', fid: t.meta.fid, got: t.got })); } catch (_) { /* ignore */ }
    renderInboxProgress();
  }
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
      '<div class="task-meta">' + esc(t.fromName) + ' → 我 · ' + (t.via === 'relay' ? '中继' : '直连') + ' · ' + fmtSize(t.got) + ' / ' + fmtSize(t.meta.size) + '</div>' +
      '<div class="bar"><i style="width:' + pct + '%"></i></div></div></div>';
  }).join('');
  box.style.display = list.length ? '' : 'none';
}

// 丢掉某台设备未完成的接收条目（连接断开 / 被降级重发取代时）
function dropActiveIncoming(p) {
  if (!p || !p.active) return false;
  S.incoming.delete(p.active.meta.fid);
  p.active = null;
  return true;
}

// dc 有时会"假 open"：既不报错也收不到数据，close 事件也不来。
// 超时无新字节的直连条目直接清掉，顺便把该设备标记为不可直连，后续直接走中继。
// 注意：页面在后台/被冻结时不能判死（JS 停了当然收不到字节），切回前台会重置计时。
function dropStaleIncoming() {
  if (document.hidden) return;
  const now = Date.now();
  let changed = false;
  for (const [fid, t] of [...S.incoming]) {
    if (t.via === 'relay') continue; // 中继有自己的失败路径，这里不判死
    if (now - (t.lastGotAt || t.start) < 45000) continue;
    S.incoming.delete(fid);
    for (const p of S.peers.values()) {
      if (p.active === t) { p.active = null; p.p2pOk = false; setMode(p, 'relay'); }
    }
    changed = true;
  }
  if (changed) renderInboxProgress();
}
setInterval(dropStaleIncoming, 10000);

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
    '<div class="sd-sub">' + fmtSize(d.size) + ' · ' + (S.saveQueue.length > 1 ? '还有 ' + (S.saveQueue.length - 1) + ' 个待保存' : esc(d.fromName) + ' → 我') + '</div></div>' +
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
    '<span class="file-sub">' + fmtSize(d.size) + ' · ' + esc(d.fromName) + ' → 我 · ' + esc(d.time) +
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
  return '请先在左侧选择接收设备';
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
    sending: rec.via === 'relay' ? '上传到服务器 ' + pct.toFixed(0) + '%' : '直连发送 ' + pct.toFixed(0) + '%',
    done: '已完成', error: '失败', cancelled: '已取消', retry: '切换中继…'
  };
  q('.task-state').textContent = labels[rec.state] || '准备中';
  q('.task-state').className = 'task-state ' + rec.state;
  q('.task-meta').textContent = '我 → ' + rec.toName + ' · ' + fmtSize(rec.sent) + ' / ' + fmtSize(rec.size) +
    (rec.state === 'sending' ? ' · ' + fmtSpeed(rec.speed) : '') +
    (rec.error ? ' · ' + rec.error : rec.note ? ' · ' + rec.note : '');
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
  // 直连优先：对每个目标先确保一条可用直连（必要时当场重新协商），
  // 只有确实协商不出来的设备才走中继。全部并行，别让最慢的一台拖住其它。
  const p2p = [];
  const relay = [];
  const negMs = IS_MOBILE ? 10000 : 5000; // 移动端选文件会后台化，ICE 重连更慢
  const checked = await Promise.all(tids.map(async (id) => [id, await ensureP2P(S.peers.get(id), negMs)]));
  for (const [id, ok] of checked) (ok ? p2p : relay).push(id);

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
      via: 'relay', toName, error: '', speed: 0, note: '直连没建立起来 → 中继'
    });
    jobs.push(sendRelay(file, all ? '*' : relay.join(','), rec));
  }
  await Promise.all(jobs);
}

async function sendP2P(file, p, rec) {
  const dc = p.dc;
  const fid = 'f' + (++S.seq) + '-' + Date.now().toString(36);
  // 每次传输重新采样接收方速率；先用上次的估计做起点，避免新一单又从"塞满 32MB"重来
  p.rx = { got: 0, at: Date.now(), rate: (p.rx && p.rx.rate) || 0 };
  // 大文件传输期间停心跳：prog/ack 已经证明双向可达，省掉小包干扰
  clearInterval(p.pingTimer);
  p.pingTimer = null;
  // 直连降级为中继：统一入口，避免重复代码
  const fallback = (why) => {
    if (p.progs) p.progs.delete(fid);
    try { dcSafeSend(dc, JSON.stringify({ t: 'abort', fid })); } catch (_) { /* ignore */ }
    rec.p2pWhy = why || '直连中断'; // 中继成功后仍保留真实原因，方便排查
    console.warn('[LAN Flow] P2P 降级中继：', rec.p2pWhy);
    rec.state = 'retry'; rec.sent = 0; rec.via = 'relay'; rec.toName = p.name;
    // 把直连失败的真实原因留在任务上，别再只显示笼统的"网络中断"
    rec.note = (why || '直连中断') + ' → 改走中继';
    updateRec(rec, true);
    return sendRelay(file, p.id, rec).then(
      () => {},
      (e2) => { rec.state = 'error'; rec.error = e2.message; }
    );
  };
  try {
    const pay = p.chunk || CHUNK;
    dc.send(JSON.stringify({
      t: 'meta', fid, name: file.name, size: file.size,
      mime: file.type || '', cs: pay, from: S.id, fromName: S.name
    }));
    // 注册进度回执映射：接收方每 ~2MB/500ms 回 prog，发送端据此推进真实进度
    if (p.progs) p.progs.set(fid, rec);
    const readSize = readSizeFor(file.size);
    let off = 0;
    let sentBytes = 0; // 已交给 DataChannel 的字节数，用于信用额度背压
    while (off < file.size) {
      if (rec.cancelled) throw new Error('cancelled');
      if (p.declined && p.declined.has(fid)) throw new Error('declined');
      if (dc.readyState !== 'open') throw new Error('连接中断');
      // 一次异步读取大块，之后在内存中切块同步发送，避免每块一次异步往返
      const end = Math.min(off + readSize, file.size);
      const big = await file.slice(off, end).arrayBuffer();
      let pos = 0;
      while (pos < big.byteLength) {
        if (rec.cancelled) throw new Error('cancelled');
        if (p.declined && p.declined.has(fid)) throw new Error('declined');
        if (dc.readyState !== 'open') throw new Error('连接中断');
        // 信用额度背压：以接收方 prog 回报的 got 为准，限制"已发出但未确认"的字节数。
        // 不再依赖 bufferedAmount 单独判断（WebView 下可能恒 0，导致无限入队 → OOM → 中继）。
        const WINDOW = IS_MOBILE ? (BIG_MEM ? 8 : 6) * 1024 * 1024 : 12 * 1024 * 1024;
        let lastAmt = dc.bufferedAmount;
        let lastLive = Date.now();
        while (sentBytes - ((p.rx && p.rx.got) || 0) >= WINDOW ||
               dc.bufferedAmount > HIGH_WATER) {
          if (rec.cancelled || dc.readyState !== 'open') throw new Error('连接中断');
          await sleep(10);
          const amt = dc.bufferedAmount;
          if (amt < lastAmt || (p.rx && Date.now() - p.rx.at < 1500)) {
            lastAmt = amt;
            lastLive = Date.now();
          }
          // 真死了才降级：整整 45 秒缓冲不降、接收方字节数也不涨
          if (Date.now() - lastLive > 45000) throw new Error('接收方 45 秒无进展');
        }
        if (rec.cancelled) throw new Error('cancelled');
        const len = Math.min(pay, big.byteLength - pos);
        // send() 按规范在调用时复制数据，传视图即可，避免 slice 再拷一次
        dc.send(new Uint8Array(big, pos, len));
        pos += len;
        sentBytes += len;
        // 本地 sent 只反映"塞进了缓冲"，未确认前封顶 96%；
        // 真实进度由接收方 prog 回执驱动（取较大值，只进不退）
        rec.sent = Math.max(rec.sent, Math.min(off + pos, Math.floor(file.size * 0.96)));
        updateRec(rec);
      }
      off = end;
      rec.sent = Math.max(rec.sent, Math.min(off, Math.floor(file.size * 0.96)));
      updateRec(rec);
    }
    dc.send(JSON.stringify({ t: 'end', fid }));
    // P2P 数据只是进了本地缓冲，未确认前进度停在 96%，避免"秒100%假成功"
    rec.sent = Math.floor(file.size * 0.96);
    updateRec(rec);
    // 关键：`end` 排在缓冲队尾，300MB 在慢链路上可能要几十秒才送完。
    // 必须等缓冲排空后再起算 ACK 超时，否则大文件必然误判降级中继。
    // 早到的 ACK 由 earlyAcks 暂存，waitAck 会先消费，不会丢。
    const flushed = await waitFlush(dc, p);
    let ack = await waitAck(p, fid, 20000);
    if (!ack.ok && !flushed && ack.reason === '回执超时') ack = { ok: false, reason: '发送缓冲排不空' };
    p.acks.delete(fid);
    if (p.progs) p.progs.delete(fid);
    if (p.declined) p.declined.delete(fid);
    if (rec.cancelled) { rec.state = 'cancelled'; }
    else if (ack.ok) { rec.sent = file.size; rec.state = 'done'; }
    else {
      let why = ack.reason || '直连中断';
      if (!ack.ok && typeof ack.got === 'number' && file.size) {
        const pct = Math.min(99, Math.floor(ack.got / file.size * 100));
        why = '直连只收到 ' + pct + '%';
      }
      await fallback(why);
    }
  } catch (e) {
    if (e.message === 'declined') {
      // 对方明确拒收：不降级、不重发，直接·如实报错
      rec.state = 'error';
      rec.error = p.name + ' 已关闭接收';
      if (p.declined) p.declined.delete(fid);
    } else if (rec.cancelled) {
      rec.state = 'cancelled';
    } else {
      // 直连中途断开：改用中继重发整个文件，仍只发给原接收方
      await fallback(e.message === '连接中断' ? '直连断开' : e.message);
    }
  } finally {
    if (p.dc && p.dc.readyState === 'open' && !p.pingTimer) startPing(p, p.dc);
  }
  updateRec(rec, true);
}

function sendRelay(file, to, rec) {
  return new Promise((resolve, reject) => {
    // fid 由服务端生成；这里只传收件信息，进度只表示"上传到服务器"
    const params = new URLSearchParams({
      to, name: file.name, from: S.id, fromName: S.name, size: file.size
    });
    const xhr = new XMLHttpRequest();
    rec.xhr = xhr;
    xhr.open('POST', '/api/relay/upload?' + params.toString(), true);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    // 移动端低内存设备不以 xhr.upload.onprogress 作为完成依据，等服务端落盘响应
    if (!IS_MOBILE) {
      xhr.upload.onprogress = (e) => {
        if (e.loaded > rec.sent) { rec.sent = e.loaded; updateRec(rec); }
      };
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        let done = {};
        try { done = JSON.parse(xhr.responseText) || {}; } catch (_) { done = {}; }
        rec.fid = done.fid || rec.fid; // 服务端权威 fid，便于后续事件关联
        rec.sent = file.size;
        rec.state = 'done';
        rec.note = '已存入服务器，等待对方下载' + (rec.p2pWhy ? ' · 直连失败：' + rec.p2pWhy : '');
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
setInterval(pullPeers, 45000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  // 从后台回来：后台期间 JS 被冻结，不能把这段时间的"没有新字节"当成卡死，
  // 否则一回到前台就把正在收的半截文件清掉（表现就是"收到一半就失败"）
  for (const t of S.incoming.values()) t.lastGotAt = Date.now();
  pullPeers();
  // 文件选择器/后台期间 DC 可能被关：回前台立刻尝试恢复直连，不等 15 秒自愈
  for (const p of S.peers.values()) {
    if (p.mode === 'relay' && !p.active && S.selected.has(p.id)) {
      ensureP2P(p, 8000).catch(() => { /* ignore */ });
    }
  }
});
window.addEventListener('beforeunload', () => { if (S.es) S.es.close(); });