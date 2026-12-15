#!/bin/bash
# DATA2X 容器入口（部署加固：P1-02 cron 唯一 / P1-10 运行脚本白名单 / P2-10 非 root / P2-11 seed 原子导入）
#
# 设计约束：
#   - 镜像以 uid/gid 10001 运行；所有可写内容都在 /data（named volume 首次创建时
#     从镜像内 /data 目录继承 10001:10001 属主；bind mount 需运维先 chown，见
#     docs/deploy-hardening.md）。
#   - cron：只有 DATA2X_SERVICE=all|control 且 DATA2X_ENABLE_CRON 为 auto/on 时启动
#     容器内调度器 data2x-scheduler；非 all/control 角色即使 DATA2X_ENABLE_CRON=on
#     也拒绝启动并打印明确日志；off 任何角色都不启动。日志包含 role 与开关值。
#   - seed 导入（P2-11）：目标库不存在且存在种子库时才导入；全程 fail-closed：
#       * 种子库可读且是合法 SQLite（否则拒绝，不写目标）；
#       * 若种子库含加密凭据（conn.password / conn.data_ro_password /
#         notify_channel.secret 或任意表任何列出现 `enc:` 前缀）而缺少种子 key 或
#         key 不是 32 字节 → 拒绝导入（绝不生成新 key 覆盖旧密文）；
#       * 只有证明种子库不含任何加密凭据（enc=0）时，才允许无 key 导入（明文凭据由
#         服务启动时的迁移自动加密，届时服务生成新 .d2xkey）；
#       * DATA2X_SEED_MANIFEST 存在时校验 db/key 的 sha256；开启
#         DATA2X_SEED_REQUIRE_MANIFEST=1 时没有 manifest 直接拒绝；
#       * 先复制到 /data/.seed.tmp.$$ 并校验临时副本，再原子 rename 发布：
#         先 key 后 DB（DB 出现即视为导入完成）；任何失败 trap 回滚未发布的 key 并
#         清理临时目录与 /data/.seed.lock；SIGKILL 残留的锁在属主死亡（同机）或超过
#         DATA2X_SEED_LOCK_STALE_SECONDS（默认 120s，跨容器无法看对方 PID）后清理；
#       * 目标库已存在：绝不覆盖；只清理崩溃残留的锁/临时目录；若库缺 key 且库内含
#         加密凭据则拒绝启动，而不是生成新 key。
#   - 运行时目录：/data/runs、/data/.locks 所有角色可建；/data/dbt 与 DATA2X_DBT_DIR
#     只在 all/modeling 创建；/data/backups 只在 all/control 创建（对应拆分卷）。
set -Eeuo pipefail

log() { printf '[entrypoint] %s %s\n' "$(date '+%F %T')" "$*"; }
die() { printf '[entrypoint] %s 错误：%s\n' "$(date '+%F %T')" "$*" >&2; exit 1; }

SERVICE="${DATA2X_SERVICE:-all}"
case "$SERVICE" in
  all|control|executor|notify|dataapi|modeling) ;;
  *) printf '[entrypoint] 错误：未知 DATA2X_SERVICE=%s（允许 all|control|executor|notify|dataapi|modeling）\n' "$SERVICE" >&2; exit 2 ;;
esac

DB_PATH="${DATA2X_DB:-/data/data2x.db}"
DB_DIR="$(dirname "$DB_PATH")"
DATA_DIR="$(dirname "$DB_PATH")"   # 约定：数据卷根 = DB 所在目录（默认 /data）
KEY_PATH="$DB_DIR/.d2xkey"         # 与 crates/data2x-server/src/crypto.rs 的 key_file 保持一致
LOCK_DIR="${DATA2X_LOCK_DIR:-$DATA_DIR/.locks}"
SEED_DB="${DATA2X_SEED_DB:-/seed/data2x.db}"
SEED_KEY="${DATA2X_SEED_KEY:-/seed/.d2xkey}"
SEED_MANIFEST="${DATA2X_SEED_MANIFEST:-}"
SEED_REQUIRE_MANIFEST="${DATA2X_SEED_REQUIRE_MANIFEST:-0}"
SEED_LOCK="$DATA_DIR/.seed.lock"
SEED_TMP=""
LOCK_OWNED=0
KEY_RENAMED=0
DB_PUBLISHED=0
KEY_BACKUP=""

