#!/usr/bin/env node
'use strict';

/**
 * LAN Drop - 局域网多终端文件互传
 * Hono 只做路由 / JSON；SSE 与文件中继直接操作 Node 原始请求响应。
 * 文件正文优先走 WebRTC DataChannel；直连失败时上传即落盘，通知对端下载。
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { Hono } = require('hono');
const { serve } = require('@hono/node-server');
const { RESPONSE_ALREADY_SENT } = require('@hono/node-server/utils/response');

// ---------------------------------------------------------------- 常量
const PORT = Number(process.env.PORT) || 8787;
const BIND = process.env.BIND || '0.0.0.0';
// LAN_DROP_ROOT：二进制打包时把静态资源根指到二进制所在目录
const ROOT_DIR = process.env.LAN_DROP_ROOT || __dirname;
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const SRC_DIR = fs.existsSync(DIST_DIR) ? DIST_DIR : path.join(ROOT_DIR, 'src');
const TMP_DIR = path.join(os.tmpdir(), 'lan-drop-' + process.pid);
const FILE_TTL = 15 * 60 * 1000;
const HEARTBEAT = 20000;
// 单个 SSE 客户端的排队上限；慢客户端超限直接断开，让前端重连
const SSE_QUEUE_LIMIT = 512 * 1024;
const UPLOAD_TIMEOUT = 10 * 60 * 1000;

fs.mkdirSync(TMP_DIR, { recursive: true });

// ---------------------------------------------------------------- MIME 与地址工具
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.woff2': 'font/woff2'
};

function mimeOf(name) {
  return MIME[path.extname(name).toLowerCase()] || 'application/octet-stream';
}

function lanAddresses() {
  const skip = /^(lo|bridge|awdl|llw|utun|anpi|gif|stf|ap\d|vnic|docker|tun|tap|ppp|vmnet|vbox)/;
  const rank = (n) => (n === 'en0' ? 0 : /^en\d+$/.test(n) ? 1 : 5);
  const found = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (!list || skip.test(name)) continue;
    for (const a of list) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (a.address.startsWith('169.254.')) continue;
      found.push({ iface: name, ip: a.address });
    }
  }
  found.sort((a, b) => rank(a.iface) - rank(b.iface) || a.ip.localeCompare(b.ip));
  return found.map((a) => ({ ...a, url: 'http://' + a.ip + ':' + PORT }));
}

// ---------------------------------------------------------------- 接收白名单
// 目标设备 id → 允许向它发送的设备 id 集合（含 '*' 表示全部）。
// 没有记录 = 还没上报过选择，兼容首次连接；一旦上报，只放行列表内的设备。
/** @type {Map<string, Set<string>>} */
const allowIn = new Map();

