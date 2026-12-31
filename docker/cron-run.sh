#!/bin/bash
# DATA2X cron 单任务包装器（P1-02）：跨进程 flock 防重叠 + 统一运行日志。
# 用法：data2x-cron-run <name> -- <command...>
# 锁：${DATA2X_LOCK_DIR:-/data/.locks}/<name>.lock（flock -n）。
#
# 锁忙时的处理（DB-06）：
#   - 持锁任务未超过 DATA2X_LOCK_STALE_SECONDS（默认 7200 秒）：正常重叠，记录 skip，退出码 0
#     （不算失败，不触发告警）；
#   - 持锁任务已超过阈值：说明上一次同任务可能卡死（如 wait_run 无超时 / 子进程挂住），
#     输出 `[cron][ALERT]` 告警并非零退出（1），让调度日志/告警能看见，而不是每天 04:00
#     都以 exit 0 “正常跳过” 静默停摆。
# 锁文件记录 pid/started（持锁进程写入；持锁期间不会被后来者截断），用于计算持锁时长；
# 没有可用记录时回退到锁文件 mtime。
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

# 用追加模式打开，锁忙时不会截断/更新持锁者的锁文件，保留 pid/started 与 mtime。
exec 9>>"$LOCK_FILE" || { echo "[cron] 无法打开锁文件 $LOCK_FILE" >&2; exit 1; }

STALE="${DATA2X_LOCK_STALE_SECONDS:-7200}"
case "$STALE" in
  ''|*[!0-9]*) echo "[cron] DATA2X_LOCK_STALE_SECONDS=$STALE 非法，使用默认 7200" >&2; STALE=7200 ;;
esac
[ "$STALE" -gt 0 ] 2>/dev/null || STALE=7200

if ! flock -n 9; then
  NOW="$(date +%s)"
  HOLDER_PID=""
  STARTED=""
  if [ -r "$LOCK_FILE" ]; then
    HOLDER_PID="$(sed -n 's/.*pid=\([0-9][0-9]*\).*/\1/p' "$LOCK_FILE" 2>/dev/null | head -n 1)"
    STARTED="$(sed -n 's/.*started=\([0-9][0-9]*\).*/\1/p' "$LOCK_FILE" 2>/dev/null | head -n 1)"
  fi
  if [ -z "$STARTED" ]; then
    STARTED="$(stat -c %Y "$LOCK_FILE" 2>/dev/null || stat -f %m "$LOCK_FILE" 2>/dev/null || true)"
  fi
  AGE=0
  if [ -n "$STARTED" ] && [ "$STARTED" -gt 0 ] 2>/dev/null; then
    AGE=$((NOW - STARTED))
    [ "$AGE" -lt 0 ] && AGE=0
  fi
  if [ "$AGE" -ge "$STALE" ]; then
    echo "[cron][ALERT] $(date '+%F %T') stale-lock name=$NAME lock=$LOCK_FILE holder_pid=${HOLDER_PID:-unknown} age=${AGE}s stale_threshold=${STALE}s（上一次同任务疑似卡死；本次未执行，请排查并停止持锁任务）" >&2
    exit 1
  fi
  echo "[cron] $(date '+%F %T') skip name=$NAME lock busy（$LOCK_FILE，持锁 pid=${HOLDER_PID:-unknown} 已运行 ${AGE}s < 阈值 ${STALE}s；本次不重叠执行）"
  exit 0
fi

# 已拿到锁：记录本次持锁信息（覆盖旧内容），后续锁忙者据此判断持锁时长。
NOW="$(date +%s)"
: >"$LOCK_FILE" 2>/dev/null || true
printf 'pid=%s started=%s name=%s\n' "$$" "$NOW" "$NAME" >&9 2>/dev/null || true

ROLE="${DATA2X_SERVICE:-?}"
echo "[cron] $(date '+%F %T') run name=$NAME role=$ROLE lock=$LOCK_FILE cmd=$*"
"$@"
rc=$?
echo "[cron] $(date '+%F %T') done name=$NAME exit=$rc"
exit "$rc"