# ---------- 工具函数 ----------
sha256_of() {
  sha256sum -- "$1" | awk '{print $1}'
}

check_key_len() {
  local k="$1" sz
  [ -f "$k" ] || return 1
  sz="$(wc -c < "$k" | tr -d '[:space:]')"
  [ "$sz" = "32" ]
}

# 扫描一个 SQLite 库：输出 "enc=<N> plain=<M>"。
#   enc  = 任意表/列中 CAST(col AS TEXT) 以 'enc:' 开头的值数量（fail-closed：未知前缀也算）；
#   plain= 已知凭据列（conn.password / conn.data_ro_password / notify_channel.secret）
#          中非空且不以 'enc:' 开头的值数量（仅用于判断可否无 key 启动）。
inspect_db() {
  python3 - "$1" <<'PY'
import os, sqlite3, sys, urllib.parse

p = os.path.abspath(sys.argv[1])


def fail(msg):
    print(msg, file=sys.stderr)
    sys.exit(2)


try:
    if not os.path.isfile(p):
        fail(f"不是普通文件或不存在：{p}")
    if os.path.getsize(p) == 0:
        # 空文件：服务启动时会初始化 schema；没有可扫描的表与凭据
        print("enc=0 plain=0")
        sys.exit(0)
    with open(p, "rb") as f:
        if f.read(16) != b"SQLite format 3\x00":
            fail(f"不是 SQLite 3 数据库（文件头不匹配）：{p}")
    uri = "file:" + urllib.parse.quote(p, safe="/") + "?mode=ro"
    con = sqlite3.connect(uri, uri=True, timeout=10)
    con.execute("PRAGMA busy_timeout=10000")
    tables = [r[0] for r in con.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )]
    enc = 0
    plain = 0
    known = {"conn": ("password", "data_ro_password"), "notify_channel": ("secret",)}
    for tbl in tables:
        q = tbl.replace('"', '""')
        cols = [r[1] for r in con.execute(f'PRAGMA table_info("{q}")')]
        for col in cols:
            c = col.replace('"', '""')
            enc += con.execute(
                f'''SELECT COUNT(*) FROM "{q}" WHERE "{c}" IS NOT NULL AND CAST("{c}" AS TEXT) LIKE 'enc:%' '''
            ).fetchone()[0]
        for col in known.get(tbl, ()):
            if col in cols:
                c = col.replace('"', '""')
                plain += con.execute(
                    f'''SELECT COUNT(*) FROM "{q}" WHERE "{c}" IS NOT NULL AND CAST("{c}" AS TEXT) <> '' AND CAST("{c}" AS TEXT) NOT LIKE 'enc:%' '''
                ).fetchone()[0]
    con.close()
    print(f"enc={enc} plain={plain}")
except SystemExit:
    raise
except Exception as e:  # noqa: BLE001
    fail(f"无法作为 SQLite 检查（{type(e).__name__}: {e}）：{p}")
PY
}

