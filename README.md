# LAN Flow

局域网多终端文件互传工具。Hono + 少量运行时依赖，浏览器原生 API，无需联网。文件优先走 WebRTC P2P 直连（不经服务器），连不上时自动降级为 HTTP 中继：上传即落盘，服务端通过 SSE `relay-file` 通知对端下载。

## 一键运行

需要 Node.js **>=22.12**。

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

## 桌面端

桌面端在 `tinyjs-app/`：TinyJS 窗口 + 内置 `lan-flow-server`。功能与 npx 版一致，目标机器无需安装 Node。

- macOS：下载 `lan-flow-1.0.1.dmg`，把 `LAN Flow.app` 拖进「应用程序」
- Windows：解压 `lan-flow-1.0.1-win.zip`，运行 `LAN Flow.exe`

构建：

```bash
npm run build:mac   # macOS
npm run build:win   # Windows
```

产物在 `tinyjs-app/dist/`；CI artifact 为 `lan-flow-macos` / `lan-flow-win`。

## 特性

- 多设备互传，房间内自动发现，支持改名与接收白名单
- WebRTC DataChannel 直传，速度快；不可达时自动走落盘中继
- 中继进度表示“上传到服务器”，对方通过 `relay-file` 通知后下载，不假装实时送达
- 桌面直接下载；移动端走系统分享 / 保存到「文件」
- PWA：可安装到主屏幕，服务器关闭后仍可打开离线壳
- 二维码扫码加入（离线手写 QR 生成）

## 开发

源码在 `src/`，构建产物在 `dist/`。改源码后需重新构建：

```bash
npm install
npm run minify
node server.js
```

`server.js` 优先服务 `dist/`，不存在时回退 `src/`。

## License

MIT