function normalizeAllow(list) {
  const out = new Set();
  for (const v of list) {
    if (v === '*') { out.add('*'); continue; }
    const s = String(v || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
    if (s) out.add(s);
  }
  return out;
}

function allowOf(id) {
  const set = allowIn.get(id);
  return set ? [...set] : null;
}

/** targetId 是否愿意接收 fromId 发来的数据 */
function allowsIn(targetId, fromId) {
  const set = allowIn.get(targetId);
  if (!set) return true;
  if (set.has('*')) return true;
  return set.has(String(fromId || ''));
}

/** 解析收件人列表，按各接收方的白名单过滤（在线 + 允许发件人才算数） */
function pickTargets(to, from) {
  const want = to === '*' ? [...clients.keys()] : String(to).split(',');
  const ok = [];
  let declined = 0;
  for (const tid of new Set(want)) {
    if (!tid || tid === from) continue;
    if (!clients.has(tid)) continue;
    if (!allowsIn(tid, from)) { declined++; continue; }
    ok.push(tid);
  }
  return { ok, declined };
}

function short(list) {
  return list.map((c) => ({ id: c.id, name: c.name, joinedAt: c.joinedAt, allow: allowOf(c.id) }));
}

// ---------------------------------------------------------------- mDNS 候选修复
// Chromium 会把 host candidate 里的 IPv4 换成 <uuid>.local；用真实 IP 补一条候选。
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** 优先用 socket 的真实 IP；绝不信任 X-Forwarded-For */
function realIpOf(incoming) {
  let ip = (incoming.socket && incoming.socket.remoteAddress) || '';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (!IPV4.test(ip)) return '';
  if (ip.startsWith('127.') || ip.startsWith('169.254.') || ip === '0.0.0.0') return '';
  return ip;
}

/** 把 candidate 里的 .local 主机名换成真实 IP；换不了就返回空 */
function deLocalize(candidate, ip) {
  if (!ip || !/\.local/i.test(candidate)) return '';
  const out = candidate.replace(/\s(\S+\.local)\s/, ' ' + ip + ' ');
  return out === candidate ? '' : out;
}

/** SDP 里每条 .local 候选后面追加一条真实 IP 候选 */
function withRealCandidates(sdp, ip) {
  if (!ip || typeof sdp !== 'string' || !/\.local/i.test(sdp)) return sdp;
  const lines = sdp.split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    out.push(line);
    if (line.startsWith('a=candidate:')) {
      const alt = deLocalize(line.slice(2), ip);
      if (alt) out.push('a=' + alt);
    }
  }
  return out.join('\r\n');
}

// ---------------------------------------------------------------- JSON 工具
function json(c, code, data) {
  return c.json(data, code, { 'Content-Type': 'application/json; charset=utf-8' });
}

/** 小 JSON 请求体；提前拒绝前已由调用方 drain 或由这里 resume */
async function readJson(c, limit = 2 * 1024 * 1024) {
  const incoming = c.env.incoming;
  if (Number(incoming.headers['content-length'] || 0) > limit) {
    incoming.resume();
    return null;
  }
  try {
    return await c.req.json();
  } catch (_) {
    incoming.resume();
    return null;
  }
}

// ---------------------------------------------------------------- 房间状态
/** @type {Map<string, {id:string,name:string,res:import('node:http').ServerResponse,joinedAt:number,queue:string[],queued:number,writing:boolean,dead:boolean,timer:any}>} */
const clients = new Map();
/** @type {Map<string, {name:string,path:string,created:number}>} */
const files = new Map();
/** 上传中的 fid → 终止入口，所有失败路径都走这里的 abort */
/** @type {Map<string, {created:number,abort:() => void}>} */
const uploads = new Map();

/** 新版分段中继：fid -> 内存缓冲与读取游标 */
const streams = new Map();
const MAX_SEG = 4 * 1024 * 1024;
const STREAM_BUFFER_HIGH = 16 * 1024 * 1024;
const STREAM_MAX = 192 * 1024 * 1024;
const STREAM_TTL = 15 * 60 * 1000;

// ---------------------------------------------------------------- SSE 工具（有界队列）
function dropClient(client) {
  if (client.dead) return;
  client.dead = true;
  clearInterval(client.timer);
  client.queue.length = 0;
  client.queued = 0;
  if (clients.get(client.id) === client) {
    clients.delete(client.id);
    broadcast('peer-left', { id: client.id });
  }
  try { client.res.destroy(); } catch (_) { /* ignore */ }
}

function flush(client) {
  if (client.dead || client.writing) return;
  while (client.queue.length) {
    const chunk = client.queue.shift();
    client.queued -= Buffer.byteLength(chunk);
    let ok;
    try { ok = client.res.write(chunk); }
    catch (_) { dropClient(client); return; }
    if (!ok) {
      // write 返回 false：等 drain 再继续，避免慢客户端无界缓冲
      client.writing = true;
      client.res.once('drain', () => { client.writing = false; flush(client); });
      return;
    }
  }
}

function queueChunk(client, chunk) {
  if (client.dead) return false;
  const bytes = Buffer.byteLength(chunk);
  if (client.queued + bytes > SSE_QUEUE_LIMIT) { dropClient(client); return false; }
  client.queue.push(chunk);
  client.queued += bytes;
  flush(client);
  return true;
}