# 解析 sha256 manifest（sha256sum 兼容行：`<64位hex>  <文件名或绝对路径>`，可带 * 二进制标记，# 注释）。
# 输出 "<dbhash> <keyhash|->"；任何缺项/不匹配/格式错误 → stderr + 非 0。
manifest_hashes() {
  python3 - "$1" "$2" "$3" <<'PY'
import hashlib, os, sys

manifest, db, key = sys.argv[1], sys.argv[2], sys.argv[3]


def fail(msg):
    print(f"manifest 校验失败：{msg}", file=sys.stderr)
    sys.exit(2)


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


if not os.path.isfile(manifest):
    fail(f"manifest 不存在或不是文件：{manifest}")
if not os.path.isfile(db):
    fail(f"seed DB 不存在或不是文件：{db}")
key_exists = os.path.isfile(key)

entries = {}
try:
    with open(manifest, "r", encoding="utf-8", errors="strict") as f:
        for i, line in enumerate(f, 1):
            s = line.strip()
            if not s or s.startswith("#"):
                continue
            parts = s.split(None, 1)
            if len(parts) != 2:
                fail(f"第 {i} 行格式非法（应为 <sha256>  <文件名>）：{line.rstrip()!r}")
            h, name = parts[0].lower(), parts[1].strip()
            if name.startswith("*"):
                name = name[1:]
            if len(h) != 64 or any(c not in "0123456789abcdef" for c in h):
                fail(f"第 {i} 行 sha256 非法：{parts[0]!r}")
            if name in entries and entries[name] != h:
                fail(f"第 {i} 行文件名 {name!r} 与前面条目的哈希冲突")
            entries[name] = h
except (OSError, UnicodeDecodeError) as e:
    fail(f"读不了 manifest {manifest}：{e}")


def lookup(path):
    base = os.path.basename(path)
    if base in entries:
        return entries[base]
    ap = os.path.abspath(path)
    if ap in entries:
        return entries[ap]
    return None


db_exp = lookup(db)
if db_exp is None:
    fail(f"manifest 缺少 DB 条目（{os.path.basename(db)}）")
try:
    db_got = sha256(db)
except OSError as e:
    fail(f"无法读取 seed DB 计算 sha256：{e}")
if db_got != db_exp:
    fail(f"DB sha256 不匹配：{db} 期望 {db_exp} 实际 {db_got}")

key_exp = lookup(key)
if not key_exists:
    if key_exp is not None:
        fail(f"manifest 列出了 key（{os.path.basename(key)}）但 seed key 文件不存在：{key}")
    print(db_exp, "-")
    sys.exit(0)
if key_exp is None:
    fail(f"manifest 缺少 key 条目（{os.path.basename(key)}）")
try:
    key_got = sha256(key)
except OSError as e:
    fail(f"无法读取 seed key 计算 sha256：{e}")
if key_got != key_exp:
    fail(f"key sha256 不匹配：{key} 期望 {key_exp} 实际 {key_got}")
print(db_exp, key_exp)
PY
}

cleanup_seed_on_exit() {
  local rc=$?
  set +e
  # 1) 发布 key 后、DB rename 失败（或中途 exit）：回滚 key，保证“完全不生效”
  if [ "${KEY_RENAMED:-0}" = "1" ] && [ "${DB_PUBLISHED:-0}" != "1" ]; then
    if [ -n "${KEY_BACKUP:-}" ] && [ -f "$KEY_BACKUP" ]; then
      mv -f -- "$KEY_BACKUP" "$KEY_PATH" || true
    else
      rm -f -- "$KEY_PATH" || true
    fi
    log "已回滚未发布的密钥 $KEY_PATH"
  fi
  # 2) 清理临时目录
  if [ -n "${SEED_TMP:-}" ] && [ -d "$SEED_TMP" ]; then
    rm -rf -- "$SEED_TMP" || true
  fi
  # 3) 释放本进程持有的 seed 锁
  if [ "${LOCK_OWNED:-0}" = "1" ] && [ -d "$SEED_LOCK" ]; then
    rmdir "$SEED_LOCK" 2>/dev/null || rm -rf -- "$SEED_LOCK" || true
    LOCK_OWNED=0
  fi
  if [ "$rc" -ne 0 ]; then
    log "失败（exit=$rc）：已清理临时目录与种子锁并回滚未发布密钥；目标库未被写入，修正后可重试（详见上方错误）"
  fi
}
trap cleanup_seed_on_exit EXIT
trap 'exit 143' INT TERM

