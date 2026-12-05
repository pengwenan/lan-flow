#!/usr/bin/env node
'use strict';

/**
 * LAN Drop - 局域网多终端互传文件
 * 零第三方依赖，仅使用 Node.js 内置模块，完全离线可用。
 *
 * 服务端只做三件轻活：
 *   1. 托管静态页面
 *   2. SSE 房间：在线设备列表 + WebRTC 信令转发
 *   3. HTTP 文件中继：WebRTC 直连失败时的自动兜底通道
 * 文件正文优先走浏览器之间的 WebRTC DataChannel，不经过本机磁盘。
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const PORT = Number(process.env.PORT) || 8787;
const BIND = process.env.BIND || '0.0.0.0';
// 优先服务打包产物 dist/；未构建时回退到源码 public/
const DIST_DIR = path.join(__dirname, 'dist');
const PUBLIC_DIR = fs.existsSync(DIST_DIR) ? DIST_DIR : path.join(__dirname, 'public');
const TMP_DIR = path.join(os.tmpdir(), 'lan-drop-' + process.pid);
const FILE_TTL = 15 * 60 * 1000;
const HEARTBEAT = 20000;

fs.mkdirSync(TMP_DIR, { recursive: true });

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

function short(list) {
  return list.map((c) => ({ id: c.id, name: c.name, joinedAt: c.joinedAt }));
}

function json(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let len = 0;
    req.on('data', (c) => {
      len += c.length;
      if (len > limit) {
        reject(new Error('body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------- 房间状态
/** @type {Map<string, {id:string,name:string,res:import('node:http').ServerResponse,joinedAt:number}>} */
const clients = new Map();
/** @type {Map<string, {name:string,path:string,created:number}>} */
const files = new Map();
/** @type {Map<string, {fid:string,name:string,size:number,buf:Buffer[],eof:boolean,aborted:boolean,src:import('node:http').IncomingMessage|null,subs:Set<import('node:http').ServerResponse>,last:number}>} */
const streams = new Map();

function sseSend(res, event, data) {
  try {
    res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
    return true;
  } catch (_) {
    return false;
  }
}

function broadcast(event, data, exceptId) {
  for (const c of clients.values()) {
    if (c.id !== exceptId) sseSend(c.res, event, data);
  }
}

function roster() {
  return short([...clients.values()]);
}

