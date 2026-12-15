#!/usr/bin/env bash
# DATA2X 镜像 secret / 敏感文件门禁（P1-10）
#
# 用法（在装有 Docker 的 Linux / macOS / Git Bash 中，从仓库根目录执行）：
#   docker/scan-image-secrets.sh [镜像名，默认 data2x:latest]
#   docker/scan-image-secrets.sh --inside     # 仅容器内部使用：对当前 rootfs 扫描
#
# 做两件事：
#   1. 在宿主机检查镜像 Config.User 必须是 10001:10001，Config.Env 不得固化 token/密码/内网主机；
#   2. 以临时 --user 0 容器（仅扫描，不是运行身份）检查：
#        - 没有 /app/tools、/app/docker、cron/crond 守护进程；
#        - /app/tools-runtime 只含白名单里的 7 个运行脚本；
#        - 没有 .env / .d2xkey / 数据库 / 私有证书 / *14059* / deploy_*.py 等禁用文件；
#        - 文本内容不出现私钥头、enc:v1: 密文、内网地址、Cloud token 或内联凭据；
#        - /data 属主 10001:10001、/data 下没有文件（种子在启动时导入，不烘进镜像），
#          web/dist、dbt、scheduler、crontab 等运行件在位。
#
# 退出码：0 通过；1 发现风险；2 无法检查（docker/镜像不存在）。
# 限制：这是启发式门禁，不替代 `git grep` 对构建上下文的检查，也不能证明镜像绝对没有秘密；
# 已知公开 CA 证书（certifi/cacert.pem）在 /app/venv 内，按“公开证书非私钥”跳过文件名规则，
# 但内容仍会被私钥头规则扫描。发现项只打印文件名/命中模式，不打印具体匹配内容，避免二次泄漏。
set -uo pipefail

log() { printf '%s\n' "$*"; }

inside_scan() {
  local fail=0
  ok() { log "  [PASS] $*"; }
  bad() { log "  [FAIL] $*"; fail=$((fail + 1)); }

  log "[scan] 容器内 rootfs 扫描（uid=$(id -u)；仅扫描使用 root，运行身份由镜像 USER 决定）"
  if [ "$(id -u)" != "0" ]; then
    bad "内部扫描需要 --user 0 才能读取全部文件"
  fi

  # ---- 1. 运行件与角色边界 ----
  if [ ! -e /app/tools ]; then
    ok "镜像不含 /app/tools（本地敏感运维脚本未入镜像）"
  else
    bad "镜像包含 /app/tools"
  fi
  if [ ! -e /app/docker ]; then
    ok "镜像不含 /app/docker（Dockerfile/本地运维脚本未入镜像）"
  else
    bad "镜像包含 /app/docker"
  fi
  if ! command -v cron >/dev/null 2>&1 && ! command -v crond >/dev/null 2>&1; then
    ok "镜像不含 cron/crond 守护进程（调度由 /usr/local/bin/data2x-scheduler 承担）"
  else
    bad "镜像仍安装 cron/crond（非 root 下不可用，且可能造成双调度）"
  fi
  local p
  for p in /usr/local/bin/data2x-scheduler /usr/local/bin/data2x-cron-run /usr/local/bin/entrypoint.sh \
           /etc/data2x/crontab /app/web/dist/index.html /app/venv/bin/dbt; do
    if [ -s "$p" ]; then
      ok "存在 $p"
    else
      bad "缺少运行件 $p"
    fi
  done
  for p in /usr/local/bin/data2x-scheduler /usr/local/bin/data2x-cron-run /usr/local/bin/entrypoint.sh /app/venv/bin/dbt; do
    if [ -x "$p" ]; then ok "可执行 $p"; else bad "不可执行 $p"; fi
  done
  if [ -r /etc/data2x/crontab ] && [ ! -x /etc/data2x/crontab ]; then
    ok "crontab 为只读数据文件（不可执行）"
  else
    bad "/etc/data2x/crontab 不存在或权限异常"
  fi

  if [ -d /app/tools-runtime ]; then
    local actual expected
    actual="$(find /app/tools-runtime -mindepth 1 -maxdepth 1 -printf '%f\n' 2>/dev/null | LC_ALL=C sort | tr '\n' ' ')"
    expected="_d2x_auth.py _d2x_doris.py _d2x_params.py cron_notify.py refresh_snaps.py refresh_table.py verify_sync.py "
    if [ "$actual" = "$expected" ]; then
      ok "tools-runtime 仅含白名单 7 个运行脚本"
    else
      bad "tools-runtime 文件集合与白名单不符，实际: ${actual:-<空>}"
    fi
    local mode
    mode="$(stat -c '%a' /app/tools-runtime 2>/dev/null || echo '?')"
    case "$mode" in
      755|750|700) ok "tools-runtime 目录权限 $mode（非 world-writable）" ;;
      *) bad "tools-runtime 目录权限异常: $mode" ;;
    esac
  else
    bad "缺少 /app/tools-runtime"
  fi

  # ---- 2. 禁用文件名（在镜像可写层与运行目录内）----
  local found
  found="$(find /app /usr/local/bin /etc/data2x /opt /srv /root /home /data /tmp /var/tmp \
      \( -path /app/venv -prune \) -o \
      \( -type f \( -name '*14059*' -o -name '.env' -o -name '.env.*' -o -name '*.env' \
         -o -name '*.d2xkey' -o -name '.d2xkey' -o -name 'data2x.db*' \
         -o -name '*.sqlite' -o -name '*.sqlite3' -o -name '.verify_creds.json' \
         -o -name 'deploy_*.py' -o -name 'ssh_exec.py' -o -name 'remote_recon.py' \
         -o -name 'backup_script.py' -o -name 'selftest_*.sh' -o -name '*.pem' \) \) -print 2>/dev/null)"
  if [ -z "$found" ]; then
    ok "未发现禁用文件名（.env/.d2xkey/DB/14059 运维脚本/selftest/私钥 pem 等）"
  else
    bad "发现禁用文件:"
    printf '%s\n' "$found" | sed 's/^/    - /'
  fi

  # ---- 3. 文本内容扫描（只输出文件名，不回显匹配内容）----
  local roots="/app /usr/local/bin /etc/data2x /opt /srv /root /home"
  local pats names i hits
  pats=(
    '-----BEGIN ([A-Z0-9]+ )?PRIVATE KEY-----'
    'enc:v1:'
    '192\.168\.140\.'
    'DATA2X_INTERNAL_TOKEN=[A-Za-z0-9_./+-]{8,}'
    'DATA2X_(ADMIN|DORIS)_PASSWORD=[A-Za-z0-9_@%+=:,./-]{4,}'
    '(ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})'
  )
  names=("private-key" "encrypted-credential(enc:v1:)" "internal-ip(192.168.140.*)" "inline-internal-token" "inline-password" "cloud-token")
  for i in "${!pats[@]}"; do
    # shellcheck disable=SC2086  # roots 需要按空格拆分
    hits="$(grep -rIlE --exclude-dir=.git --exclude-dir=__pycache__ -e "${pats[$i]}" $roots 2>/dev/null | head -n 50)"
    if [ -z "$hits" ]; then
      ok "内容扫描 ${names[$i]}: 无命中"
    else
      bad "内容扫描 ${names[$i]} 命中（如下）:"
      printf '%s\n' "$hits" | sed 's/^/    - /'
    fi
  done

  # ---- 4. 运行数据目录的属主与初始状态 ----
  local st
  st="$(stat -c '%u:%g %a' /data 2>/dev/null || echo 'missing')"
  if [ "$st" = "10001:10001 755" ]; then
    ok "/data 属主 10001:10001、权限 755（named volume 首次初始化继承此属主）"
  else
    bad "/data 属主/权限应为 10001:10001 755，实际: $st"
  fi
  local d
  for d in /data/runs /data/.locks /data/dbt /data/backups; do
    st="$(stat -c '%u:%g' "$d" 2>/dev/null || echo 'missing')"
    if [ "$st" = "10001:10001" ]; then ok "$d 存在且属主 10001:10001"; else bad "$d 缺失或属主异常: $st"; fi
  done
  local data_files
  data_files="$(find /data -type f 2>/dev/null | head -n 20)"
  if [ -z "$data_files" ]; then
    ok "/data 内没有预置文件（.d2xkey/DB 在首次启动/种子导入时生成）"
  else
    bad "/data 内发现预置文件（镜像不应带运行数据）:"
    printf '%s\n' "$data_files" | sed 's/^/    - /'
  fi

  if [ "$fail" -eq 0 ]; then
    log "[scan] 容器内扫描 PASS（0 项失败）"
    return 0
  fi
  log "[scan] 容器内扫描 FAIL（$fail 项失败）"
  return 1
}