# 取种子锁；成功返回 0；另一进程已导入完成返回 2；超时/异常返回非 0。
acquire_seed_lock() {
  local waited=0 stale_after="${DATA2X_SEED_LOCK_STALE_SECONDS:-120}"
  case "$stale_after" in ''|*[!0-9]*) stale_after=120 ;; esac
  local my_host="${HOSTNAME:-$(hostname 2>/dev/null || echo unknown)}"
  while ! mkdir "$SEED_LOCK" 2>/dev/null; do
    local owner_pid="" owner_host="" owner_epoch="" dead=0
    if [ -f "$SEED_LOCK/owner" ]; then
      read -r owner_pid owner_host owner_epoch < "$SEED_LOCK/owner" || true
    fi
    local now; now="$(date +%s)"
    if [ -z "$owner_pid" ] || [ -z "$owner_epoch" ]; then
      # 刚创建、还没写 owner 的窗口；等 5 秒再看
      [ "$waited" -ge 5 ] && dead=1
    elif [ "$owner_host" = "$my_host" ] && ! kill -0 "$owner_pid" 2>/dev/null; then
      dead=1
    elif [ "$((now - owner_epoch))" -ge "$stale_after" ]; then
      dead=1
    fi
    if [ "$dead" -eq 1 ]; then
      log "发现残留种子锁（owner_pid=${owner_pid:-?} owner_host=${owner_host:-?}；进程已退出或锁龄超过 ${stale_after}s），清理后重试"
      rm -rf -- "$SEED_LOCK"
      continue
    fi
    if [ "$waited" -ge 300 ]; then
      log "等待种子导入锁超时（300s；owner_pid=${owner_pid:-?} owner_host=${owner_host:-?}）"
      return 1
    fi
    if [ $((waited % 5)) -eq 0 ]; then
      log "另一个进程正在导入种子（owner_pid=${owner_pid:-?} owner_host=${owner_host:-?}），等待… 已等 ${waited}s"
    fi
    sleep 1
    waited=$((waited + 1))
    if [ -e "$DB_PATH" ]; then
      log "种子已由其它进程导入完成（$DB_PATH 已出现、$KEY_PATH 应已先发布），本进程跳过导入"
      return 2
    fi
  done
  printf '%s %s %s\n' "$$" "$my_host" "$(date +%s)" > "$SEED_LOCK/owner" 2>/dev/null || true
  LOCK_OWNED=1
  return 0
}