// ---------------------------------------------------------------- 请求分发
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const q = u.searchParams;

  try {
    // 接入信息：局域网地址列表，前端据此生成二维码
    if (u.pathname === '/api/info' && req.method === 'GET') {
      return json(res, 200, {
        ok: true,
        port: PORT,
        addresses: lanAddresses(),
        peers: clients.size,
        relayTTL: FILE_TTL
      });
    }

    // SSE 长连接：加入房间 / 断线重连
    if (u.pathname === '/api/join' && req.method === 'GET') {
      let id = (q.get('id') || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
      if (!id) id = crypto.randomBytes(6).toString('hex');
      let name = (q.get('name') || '').trim().slice(0, 40) || '未命名设备';

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write(': connected\n\n');

      const prev = clients.get(id);
      if (prev) {
        try { prev.res.end(); } catch (_) { /* already gone */ }
      }
      const client = { id, name, res, joinedAt: Date.now() };
      clients.set(id, client);

      sseSend(res, 'hello', { id, name, addresses: lanAddresses() });
      sseSend(res, 'roster', { peers: roster() });
      broadcast('peer-joined', { peer: { id, name, joinedAt: client.joinedAt } }, id);

      const timer = setInterval(() => {
        try { res.write(': ka\n\n'); } catch (_) { /* ignore */ }
      }, HEARTBEAT);
      timer.unref();

      const cleanup = () => {
        clearInterval(timer);
        if (clients.get(id) && clients.get(id).res === res) {
          clients.delete(id);
          broadcast('peer-left', { id });
        }
      };
      res.on('close', cleanup);
      req.on('aborted', cleanup);
      return;
    }

    // 设备改名
    if (u.pathname === '/api/rename' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const c = clients.get(body.id);
      if (!c) return json(res, 404, { error: 'offline' });
      c.name = String(body.name || '').trim().slice(0, 40) || '未命名设备';
      broadcast('peer-updated', { id: c.id, name: c.name });
      return json(res, 200, { ok: true, name: c.name });
    }

    // 文本消息：服务端即时广播（文本很小，走 SSE，不依赖 WebRTC 是否连通）
    if (u.pathname === '/api/text' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 64 * 1024)) || '{}');
      const text = String(body.text == null ? '' : body.text).replace(/\r/g, '').slice(0, 8000).trim();
      if (!text) return json(res, 400, { error: 'empty text' });
      const from = String(body.from || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
      const fromName = String(body.fromName || '某台设备').trim().slice(0, 40) || '某台设备';
      const to = String(body.to || '*');
      const payload = {
        id: String(body.id || '').slice(0, 64),
        text, from, fromName, time: Date.now()
      };
      const targets = to === '*' ? [...clients.keys()] : to.split(',');
      let sent = 0;
      for (const tid of new Set(targets)) {
        if (!tid || tid === from) continue;
        const t = clients.get(tid);
        if (t && sseSend(t.res, 'text-message', payload)) sent++;
      }
      return json(res, 200, { ok: true, sent });
    }

    // WebRTC 信令转发：offer / answer / candidate
    if (u.pathname === '/api/signal' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const target = clients.get(body.to);
      if (!target) return json(res, 404, { error: 'peer offline' });
      if (!sseSend(target.res, 'signal', { from: body.from, data: body.data })) {
        return json(res, 502, { error: 'peer gone' });
      }
      return json(res, 200, { ok: true });
    }

    // HTTP 中继：上传（原始二进制流直接落临时文件，不占内存）
    if (u.pathname === '/api/relay/upload' && req.method === 'POST') {
      const name = (q.get('name') || 'file.bin').slice(0, 300);
      const to = q.get('to') || '*';
      const from = q.get('from') || '';
      const fromName = q.get('fromName') || '某台设备';
      const fid = crypto.randomBytes(10).toString('hex');
      const dest = path.join(TMP_DIR, fid);
      const ws = fs.createWriteStream(dest);
      let aborted = false;

      req.on('aborted', () => {
        aborted = true;
        ws.destroy();
        try { fs.unlinkSync(dest); } catch (_) { /* ignore */ }
      });
      ws.on('error', (e) => {
        try { fs.unlinkSync(dest); } catch (_) { /* ignore */ }
        if (!res.headersSent) json(res, 500, { error: e.message });
      });
      ws.on('finish', () => {
        if (aborted) {
          try { fs.unlinkSync(dest); } catch (_) { /* ignore */ }
          return;
        }
        const st = fs.statSync(dest);
        files.set(fid, { name, path: dest, created: Date.now() });
        const payload = {
          fid, name, size: st.size, from, fromName,
          url: '/api/relay/file/' + fid
        };
        const targets = to === '*' ? [...clients.keys()] : to.split(',');
        for (const tid of new Set(targets)) {
          if (!tid || tid === from) continue;
          const t = clients.get(tid);
          if (t) sseSend(t.res, 'relay-file', payload);
        }
        if (!res.writableEnded) json(res, 200, { ok: true, fid, size: st.size });
      });
      req.pipe(ws);
      return;
    }

    // 流式中继上传：上传流直接管道转发给接收方，不落盘、不等传完
    if (u.pathname === '/api/relay/stream' && req.method === 'POST') {
      const name = (q.get('name') || 'file.bin').slice(0, 300);
      const to = q.get('to') || '*';
      const from = q.get('from') || '';
      const fromName = q.get('fromName') || '某台设备';
      const size = Number(q.get('size')) || 0;
      const fid = crypto.randomBytes(10).toString('hex');
      const st = {
        fid, name, size, buf: [], eof: false, aborted: false, live: false,
        expected: 0, src: null, subs: new Set(), last: Date.now()
      };
      streams.set(fid, st);

      // 把缓冲中属于某个订阅者尚未收到的部分补发给它（按各自游标，不重不漏）
      const pumpTo = (s) => {
        while (s._cursor < st.buf.length) {
          if (s.destroyed) return;
          s.write(st.buf[s._cursor++]);
        }
      };

      const payload = { fid, name, size, from, fromName, url: '/api/relay/stream/' + fid };
      const targets = to === '*' ? [...clients.keys()] : to.split(',');
      for (const tid of new Set(targets)) {
        if (!tid || tid === from) continue;
        const t = clients.get(tid);
        // 记录通知到的目标数：全部就位后才切换直播，避免有设备漏收
        if (t && sseSend(t.res, 'relay-start', payload)) st.expected++;
      }

      const fail = () => {
        st.aborted = true; st.eof = true;
        for (const s of st.subs) { try { s.destroy(); } catch (_) { /* ignore */ } }
        st.subs.clear();
        st.buf.length = 0;
        streams.delete(fid);
      };

      st.src = req;
      req.on('aborted', fail);
      req.on('error', fail);
      req.on('data', (chunk) => {
        st.last = Date.now();
        if (st.aborted) return;
        if (!st.live && st.subs.size >= st.expected) {
          // 目标全部就位：按游标把积压缓冲各自补齐，然后切直播
          st.live = true;
          for (const s of st.subs) pumpTo(s);
          st.buf.length = 0;
        }
        if (!st.live) {
          // 还有接收方没连上：先短缓冲（上限 96MB），防止有设备漏收
          st.buf.push(chunk);
          let n = 0;
          for (const c of st.buf) n += c.length;
          if (n > 96 * 1024 * 1024) { fail(); try { req.destroy(); } catch (_) { /* ignore */ } }
          return;
        }
        let need = false;
        for (const s of st.subs) {
          if (!s.destroyed && !s.write(chunk)) need = true;
        }
        // 最慢的订阅者反压：暂停上传流，谁写不下就等谁
        if (need && !req.isPaused()) req.pause();
      });
      req.on('end', () => {
        st.eof = true;
        if (st.aborted) return;
        const hadSubs = st.subs.size > 0;
        for (const s of [...st.subs]) {
          pumpTo(s);
          try { s.end(); } catch (_) { /* ignore */ }
        }
        st.subs.clear();
        if (!hadSubs && st.buf.length) {
          // 一个订阅者都没来（小文件 / 快网络）：保留缓冲 5 秒宽限，别急着删
          const t = setTimeout(() => { st.buf.length = 0; streams.delete(fid); }, 5000);
          t.unref();
        } else {
          st.buf.length = 0;
          streams.delete(fid);
        }
        if (!res.writableEnded) json(res, 200, { ok: true, fid, size });
      });
      return;
    }

    // 流式中继下载：接收方以 GET 加入，实时消费上传流
    if (u.pathname.startsWith('/api/relay/stream/') && req.method === 'GET') {
      const fid = u.pathname.slice('/api/relay/stream/'.length).replace(/[^a-zA-Z0-9]/g, '');
      const st = streams.get(fid);
      if (!st || st.aborted) return json(res, 404, { error: 'expired' });
      const headers = {
        'Content-Type': mimeOf(st.name),
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*'
      };
      if (st.size) headers['Content-Length'] = st.size;
      res.writeHead(200, headers);
      const done = () => {
        st.subs.delete(res);
        if (st.eof && st.subs.size === 0) { st.buf.length = 0; streams.delete(fid); }
      };
      res.on('close', done);
      res.on('finish', done);
      st.subs.add(res);
      res._cursor = 0;
      // 加入即按游标补发已缓冲的数据（不取走缓冲，其他订阅者不受影响）
      for (const c of st.buf) { if (!res.destroyed) res.write(st.buf[res._cursor++]); }
      if (st.eof) { done(); try { res.end(); } catch (_) { /* ignore */ } return; }
      res.on('drain', () => {
        const src = st.src;
        if (src && !src.destroyed && src.isPaused()) {
          let need = false;
          for (const s of st.subs) { if (s.writableNeedDrain) need = true; }
          if (!need) src.resume();
        }
      });
      return;
    }

    // HTTP 中继：下载（旧版兜底，保留兼容）
    if (u.pathname.startsWith('/api/relay/file/') && req.method === 'GET') {
      const fid = u.pathname.slice('/api/relay/file/'.length).replace(/[^a-zA-Z0-9]/g, '');
      const f = files.get(fid);
      if (!f || !fs.existsSync(f.path)) return json(res, 404, { error: 'expired' });
      const st = fs.statSync(f.path);
      res.writeHead(200, {
        'Content-Type': mimeOf(f.name),
        'Content-Length': st.size,
        'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(f.name),
        'Cache-Control': 'no-store'
      });
      fs.createReadStream(f.path).pipe(res);
      return;
    }

    // 静态资源
    if (req.method === 'GET' || req.method === 'HEAD') {
      let rel = u.pathname === '/' ? '/index.html' : u.pathname;
      rel = decodeURIComponent(rel).replace(/\\/g, '/');
      const file = path.resolve(PUBLIC_DIR, '.' + rel);
      if (!file.startsWith(PUBLIC_DIR + path.sep)) return json(res, 403, { error: 'forbidden' });
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
        return json(res, 404, { error: 'not found' });
      }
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
      res.writeHead(200, headers);
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res);
      return;
    }

    json(res, 405, { error: 'method not allowed' });
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: e.message });
    else res.end();
  }
});

