#!/usr/bin/env bash
# 猎聘自动投递浏览器 独立一键部署脚本（macOS / Linux）
# 用法：bash install.sh [--no-launch] [--browser edge|chrome|brave|chromium] [--install-dir 路径] [--profile-dir 路径]
set -euo pipefail

NO_LAUNCH=0
BROWSER_OVERRIDE=""
INSTALL_BASE=""
PROFILE_DIR=""
while [ $# -gt 0 ]; do
  case "$1" in
    --no-launch) NO_LAUNCH=1; shift ;;
    --browser) BROWSER_OVERRIDE="${2:-}"; shift 2 ;;
    --install-dir) INSTALL_BASE="${2:-}"; shift 2 ;;
    --profile-dir) PROFILE_DIR="${2:-}"; shift 2 ;;
    -h|--help)
      echo "用法: bash install.sh [--no-launch] [--browser edge|chrome|brave|chromium] [--install-dir 路径] [--profile-dir 路径]"
      exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 1 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_DIR="$SCRIPT_DIR/extension"
if [ ! -f "$PKG_DIR/manifest.json" ] || [ ! -f "$PKG_DIR/content.js" ]; then
  echo "❌ 未找到 extension 目录（请确认 install.sh 与 extension 文件夹在一起）" >&2
  exit 1
fi

OS="$(uname -s)"
if [ "$OS" = "Darwin" ]; then
  if [ -z "$INSTALL_BASE" ]; then INSTALL_BASE="$HOME/Library/Application Support/AutoApplyLiepin"; fi
  if [ -z "$PROFILE_DIR" ]; then PROFILE_DIR="$HOME/Library/Application Support/AutoApplyLiepin/Profile"; fi
  LAUNCHER_APP="$HOME/Applications/猎聘自动投递浏览器.app"
  LAUNCHER_CMD="$HOME/Applications/猎聘自动投递浏览器.command"
else
  if [ -z "$INSTALL_BASE" ]; then INSTALL_BASE="${XDG_DATA_HOME:-$HOME/.local/share}/auto-apply-liepin"; fi
  if [ -z "$PROFILE_DIR" ]; then PROFILE_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/auto-apply-liepin/Profile"; fi
fi

find_browser() {
  local name="$1" p
  if [ "$OS" = "Darwin" ]; then
    case "$name" in
      edge)
        for p in "/Applications/Microsoft Edge.app" "$HOME/Applications/Microsoft Edge.app"; do
          if [ -x "$p/Contents/MacOS/Microsoft Edge" ]; then printf '%s\t%s\n' "$p/Contents/MacOS/Microsoft Edge" "$p"; return 0; fi
        done ;;
      chrome)
        for p in "/Applications/Google Chrome.app" "$HOME/Applications/Google Chrome.app"; do
          if [ -x "$p/Contents/MacOS/Google Chrome" ]; then printf '%s\t%s\n' "$p/Contents/MacOS/Google Chrome" "$p"; return 0; fi
        done ;;
      brave)
        for p in "/Applications/Brave Browser.app" "$HOME/Applications/Brave Browser.app"; do
          if [ -x "$p/Contents/MacOS/Brave Browser" ]; then printf '%s\t%s\n' "$p/Contents/MacOS/Brave Browser" "$p"; return 0; fi
        done ;;
      chromium)
        for p in "/Applications/Chromium.app" "$HOME/Applications/Chromium.app"; do
          if [ -x "$p/Contents/MacOS/Chromium" ]; then printf '%s\t%s\n' "$p/Contents/MacOS/Chromium" "$p"; return 0; fi
        done ;;
    esac
  else
    case "$name" in
      edge) for p in microsoft-edge microsoft-edge-stable; do command -v "$p" >/dev/null 2>&1 && printf '%s\t\n' "$(command -v "$p")" && return 0; done ;;
      chrome) for p in google-chrome google-chrome-stable; do command -v "$p" >/dev/null 2>&1 && printf '%s\t\n' "$(command -v "$p")" && return 0; done ;;
      brave) command -v brave-browser >/dev/null 2>&1 && printf '%s\t\n' "$(command -v brave-browser)" && return 0 ;;
      chromium) for p in chromium chromium-browser; do command -v "$p" >/dev/null 2>&1 && printf '%s\t\n' "$(command -v "$p")" && return 0; done ;;
    esac
  fi
  return 1
}

BROWSER_LINE=""
if [ -n "$BROWSER_OVERRIDE" ]; then
  BROWSER_LINE="$(find_browser "$BROWSER_OVERRIDE" || true)"
  if [ -z "$BROWSER_LINE" ]; then
    echo "❌ 未找到指定的浏览器: $BROWSER_OVERRIDE（支持 edge/chrome/brave/chromium）" >&2
    exit 1
  fi
else
  for b in edge chrome brave chromium; do
    BROWSER_LINE="$(find_browser "$b" || true)"
    if [ -n "$BROWSER_LINE" ]; then break; fi
  done
fi
if [ -z "$BROWSER_LINE" ]; then
  echo "❌ 未找到 Edge / Chrome / Brave / Chromium。请先安装其中一个浏览器再运行本脚本。" >&2
  exit 1
fi
BROWSER_BIN="${BROWSER_LINE%%$'\t'*}"
BROWSER_APP="${BROWSER_LINE#*$'\t'}"