import_seed_if_needed() {
  local seed_db="$SEED_DB" seed_key="$SEED_KEY" manifest="$SEED_MANIFEST" require_manifest=0
  local require_raw="${SEED_REQUIRE_MANIFEST,,}"
  case "$require_raw" in 1|true|yes|on) require_manifest=1 ;; esac

  if [ ! -r "$seed_db" ]; then
    if [ -e "$seed_db" ]; then
      die "种子库 $seed_db 存在但当前用户（uid=$(id -u)）不可读；请检查挂载权限（只读挂载 /seed）"
    fi
    log "未发现现有库（$DB_PATH）与种子库（$seed_db）：首次启动将由服务创建新库并生成 .d2xkey"
    return 0
  fi
  log "检测到种子库 $seed_db，目标库 $DB_PATH 不存在：开始 fail-closed 导入（manifest=$([ -n "$manifest" ] && echo "$manifest" || echo '未提供')，require_manifest=$require_manifest）"

  # 1) 先读种子库与 key（不写目标）
  local inspect_out="" enc="" plain=""
  if ! inspect_out="$(inspect_db "$seed_db")"; then
    die "种子库不是可检查的 SQLite：$seed_db；拒绝导入（目标库未写入）"
  fi
  enc="$(printf '%s\n' "$inspect_out" | sed -n 's/.*enc=\([0-9]*\).*/\1/p')"
  plain="$(printf '%s\n' "$inspect_out" | sed -n 's/.*plain=\([0-9]*\).*/\1/p')"
  enc="${enc:-0}"; plain="${plain:-0}"
  log "种子库凭据扫描：enc=$enc plain=$plain（enc>0 必须有 32 字节种子密钥；enc=0 才允许无 key）"

  local seed_key_present=0
  if [ -e "$seed_key" ]; then
    if [ ! -f "$seed_key" ]; then die "种子密钥 $seed_key 存在但不是普通文件"; fi
    if [ ! -r "$seed_key" ]; then
      die "种子密钥 $seed_key 存在但当前用户（uid=$(id -u) gid=$(id -g)）不可读；只读挂载 /seed 时请让 uid 10001 可读该文件（例如属主 10001、mode 0400），拒绝导入"
    fi
    check_key_len "$seed_key" || die "种子密钥 $seed_key 长度不是 32 字节（crypto::init 只接受 32 字节原始密钥）；拒绝导入"
    seed_key_present=1
  fi
  if [ "$enc" -gt 0 ] && [ "$seed_key_present" -eq 0 ]; then
    die "种子库含 $enc 个加密凭据（enc: 前缀），但缺少种子密钥 $seed_key；拒绝导入且不会生成新 key 覆盖（fail-closed）。请同时提供 .d2xkey 或改用明文/无凭据种子库"
  fi
  if [ "$enc" -eq 0 ] && [ "$seed_key_present" -eq 0 ]; then
    log "种子库不含加密凭据（enc=0；明文凭据 $plain 条）：未提供种子密钥，允许导入；服务首次启动会生成新 .d2xkey 并把明文迁移为加密格式"
  fi

  # 2) manifest 校验（若提供；或按要求强制）
  local expected_db="" expected_key=""
  if [ -n "$manifest" ]; then
    local mh=""
    if ! mh="$(manifest_hashes "$manifest" "$seed_db" "$seed_key")"; then
      die "DATA2X_SEED_MANIFEST=$manifest 校验失败；拒绝导入（目标库未写入）"
    fi
    expected_db="$(printf '%s' "$mh" | awk '{print $1}')"
    expected_key="$(printf '%s' "$mh" | awk '{print $2}')"
    if [ "$expected_key" = "-" ]; then expected_key=""; fi
    log "manifest 校验通过：$manifest（db sha256 前 12 位 ${expected_db:0:12}…，key sha256 前 12 位 $([ -n "$expected_key" ] && echo "${expected_key:0:12}…" || echo '无 key')）"
  elif [ "$require_manifest" -eq 1 ]; then
    die "DATA2X_SEED_REQUIRE_MANIFEST=$SEED_REQUIRE_MANIFEST 但未提供 DATA2X_SEED_MANIFEST（或为空）；拒绝导入（fail-closed）"
  else
    log "警告：未提供 DATA2X_SEED_MANIFEST，跳过 sha256 校验（建议生产设置 DATA2X_SEED_REQUIRE_MANIFEST=1 强制要求）"
  fi

  # 3) 跨进程锁（mkdir 原子）；陈旧锁/上次崩溃残留在这里清理
  local lrc=0
  acquire_seed_lock || lrc=$?
  if [ "$lrc" -eq 2 ]; then return 0; fi
  if [ "$lrc" -ne 0 ]; then die "无法取得种子导入锁 $SEED_LOCK；本次不导入（可稍后重试/重启）"; fi
  if [ -e "$DB_PATH" ]; then
    log "取得锁后发现目标库已出现（$DB_PATH）：不覆盖，跳过导入"
    rmdir "$SEED_LOCK" 2>/dev/null || rm -rf -- "$SEED_LOCK" || true
    LOCK_OWNED=0
    return 0
  fi
  # 持锁期间清理上次崩溃留下的临时目录（含可能未发布的旧 key 副本，不用于本次校验）
  rm -rf -- "$DATA_DIR"/.seed.tmp.* 2>/dev/null || true

  # 4) 复制到临时目录并校验临时副本（防止校验后源文件被替换）
  SEED_TMP="$DATA_DIR/.seed.tmp.$$"
  mkdir -p -- "$SEED_TMP" || die "无法创建临时目录 $SEED_TMP"
  chmod 700 -- "$SEED_TMP" 2>/dev/null || true
  local tmp_db="$SEED_TMP/data2x.db" tmp_key="$SEED_TMP/.d2xkey"
  cp -- "$seed_db" "$tmp_db" || die "复制种子库到临时目录失败（源 $seed_db 是否可读/磁盘是否已满？）"
  chmod 600 -- "$tmp_db" 2>/dev/null || true
  if [ "$seed_key_present" -eq 1 ]; then
    cp -- "$seed_key" "$tmp_key" || die "复制种子密钥到临时目录失败（源 $seed_key 是否可读？）"
    chmod 600 -- "$tmp_key" 2>/dev/null || true
  fi
  local got_db=""
  got_db="$(sha256_of "$tmp_db")" || die "无法计算临时库 sha256"
  if [ -n "$expected_db" ] && [ "$got_db" != "$expected_db" ]; then
    die "临时副本 sha256 与 manifest 不一致（db：期望 ${expected_db:0:12}… 实际 ${got_db:0:12}…；源文件可能在复制期间变化或被替换）；拒绝发布"
  fi
  if [ "$seed_key_present" -eq 1 ]; then
    local got_key=""
    got_key="$(sha256_of "$tmp_key")" || die "无法计算临时密钥 sha256"
    if [ -n "$expected_key" ] && [ "$got_key" != "$expected_key" ]; then
      die "临时副本 sha256 与 manifest 不一致（key：期望 ${expected_key:0:12}… 实际 ${got_key:0:12}…）；拒绝发布"
    fi
  fi
  # 再次确认临时库仍可读且不含“enc>0 但无 key”的矛盾（防御复制期间变化）
  local recheck=""
  if ! recheck="$(inspect_db "$tmp_db")"; then die "临时库副本检查失败；拒绝发布"; fi
  local re_enc=""
  re_enc="$(printf '%s\n' "$recheck" | sed -n 's/.*enc=\([0-9]*\).*/\1/p')"; re_enc="${re_enc:-0}"
  if [ "$re_enc" -gt 0 ] && [ "$seed_key_present" -eq 0 ]; then
    die "临时库副本含 $re_enc 个加密凭据但未提供种子密钥；拒绝发布"
  fi
  sync "$tmp_db" 2>/dev/null || sync 2>/dev/null || true
  if [ "$seed_key_present" -eq 1 ]; then sync "$tmp_key" 2>/dev/null || sync 2>/dev/null || true; fi

  # 5) 原子发布：先 key 后 DB；DB 出现即代表导入成功
  if [ "$seed_key_present" -eq 1 ]; then
    if [ -e "$KEY_PATH" ] && [ ! -f "$KEY_PATH" ]; then die "目标密钥路径 $KEY_PATH 存在但不是普通文件；拒绝发布"; fi
    if [ -f "$KEY_PATH" ]; then
      cp -p -- "$KEY_PATH" "$SEED_TMP/.old.d2xkey" || die "备份旧密钥到临时目录失败；拒绝发布"
      KEY_BACKUP="$SEED_TMP/.old.d2xkey"
    fi
    mv -f -- "$tmp_key" "$KEY_PATH" || die "发布密钥失败（原子 rename）；目标库未写入"
    KEY_RENAMED=1
    chmod 600 -- "$KEY_PATH" 2>/dev/null || true
  fi
  if ! mv -f -- "$tmp_db" "$DB_PATH"; then
    die "发布数据库失败（原子 rename）；将回滚未发布的密钥"
  fi
  DB_PUBLISHED=1
  sync 2>/dev/null || true
  log "种子导入完成：DB=$DB_PATH（$([ -n "$expected_db" ] && echo 'sha256 已按 manifest 校验' || echo '未提供 manifest，无 sha256 校验')），key=$([ "$seed_key_present" -eq 1 ] && echo "已发布 $KEY_PATH" || echo '未提供（服务将生成新密钥）')"

  # 6) 成功：删除临时目录与锁（trap 之后也会检查，但这里显式做并清状态）
  rm -rf -- "$SEED_TMP" || true
  SEED_TMP=""; KEY_BACKUP=""; KEY_RENAMED=0; DB_PUBLISHED=0
  rmdir "$SEED_LOCK" 2>/dev/null || rm -rf -- "$SEED_LOCK" || true
  LOCK_OWNED=0
  return 0
}

