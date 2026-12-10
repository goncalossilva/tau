#!/bin/sh
# Explicit, account-free setup. Never run on extension load or during npm install.
set -eu
umask 077
dest=${1:?Usage: setup.sh /absolute/new/history-assets}
case "$dest" in /*) ;; *) echo 'Use an absolute, new destination in a trusted directory' >&2; exit 1 ;; esac
if [ -e "$dest" ] || [ -L "$dest" ]; then echo 'Destination already exists' >&2; exit 1; fi
platform=$(cd "$(dirname "$0")" && "${TAU_HISTORY_NODE:-node}" -p "require('@sqliteai/sqlite-sync').getCurrentPlatform()")
case "$platform" in
  darwin-*) os=macos; arch=${platform#darwin-} ;;
  linux-*-musl) os=linux-musl; arch=${platform#linux-}; arch=${arch%-musl} ;;
  linux-*) os=linux; arch=${platform#linux-} ;;
  *) echo 'Requires Linux or macOS' >&2; exit 1 ;;
esac
case "$os-$arch" in
  linux-arm64) sha=31e23b5b0a26791b90c5aa730581e8568cbdba094fb38d183ed02afcf6eeb23f ;;
  linux-x86_64) sha=1aee0743f97286a77b0b88ad9e9f1b31692ba728709b4eea72fbcfaef2179f8a ;;
  linux-musl-arm64) sha=d8ec636d5231de43b9530ddd52414b1a7fadf880b958a74f9ecfb565a32b1e4a ;;
  linux-musl-x86_64) sha=3ebe1ca7b0a929aa468bc5f53cf003461bd68d8aa46373b68dbf5b6cce00f3b1 ;;
  macos-arm64) sha=8e3b4b2ee4b401f446d04bf91b61e2ae56039a61fb0a88fae0279f520101e552 ;;
  macos-x86_64) sha=c7f3ba5839d8bb9f39b8a62c372aa626b459b61ccf0447d9532add97f411c662 ;;
  *) echo "Unsupported platform $os-$arch" >&2; exit 1 ;;
esac
mkdir -p "$(dirname "$dest")"
stage=$(mktemp -d "$(dirname "$dest")/.history-assets.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
(
  cd "$stage"
  archive="memory-$os-$arch-local-1.3.6.tar.gz"
  model=nomic-embed-text-v1.5.Q4_K_M.gguf
  cache=${TAU_HISTORY_DOWNLOAD_CACHE:-}
  fetch() {
    if [ -n "$cache" ] && [ -f "$cache/$1" ]; then cp "$cache/$1" "$1"
    else curl -q --fail --location --retry 2 -o "$1" "$2"; fi
  }
  fetch "$archive" "https://github.com/sqliteai/sqlite-memory/releases/download/1.3.6/$archive"
  fetch "$model" "https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF/resolve/0188c9bf409793f810680a5a431e7b899c46104c/$model"
  printf '%s  %s\n' "$sha" "$archive" d4e388894e09cf3816e8b0896d81d265b55e7a9fff9ab03fe8bf4ef5e11295ac "$model" | shasum -a 256 -c -
  if [ -n "$cache" ]; then
    mkdir -p "$cache"
    for f in "$archive" "$model"; do [ -f "$cache/$f" ] || cp "$f" "$cache/$f"; done
  fi
  tar -xzf "$archive"
  mkdir "$dest" # Never replace an existing installation or user's files.
  lib=memory.so
  if [ "$os" = macos ]; then lib=memory.dylib; fi
  mv "$lib" "$model" "$dest/"
)
printf 'History assets: %s\n' "$dest"
