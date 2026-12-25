#!/usr/bin/env bash
set -euo pipefail

PROFILE="web"
SOURCE=""
REPO="xianxianxianyu/tailagent"
VERSION="v0.2.2"

usage() {
  cat <<'EOF'
Usage: install-dsh-plugin.sh [--profile <name>] [--version <tag>] [--file <path-to.tgz>]

Installs the prebuilt, pure-JS TailAgent plugin into a DeepSeek Harness (dsh) profile.
Works on both macOS and Ubuntu Linux without native compilation.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile)
      PROFILE="$2"
      shift 2
      ;;
    --version)
      VERSION="$2"
      shift 2
      ;;
    --file)
      SOURCE="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if ! command -v dsh >/dev/null 2>&1; then
  echo "Error: 'dsh' CLI not found on PATH." >&2
  exit 1
fi

if ! command -v pnpm >/dev/null 2>&1; then
  echo "Error: 'pnpm' not found on PATH (required by 'dsh plugin')." >&2
  exit 1
fi

PKG_SPEC="$SOURCE"
if [[ -z "$PKG_SPEC" ]]; then
  VER_NUM="${VERSION#v}"
  PKG_SPEC="https://github.com/${REPO}/releases/download/${VERSION}/dsh-tailagent-${VER_NUM}.tgz"
fi

echo "Installing TailAgent into dsh profile '${PROFILE}' from: ${PKG_SPEC}"
dsh plugin --profile "$PROFILE" add "$PKG_SPEC"
echo "Verifying profile composition..."
dsh --profile "$PROFILE" --dump-config | grep -q "dsh-tailagent"
echo "Done. Start with: dsh --profile ${PROFILE}"