check_existing_db_key() {
  if [ ! -e "$DB_PATH" ]; then return 0; fi
  # 旧 root 镜像或绑定宿主目录升级后，文件常仍是 root 属主/0600：给出可执行的修复提示，
  # 而不是让 wc/python 抛一条看不懂的 Permission denied（P2-10）。
  if [ ! -r "$DB_PATH" ]; then
    die "目标库 $DB_PATH 存在但当前用户（uid=$(id -u) gid=$(id -g)）不可读；属主应为 10001:10001。升级/绑定挂载请先 chown -R 10001:10001 数据目录（见 docs/deploy-hardening.md §5）"
  fi
  if [ -e "$KEY_PATH" ]; then
    if [ ! -f "$KEY_PATH" ]; then die "密钥路径 $KEY_PATH 存在但不是普通文件"; fi
    if [ ! -r "$KEY_PATH" ]; then
      die "现有密钥 $KEY_PATH 不可读（当前 uid=$(id -u) gid=$(id -g)）；属主应为 10001:10001。请先 chown -R 10001:10001 数据目录；不要把旧 root 属主的 .d2xkey 留在 bind mount 里"
    fi
    check_key_len "$KEY_PATH" || die "现有密钥 $KEY_PATH 长度不是 32 字节（crypto::init 只接受 32 字节原始密钥）；拒绝启动，不会覆盖现有密钥。请从备份恢复正确 .d2xkey"
    chmod 600 -- "$KEY_PATH" 2>/dev/null || true
    log "密钥检查通过：$KEY_PATH 存在（32 字节）且权限 600；与 $DB_PATH 一同使用。注意：仅凭文件存在无法证明两者配对（不在此处解密）；若配对错误，运行时解密会失败并报错，请用同一份备份恢复 DB+key"
    return 0
  fi
  # DB 存在、key 缺失：只有证明 DB 不含任何加密凭据（enc=0）才允许启动（服务将生成新 key）
  local out="" enc="" plain=""
  if ! out="$(inspect_db "$DB_PATH")"; then
    die "目标库 $DB_PATH 存在但缺少密钥 $KEY_PATH，且无法检查该库是否含加密凭据；拒绝启动（fail-closed）。请挂载原 .d2xkey 或从完整备份恢复 DB+key"
  fi
  enc="$(printf '%s\n' "$out" | sed -n 's/.*enc=\([0-9]*\).*/\1/p')"; enc="${enc:-0}"
  plain="$(printf '%s\n' "$out" | sed -n 's/.*plain=\([0-9]*\).*/\1/p')"; plain="${plain:-0}"
  if [ "$enc" -gt 0 ]; then
    die "目标库 $DB_PATH 含 $enc 个加密凭据（enc: 前缀），但缺少密钥 $KEY_PATH；拒绝启动且不会生成新 key 覆盖（fail-closed）。请从备份恢复 .d2xkey，或使用带 DATA2X_SEED_KEY 的种子重新部署；不要删除或替换该 DB"
  fi
  log "目标库不含加密凭据（enc=0 plain=$plain），缺少 $KEY_PATH 但允许启动：服务将生成新 .d2xkey${plain:+，并把 $plain 个明文凭据迁移为加密格式}"
}