function sseSend(client, event, data) {
  return queueChunk(client, 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
}

function broadcast(event, data, exceptId) {
  for (const c of clients.values()) {
    if (c.id !== exceptId) sseSend(c, event, data);
  }
}

function notifyClient(id, event, data) {
  const c = id && clients.get(id);
  if (c) sseSend(c, event, data);
}

// ---------------------------------------------------------------- 路由
const app = new Hono();

app.get('/api/info', (c) => json(c, 200, {
  ok: true,
  port: PORT,
  addresses: lanAddresses(),
  peers: clients.size,
  roster: short([...clients.values()]),
  relayTTL: FILE_TTL
}));

// SSE：服务端外部广播模型，不使用 streamSSE
app.get('/api/join', (c) => {
  const incoming = c.env.incoming;
  const outgoing = c.env.outgoing;
  let id = (c.req.query('id') || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  if (!id) id = crypto.randomBytes(6).toString('hex');
  const name = (c.req.query('name') || '').trim().slice(0, 40) || '未命名设备';

  outgoing.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  outgoing.write(': connected\n\n');

  const prev = clients.get(id);
  if (prev) { try { prev.res.end(); } catch (_) { /* already gone */ } }
  const client = {
    id, name, res: outgoing, joinedAt: Date.now(),
    queue: [], queued: 0, writing: false, dead: false, timer: null
  };
  clients.set(id, client);

  sseSend(client, 'hello', { id, name, addresses: lanAddresses() });
  sseSend(client, 'roster', { peers: roster() });
  broadcast('peer-joined', { peer: { id, name, joinedAt: client.joinedAt, allow: allowOf(id) } }, id);
  if (prev && prev.name !== name) broadcast('peer-updated', { id, name });

  client.timer = setInterval(() => {
    if (client.queued < 16 * 1024) queueChunk(client, ': ka\n\n');
  }, HEARTBEAT);
  client.timer.unref();

  const cleanup = () => {
    // 同 id 重连：旧连接关闭时绝不能删掉新 client
    if (clients.get(id) && clients.get(id).res === outgoing) {
      clients.delete(id);
      broadcast('peer-left', { id });
    }
    clearInterval(client.timer);
    client.queue.length = 0;
    client.queued = 0;
  };
  outgoing.on('close', cleanup);
  incoming.on('aborted', cleanup);
  return RESPONSE_ALREADY_SENT;
});

function roster() {
  return short([...clients.values()]);
}

app.post('/api/rename', async (c) => {
  const body = (await readJson(c)) || {};
  const client = clients.get(body.id);
  if (!client) return json(c, 404, { error: 'offline' });
  client.name = String(body.name || '').trim().slice(0, 40) || '未命名设备';
  broadcast('peer-updated', { id: client.id, name: client.name });
  return json(c, 200, { ok: true, name: client.name });
});

app.post('/api/accept', async (c) => {
  const body = (await readJson(c, 64 * 1024)) || {};
  const id = String(body.id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  if (!id) return json(c, 400, { error: 'id required' });
  const list = body.allow === '*' ? ['*'] : Array.isArray(body.allow) ? body.allow : [];
  const set = normalizeAllow(list);
  allowIn.set(id, set);
  broadcast('peer-prefs', { id, allow: [...set] });
  return json(c, 200, { ok: true, allow: [...set] });
});

app.post('/api/text', async (c) => {
  const body = (await readJson(c, 64 * 1024)) || {};
  const text = String(body.text == null ? '' : body.text).replace(/\r/g, '').slice(0, 8000).trim();
  if (!text) return json(c, 400, { error: 'empty text' });
  const from = String(body.from || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  const fromName = String(body.fromName || '某台设备').trim().slice(0, 40) || '某台设备';
  const payload = {
    id: String(body.id || '').slice(0, 64),
    text, from, fromName, time: Date.now()
  };
  const { ok: targets, declined } = pickTargets(String(body.to || '*'), from);
  let sent = 0;
  for (const tid of targets) if (sseSend(clients.get(tid), 'text-message', payload)) sent++;
  return json(c, 200, { ok: true, sent, declined });
});

app.post('/api/signal', async (c) => {
  const body = (await readJson(c)) || {};
  const target = clients.get(body.to);
  if (!target) return json(c, 404, { error: 'peer offline' });
  if (!allowsIn(body.to, body.from)) return json(c, 403, { error: 'declined' });
  // 桌面页从 127.0.0.1 访问时 socket 看不到 LAN IP，回退到本机已发现的局域网地址
  const ip = realIpOf(c.env.incoming) || (lanAddresses()[0] || {}).ip || '';
  const data = body.data || {};
  if (data.sdp && typeof data.sdp.sdp === 'string') {
    data.sdp.sdp = withRealCandidates(data.sdp.sdp, ip);
  }
  let altCandidate = '';
  if (data.t === 'ice' && data.c && typeof data.c.candidate === 'string') {
    altCandidate = deLocalize(data.c.candidate, ip);
  }
  if (!sseSend(target, 'signal', { from: body.from, data })) {
    return json(c, 502, { error: 'peer gone' });
  }
  if (altCandidate) {
    sseSend(target, 'signal', { from: body.from, data: { t: 'ice', c: { ...data.c, candidate: altCandidate } } });
  }
  return json(c, 200, { ok: true, ip: ip || undefined });
});

/** 上传即落盘：原始 incoming 流直接写临时文件，完成再 SSE 通知下载 */
function saveRelay(c) {
  const incoming = c.env.incoming;
  const q = c.req.query();
  const name = (q.name || 'file.bin').slice(0, 300);
  const to = q.to || '*';
  const from = q.from || '';
  const fromName = q.fromName || '某台设备';
  const size = Number(q.size) || 0;
  const { ok: accepted, declined } = pickTargets(to, from);
  if (!accepted.length) {
    incoming.resume(); // 提前拒绝也要消费请求体，避免连接挂住
    return json(c, 403, { error: 'declined', declined });
  }

  return new Promise((resolve) => {
    let fid;
    do { fid = crypto.randomBytes(10).toString('hex'); } while (files.has(fid) || uploads.has(fid));
    const dest = path.join(TMP_DIR, fid);
    const ws = fs.createWriteStream(dest, { flags: 'wx' });
    let settled = false;
    let aborted = false;
    let failed = false;

    const fail = (reason) => {
      if (settled) return;
      settled = true;
      aborted = true;
      failed = true;
      uploads.delete(fid);
      try { ws.destroy(); } catch (_) { /* ignore */ }
      try { fs.unlinkSync(dest); } catch (_) { /* ignore */ }
      notifyClient(from, 'relay-abort', { fid, name, reason });
      if (!incoming.readableEnded) incoming.resume();
      if (!c.env.outgoing.destroyed) resolve(json(c, 500, { error: reason }));
    };
    const finish = () => {
      if (settled || aborted) return;
      settled = true;
      uploads.delete(fid);
      let got = 0;
      try { got = fs.statSync(dest).size; }
      catch (_) { settled = false; fail('disk'); return; }
      if (size && got !== size) { settled = false; fail('incomplete'); return; }
      files.set(fid, { name, path: dest, created: Date.now() });
      const payload = { fid, name, size: got, from, fromName, url: '/api/relay/file/' + fid };
      for (const tid of accepted) notifyClient(tid, 'relay-file', payload);
      if (declined) notifyClient(from, 'relay-declined', { fid, name, by: '', byName: '' });
      resolve(json(c, 200, { ok: true, fid, size: got }));
    };

    uploads.set(fid, { created: Date.now(), abort: () => fail('timeout') });
    // 句柄尚未关闭时 unlink 可能失败（Windows），close 后再补一次
    ws.once('close', () => {
      if (!failed) return;
      try { fs.unlinkSync(dest); } catch (_) { /* ignore */ }
    });
    ws.on('error', () => fail('disk'));
    ws.on('finish', finish);
    ws.on('drain', () => { if (incoming.isPaused()) incoming.resume(); });
    incoming.on('data', (chunk) => {
      if (settled || aborted) return;
      if (!ws.write(chunk) && !incoming.isPaused()) incoming.pause();
    });
    incoming.on('aborted', () => fail('upload-aborted'));
    incoming.on('error', () => fail('upload-error'));
    incoming.on('close', () => { if (!incoming.readableEnded && !settled) fail('upload-aborted'); });
    incoming.on('end', () => { if (!settled && !aborted) ws.end(); });
  });
}
app.post('/api/relay/upload', saveRelay);

/** 下载：保留 Content-Length / Type / Disposition，移动端可保存或系统分享 */
function serveRelay(c) {
  const fid = c.req.param('fid').replace(/[^a-zA-Z0-9]/g, '');
  const f = files.get(fid);
  if (!f || !fs.existsSync(f.path)) return json(c, 404, { error: 'expired' });
  const st = fs.statSync(f.path);
  const outgoing = c.env.outgoing;
  outgoing.writeHead(200, {
    'Content-Type': mimeOf(f.name),
    'Content-Length': st.size,
    'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(f.name),
    'Cache-Control': 'no-store'
  });
  if (c.req.method === 'HEAD') outgoing.end();
  else {
    const rs = fs.createReadStream(f.path);
    rs.on('error', () => { if (!outgoing.destroyed) outgoing.destroy(); });
    rs.pipe(outgoing);
  }
  return RESPONSE_ALREADY_SENT;
}
app.get('/api/relay/file/:fid', serveRelay);
app.on('HEAD', '/api/relay/file/:fid', serveRelay);

// ---------------------------------------------------------------- 新版分段中继
// 前端按 1 MiB 一块调用 /api/relay/push，接收方按 offset 调 /api/relay/stream/<fid>。
function cleanFid(value) {
  return String(value || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 64);
}

function streamEnd(st) {
  return st.base + st.bytes;
}

function streamSlice(st, offset, max) {
  const parts = [];
  let left = max;
  for (const part of st.chunks) {
    const partEnd = part.from + part.data.length;
    if (partEnd <= offset) continue;
    const skip = offset > part.from ? offset - part.from : 0;
    const take = Math.min(left, part.data.length - skip);
    if (take > 0) {
      parts.push(part.data.subarray(skip, skip + take));
      left -= take;
    }
    if (left <= 0) break;
  }
  return Buffer.concat(parts);
}

function trimStream(st) {
  if (!st.readers.size) return;
  let min = Infinity;
  for (const off of st.readers.values()) if (off < min) min = off;
  if (!Number.isFinite(min) || min <= st.base) return;
  let dropped = 0;
  while (st.chunks.length && dropped + st.chunks[0].data.length <= min - st.base) {
    dropped += st.chunks.shift().data.length;
  }
  st.bytes -= dropped;
  st.base += dropped;
}

app.post('/api/relay/push', async (c) => {
  const q = c.req.query();
  const fid = cleanFid(q.fid);
  if (!fid) return json(c, 400, { error: 'fid required' });
  const offset = Math.max(0, Number(q.offset) || 0);
  const chunk = Buffer.from(await c.req.arrayBuffer());

  let st = streams.get(fid);
  if (!st) {
    if (offset > 0) return json(c, 410, { error: 'lost' });
    const name = (q.name || 'file.bin').slice(0, 300);
    const from = String(q.from || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
    const fromName = String(q.fromName || '某台设备').trim().slice(0, 40) || '某台设备';
    const { ok: accepted, declined } = pickTargets(q.to || '*', from);
    if (!accepted.length) {
      const incoming = c.env.incoming;
      if (incoming && typeof incoming.resume === 'function') incoming.resume();
      return json(c, 403, { error: 'declined', declined });
    }
    st = {
      fid, name, size: Number(q.size) || 0, from, fromName,
      chunks: [], bytes: 0, base: 0, written: 0, eof: false,
      created: Date.now(), last: Date.now(), readers: new Map()
    };
    streams.set(fid, st);
    const payload = { fid, name, size: st.size, from, fromName, url: '/api/relay/stream/' + fid };
    for (const tid of accepted) notifyClient(tid, 'relay-start', payload);
    if (declined) notifyClient(from, 'relay-declined', { fid, name, by: '', byName: '' });
  }

  if (st.bytes > STREAM_BUFFER_HIGH) {
    return json(c, 503, { ok: false, error: 'busy', end: st.written, written: st.written });
  }

  const end = streamEnd(st);
  if (offset === end) {
    if (chunk.length) {
      st.chunks.push({ from: end, data: chunk });
      st.bytes += chunk.length;
      st.written += chunk.length;
    }
  } else if (offset + chunk.length > end) {
    return json(c, 409, { error: 'gap', end: st.written, written: st.written });
  }

  st.last = Date.now();
  if ((q.last || '') === '1') st.eof = true;
  if (st.bytes > STREAM_MAX) {
    streams.delete(fid);
    return json(c, 500, { error: 'too large' });
  }
  return json(c, 200, { ok: true, fid, end: streamEnd(st), written: st.written, eof: st.eof });
});

app.get('/api/relay/stream/:fid', (c) => {
  const fid = cleanFid(c.req.param('fid'));
  const st = streams.get(fid);
  if (!st) return json(c, 404, { error: 'expired' });
  const offset = Math.max(0, Number(c.req.query('offset')) || 0);
  if (offset < st.base) return json(c, 410, { error: 'expired' });
  const rid = String(c.req.query('rid') || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'anon';
  const end = streamEnd(st);
  const from = Math.min(offset, end);
  const body = streamSlice(st, from, MAX_SEG);
  st.readers.set(rid, from + body.length);
  st.last = Date.now();
  trimStream(st);
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': mimeOf(st.name),
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'X-Relay-Start,X-Relay-End,X-Relay-Eof,X-Relay-Size',
      'X-Relay-Start': String(from),
      'X-Relay-End': String(end),
      'X-Relay-Eof': st.eof ? '1' : '0',
      'X-Relay-Size': String(st.size || 0)
    }
  });
});

app.get('/api/relay/progress', (c) => {
  const st = streams.get(cleanFid(c.req.query('fid')));
  if (!st) return json(c, 200, { ok: false, written: 0, size: 0, eof: false });
  return json(c, 200, { ok: true, written: st.written, size: st.size, eof: st.eof, end: streamEnd(st) });
});

// 静态资源：保留内嵌资源分支与 dist/src 回退，不用 serveStatic
app.all('*', (c) => {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    return json(c, 405, { error: 'method not allowed' });
  }
  const outgoing = c.env.outgoing;
  let rel = new URL(c.req.url).pathname;
  if (rel === '/') rel = '/index.html';
  rel = decodeURIComponent(rel).replace(/\\/g, '/');

  const embedded = globalThis.__LAN_DROP_EMBEDDED__;
  if (embedded && embedded.has(rel)) {
    const a = embedded.get(rel);
    const body = a.b64 ? Buffer.from(a.data, 'base64') : a.data;
    const headers = {
      'Content-Type': a.mime,
      'Content-Length': typeof body === 'string' ? Buffer.byteLength(body) : body.length,
      'Cache-Control': 'no-cache'
    };
    if (rel === '/sw.js') {
      headers['Service-Worker-Allowed'] = '/';
      headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
    }
    outgoing.writeHead(200, headers);
    outgoing.end(c.req.method === 'HEAD' ? undefined : body);
    return RESPONSE_ALREADY_SENT;
  }

  const file = path.resolve(SRC_DIR, '.' + rel);
  if (!file.startsWith(SRC_DIR + path.sep)) return json(c, 403, { error: 'forbidden' });
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return json(c, 404, { error: 'not found' });
  const st = fs.statSync(file);
  const headers = {
    'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Content-Length': st.size,
    'Cache-Control': 'no-cache'
  };
  if (rel === '/sw.js') {
    headers['Service-Worker-Allowed'] = '/';
    headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
  }
  outgoing.writeHead(200, headers);
  if (c.req.method === 'HEAD') outgoing.end();
  else {
    const rs = fs.createReadStream(file);
    rs.on('error', () => { if (!outgoing.destroyed) outgoing.destroy(); });
    rs.pipe(outgoing);
  }
  return RESPONSE_ALREADY_SENT;
});

app.onError((err, c) => {
  if (c.env.outgoing.headersSent) return RESPONSE_ALREADY_SENT;
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') c.env.incoming.resume();
  return json(c, 500, { error: err.message });
});

// ---------------------------------------------------------------- 启动与清理
const server = serve({
  fetch: app.fetch,
  port: PORT,
  hostname: BIND,
  autoCleanupIncoming: false // 原始 incoming 由本文件的中继逻辑自行管理
});

const gc = setInterval(() => {
  const now = Date.now();
  for (const [fid, f] of files) {
    if (now - f.created > FILE_TTL) {
      try { fs.unlinkSync(f.path); } catch (_) { /* ignore */ }
      files.delete(fid);
    }
  }
  for (const [fid, up] of uploads) {
    if (now - up.created > UPLOAD_TIMEOUT) up.abort();
  }
  for (const [fid, st] of streams) {
    if (now - st.last > STREAM_TTL) streams.delete(fid);
  }
  // 兜底清扫：任何未登记且已过期的半成品
  for (const name of fs.readdirSync(TMP_DIR)) {
    if (files.has(name) || uploads.has(name)) continue;
    const p = path.join(TMP_DIR, name);
    try { if (now - fs.statSync(p).mtimeMs > FILE_TTL) fs.unlinkSync(p); } catch (_) { /* ignore */ }
  }
}, 60000);
gc.unref();

function shutdown() {
  for (const c of clients.values()) {
    try { c.res.end(); } catch (_) { /* ignore */ }
  }
  for (const up of uploads.values()) up.abort();
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

function openBrowser(url) {
  if (process.env.NO_OPEN === '1') return;
  let cmd, args;
  if (process.platform === 'darwin') { cmd = 'open'; args = [url]; }
  else if (process.platform === 'win32') { cmd = 'cmd'; args = ['/c', 'start', '""', url]; }
  else { cmd = 'xdg-open'; args = [url]; }
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch (_) { /* 无图形环境时静默失败 */ }
}

server.on('listening', () => {
  const addrs = lanAddresses();
  const line = '='.repeat(58);
  console.log('\n' + line);
  console.log('  LAN Drop  局域网文件互传  |  Hono + 少量运行时依赖');
  console.log(line);
  console.log('  本机预览:  http://127.0.0.1:' + PORT);
  if (addrs.length === 0) {
    console.log('  未检测到局域网 IPv4，请检查 Wi-Fi / 网线连接');
  } else {
    console.log('  其他设备打开以下任一地址（需同一 Wi-Fi / 局域网）:');
    for (const a of addrs) console.log('    ' + a.url.padEnd(30) + ' [' + a.iface + ']');
  }
  console.log(line);
  console.log('  文件优先 P2P 直传；连不上时上传服务器，落盘后通知对端下载');
  console.log('  Ctrl+C 退出\n');
  openBrowser('http://127.0.0.1:' + PORT);
});

server.on('clientError', (err, socket) => {
  if (process.env.LANDROP_DEBUG) console.error('[clientError]', err.message);
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error('端口 ' + PORT + ' 已被占用，换一个：PORT=9000 node server.js');
  } else {
    console.error(e.message);
  }
  process.exit(1);
});
