#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const target = process.argv[2];
const dryRun = process.argv.includes('--dry-run');

const steps = {
  mac: [
    ['node', ['scripts/minify.js']],
    ['node', ['scripts/sync-resources.js']],
    ['porf', ['server.js', '-o', 'tinyjs-app/executables/macos/lan-flow-server']],
    ['chmod', ['+x', 'tinyjs-app/executables/macos/lan-flow-server']],
    ['tinyjs', ['build', '--dmg'], 'tinyjs-app']
  ],
  win: [
    ['node', ['scripts/minify.js']],
    ['node', ['scripts/sync-resources.js']],
    ['pkg', ['server.js', '--targets', 'node18-win-x64', '--compress', '--output', 'tinyjs-app/executables/windows/lan-flow-server.exe']],
    ['tinyjs', ['publish'], 'tinyjs-app']
  ]
};

if (!steps[target]) {
  console.error('用法: node scripts/build.js <mac|win> [--dry-run]');
  process.exit(1);
}

if (!dryRun) {
  fs.rmSync(path.join(ROOT, 'tinyjs-app/executables/macos'), { recursive: true, force: true });
  fs.rmSync(path.join(ROOT, 'tinyjs-app/executables/windows'), { recursive: true, force: true });
  fs.mkdirSync(path.join(ROOT, 'tinyjs-app/executables/macos'), { recursive: true });
  fs.mkdirSync(path.join(ROOT, 'tinyjs-app/executables/windows'), { recursive: true });
}

for (const [cmd, args, cwd] of steps[target]) {
  const prefix = cwd ? `(${cwd}) ` : '';
  if (dryRun) {
    console.log(`${prefix}${cmd} ${args.join(' ')}`.trim());
    continue;
  }
  const result = spawnSync(cmd, args, {
    cwd: cwd ? path.join(ROOT, cwd) : ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32'
  });
  if (result.error) {
    console.error(`${cmd}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}