#!/usr/bin/env node
'use strict';

// 把根目录 dist/ 同步到 tinyjs-app/resources/dist/。
// TinyJS 只会打包项目内的 resources/，所以桌面端静态资源需要这份副本。

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'dist');
const DEST = path.join(ROOT, 'tinyjs-app', 'resources', 'dist');

if (!fs.existsSync(path.join(SRC, 'index.html'))) {
  console.error('找不到 dist/index.html，请先运行 npm run minify');
  process.exit(1);
}

fs.rmSync(DEST, { recursive: true, force: true });
fs.mkdirSync(path.dirname(DEST), { recursive: true });
fs.cpSync(SRC, DEST, { recursive: true });

console.log('已同步 dist/ -> tinyjs-app/resources/dist/');
