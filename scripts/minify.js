#!/usr/bin/env node
'use strict';

// 把 public/ 打包到 dist/：
//   1. 整目录复制（html / 图标 / manifest / sw / js / css）
//   2. 在 dist 内原地压缩 JS / CSS，保持原文件名（引用路径无需改动）
//   3. sw.js 原样保留（注册路径写死 /sw.js，且需保留其缓存语义）

const esbuild = require('esbuild');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'public');
const DIST = path.join(ROOT, 'dist');

const MINIFY_EXT = new Set(['.js', '.css']);
const SKIP = new Set(['sw.js']);

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

async function main() {
  fs.rmSync(DIST, { recursive: true, force: true });
  copyDir(SRC, DIST);

  const files = fs.readdirSync(DIST).filter((f) => {
    const ext = path.extname(f).toLowerCase();
    return MINIFY_EXT.has(ext) && !SKIP.has(f);
  });

  let saved = 0;
  for (const f of files) {
    const fp = path.join(DIST, f);
    const src = fs.readFileSync(fp, 'utf8');
    const loader = path.extname(f).toLowerCase() === '.css' ? 'css' : 'js';
    const result = await esbuild.transform(src, {
      loader,
      minify: true,
      legalComments: 'none',
      charset: 'utf8',
    });
    fs.writeFileSync(fp, result.code, 'utf8');
    const before = Buffer.byteLength(src, 'utf8');
    const after = Buffer.byteLength(result.code, 'utf8');
    saved += before - after;
    console.log(`${f}: ${before} → ${after} bytes (压缩 ${((1 - after / before) * 100).toFixed(1)}%)`);
  }
  console.log(`\n构建完成 → dist/  共节省 ${saved} bytes`);
}

main().catch((e) => {
  console.error('构建失败:', e.message);
  process.exit(1);
});
