#!/bin/zsh
# 双击即可启动 LAN Drop（macOS）
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo "未找到 Node.js，请先安装 Node.js 18 或更高版本（nodejs.org）"
  echo ""
  echo "按回车键关闭窗口…"
  read
  exit 1
fi

clear
node server.js
code=$?
echo ""
echo "服务已停止（退出码 $code）。按回车键关闭窗口…"
read
