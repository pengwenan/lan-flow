# LAN Drop

局域网多终端文件互传工具。零第三方运行时依赖，纯 Node 内置模块 + 浏览器原生 API，完全离线可用。文件优先走 WebRTC P2P 直连（不经服务器），连不上时自动降级到 HTTP 中继。

## 一键运行

```bash
npx lan-flow
```

启动后会自动打开本机浏览器（`http://127.0.0.1:8787`）。同一局域网内的设备可打开终端提示的地址加入。

自定义端口：

```bash
PORT=9000 npx lan-flow
```

无头服务器 / 不想自动打开浏览器：

```bash
NO_OPEN=1 npx lan-flow
```

## 特性

- 多设备互传，房间内自动发现，支持改名
- WebRTC DataChannel 直传，速度快；不可达时自动 HTTP 中继兜底
- 桌面直接下载；移动端走系统分享 / 保存到「文件」
- PWA：可安装到主屏幕，服务器关闭后仍可打开离线壳
- 二维码扫码加入（离线手写 QR 生成）

## 开发

源码在 `public/`，构建产物在 `dist/`。改源码后需重新构建：

```bash
npm install
npm run minify
node server.js
```

`server.js` 优先服务 `dist/`，不存在时回退 `public/`。

## License

MIT
