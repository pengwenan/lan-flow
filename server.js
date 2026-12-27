#!/usr/bin/env node
'use strict';

/**
 * LAN Flow - 局域网多终端文件互传
 * Hono 只做路由 / JSON；SSE 与文件中继直接操作 Node 原始请求响应。
 * 文件正文经 HTTP 中继上传落盘，再由 SSE 通知对端下载。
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
const VERSION = '1.1.3';
const PORT = Number(process.env.PORT) || 8787;
const BIND = process.env.BIND || '0.0.0.0';
// LAN_FLOW_ROOT：二进制打包时把静态资源根指到二进制所在目录
const ROOT_DIR = process.env.LAN_FLOW_ROOT || __dirname;
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const SRC_DIR = fs.existsSync(DIST_DIR) ? DIST_DIR : path.join(ROOT_DIR, 'src');
const TMP_DIR = path.join(os.tmpdir(), 'lan-flow-' + process.pid);
const FILE_TTL = 15 * 60 * 1000;
const HEARTBEAT = 20000;
// 单个 SSE 客户端的排队上限；慢客户端超限直接断开，让前端重连
const SSE_QUEUE_LIMIT = 512 * 1024;
const UPLOAD_TIMEOUT = 10 * 60 * 1000;

// 启动时在终端打印的 LANFLOW 艺术字（纯实心方块，终端字体下不会错位）
const BANNER_LINES = [
  '█       ███   █   █  █████  █       ███   █   █',
  '█      █   █  ██  █  █      █      █   █  █   █',
  '█      █████  █ █ █  ████   █      █   █  █ █ █',
  '█      █   █  █  ██  █      █      █   █  █ █ █',
  '█████  █   █  █   █  █      █████   ███    █ █'
];

const COLOR = !process.env.NO_COLOR && (process.stdout.isTTY || !!process.env.FORCE_COLOR);
const TRUECOLOR = COLOR && (
  process.platform !== 'win32' || !!process.env.WT_SESSION || !!process.env.COLORTERM ||
  /256color|truecolor/i.test(process.env.TERM || '') || !!process.env.FORCE_COLOR
);
const accent = (s) => !COLOR ? s
  : TRUECOLOR ? '\x1b[1;38;2;20;200;145m' + s + '\x1b[0m'
  : '\x1b[1;32m' + s + '\x1b[0m';

// 品牌绿渐变（左亮右深 + 上亮下深），NO_COLOR / 非 TTY 时退回纯色
function banner() {
  if (!COLOR) return BANNER_LINES.join('\n');
  if (!TRUECOLOR) return '\x1b[92m' + BANNER_LINES.join('\n') + '\x1b[0m';
  const from = [58, 230, 168];
  const to = [12, 104, 84];
  const width = Math.max(...BANNER_LINES.map((l) => l.length));
  const rows = BANNER_LINES.length - 1;
  return BANNER_LINES.map((line, row) => {
    let out = '';
    let cur = '';
    for (let col = 0; col < line.length; col++) {
      const ch = line[col];
      if (ch === ' ') {
        if (cur) { out += '\x1b[0m'; cur = ''; }
        out += ch;
        continue;
      }
      const t = (col / width) * 0.65 + (row / rows) * 0.35;
      const rgb = from.map((v, i) => Math.round(v + (to[i] - v) * t));
      const code = `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
      if (code !== cur) { out += code; cur = code; }
      out += ch;
    }
    return cur ? out + '\x1b[0m' : out;
  }).join('\n');
}

// 上传分片配置：改 config.json 后无需重启，下一次上传 / 页面刷新即生效
const CONFIG_FILE = path.join(ROOT_DIR, 'config.json');
const DEFAULT_UPLOAD_CONFIG = {
  chunkSize: 16 * 1024 * 1024,
  chunkThreshold: 16 * 1024 * 1024,
  chunkRetries: 6
};
let uploadConfigCache = { mtime: -1, value: DEFAULT_UPLOAD_CONFIG };
function uploadConfig() {
  let mtime = 0;
  try { mtime = fs.statSync(CONFIG_FILE).mtimeMs; } catch (_) { /* 没配置文件就用默认值 */ }
  if (uploadConfigCache.value && mtime === uploadConfigCache.mtime) return uploadConfigCache.value;
  const cfg = { ...DEFAULT_UPLOAD_CONFIG };
  const number = (v, def, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= min ? Math.min(max, Math.round(n)) : def;
  };
  try {
    const u = (JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) || {}).upload || {};
    cfg.chunkSize = number(u.chunkSizeMB, 16, 1, 256) * 1024 * 1024;
    cfg.chunkThreshold = number(u.chunkThresholdMB, 16, 1, 4096) * 1024 * 1024;
    cfg.chunkRetries = number(u.chunkRetries, 6, 0, 10);
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn('[config] Invalid config.json, using defaults: ' + e.message);
  }
  uploadConfigCache = { mtime, value: cfg };
  return cfg;
}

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
/** @type {Map<string, {fid:string,name:string,path:string,created:number,from:string,fromName:string,to:string[],size:number,progress:Map<string,number>,stopped:Set<string>,readers:Set}>} */
const files = new Map();
/** 上传中的 fid → 终止入口，所有失败路径都走这里的 abort */
/** @type {Map<string, {fid:string,from:string,name:string,to:string[],created:number,abort:(reason:string)=>void}>} */
const uploads = new Map();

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

