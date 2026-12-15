#!/usr/bin/env bash
# cargo 的包装器：默认什么都不做，只在 USE_SCCACHE=1 时把 sccache 接上。
#
# 为什么要包装而不是直接 ENV RUSTC_WRAPPER=sccache：
#   sccache 是可选项（默认不装），直接设 RUSTC_WRAPPER 会让默认构建直接失败。
#
# 什么时候值得开（--build-arg USE_SCCACHE=1）：
#   buildx prune / 换机器 / 换基础镜像，把 cargo 的 target cache mount 清掉了，
#   362 个 crate 要重编（实测约 21 分钟）。sccache 的缓存目录也走 cache mount
#   （id=sccache），只要那一份还在，重编就走命中，能省掉大半。
#   日常改业务代码（target cache 还在）没必要开——实测只是编译 1 个 crate，
#   sccache 的自身开销反而可能让它更慢。
set -euo pipefail

if [ "${USE_SCCACHE:-0}" = "1" ]; then
  if [ -x /usr/local/cargo/bin/sccache ]; then
    export RUSTC_WRAPPER=/usr/local/cargo/bin/sccache
    export SCCACHE_DIR=/root/.cache/sccache
    # 起后台 server 是幂等的；失败不致命（退化成不用 sccache）
    /usr/local/cargo/bin/sccache --start-server >/dev/null 2>&1 || true
  else
    echo "[cargo-d2x] 请求了 USE_SCCACHE=1 但没装 sccache，本次按普通构建继续" >&2
  fi
fi

exec "$@"