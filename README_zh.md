# LAN Flow

[English](README.md) | [中文](README_zh.md)

局域网多终端文件互传工具。Hono + 少量运行时依赖，浏览器原生 API，无需联网。文件走 HTTP 中继：上传即落盘，服务端通过 SSE `relay-file` 通知对端下载，并把对方下载进度回传给发送端。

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

上传分片配置：编辑根目录下的 `config.json`：

```json
{
  "upload": {
    "chunkSizeMB": 16,
    "chunkThresholdMB": 16,
    "chunkRetries": 6
  }
}
```

- `chunkSizeMB`：单片大小，1–256，默认 16
- `chunkThresholdMB`：超过该大小才分片，1–4096，默认 16
- `chunkRetries`：单片失败重试次数，0–10，默认 6

保存后刷新页面即可生效；进行中的上传仍按开始时的分片大小完成。

## 桌面端

桌面端在 `tinyjs-app/`：TinyJS 窗口 + 内置 `lan-flow-server`。功能与 npx 版一致，目标机器无需安装 Node。

- macOS：下载 `lan-flow-1.1.2.dmg`，把 `LAN Flow.app` 拖进「应用程序」
- Windows：运行 `lan-flow-1.1.2-setup.exe`，按安装向导完成安装（默认安装到 `%LOCALAPPDATA%\Programs\LAN Flow`）

构建：

```bash
npm run build:mac   # macOS
npm run build:win   # Windows
```

产物在 `tinyjs-app/dist/`；Windows 安装向导由 CI 使用 NSIS（`scripts/windows-installer.nsi`）打包。CI artifact 为 `lan-flow-macos` / `lan-flow-win`。

## 特性

- 多设备互传，房间内自动发现，支持改名与接收白名单
- HTTP 中继：上传落盘后通知对端下载，上传与下载进度实时可见
- 上传、下载可随时取消；已落盘文件可由发送方撤回，服务器立即停止提供下载
- 上传进度与对方下载进度分开显示，不把“已上传”当成“对方已收到”
- 桌面直接下载；移动端走系统分享 / 保存到「文件」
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