app.get('/api/info', (c) => {
  const cfg = uploadConfig();
  return json(c, 200, {
    ok: true,
    version: VERSION,
    port: PORT,
    addresses: lanAddresses(),
    peers: clients.size,
    roster: short([...clients.values()]),
    relayTTL: FILE_TTL,
    uploadConfig: {
      chunkSize: cfg.chunkSize,
      chunkThreshold: cfg.chunkThreshold,
      chunkRetries: cfg.chunkRetries
    }
  });
});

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
      files.set(fid, { fid, name, path: dest, created: Date.now(), from, fromName,
        to: accepted, size: got, progress: new Map(), stopped: new Set(), readers: new Set() });
      for (const tid of accepted) notifyClient(tid, 'relay-file', {
        fid, name, size: got, from, fromName, url: '/api/relay/file/' + fid + '?by=' + tid
      });
      if (declined) notifyClient(from, 'relay-declined', { fid, name, by: '', byName: '' });
      resolve(json(c, 200, { ok: true, fid, size: got }));
    };

    uploads.set(fid, { fid, from, name, to: accepted, created: Date.now(), abort: fail });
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

// 移动浏览器上传几百 MB 容易整包中断：分片上传，单片失败只重传该片
const MAX_CHUNKS = 4096;
function saveRelayChunk(c) {
  const incoming = c.env.incoming;
  const q = c.req.query();
  const reject = (code, data) => { incoming.resume(); return json(c, code, data); };

  const name = String(q.name || 'file.bin').slice(0, 300);
  const to = String(q.to || '*');
  const from = String(q.from || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  const fromName = String(q.fromName || '某台设备').trim().slice(0, 40) || '某台设备';
  const size = Number(q.size);
  const index = Number(q.index);
  const total = Number(q.chunks);
  if (!Number.isSafeInteger(size) || size <= 0) return reject(400, { error: 'bad size' });

  const wantedFid = String(q.fid || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 64);
  let up = wantedFid ? uploads.get(wantedFid) : null;
  if (wantedFid && !up && files.has(wantedFid)) {
    // 响应丢失后重发最后一片：幂等返回，绝不再落一份新文件
    return reject(200, { ok: true, fid: wantedFid, done: true, size: files.get(wantedFid).size });
  }
  // 进行中的上传沿用开始时的分片大小，改配置不影响它
  const chunkSize = up ? up.chunkSize : uploadConfig().chunkSize;
  const expected = Math.ceil(size / chunkSize);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) ||
      total !== expected || total > MAX_CHUNKS || index < 0 || index >= total) {
    return reject(400, { error: 'bad chunk' });
  }
  if (up && (up.from !== from || up.name !== name || up.size !== size || up.chunks !== total)) {
    return reject(403, { error: 'not allowed' });
  }
  if (!up) {
    const picked = pickTargets(to, from);
    if (!picked.ok.length) return reject(403, { error: 'declined', declined: picked.declined });
    let fid = wantedFid;
    if (!fid) {
      do { fid = crypto.randomBytes(10).toString('hex'); } while (files.has(fid) || uploads.has(fid));
    } else if (files.has(fid) || uploads.has(fid)) {
      return reject(409, { error: 'fid conflict' });
    } else if (index !== 0) {
      // 会话已超时 / 被撤回：不能让客户端带着旧 fid 从中间继续
      return reject(409, { error: 'expired' });
    }
    const dest = path.join(TMP_DIR, fid);
    try { fs.closeSync(fs.openSync(dest, 'w')); }
    catch (_) { return reject(500, { error: 'disk' }); }
    up = { fid, from, name, to: picked.ok, fromName, size, chunks: total, chunkSize,
      declined: picked.declined, parts: new Set(), dest, created: Date.now(), reason: '', abort: null };
    up.abort = (reason) => {
      if (uploads.get(fid) !== up) return;
      uploads.delete(fid);
      up.reason = reason;
      try { fs.unlinkSync(dest); } catch (_) { /* ignore */ }
      notifyClient(from, 'relay-abort', { fid, name, reason });
    };
    uploads.set(fid, up);
  }
  const fid = up.fid;
  up.created = Date.now(); // 慢网络下延续超时窗口

  return new Promise((resolve) => {
    const alive = () => uploads.get(fid) === up;
    const closed = (code, data) => {
      if (!incoming.readableEnded) incoming.resume();
      resolve(json(c, code, data));
    };
    let fd = -1;
    try {
      fd = fs.openSync(up.dest, 'r+');
      fs.ftruncateSync(fd, up.size); // 坏分片可能写过尾，重传前先恢复声明长度
    } catch (_) {
      try { if (fd >= 0) fs.closeSync(fd); } catch (_) { /* ignore */ }
      return closed(500, { error: 'disk' });
    }
    let settled = false, got = 0;
    const offset = index * up.chunkSize;
    const want = Math.min(up.chunkSize, up.size - offset);
    const fail = (reason, code) => {
      if (settled) return;
      settled = true;
      try { fs.closeSync(fd); } catch (_) { /* ignore */ }
      // 单片失败不清空已收到的其它分片，前端重试这一片即可
      closed(alive() ? (code || 500) : 409, { error: alive() ? reason : (up.reason || 'cancelled') });
    };
    incoming.on('data', (chunk) => {
      if (settled) return;
      if (got + chunk.length > want) { fail('bad chunk', 400); return; }
      try {
        let pos = 0;
        while (pos < chunk.length) {
          const n = fs.writeSync(fd, chunk, pos, chunk.length - pos, offset + got);
          if (!Number.isFinite(n) || n <= 0 || offset + got + n > up.size) { fail('bad chunk', 400); return; }
          pos += n;
          got += n;
        }
      } catch (_) { fail('disk'); }
    });
    incoming.on('aborted', () => fail('upload-aborted'));
    incoming.on('error', () => fail('upload-error'));
    incoming.on('close', () => { if (!incoming.readableEnded && !settled) fail('upload-aborted'); });
    incoming.on('end', () => {
      if (settled) return;
      settled = true;
      try { fs.closeSync(fd); } catch (_) { /* ignore */ }
      if (!alive()) return resolve(json(c, 409, { error: up.reason || 'cancelled' }));
      if (got !== want) return resolve(json(c, 400, { error: 'incomplete chunk' }));
      up.parts.add(index);
      if (up.parts.size < up.chunks) {
        return resolve(json(c, 200, { ok: true, fid, done: false, received: [...up.parts] }));
      }
      let written = 0;
      try { written = fs.statSync(up.dest).size; }
      catch (_) { up.abort('disk'); return resolve(json(c, 500, { error: 'disk' })); }
      if (written !== up.size) { up.abort('incomplete'); return resolve(json(c, 500, { error: 'incomplete' })); }
      uploads.delete(fid);
      files.set(fid, { fid, name, path: up.dest, created: Date.now(), from: up.from,
        fromName: up.fromName, to: up.to, size: written,
        progress: new Map(), stopped: new Set(), readers: new Set() });
      for (const tid of up.to) notifyClient(tid, 'relay-file', {
        fid, name, size: written, from: up.from, fromName: up.fromName,
        url: '/api/relay/file/' + fid + '?by=' + tid
      });
      if (up.declined) notifyClient(up.from, 'relay-declined', { fid, name, by: '', byName: '' });
      resolve(json(c, 200, { ok: true, fid, done: true, size: written, received: [...up.parts] }));
    });
  });
}
app.post('/api/relay/upload-chunk', saveRelayChunk);

