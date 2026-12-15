#!/bin/bash
# DATA2X cron 单任务包装器（P1-02）：跨进程 flock 防重叠 + 统一运行日志。
# 用法：data2x-cron-run <name> -- <command...>
# 锁：${DATA2X_LOCK_DIR:-/data/.locks}/<name>.lock（flock -n；拿不到锁说明上一次同任务仍在运行，
#     本次跳过并记录 skip，退出码 0——不算失败，不触发告警）。
set -uo pipefail

NAME="${1:-}"
if [ -z "$NAME" ] || [ "$NAME" = "--" ]; then
  echo "[cron] data2x-cron-run 用法：data2x-cron-run <name> -- <command...>" >&2
  exit 2
fi
shift
if [ "${1:-}" = "--" ]; then shift; fi
if [ "$#" -eq 0 ]; then
  echo "[cron] data2x-cron-run <name> 后缺少命令" >&2
  exit 2
fi

# name 只允许安全字符，避免 ../ 写入任意路径（调度器只传入 verify/snaps，这里再兜底）
case "$NAME" in
  *[!A-Za-z0-9._-]*|.*) echo "[cron] 非法任务名：$NAME" >&2; exit 2 ;;
esac

LOCK_DIR="${DATA2X_LOCK_DIR:-/data/.locks}"
LOCK_FILE="$LOCK_DIR/$NAME.lock"
mkdir -p "$LOCK_DIR" || { echo "[cron] 无法创建锁目录 $LOCK_DIR" >&2; exit 1; }

exec 9>"$LOCK_FILE" || { echo "[cron] 无法打开锁文件 $LOCK_FILE" >&2; exit 1; }
if ! flock -n 9; then
  echo "[cron] $(date '+%F %T') skip name=$NAME lock busy（$LOCK_FILE，上一次同任务仍在运行；本次不重叠执行）"
  exit 0
fi

ROLE="${DATA2X_SERVICE:-?}"
echo "[cron] $(date '+%F %T') run name=$NAME role=$ROLE lock=$LOCK_FILE cmd=$*"
"$@"
rc=$?
echo "[cron] $(date '+%F %T') done name=$NAME exit=$rc"
exit "$rc"
