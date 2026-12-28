#!/usr/bin/env bash
# 猎聘自动投递浏览器独立安装入口
set -euo pipefail
CDN_BOOTSTRAP="https://aka.doubaocdn.com/s/qJqo4GX2wJ"
TMP_SCRIPT="$(mktemp "${TMPDIR:-/tmp}/liepin-auto-apply-entry.XXXXXX")"
cleanup() { rm -f "$TMP_SCRIPT"; }
trap cleanup EXIT
if ! curl -fsSL --max-time 120 "$CDN_BOOTSTRAP" -o "$TMP_SCRIPT"; then
  echo "❌ 无法下载安装包，请检查网络后重试。" >&2
  exit 1
fi
bash "$TMP_SCRIPT" "$@"
