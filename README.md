# LAN Flow

局域网多终端文件互传工具。Hono + 少量运行时依赖，浏览器原生 API，无需联网。文件优先走 WebRTC P2P 直连（不经服务器），连不上时自动降级为 HTTP 中继：上传即落盘，服务端通过 SSE `relay-file` 通知对端下载。

## 一键运行

需要 Node.js **22.12.0 或更高版本**（Hono 5 要求；`@hono/node-server` 2.x 要求 20+）。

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

上面的命令是 Node / npx 运行路径；桌面端不需要目标机器安装 Node。

## 桌面端

桌面端在 `tinyjs-app/`。它用一个 TinyJS 窗口承载本地页面，并内置 `lan-flow-server` sidecar：启动时窗口只通过 TinyJS `getPort` 询问本机端口，HTTP API、SSE 信令、静态资源和中继都交给 sidecar。文件仍然优先走 WebRTC P2P 直传，直连失败时才使用 HTTP 中继。

### 安装

macOS：

1. 下载 `lan-flow-1.0.1.dmg`
2. 双击打开，把 `LAN Flow.app` 拖到「应用程序」
3. 首次打开如被 Gatekeeper 拦截，在 Finder 中右键 → 打开

当前 macOS 构建运行在 Apple Silicon（arm64）。如需 Intel 或双架构，可改用 `tinyjs build --arch x86_64` 或 `tinyjs build --universal`。

Windows：

1. 下载并解压 `lan-flow-1.0.1-win.zip`
2. 运行解压目录里的 `LAN Flow.exe`

Windows 包中的 sidecar 由 `pkg` 编译为 `lan-flow-server.exe`，不需要额外安装 Node。

### 本地构建

```bash
npm install
npm run build:mac   # 在 macOS 上执行
npm run build:win   # 在 Windows 上执行
```

两个命令都需要对应平台：`build:mac` 产出 `.app`/`.dmg`，`build:win` 产出 Windows zip。macOS 构建还需要 TinyJS 0.80+ 和 Porffor；Windows 构建使用项目内的 `pkg` 依赖。构建脚本在 `scripts/build.js`，CI 工作流在：

- `.github/workflows/build-macos.yml`
- `.github/workflows/build-windows.yml`

产物位置：

- macOS：`tinyjs-app/dist/LAN Flow.app`、`tinyjs-app/dist/lan-flow-1.0.1.dmg`
- Windows：`tinyjs-app/dist/publish/lan-flow-1.0.1-win.zip`、`manifest.json`

GitHub Actions 会把它们分别上传为 `lan-flow-macos` 和 `lan-flow-win` artifact。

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