# ---------- 1) seed 导入 / 已有库与密钥检查 ----------
mkdir -p -- "$DB_DIR" || die "无法创建数据目录 $DB_DIR"
[ -w "$DB_DIR" ] || die "数据目录 $DB_DIR 不可写（uid=$(id -u) gid=$(id -g)）。named volume 首次创建会继承镜像内 /data 的 10001:10001 属主；bind mount 请先 chown -R 10001:10001，见 docs/deploy-hardening.md"

if [ -e "$DB_PATH" ]; then
  log "目标库已存在（$DB_PATH）：不覆盖，跳过种子导入"
  if [ -d "$SEED_LOCK" ] || ls -d "$DATA_DIR"/.seed.tmp.* >/dev/null 2>&1; then
    log "发现上次导入/中断残留的种子锁或临时目录（目标库已就绪）：清理"
    rm -rf -- "$DATA_DIR"/.seed.tmp.* 2>/dev/null || true
    rmdir "$SEED_LOCK" 2>/dev/null || rm -rf -- "$SEED_LOCK" 2>/dev/null || true
  fi
else
  import_seed_if_needed
fi
check_existing_db_key

# ---------- 2) 运行时目录（按角色最少创建） ----------
mkdir -p -- "$DATA_DIR/runs" "$LOCK_DIR" || die "无法创建运行时目录（$DATA_DIR/runs、$LOCK_DIR）"
[ -w "$DATA_DIR/runs" ] || die "$DATA_DIR/runs 不可写（uid=$(id -u)）；请检查数据卷属主"
if [ -n "${DATA2X_WORK:-}" ] && [ "${DATA2X_WORK}" != "$DATA_DIR/runs" ]; then
  mkdir -p -- "$DATA2X_WORK" || log "警告：无法创建 DATA2X_WORK=$DATA2X_WORK"
fi
case "$SERVICE" in
  all|control)
    mkdir -p -- "$DATA_DIR/backups" 2>/dev/null || log "警告：无法创建备份目录 $DATA_DIR/backups"
    ;;
esac
case "$SERVICE" in
  all|modeling)
    DBT_DIR_EFF="${DATA2X_DBT_DIR:-$DATA_DIR/dbt}"
    mkdir -p -- "$DBT_DIR_EFF" || die "无法创建 dbt 目录 $DBT_DIR_EFF（仅 all/modeling 需要；卷属主应为 10001:10001）"
    ;;
esac
log "初始化：role=$SERVICE uid=$(id -u) gid=$(id -g) db=$DB_PATH key=$([ -f "$KEY_PATH" ] && echo '存在' || echo '未生成（服务启动时按需创建）') work=${DATA2X_WORK:-$DATA_DIR/runs}"