/** 下载：支持 Range 断点续传；按接收方分别回报进度 */
function serveRelay(c) {
  const fid = c.req.param('fid').replace(/[^a-zA-Z0-9]/g, '');
  const by = (c.req.query('by') || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  const f = files.get(fid);
  if (!f || !fs.existsSync(f.path)) return json(c, 404, { error: 'expired' });
  const st = fs.statSync(f.path);
  const outgoing = c.env.outgoing;
  // 暂停后从已下载字节继续；Range 非法则退回全量下载
  const m = /^bytes=(\d+)-$/.exec(c.env.incoming.headers.range || '');
  const start = m && Number(m[1]) > 0 && Number(m[1]) < st.size ? Number(m[1]) : 0;
  const headers = {
    'Content-Type': mimeOf(f.name),
    'Content-Length': st.size - start,
    'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(f.name),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store'
  };
  if (start) headers['Content-Range'] = 'bytes ' + start + '-' + (st.size - 1) + '/' + st.size;
  outgoing.writeHead(start ? 206 : 200, headers);
  if (c.req.method === 'HEAD') { outgoing.end(); return RESPONSE_ALREADY_SENT; }

  const rs = fs.createReadStream(f.path, { start });
  const reader = { rs, outgoing, by };
  f.readers.add(reader);
  rs.on('close', () => f.readers.delete(reader));
  // 每个接收方各自记一份进度；每 200ms 回报一次，结束时补一次满进度
  let read = 0;
  let lastAt = 0;
  let finished = false;
  const report = (got) => {
    const total = Math.min(st.size, start + got);
    if (by) f.progress.set(by, total);
    notifyClient(f.from, 'relay-download', { fid, name: f.name, got: total, size: st.size, by });
  };
  rs.on('data', (chunk) => {
    read += chunk.length;
    const now = Date.now();
    if (now - lastAt > 200) { lastAt = now; report(read); }
  });
  rs.on('end', () => { finished = true; report(st.size - start); });
  rs.on('error', () => { if (!outgoing.destroyed) outgoing.destroy(); });
  // 连接断开（对端取消 / 撤回）：立即停止读盘，并让发送端不再停在"对方下载中"
  outgoing.on('close', () => {
    rs.destroy();
    const active = [...f.readers].filter((r) => r !== reader).length;
    if (!finished) notifyClient(f.from, 'relay-download-stop', {
      fid, name: f.name, got: Math.min(st.size, start + read), size: st.size, by,
      active, stopped: f.stopped.has(by)
    });
  });
  rs.pipe(outgoing);
  return RESPONSE_ALREADY_SENT;
}
app.get('/api/relay/file/:fid', serveRelay);
app.on('HEAD', '/api/relay/file/:fid', serveRelay);

// 撤回落盘文件：断开所有在途下载，不留还能继续读的连接
function revoke(f) {
  files.delete(f.fid);
  for (const r of f.readers) { r.rs.destroy(); r.outgoing.destroy(); }
  f.readers.clear();
  try { fs.unlinkSync(f.path); } catch (_) { /* Windows 句柄未关时交给 gc 兜底 */ }
}

// 某个接收方取消：只断它自己的下载连接，其它接收方与文件都保持原样
function stopReceiver(f, by) {
  f.stopped.add(by);
  let active = 0;
  for (const r of f.readers) {
    if (r.by === by) { r.rs.destroy(); r.outgoing.destroy(); }
    else if (!r.outgoing.destroyed) active++;
  }
  notifyClient(f.from, 'relay-download-stop', {
    fid: f.fid, name: f.name, got: f.progress.get(by) || 0, size: f.size, by, active, stopped: true
  });
}

// 发送方取消=全局撤回；接收方取消=只停自己。上传中与已落盘都能撤回
app.post('/api/relay/cancel', async (c) => {
  const body = (await readJson(c)) || {};
  const fid = String(body.fid || '').replace(/[^a-zA-Z0-9]/g, '');
  const by = String(body.by || body.from || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  const name = String(body.name || '').slice(0, 300);
  // 上传响应还没回来时前端没有 fid：用 上传方 + 文件名 兜底
  const match = (x) => x.from === by && x.name === name;
  const guess = by && name;
  const f = files.get(fid) || (guess ? [...files.values()].find(match) : null);
  const up = uploads.get(fid) || (guess ? [...uploads.values()].find(match) : null);
  if (!f && !up) return json(c, 404, { error: 'expired' });
  const it = f || up;
  if (it.from !== by && !(it.to || []).includes(by)) return json(c, 403, { error: 'not allowed' });
  if (up) up.abort('cancelled'); // 尚未落盘：直接掐断上传，不给它落盘的机会
  if (f && f.from === by) revoke(f);
  else if (f) stopReceiver(f, by);
  if (!f || f.from === by) broadcast('relay-cancel', { fid: it.fid, name: it.name, by });
  return json(c, 200, { ok: true, fid: it.fid });
});

// 发送方重新推送：文件还在中继上，重新通知误取消 / 离线的接收方
app.post('/api/relay/resend', async (c) => {
  const body = (await readJson(c, 64 * 1024)) || {};
  const fid = String(body.fid || '').replace(/[^a-zA-Z0-9]/g, '');
  const by = String(body.by || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  const f = files.get(fid);
  if (!f || !fs.existsSync(f.path)) return json(c, 404, { error: 'expired' });
  if (f.from !== by) return json(c, 403, { error: 'not allowed' });
  const want = Array.isArray(body.to) && body.to.length ? body.to.map(String) : f.to;
  const sent = [];
  for (const tid of new Set(want)) {
    if (!f.to.includes(tid)) continue;
    f.stopped.delete(tid);   // 清除拒收标记：对方刷新后也能在收件箱看到
    f.progress.delete(tid);
    if ([...f.readers].some((r) => r.by === tid)) continue; // 正在下载的不重复推
    if (!clients.has(tid) || !allowsIn(tid, f.from)) continue;
    notifyClient(tid, 'relay-file', {
      fid, name: f.name, size: f.size, from: f.from, fromName: f.fromName,
      url: '/api/relay/file/' + fid + '?by=' + tid
    });
    sent.push(tid);
  }
  notifyClient(f.from, 'relay-resent', { fid, name: f.name, to: sent });
  return json(c, 200, { ok: true, fid, sent });
});

// 页面刷新后重建进度：只返回与本机相关的中继文件及各接收方已下载字节
app.get('/api/relay/state', (c) => {
  const forId = (c.req.query('for') || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  const list = [];
  for (const f of files.values()) {
    // 自己已拒收的文件刷新后不再回到收件箱；发送方仍要看到（用于展示"已停止"）
    if (f.from !== forId && !(f.to.includes(forId) && !f.stopped.has(forId))) continue;
    let size = 0;
    try { size = fs.statSync(f.path).size; } catch (_) { continue; }
    list.push({
      fid: f.fid, name: f.name, size, from: f.from, fromName: f.fromName, to: f.to,
      url: '/api/relay/file/' + f.fid + '?by=' + forId,
      progress: [...f.progress], stopped: [...f.stopped], readers: f.readers.size
    });
  }
  return json(c, 200, { ok: true, files: list });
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

  const embedded = globalThis.__LAN_FLOW_EMBEDDED__;
  if (embedded && embedded.has(rel)) {
    const a = embedded.get(rel);
    const body = a.b64 ? Buffer.from(a.data, 'base64') : a.data;
    const headers = {
      'Content-Type': a.mime,
      'Content-Length': typeof body === 'string' ? Buffer.byteLength(body) : body.length,
      'Cache-Control': 'no-cache'
    };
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
    if (now - f.created > FILE_TTL) revoke(f);
  }
  for (const [fid, up] of uploads) {
    if (now - up.created > UPLOAD_TIMEOUT) up.abort('timeout');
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
  for (const up of uploads.values()) up.abort('shutdown');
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
  console.log(banner() + '\n');
  console.log('  ' + accent('LAN Flow v' + VERSION) + '\n');
  console.log('  Local:  http://127.0.0.1:' + PORT);
  if (addrs.length === 0) {
    console.log('  LAN:    no IPv4 address found');
  } else {
    addrs.forEach((a, i) => {
      console.log((i === 0 ? '  LAN:    ' : '          ') + a.url + '  [' + a.iface + ']');
    });
  }
  console.log('\n  Ctrl+C to stop\n');
  openBrowser('http://127.0.0.1:' + PORT);
});

server.on('clientError', (err, socket) => {
  if (process.env.LAN_FLOW_DEBUG) console.error('[clientError]', err.message);
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error('Port ' + PORT + ' is in use. Try: PORT=9000 node server.js');
  } else {
    console.error(e.message);
  }
  process.exit(1);
});