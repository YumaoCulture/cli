#!/bin/sh
# 娱猫官方命令行工具 yumao 一键安装脚本（macOS / Linux，免装 Node.js，免 sudo）
# 用法：curl -fsSL https://ym.gumoon.cn/cli/install.sh | sh
set -eu

MANIFEST_URL="${YUMAO_MANIFEST_URL:-https://ym.gumoon.cn/cli/latest.json}"
INSTALL_DIR="${YUMAO_INSTALL_DIR:-$HOME/.local/bin}"
VERSION="${YUMAO_VERSION:-}"
DOWNLOAD_BASE="${YUMAO_DOWNLOAD_BASE:-}"

need_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    printf '[yumao] 缺少必需命令：%s\n' "$1" >&2
    exit 1
  fi
}

need_cmd curl
need_cmd uname

OS_RAW="$(uname -s)"
ARCH_RAW="$(uname -m)"

case "$OS_RAW" in
  Darwin) OS="darwin" ;;
  Linux)  OS="linux" ;;
  *)
    printf '[yumao] 不支持的操作系统：%s（Windows 请使用 install.ps1）\n' "$OS_RAW" >&2
    exit 1
    ;;
esac

case "$ARCH_RAW" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64)  ARCH="x64" ;;
  *)
    printf '[yumao] 不支持的 CPU 架构：%s\n' "$ARCH_RAW" >&2
    exit 1
    ;;
esac

ASSET_NAME="yumao-${OS}-${ARCH}"

extract_json_string() {
  # 从扁平 JSON 提取指定键的字符串值（无 jq/python 依赖）
  printf '%s' "$1" | tr -d '\r\n' | sed -n "s/.*\"$2\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p"
}

printf '[yumao] 正在获取最新版本信息…\n'
MANIFEST_BODY=""
if MANIFEST_BODY="$(curl -fsSL --max-time 20 "$MANIFEST_URL" 2>/dev/null)"; then
  :
elif [ -z "$VERSION" ]; then
  printf '[yumao] 无法读取版本清单 %s，且未通过 YUMAO_VERSION 指定版本。\n' "$MANIFEST_URL" >&2
  exit 1
fi

MANIFEST_TAG=""
MANIFEST_MIRROR=""
MANIFEST_BASE=""
if [ -n "$MANIFEST_BODY" ]; then
  MANIFEST_TAG="$(extract_json_string "$MANIFEST_BODY" "tag")"
  MANIFEST_MIRROR="$(extract_json_string "$MANIFEST_BODY" "mirror_base")"
  MANIFEST_BASE="$(extract_json_string "$MANIFEST_BODY" "download_base")"
fi

if [ -n "$VERSION" ]; then
  case "$VERSION" in
    v*) TAG="$VERSION" ;;
    *)  TAG="v$VERSION" ;;
  esac
elif [ -n "$MANIFEST_TAG" ]; then
  TAG="$MANIFEST_TAG"
else
  printf '[yumao] 无法解析目标版本号，请设置 YUMAO_VERSION=v0.2.0 后重试。\n' >&2
  exit 1
fi

if [ -n "$DOWNLOAD_BASE" ]; then
  BASE="${DOWNLOAD_BASE%/}"
elif [ -n "$MANIFEST_MIRROR" ]; then
  BASE="${MANIFEST_MIRROR%/}"
elif [ -n "$MANIFEST_BASE" ] && { [ -z "$VERSION" ] || [ "$TAG" = "$MANIFEST_TAG" ]; }; then
  BASE="${MANIFEST_BASE%/}"
else
  BASE="https://github.com/YumaoCulture/cli/releases/download/${TAG}"
fi

BIN_URL="${BASE}/${ASSET_NAME}"
SUMS_URL="${BASE}/SHA256SUMS.txt"

TMP_DIR="$(mktemp -d 2>/dev/null || mktemp -d -t yumao-install)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

TMP_BIN="${TMP_DIR}/${ASSET_NAME}"
TMP_SUMS="${TMP_DIR}/SHA256SUMS.txt"

printf '[yumao] 正在下载 %s (%s)…\n' "$TAG" "$ASSET_NAME"
printf '        来源：%s\n' "$BIN_URL"
curl -fL --retry 2 --max-time 300 -o "$TMP_BIN" "$BIN_URL"

printf '[yumao] 正在校验 SHA-256 完整性…\n'
curl -fsSL --max-time 30 -o "$TMP_SUMS" "$SUMS_URL"

EXPECTED_HASH="$(awk -v name="$ASSET_NAME" '{ f=$2; sub(/^\*/, "", f); if (f == name) { print tolower($1); exit } }' "$TMP_SUMS")"
if [ -z "$EXPECTED_HASH" ]; then
  printf '[yumao] SHA256SUMS.txt 中未找到 %s 的校验值，已中止安装。\n' "$ASSET_NAME" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_HASH="$(sha256sum "$TMP_BIN" | awk '{print tolower($1)}')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL_HASH="$(shasum -a 256 "$TMP_BIN" | awk '{print tolower($1)}')"
else
  printf '[yumao] 系统缺少 sha256sum 或 shasum，无法校验安装包完整性。\n' >&2
  exit 1
fi

if [ "$ACTUAL_HASH" != "$EXPECTED_HASH" ]; then
  printf '[yumao] SHA-256 校验失败！期望 %s，实际 %s\n' "$EXPECTED_HASH" "$ACTUAL_HASH" >&2
  exit 1
fi
printf '        SHA-256 校验通过：%s\n' "$ACTUAL_HASH"

mkdir -p "$INSTALL_DIR"
DEST_PATH="${INSTALL_DIR}/yumao"
chmod 755 "$TMP_BIN"
mv -f "$TMP_BIN" "$DEST_PATH"

INSTALLED_VERSION="$("$DEST_PATH" --version)"
printf '\n[yumao] 安装完成！版本：%s（位置：%s）\n' "$INSTALLED_VERSION" "$DEST_PATH"

case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    printf '[yumao] 提示：%s 尚未加入 PATH，请将以下一行添加到 ~/.zshrc 或 ~/.bashrc：\n' "$INSTALL_DIR"
    printf '        export PATH="%s:$PATH"\n' "$INSTALL_DIR"
    ;;
esac

printf '        下一步：运行 yumao auth login 完成登录，或 yumao --help 查看帮助。\n'
