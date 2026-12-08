/* 极简 QR 码生成器：byte mode / 纠错等级 L / 版本 1-4 / mask 0
   仅覆盖局域网接入地址这类短文本，零依赖、纯离线。 */
(function (global) {
  'use strict';

  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  (function initGF() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  })();
  const mul = (a, b) => (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]];

  function rsDivisor(degree) {
    const res = new Uint8Array(degree);
    res[degree - 1] = 1;
    let root = 1;
    for (let i = 0; i < degree; i++) {
      for (let j = 0; j < res.length; j++) {
        res[j] = mul(res[j], root);
        if (j + 1 < res.length) res[j] ^= res[j + 1];
      }
      root = mul(root, 2);
    }
    return res;
  }

  function rsRemainder(data, divisor) {
    const res = new Uint8Array(divisor.length);
    for (const b of data) {
      const factor = b ^ res[0];
      res.copyWithin(0, 1);
      res[res.length - 1] = 0;
      for (let i = 0; i < res.length; i++) res[i] ^= mul(divisor[i], factor);
    }
    return res;
  }

  // 版本 1-4，纠错等级 L（单块，无需交织）
  const VERSIONS = [
    { v: 1, ec: 7, total: 26, align: [] },
    { v: 2, ec: 10, total: 44, align: [18] },
    { v: 3, ec: 15, total: 70, align: [22] },
    { v: 4, ec: 20, total: 100, align: [26] }
  ];

  function encode(text) {
    const bytes = new TextEncoder().encode(text);
    const ver = VERSIONS.find((V) => bytes.length <= V.total - V.ec - 2);
    if (!ver) return null;
    const dataCW = ver.total - ver.ec;

    const bits = [];
    const put = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };
    put(4, 4);                 // byte mode
    put(bytes.length, 8);      // 字符计数（版本 1-9 为 8 bit）
    for (const b of bytes) put(b, 8);
    put(0, Math.min(4, Math.max(0, dataCW * 8 - bits.length))); // 结束符
    while (bits.length % 8) bits.push(0);

    const data = [];
    for (let i = 0; i < bits.length; i += 8) {
      let v = 0;
      for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
      data.push(v);
    }
    let pad = 0xEC;
    while (data.length < dataCW) { data.push(pad); pad ^= 0xFD; }

    const ecc = rsRemainder(data, rsDivisor(ver.ec));
    const all = data.concat(Array.from(ecc));

    const n = 17 + 4 * ver.v;
    const m = Array.from({ length: n }, () => new Uint8Array(n));
    const fn = Array.from({ length: n }, () => new Uint8Array(n));
    const set = (r, c, dark) => {
      if (r < 0 || c < 0 || r >= n || c >= n) return;
      m[r][c] = dark ? 1 : 0;
      fn[r][c] = 1;
    };
    const reserve = (r, c) => {
      if (r >= 0 && c >= 0 && r < n && c < n) fn[r][c] = 1;
    };

    // timing
    for (let i = 0; i < n; i++) {
      set(6, i, i % 2 === 0);
      set(i, 6, i % 2 === 0);
    }
    // finder + separator
    const finder = (cy, cx) => {
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          set(cy + dy, cx + dx, dist !== 2 && dist !== 4);
        }
      }
    };
    finder(3, 3); finder(3, n - 4); finder(n - 4, 3);
    // alignment
    for (const a of ver.align) {
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          set(a + dy, a + dx, dist !== 1);
        }
      }
    }
    // format info 预留区
    for (let i = 0; i <= 8; i++) { reserve(8, i); reserve(i, 8); }
    for (let i = 0; i < 8; i++) { reserve(8, n - 1 - i); reserve(n - 1 - i, 8); }

    // 数据放置（右下角起，双列之字型）
    let bi = 0;
    const nbits = all.length * 8;
    for (let right = n - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < n; vert++) {
        for (let j = 0; j < 2; j++) {
          const c = right - j;
          const upward = ((right + 1) & 2) === 0;
          const r = upward ? n - 1 - vert : vert;
          if (!fn[r][c] && bi < nbits) {
            m[r][c] = (all[bi >>> 3] >>> (7 - (bi & 7))) & 1;
            bi++;
          }
        }
      }
    }

    // mask 0: (row + col) % 2 === 0
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (!fn[r][c] && (r + c) % 2 === 0) m[r][c] ^= 1;
      }
    }

    // format info: EC=L(01) + mask 0，BCH(15,5) + 0x5412
    const fdata = (1 << 3) | 0;
    let rem = fdata;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const fmt = ((fdata << 10) | rem) ^ 0x5412;
    const bit = (i) => (fmt >>> i) & 1;
    for (let i = 0; i <= 5; i++) set(i, 8, bit(i));
    set(7, 8, bit(6));
    set(8, 8, bit(7));
    set(8, 7, bit(8));
    for (let i = 9; i < 15; i++) set(8, 14 - i, bit(i));
    for (let i = 0; i < 8; i++) set(8, n - 1 - i, bit(i));
    for (let i = 8; i < 15; i++) set(n - 15 + i, 8, bit(i));
    set(n - 8, 8, true); // dark module

    return { m, n, version: ver.v };
  }

  function svg(text, px) {
    const res = encode(text);
    if (!res) return '';
    const q = 4;
    const total = res.n + q * 2;
    let d = '';
    for (let r = 0; r < res.n; r++) {
      for (let c = 0; c < res.n; c++) {
        if (res.m[r][c]) d += 'M' + (c + q) + ' ' + (r + q) + 'h1v1h-1z';
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + total + ' ' + total +
      '" width="' + px + '" height="' + px + '" shape-rendering="crispEdges" role="img" aria-label="接入二维码">' +
      '<rect width="' + total + '" height="' + total + '" fill="#ffffff"/>' +
      '<path d="' + d + '" fill="#10221c"/></svg>';
  }

  const api = { encode, svg };
  global.QR = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
