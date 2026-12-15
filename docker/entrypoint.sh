#!/bin/bash
# 容器入口：先准备 /data，再把 cron 拉起来，最后把主进程交给 data2x。
set -e

SEED_DB="${DATA2X_SEED_DB:-/seed/data2x.db}"
SEED_KEY="${DATA2X_SEED_KEY:-/seed/.d2xkey}"

# 第一次启动时可以用 seed 库把「连接 + 任务」灌进来，省得在页面上重新配一遍。
# 只补缺，不覆盖：已有 data2x.db 就完全不动它。
# 拆成多容器后五个进程会同时启动：种子库只能由一个进程灌，
# 否则多个 cp 并发写同一个文件会得到半个库。用 mkdir 做原子锁。
if [ ! -f /data/data2x.db ] && [ -f "$SEED_DB" ] && mkdir -p /data && mkdir /data/.seed.lock 2>/dev/null; then
  echo "[entrypoint] 初始库来自 $SEED_DB"
  cp -f "$SEED_DB" /data/data2x.db
  if [ -f "$SEED_KEY" ]; then
    cp -f "$SEED_KEY" /data/.d2xkey
  else
    echo "[entrypoint] 警告：没有 seed 密钥，库里已加密的连接密码将无法解密"
  fi
fi

# 老库里可能已经有 .d2xkey，权限收紧一点（里面是连接密码的主密钥）
[ -f /data/.d2xkey ] && chmod 600 /data/.d2xkey || true

mkdir -p /data/runs /data/dbt

# cron 在 bookworm 里是 /usr/sbin/cron，默认 PATH 不含 /usr/sbin。
# 起不来不该拖垮主进程：最多少两条例行任务，平台本身要能跑。
CRON_BIN=$(command -v cron || echo /usr/sbin/cron)
if "$CRON_BIN" 2>/dev/null; then
  echo "[entrypoint] cron 已启动：$(grep -c '^[^#]' /etc/cron.d/data2x 2>/dev/null || echo 0) 条计划任务"
else
  echo "[entrypoint] 警告：cron 启动失败（平台照常运行，例行对账/快照不会自动跑）"
fi

# DATA2X_SERVICE=all 时起单体（兼容旧部署：一个容器跑全部）；
# 否则起对应的服务进程。拆分部署时控制面/执行器/通知/接口/建模各一个容器。
case "${DATA2X_SERVICE:-all}" in
  all)      exec /usr/local/bin/data2x ;;
  control)  exec /usr/local/bin/data2x-control ;;
  executor) exec /usr/local/bin/data2x-executor ;;
  notify)   exec /usr/local/bin/data2x-notify ;;
  dataapi)  exec /usr/local/bin/data2x-dataapi ;;
  modeling) exec /usr/local/bin/data2x-modeling ;;
  *) echo "[entrypoint] 未知 DATA2X_SERVICE=${DATA2X_SERVICE}（可选 all/control/executor/notify/dataapi/modeling）"; exit 2 ;;
esac