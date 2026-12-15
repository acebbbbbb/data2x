#!/usr/bin/env bash
# 在 rust:1-bookworm 里离线编译 Linux 二进制（不联网、不用 buildx）。
# 依赖：本机 ~/.cargo/registry 完整、docker 可用、data2x:0.7.1 已存在。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DOCKER="${DOCKER_BIN:-docker}"
VOL=d2x-linux-target
TAG="${TAG:-0.9.0}"
OUT="$ROOT/docker/linux-out"

# Windows/MSYS 上 docker 不认 /e/xxx 这种 MSYS 路径（会静默挂成空目录，
# 表现为 "could not find Cargo.toml in /src"），必须换成 E:/xxx。
# 优先用 cygpath，没有就手工把 /e/ 换成 E:/。
winpath() {
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -w "$1"
  else
    printf '%s' "$1" | sed -E 's|^/([a-zA-Z])/|\1:/|'
  fi
}
ROOT_WIN="$(winpath "$ROOT")"
CARGO_REG="$(winpath "$HOME/.cargo/registry")"
CARGO_GIT="$(winpath "$HOME/.cargo/git")"
echo "==> 0/3 源码路径：$ROOT_WIN"

echo "==> 1/3 编译（离线，挂载 ~/.cargo 缓存）"
"$DOCKER" rm -f d2x-linux-build >/dev/null 2>&1 || true
"$DOCKER" run --rm --name d2x-linux-build \
  -v "$ROOT_WIN":/src \
  -v "$CARGO_REG":/usr/local/cargo/registry \
  -v "$CARGO_GIT":/usr/local/cargo/git \
  -v "$VOL":/target \
  -w /src \
  -e CARGO_NET_OFFLINE=true \
  -e CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-8}" \
  -e CARGO_TARGET_DIR=/target \
  rust:1-bookworm \
  sh -c 'cargo build --release --locked --bins && cargo build --release --locked --example sql'

echo "==> 2/3 取出二进制"
rm -rf "$OUT"; mkdir -p "$OUT"
"$DOCKER" create --name d2x-linux-export -v "$VOL":/target rust:1-bookworm >/dev/null
for b in data2x data2x-control data2x-executor data2x-notify data2x-dataapi data2x-modeling; do
  "$DOCKER" cp "d2x-linux-export:/target/release/$b" "$OUT/$b"
done
"$DOCKER" cp d2x-linux-export:/target/release/examples/sql "$OUT/sql"
"$DOCKER" rm d2x-linux-export >/dev/null
ls -la "$OUT"

echo "==> 3/3 叠加镜像"
"$DOCKER" build -f "$ROOT/docker/Dockerfile.overlay" -t "data2x:$TAG" -t data2x:latest "$ROOT"
"$DOCKER" images data2x --format '{{.Repository}}:{{.Tag}} {{.CreatedSince}} {{.Size}}' | head -3