host_scan() {
  local image="${1:-data2x:latest}"
  local fail=0
  ok() { log "  [PASS] $*"; }
  bad() { log "  [FAIL] $*"; fail=$((fail + 1)); }

  command -v docker >/dev/null 2>&1 || { log "[scan] 需要 docker CLI" >&2; return 2; }
  if ! docker image inspect "$image" >/dev/null 2>&1; then
    log "[scan] 镜像不存在: $image（先在仓库根目录 docker build -t $image .）" >&2
    return 2
  fi
  log "[scan] 镜像: $image"

  local cfg_user
  cfg_user="$(docker image inspect --format '{{.Config.User}}' "$image")"
  case "$cfg_user" in
    10001:10001|10001) ok "镜像 Config.User = $cfg_user" ;;
    *) bad "镜像 Config.User 应为 10001:10001，实际: '${cfg_user:-<空>}'" ;;
  esac

  local cfg_env line key val env_bad=0
  cfg_env="$(docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$image")"
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    key="${line%%=*}"
    val="${line#*=}"
    case "$key" in
      DATA2X_INTERNAL_TOKEN|DATA2X_ADMIN_PASSWORD|DATA2X_DORIS_PASSWORD|DATA2X_PASSWORD|DATA2X_DORIS_HOST|DATA2X_DORIS_USER)
        if [ -n "$val" ]; then
          bad "镜像 Config.Env 固化了非空 $key（凭据/内网主机必须运行时注入）"
          env_bad=1
        fi
        ;;
    esac
  done <<< "$cfg_env"
  if [ "$env_bad" -eq 0 ]; then
    ok "镜像 Config.Env 未固化 INTERNAL_TOKEN / ADMIN_PASSWORD / DORIS_* 等凭据与内网主机"
  fi

  local self_dir
  self_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if docker run --rm --user 0 --entrypoint bash -i "$image" -s -- --inside < "$self_dir/$(basename "${BASH_SOURCE[0]}")"; then
    :
  else
    bad "容器内扫描未通过（见上方 FAIL 明细）"
  fi

  if [ "$fail" -eq 0 ]; then
    log "[scan] 镜像扫描 PASS: $image（0 项失败）"
    return 0
  fi
  log "[scan] 镜像扫描 FAIL: $image（$fail 项失败）"
  return 1
}

if [ "${1:-}" = "--inside" ]; then
  inside_scan
  exit $?
fi
host_scan "${1:-data2x:latest}"