mkdir -p "$INSTALL_BASE" "$PROFILE_DIR"
rm -rf "$INSTALL_BASE/extension"
cp -R "$PKG_DIR" "$INSTALL_BASE/extension"
# 兜底：如果图标以 .b64 文本保存，安装时还原为 PNG
for _sz in 16 48 128; do
  _png="$INSTALL_BASE/extension/icons/icon${_sz}.png"
  _b64="$_png.b64"
  if [ ! -f "$_png" ] && [ -f "$_b64" ]; then
    openssl base64 -d -A -in "$_b64" -out "$_png"
  fi
done

LAUNCH_SCRIPT="$INSTALL_BASE/launch-liepin-auto-apply-browser.sh"
cat > "$LAUNCH_SCRIPT" <<EOF
#!/usr/bin/env bash
set -euo pipefail
BROWSER_BIN="\${AUTO_APPLY_BROWSER_BIN:-$BROWSER_BIN}"
INSTALL_BASE="\${AUTO_APPLY_INSTALL_BASE:-$INSTALL_BASE}"
PROFILE_DIR="\${AUTO_APPLY_PROFILE_DIR:-$PROFILE_DIR}"
EXT_DIR="\$INSTALL_BASE/extension"
URL="https://c.liepin.com/"
if [ "\${AUTO_APPLY_DRY_RUN:-0}" = "1" ]; then
  printf 'BROWSER=%s\nPROFILE=%s\nEXTENSION=%s\nURL=%s\n' "\$BROWSER_BIN" "\$PROFILE_DIR" "\$EXT_DIR" "\$URL"
  exit 0
fi
mkdir -p "\$PROFILE_DIR"
nohup "\$BROWSER_BIN" \\
  --user-data-dir="\$PROFILE_DIR" \\
  --load-extension="\$EXT_DIR" \\
  --disable-features="DisableLoadExtensionCommandLineSwitch,msEdgeFirstRunExperience" \\
  --no-first-run --no-default-browser-check --disable-search-engine-choice-screen \\
  --start-maximized \\
  "\$URL" "\$@" >/dev/null 2>&1 &
disown 2>/dev/null || true
EOF
chmod +x "$LAUNCH_SCRIPT"

if [ "$OS" = "Darwin" ]; then
  mkdir -p "$HOME/Applications"
  rm -rf "$LAUNCHER_APP"
  mkdir -p "$LAUNCHER_APP/Contents/MacOS"
  cat > "$LAUNCHER_APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>猎聘自动投递浏览器</string>
  <key>CFBundleDisplayName</key><string>猎聘自动投递浏览器</string>
  <key>CFBundleIdentifier</key><string>local.autoapply.liepin.launcher</string>
  <key>CFBundleVersion</key><string>1.0</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>launch</string>
  <key>LSMinimumSystemVersion</key><string>10.13</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST
  cat > "$LAUNCHER_APP/Contents/MacOS/launch" <<EOF
#!/bin/bash
exec "$LAUNCH_SCRIPT" "\$@"
EOF
  chmod +x "$LAUNCHER_APP/Contents/MacOS/launch"
  cat > "$LAUNCHER_CMD" <<EOF
#!/usr/bin/env bash
exec "$LAUNCH_SCRIPT" "\$@"
EOF
  chmod +x "$LAUNCHER_CMD"
else
  mkdir -p "$HOME/.local/bin"
  ln -sf "$LAUNCH_SCRIPT" "$HOME/.local/bin/liepin-auto-apply-browser"
fi

echo "✅ 猎聘自动投递浏览器 部署完成"
echo "   ├─ 浏览器: $BROWSER_BIN"
echo "   ├─ 扩展目录: $INSTALL_BASE/extension"
echo "   ├─ 专用浏览器数据: $PROFILE_DIR"
if [ "$OS" = "Darwin" ]; then
  echo "   └─ 以后启动: 双击 ~/Applications/猎聘自动投递浏览器.app（或 ~/Applications/猎聘自动投递浏览器.command）"
else
  echo "   └─ 以后启动: ~/.local/bin/liepin-auto-apply-browser（如不在 PATH 可运行 $LAUNCH_SCRIPT）"
fi
echo "提示：首次打开是干净的专用浏览器配置，在打开的猎聘首页登录一次即可，之后会记住登录状态。"
echo "提示：请始终用「猎聘自动投递浏览器」打开网站，扩展才会自动加载。"

PROFILE_RUNNING=0
if pgrep -f -- "user-data-dir=$PROFILE_DIR" >/dev/null 2>&1; then
  PROFILE_RUNNING=1
fi

if [ "$PROFILE_RUNNING" = "1" ]; then
  echo "♻️ 检测到「猎聘自动投递浏览器」正在运行：请完全退出浏览器（Mac 按 ⌘Q，Windows 关闭全部窗口），再重新打开「猎聘自动投递浏览器」即可加载新版本。"
elif [ "$NO_LAUNCH" = "0" ]; then
  if [ "$OS" = "Darwin" ] && [ -d "$LAUNCHER_APP" ]; then
    open "$LAUNCHER_APP"
  else
    nohup "$LAUNCH_SCRIPT" >/dev/null 2>&1 &
  fi
  echo "🚀 已启动 猎聘自动投递浏览器（已打开猎聘首页）。"
fi