// ---------------------------------------------------------------- 清理与启动
const gc = setInterval(() => {
  const now = Date.now();
  for (const [fid, f] of files) {
    if (now - f.created > FILE_TTL) {
      try { fs.unlinkSync(f.path); } catch (_) { /* ignore */ }
      files.delete(fid);
    }
  }
  for (const [fid, st] of streams) {
    if (st.aborted || (st.eof && st.subs.size === 0 && st.buf.length === 0) || now - st.last > 180000) {
      st.buf.length = 0;
      streams.delete(fid);
    }
  }
}, 60000);
gc.unref();

function shutdown() {
  for (const c of clients.values()) {
    try { c.res.end(); } catch (_) { /* ignore */ }
  }
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// 启动后自动打开本机地址（NO_OPEN=1 可关闭，适配无头服务器）
function openBrowser(url) {
  if (process.env.NO_OPEN === '1') return;
  const platform = process.platform;
  let cmd, args;
  if (platform === 'darwin') { cmd = 'open'; args = [url]; }
  else if (platform === 'win32') { cmd = 'cmd'; args = ['/c', 'start', '""', url]; }
  else { cmd = 'xdg-open'; args = [url]; }
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {}); // 无图形环境时静默失败，不影响服务
    child.unref();
  } catch (_) { /* 忽略：自动打开失败不影响服务运行 */ }
}

server.listen(PORT, BIND, () => {
  const addrs = lanAddresses();
  const line = '='.repeat(58);
  console.log('\n' + line);
  console.log('  LAN Drop  局域网文件互传  |  无需联网 / 零依赖');
  console.log(line);
  console.log('  本机预览:  http://127.0.0.1:' + PORT);
  if (addrs.length === 0) {
    console.log('  未检测到局域网 IPv4，请检查 Wi-Fi / 网线连接');
  } else {
    console.log('  其他设备打开以下任一地址（需同一 Wi-Fi / 局域网）:');
    for (const a of addrs) console.log('    ' + a.url.padEnd(30) + ' [' + a.iface + ']');
  }
  console.log(line);
  console.log('  文件优先 P2P 直传，不经服务器；连不上时自动走中继');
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