# ---------- 3) cron 归属闸门（P1-02） ----------
cron_flag_raw="${DATA2X_ENABLE_CRON:-auto}"
cron_flag="$(printf '%s' "$cron_flag_raw" | tr '[:upper:]' '[:lower:]')"
# 与 Rust `scheduler::cron_decision` 完全对齐：on/true/1/yes → on；off/false/0/no → off；
# auto 或空 → auto；其它非法值按 auto 处理并告警（Rust 侧同样回退 auto）。
case "$cron_flag" in
  auto|on|off) ;;
  true|1|yes) cron_flag="on" ;;
  false|0|no) cron_flag="off" ;;
  *)
    log "警告：DATA2X_ENABLE_CRON=$cron_flag_raw 非法（仅允许 auto|on|off 或 true/false/1/0/yes/no）；按 auto 处理"
    cron_flag="auto"
    ;;
esac

start_cron=0
case "$SERVICE" in
  all|control)
    if [ "$cron_flag" = "off" ]; then
      log "cron disabled role=$SERVICE DATA2X_ENABLE_CRON=off reason=explicit-off（负责角色但被显式关闭）"
    else
      log "cron enabled role=$SERVICE DATA2X_ENABLE_CRON=$cron_flag reason=owner（cron 归属：DATA2X_SERVICE=$SERVICE；仅 control/all）"
      start_cron=1
    fi
    ;;
  *)
    if [ "$cron_flag" = "on" ]; then
      log "cron disabled role=$SERVICE DATA2X_ENABLE_CRON=on reason=role-not-owner（只有 DATA2X_SERVICE=all|control 负责 cron；非 control/all 即使 on 也拒绝启动）"
    else
      log "cron disabled role=$SERVICE DATA2X_ENABLE_CRON=$cron_flag reason=role-not-owner（只有 DATA2X_SERVICE=all|control 负责 cron）"
    fi
    ;;
esac

CRON_PID=""
# 以下两个 *_BIN 覆盖仅供 docker/selftest_seed.sh 注入桩（容器默认全部用镜像内路径）
SCHED_BIN="${DATA2X_SCHEDULER_BIN:-/usr/local/bin/data2x-scheduler}"
if [ "$start_cron" -eq 1 ]; then
  if [ ! -x "$SCHED_BIN" ]; then
    log "警告：$SCHED_BIN 不可执行，cron 未启动（应为镜像内 /usr/local/bin/data2x-scheduler）"
  else
    "$SCHED_BIN" /etc/data2x/crontab &
    CRON_PID=$!
    # 调度器是 entrypoint 的子进程；随后 exec 主服务，调度器会被 init/PID1 继承管理。
    # 若它立即因配置错误退出，打日志但继续提供 API（不因运维定时任务拖垮控制面）；E2E/验收请查上述 [cron] 日志。
    sleep 0.3
    if ! kill -0 "$CRON_PID" 2>/dev/null; then
      log "警告：cron 调度器已退出（pid=$CRON_PID），请检查上方 [cron] 配置错误/持锁日志；主服务继续启动"
    else
      log "cron 调度器已在后台启动 pid=$CRON_PID role=$SERVICE（data2x-scheduler；每条任务由 data2x-cron-run flock 互斥）"
    fi
  fi
fi

# ---------- 4) 启动主服务（exec 让服务成为 PID 1 接收信号） ----------
case "$SERVICE" in
  all)      MAIN=/usr/local/bin/data2x ;;
  control)  MAIN=/usr/local/bin/data2x-control ;;
  executor) MAIN=/usr/local/bin/data2x-executor ;;
  notify)   MAIN=/usr/local/bin/data2x-notify ;;
  dataapi)  MAIN=/usr/local/bin/data2x-dataapi ;;
  modeling) MAIN=/usr/local/bin/data2x-modeling ;;
esac
# DATA2X_MAIN_BIN 仅供 docker/selftest_seed.sh 用 /bin/true 注入桩；生产不设置
MAIN="${DATA2X_MAIN_BIN:-$MAIN}"
log "启动主服务：$MAIN（role=$SERVICE；DATA2X_ENABLE_CRON=$cron_flag）"
exec "$MAIN"
