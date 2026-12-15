#!/bin/bash
# DATA2X 部署加固自测（不联网、不读真实 seed/凭据；全部在 /tmp 下用合成 SQLite + 随机测试密钥）
#
# 覆盖：
#   P2-11 seed 原子导入/fail-closed：缺 key 的加密种子、错误 sha256、成功导入、无 manifest、
#         REQUIRE_MANIFEST、无加密凭据的明文种子、同机/跨容器陈旧锁清理、已有库缺 key 拒绝、
#         已有库不覆盖并清理残留、非 SQLite seed、错误 key 长度。
#   P1-02 entrypoint cron 角色闸门：仅 all|control 且 auto|on 启动；非负责角色即使 on 也拒绝并打日志；off 全关。
#   P1-02 cron-run.sh：flock 互斥（并发同名任务 skip）、退出码透传、非法任务名拒绝。
#   P1-02 scheduler.py：真实 crontab 解析/匹配、非法 crontab fail-closed、leader 锁唯一、真实跨分钟 tick。
#
# 推荐在已构建镜像内跑（镜像默认 USER 10001，脚本只写 /tmp）：
#   docker run --rm --entrypoint bash \
#     -v "$PWD/docker/selftest_seed.sh:/selftest.sh:ro" data2x:latest /selftest.sh
# 跳过约 1 分钟的实时 tick：加 -e DATA2X_SELFTEST_SKIP_LIVE=1
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENTRYPOINT="${DATA2X_ENTRYPOINT:-}"
if [ -z "$ENTRYPOINT" ]; then
  if [ -f /usr/local/bin/entrypoint.sh ]; then ENTRYPOINT=/usr/local/bin/entrypoint.sh; else ENTRYPOINT="$SCRIPT_DIR/entrypoint.sh"; fi
fi
CRON_RUN="${DATA2X_CRON_RUN:-}"
if [ -z "$CRON_RUN" ]; then
  if [ -x /usr/local/bin/data2x-cron-run ]; then CRON_RUN=/usr/local/bin/data2x-cron-run; else CRON_RUN="$SCRIPT_DIR/cron-run.sh"; fi
fi
SCHEDULER="${DATA2X_SCHEDULER:-}"
if [ -z "$SCHEDULER" ]; then
  if [ -x /usr/local/bin/data2x-scheduler ]; then SCHEDULER=/usr/local/bin/data2x-scheduler; else SCHEDULER="$SCRIPT_DIR/scheduler.py"; fi
fi
REPO_CRONTAB="${DATA2X_CRONTAB_TEST:-}"
if [ -z "$REPO_CRONTAB" ]; then
  if [ -f /etc/data2x/crontab ]; then REPO_CRONTAB=/etc/data2x/crontab; else REPO_CRONTAB="$SCRIPT_DIR/crontab"; fi
fi
for f in "$ENTRYPOINT" "$CRON_RUN" "$SCHEDULER" "$REPO_CRONTAB"; do
  [ -f "$f" ] || { echo "缺少自测依赖文件：$f" >&2; exit 2; }
done
command -v python3 >/dev/null || { echo "需要 python3" >&2; exit 2; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/d2x-deploy-selftest.XXXXXX")" || exit 1
trap 'rm -rf "$WORK"' EXIT

PASS=0
FAIL=0
FAILED_CASES=""
CASE=""
CASE_LOG=""
LAST_RC=0

ok() { PASS=$((PASS + 1)); printf '  [PASS] %s\n' "$*"; }
bad() { FAIL=$((FAIL + 1)); FAILED_CASES="${FAILED_CASES}${CASE}: $*\n"; printf '  [FAIL] %s\n' "$*"; }
section() { printf '\n=== %s ===\n' "$*"; }
new_case() { CASE="$1"; CASE_LOG="$WORK/$CASE.log"; : >"$CASE_LOG"; }

assert_rc() { # expected label
  if [ "$LAST_RC" = "$1" ]; then ok "$2（rc=$LAST_RC）"; else bad "$2（期望 rc=$1，实际 $LAST_RC）"; fi
}
assert_rc_nonzero() {
  if [ "$LAST_RC" != "0" ]; then ok "$1（rc=$LAST_RC）"; else bad "$1（期望非 0，实际 0）"; fi
}
assert_contains() { # file needle label
  if grep -qF -- "$2" "$1"; then ok "${3:-日志包含：$2}"; else bad "${3:-日志缺少：$2}"; fi
}
assert_not_contains() {
  if grep -qF -- "$2" "$1"; then bad "${3:-日志不应包含：$2}"; else ok "${3:-日志不含：$2}"; fi
}
assert_exists() { if [ -e "$1" ]; then ok "存在：${2:-$1}"; else bad "应存在但缺失：${2:-$1}"; fi; }
assert_absent() { if [ -e "$1" ]; then bad "不应存在：${2:-$1}"; else ok "不存在：${2:-$1}"; fi; }
assert_same_hash() { # file expected_hash label
  local got; got="$(sha256sum -- "$1" | awk '{print $1}')"
  if [ "$got" = "$2" ]; then ok "$3（sha256 ${got:0:12}…）"; else bad "$3（期望 ${2:0:12}… 实际 ${got:0:12}…）"; fi
}
assert_no_tmp() { # data_dir label
  local found; found="$(ls -d "$1"/.seed.tmp.* 2>/dev/null || true)"
  if [ -z "$found" ]; then ok "${2:-无 .seed.tmp.* 残留}"; else bad "${2:-仍有 .seed.tmp.* 残留}：$found"; fi
}
dump_log_on_fail() { if grep -q '\[FAIL\]' "$CASE_LOG" 2>/dev/null; then :; fi; }

# ---------- 测试数据构造 ----------
make_seed_enc() { # dir [with_key=1]
  local d="$1" wk="${2:-1}"
  mkdir -p "$d"
  python3 - "$d/data2x.db" <<'PY'
import sqlite3, sys
con = sqlite3.connect(sys.argv[1])
con.executescript("""
CREATE TABLE conn (id INTEGER PRIMARY KEY, name TEXT, password TEXT NOT NULL, data_ro_password TEXT);
CREATE TABLE notify_channel (id INTEGER PRIMARY KEY, name TEXT, secret TEXT);
CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
INSERT INTO conn (name, password, data_ro_password) VALUES ('sap', 'enc:v1:AAAA-synthetic-encrypted-password', 'enc:v1:BBBB-synthetic-encrypted-ro');
INSERT INTO notify_channel (name, secret) VALUES ('alert', 'enc:v1:CCCC-synthetic-encrypted-secret');
INSERT INTO meta VALUES ('note', 'plain text that is not a credential');
""")
con.commit(); con.close()
PY
  if [ "$wk" = "1" ]; then head -c 32 /dev/urandom >"$d/.d2xkey"; fi
}
make_seed_plain() { # dir（无 key；conn.password 为明文、data_ro_password 为空、notify.secret 为 NULL）
  local d="$1"
  mkdir -p "$d"
  python3 - "$d/data2x.db" <<'PY'
import sqlite3, sys
con = sqlite3.connect(sys.argv[1])
con.executescript("""
CREATE TABLE conn (id INTEGER PRIMARY KEY, name TEXT, password TEXT NOT NULL, data_ro_password TEXT);
CREATE TABLE notify_channel (id INTEGER PRIMARY KEY, name TEXT, secret TEXT);
INSERT INTO conn (name, password, data_ro_password) VALUES ('sap', 'PlainPass-1', '');
INSERT INTO conn (name, password, data_ro_password) VALUES ('sap2', '', NULL);
INSERT INTO notify_channel (name, secret) VALUES ('alert', NULL);
""")
con.commit(); con.close()
PY
}
manifest_good() { # seed_dir -> echoes path
  ( cd "$1" && sha256sum data2x.db .d2xkey >seed.sha256 ) && echo "$1/seed.sha256"
}
manifest_bad_db() { # seed_dir -> echoes path (db hash 第一位翻转)
  ( cd "$1" && python3 - <<'PY'
import hashlib, os, sys
h = hashlib.sha256(open("data2x.db", "rb").read()).hexdigest()
bad = ("1" if h[0] != "1" else "0") + h[1:]
out = [bad + "  data2x.db"]
if os.path.isfile(".d2xkey"):
    out.append(hashlib.sha256(open(".d2xkey", "rb").read()).hexdigest() + "  .d2xkey")
open("bad.sha256", "w").write("\n".join(out) + "\n")
PY
  ) && echo "$1/bad.sha256"
}

# 调 entrypoint：DATA2X_MAIN_BIN=/bin/true、DATA2X_SCHEDULER_BIN=/bin/true 注入桩；默认 executor 角色避免启动调度日志干扰
run_entry() { # <seed_dir> <data_dir> [K=V ...]
  local seed="$1" data="$2"
  shift 2
  LAST_RC=0
  DATA2X_MAIN_BIN=/bin/true \
  DATA2X_SCHEDULER_BIN=/bin/true \
  DATA2X_SERVICE="${DATA2X_SERVICE_TEST:-executor}" \
  DATA2X_DB="$data/data2x.db" \
  DATA2X_SEED_DB="$seed/data2x.db" \
  DATA2X_SEED_KEY="$seed/.d2xkey" \
  DATA2X_SEED_MANIFEST="" \
  DATA2X_SEED_REQUIRE_MANIFEST=0 \
  env "$@" bash "$ENTRYPOINT" >"$CASE_LOG" 2>&1 || LAST_RC=$?
}

# =====================================================================
section "1. P2-11 seed 导入（原子/不覆盖/fail-closed）"
# =====================================================================

new_case "S1-缺-seed-key的加密种子拒绝"
make_seed_enc "$WORK/s1_seed" 0
run_entry "$WORK/s1_seed" "$WORK/s1_data"
assert_rc_nonzero "缺 key 的加密种子必须失败"
assert_contains "$CASE_LOG" "加密凭据" "报错说明发现加密凭据"
assert_contains "$CASE_LOG" "缺少种子密钥" "报错点名缺少种子密钥"
assert_absent "$WORK/s1_data/data2x.db" "目标库未写入"
assert_absent "$WORK/s1_data/.d2xkey" "未生成/发布目标 key"
assert_absent "$WORK/s1_data/.seed.lock" "未遗留 seed 锁"
assert_no_tmp "$WORK/s1_data"

new_case "S2-manifest-sha错误拒绝"
make_seed_enc "$WORK/s2_seed" 1
BAD_M="$(manifest_bad_db "$WORK/s2_seed")"
run_entry "$WORK/s2_seed" "$WORK/s2_data" DATA2X_SEED_MANIFEST="$BAD_M"
assert_rc_nonzero "DB sha256 错误必须失败"
assert_contains "$CASE_LOG" "manifest 校验失败" "manifest 校验报错"
assert_absent "$WORK/s2_data/data2x.db" "目标库未发布"
assert_absent "$WORK/s2_data/.d2xkey" "目标 key 未发布"
assert_absent "$WORK/s2_data/.seed.lock" "失败后锁已清理"
assert_no_tmp "$WORK/s2_data" "失败后临时目录已清理"

new_case "S3-成功导入加密种子-带manifest"
make_seed_enc "$WORK/s3_seed" 1
GOOD_M="$(manifest_good "$WORK/s3_seed")"
SEED_DB_HASH="$(sha256sum "$WORK/s3_seed/data2x.db" | awk '{print $1}')"
run_entry "$WORK/s3_seed" "$WORK/s3_data" DATA2X_SEED_MANIFEST="$GOOD_M"
assert_rc "0" "导入成功退出 0"
assert_contains "$CASE_LOG" "manifest 校验通过" "manifest 通过"
assert_contains "$CASE_LOG" "种子导入完成" "记录导入完成"
assert_contains "$CASE_LOG" "密钥检查通过" "发布后密钥检查通过"
assert_same_hash "$WORK/s3_data/data2x.db" "$SEED_DB_HASH" "目标库与种子库逐字节一致（sha256）"
if cmp -s "$WORK/s3_seed/.d2xkey" "$WORK/s3_data/.d2xkey"; then ok "目标 key 与种子 key 一致"; else bad "目标 key 与种子 key 不一致"; fi
KEY_MODE="$(stat -c '%a' "$WORK/s3_data/.d2xkey" 2>/dev/null || echo '?')"
if [ "$KEY_MODE" = "600" ]; then ok "目标 key 权限 600"; else bad "目标 key 权限应为 600，实际 $KEY_MODE"; fi
assert_absent "$WORK/s3_data/.seed.lock" "成功后锁已释放"
assert_no_tmp "$WORK/s3_data" "成功后无临时目录"
if python3 - "$WORK/s3_data/data2x.db" <<'PY'
import sqlite3, sys
con = sqlite3.connect(sys.argv[1])
rows = list(con.execute("SELECT password FROM conn"))
assert rows and rows[0][0].startswith("enc:v1:"), rows
assert con.execute("SELECT COUNT(*) FROM conn").fetchone()[0] == 1
con.close()
PY
then ok "导入后的库可读且密文完整"; else bad "导入后的库内容异常"; fi
dump_log_on_fail

new_case "S4-加密种子无manifest-允许但告警"
make_seed_enc "$WORK/s4_seed" 1
SEED_DB_HASH="$(sha256sum "$WORK/s4_seed/data2x.db" | awk '{print $1}')"
run_entry "$WORK/s4_seed" "$WORK/s4_data"
assert_rc "0" "未提供 manifest 时可导入（仅告警）"
assert_contains "$CASE_LOG" "未提供 DATA2X_SEED_MANIFEST" "提示未提供 manifest"
assert_contains "$CASE_LOG" "种子导入完成" "记录导入完成"
assert_same_hash "$WORK/s4_data/data2x.db" "$SEED_DB_HASH" "目标库与种子库一致"
assert_exists "$WORK/s4_data/.d2xkey" "目标 key 已发布"
assert_absent "$WORK/s4_data/.seed.lock" "锁已释放"

new_case "S5-REQUIRE_MANIFEST无manifest拒绝"
make_seed_enc "$WORK/s5_seed" 1
run_entry "$WORK/s5_seed" "$WORK/s5_data" DATA2X_SEED_REQUIRE_MANIFEST=1
assert_rc_nonzero "REQUIRE_MANIFEST=1 且无 manifest 必须失败"
assert_contains "$CASE_LOG" "DATA2X_SEED_REQUIRE_MANIFEST" "日志点明 REQUIRE_MANIFEST"
assert_absent "$WORK/s5_data/data2x.db" "目标库未发布"
assert_absent "$WORK/s5_data/.d2xkey" "目标 key 未发布"
assert_absent "$WORK/s5_data/.seed.lock" "无残留锁"
assert_no_tmp "$WORK/s5_data"

new_case "S6-明文种子无key允许导入-已有库无加密凭据允许启动"
make_seed_plain "$WORK/s6_seed"
SEED_DB_HASH="$(sha256sum "$WORK/s6_seed/data2x.db" | awk '{print $1}')"
run_entry "$WORK/s6_seed" "$WORK/s6_data"
assert_rc "0" "enc=0 的明文种子无 key 允许导入"
assert_contains "$CASE_LOG" "enc=0" "扫描到 enc=0"
assert_contains "$CASE_LOG" "不含加密凭据" "日志说明不含加密凭据"
assert_contains "$CASE_LOG" "种子导入完成" "记录导入完成"
assert_same_hash "$WORK/s6_data/data2x.db" "$SEED_DB_HASH" "目标库与明文种子一致"
assert_absent "$WORK/s6_data/.d2xkey" "无 key 种子不生成/发布目标 key"
assert_absent "$WORK/s6_data/.seed.lock" "锁已释放"
# 第二次启动：已有库、无 key、enc=0 → 允许启动（服务将生成 key）
run_entry "$WORK/no_seed_here" "$WORK/s6_data"
assert_rc "0" "已有明文库缺 key 但 enc=0 允许启动"
assert_contains "$CASE_LOG" "目标库不含加密凭据" "日志说明 enc=0 可安全生成新 key"
assert_contains "$CASE_LOG" "允许启动" "明确允许启动"

new_case "S7-同机已死owner残留锁与临时目录清理后重试成功"
make_seed_enc "$WORK/s7_seed" 1
GOOD_M="$(manifest_good "$WORK/s7_seed")"
mkdir -p "$WORK/s7_data/.seed.lock" "$WORK/s7_data/.seed.tmp.99999"
echo "junk" >"$WORK/s7_data/.seed.tmp.99999/data2x.db"
printf '999999 %s %s\n' "$(hostname)" "$(date +%s)" >"$WORK/s7_data/.seed.lock/owner"
run_entry "$WORK/s7_seed" "$WORK/s7_data" DATA2X_SEED_MANIFEST="$GOOD_M"
assert_rc "0" "清理同机死锁后导入成功"
assert_contains "$CASE_LOG" "发现残留种子锁" "识别同机已死 owner 的残留锁"
assert_contains "$CASE_LOG" "种子导入完成" "导入完成"
assert_absent "$WORK/s7_data/.seed.lock" "残留锁已清理"
assert_no_tmp "$WORK/s7_data" "旧临时目录已清理且无新残留"
assert_exists "$WORK/s7_data/data2x.db" "目标库已发布"

new_case "S8-跨容器超时陈旧锁清理后导入成功"
make_seed_enc "$WORK/s8_seed" 1
GOOD_M="$(manifest_good "$WORK/s8_seed")"
mkdir -p "$WORK/s8_data/.seed.lock"
printf '12345 other-container 1000000000\n' >"$WORK/s8_data/.seed.lock/owner"
run_entry "$WORK/s8_seed" "$WORK/s8_data" DATA2X_SEED_MANIFEST="$GOOD_M" DATA2X_SEED_LOCK_STALE_SECONDS=120
assert_rc "0" "跨容器陈旧锁（epoch 很旧）被清理并导入成功"
assert_contains "$CASE_LOG" "发现残留种子锁" "识别超时陈旧锁"
assert_contains "$CASE_LOG" "种子导入完成" "导入完成"
assert_absent "$WORK/s8_data/.seed.lock" "陈旧锁已清理"

new_case "S9-已有加密库缺key-拒绝启动且不生成新key"
mkdir -p "$WORK/s9_data"
make_seed_enc "$WORK/s9_src" 1
cp "$WORK/s9_src/data2x.db" "$WORK/s9_data/data2x.db"
BEFORE="$(sha256sum "$WORK/s9_data/data2x.db" | awk '{print $1}')"
run_entry "$WORK/no_such_seed_dir" "$WORK/s9_data"
assert_rc_nonzero "已有加密库缺 key 必须拒绝启动"
assert_contains "$CASE_LOG" "拒绝启动" "日志明确拒绝启动"
assert_contains "$CASE_LOG" "含 3 个加密凭据" "扫描到 3 个加密凭据（conn×2 + notify×1）"
assert_same_hash "$WORK/s9_data/data2x.db" "$BEFORE" "原库未被修改"
assert_absent "$WORK/s9_data/.d2xkey" "未生成新 key"
assert_absent "$WORK/s9_data/.seed.lock" "无残留锁"
assert_no_tmp "$WORK/s9_data"

new_case "S10-已有库不覆盖-跳过seed-清理残留锁与临时目录"
mkdir -p "$WORK/s10_data"
make_seed_plain "$WORK/s10_src_plain"    # 用作已有库（明文，无 key；与加密 seed 不同）
cp "$WORK/s10_src_plain/data2x.db" "$WORK/s10_data/data2x.db"
BEFORE="$(sha256sum "$WORK/s10_data/data2x.db" | awk '{print $1}')"
make_seed_enc "$WORK/s10_seed" 1
GOOD_M="$(manifest_good "$WORK/s10_seed")"
mkdir -p "$WORK/s10_data/.seed.lock" "$WORK/s10_data/.seed.tmp.777"
echo stale >"$WORK/s10_data/.seed.tmp.777/data2x.db"
printf '777 %s %s\n' "$(hostname)" "$(date +%s)" >"$WORK/s10_data/.seed.lock/owner"
run_entry "$WORK/s10_seed" "$WORK/s10_data" DATA2X_SEED_MANIFEST="$GOOD_M"
assert_rc "0" "已有目标库时直接跳过（不因 seed manifest/内容而失败）"
assert_contains "$CASE_LOG" "不覆盖，跳过种子导入" "日志说明不覆盖"
assert_contains "$CASE_LOG" "残留的种子锁或临时目录" "清理目标库就绪后的残留"
assert_same_hash "$WORK/s10_data/data2x.db" "$BEFORE" "已有库逐字节未变（seed 未覆盖）"
assert_absent "$WORK/s10_data/.d2xkey" "未导入 seed key"
assert_absent "$WORK/s10_data/.seed.lock" "残留锁已清理"
assert_no_tmp "$WORK/s10_data" "残留临时目录已清理"

new_case "S11-非SQLite种子拒绝"
mkdir -p "$WORK/s11_seed"
printf 'this is definitely not a sqlite database file' >"$WORK/s11_seed/data2x.db"
head -c 32 /dev/urandom >"$WORK/s11_seed/.d2xkey"
run_entry "$WORK/s11_seed" "$WORK/s11_data"
assert_rc_nonzero "非 SQLite 种子必须失败"
assert_contains "$CASE_LOG" "不是 SQLite 3 数据库" "指出文件头不是 SQLite"
assert_absent "$WORK/s11_data/data2x.db" "目标库未写入"
assert_absent "$WORK/s11_data/.seed.lock" "无残留锁"
assert_no_tmp "$WORK/s11_data"

new_case "S12-种子key长度错误拒绝"
make_seed_enc "$WORK/s12_seed" 1
head -c 16 /dev/urandom >"$WORK/s12_seed/.d2xkey"   # 故意 16 字节（crypto 需要 32）
run_entry "$WORK/s12_seed" "$WORK/s12_data"
assert_rc_nonzero "种子 key 非 32 字节必须失败"
assert_contains "$CASE_LOG" "长度不是 32 字节" "指出 key 长度问题"
assert_absent "$WORK/s12_data/data2x.db" "目标库未写入"
assert_absent "$WORK/s12_data/.d2xkey" "目标 key 未发布"
assert_absent "$WORK/s12_data/.seed.lock" "无残留锁"
assert_no_tmp "$WORK/s12_data"

# =====================================================================
section "2. P1-02 entrypoint cron 角色闸门"
# =====================================================================
run_gate() { # role flag
  local role="$1" flag="$2" d="$WORK/gate_${1}_${2}"
  mkdir -p "$d"
  LAST_RC=0
  DATA2X_MAIN_BIN=/bin/true DATA2X_SCHEDULER_BIN=/bin/true DATA2X_SERVICE="$role" DATA2X_ENABLE_CRON="$flag" \
  DATA2X_DB="$d/data2x.db" DATA2X_SEED_DB="$d/no-seed.db" DATA2X_SEED_KEY="$d/no-key" \
  DATA2X_SEED_MANIFEST="" bash "$ENTRYPOINT" >"$CASE_LOG" 2>&1 || LAST_RC=$?
}

new_case "G1-control-auto-启用"
run_gate control auto
assert_rc "0" "control/auto 正常退出"
assert_contains "$CASE_LOG" "cron enabled role=control DATA2X_ENABLE_CRON=auto reason=owner" "日志记录启用与负责 role"
assert_not_contains "$CASE_LOG" "cron disabled" "无 disabled 日志"
assert_contains "$CASE_LOG" "role=control" "日志含 role=control"

new_case "G2-executor-on-拒绝"
run_gate executor on
assert_rc "0" "executor/on 不因 cron 拒绝而崩溃"
assert_contains "$CASE_LOG" "cron disabled role=executor DATA2X_ENABLE_CRON=on reason=role-not-owner" "非负责角色即使 on 也拒绝并打日志"
assert_not_contains "$CASE_LOG" "cron enabled" "无 enabled 日志"
assert_not_contains "$CASE_LOG" "调度器已在后台启动" "未启动调度器"

new_case "G3-modeling-auto-拒绝"
run_gate modeling auto
assert_contains "$CASE_LOG" "cron disabled role=modeling DATA2X_ENABLE_CRON=auto reason=role-not-owner" "modeling/auto 拒绝"
assert_not_contains "$CASE_LOG" "cron enabled" "无 enabled 日志"

new_case "G4-notify-on-拒绝"
run_gate notify on
assert_contains "$CASE_LOG" "cron disabled role=notify DATA2X_ENABLE_CRON=on reason=role-not-owner" "notify/on 拒绝"
assert_not_contains "$CASE_LOG" "cron enabled" "无 enabled 日志"

new_case "G5-dataapi-on-拒绝"
run_gate dataapi on
assert_contains "$CASE_LOG" "cron disabled role=dataapi DATA2X_ENABLE_CRON=on reason=role-not-owner" "dataapi/on 拒绝"

new_case "G6-all-auto-启用"
run_gate all auto
assert_contains "$CASE_LOG" "cron enabled role=all DATA2X_ENABLE_CRON=auto reason=owner" "all/auto 启用"

new_case "G7-all-off-关闭"
run_gate all off
assert_contains "$CASE_LOG" "cron disabled role=all DATA2X_ENABLE_CRON=off reason=explicit-off" "all/off 显式关闭"
assert_not_contains "$CASE_LOG" "cron enabled" "无 enabled 日志"

new_case "G8-control-off-关闭"
run_gate control off
assert_contains "$CASE_LOG" "cron disabled role=control DATA2X_ENABLE_CRON=off reason=explicit-off" "control/off 显式关闭"

new_case "G9-未知角色拒绝"
run_gate bogus auto
assert_rc "2" "未知 DATA2X_SERVICE 退出 2"
assert_contains "$CASE_LOG" "未知 DATA2X_SERVICE" "日志指出未知角色"

# =====================================================================
section "3. P1-02 data2x-cron-run（flock 互斥/退出码/路径安全）"
# =====================================================================
CRON_LOCKS="$WORK/cronlocks"
mkdir -p "$CRON_LOCKS"
new_case "C1-cron-run-正常执行与日志"
RUN_OUT="$WORK/c1_ran.txt"
LAST_RC=0
DATA2X_LOCK_DIR="$CRON_LOCKS" DATA2X_SERVICE=control bash "$CRON_RUN" verify -- bash -c 'echo ran >>"$1"' _ "$RUN_OUT" >"$CASE_LOG" 2>&1 || LAST_RC=$?
assert_rc "0" "正常执行退出 0"
assert_contains "$CASE_LOG" "run name=verify role=control" "记录 run 日志（含任务名与 role）"
assert_contains "$CASE_LOG" "done name=verify exit=0" "记录 done 日志"
assert_exists "$RUN_OUT" "命令实际执行"

new_case "C2-cron-run-同名并发-flock-skip"
BUSY_OUT="$WORK/c2_ran.txt"
flock "$CRON_LOCKS/verify.lock" -c 'sleep 3' &
HOLDER=$!
sleep 0.6
LAST_RC=0
DATA2X_LOCK_DIR="$CRON_LOCKS" DATA2X_SERVICE=control bash "$CRON_RUN" verify -- bash -c 'echo should-not-run >>"$1"' _ "$BUSY_OUT" >"$CASE_LOG" 2>&1 || LAST_RC=$?
wait "$HOLDER" 2>/dev/null || true
assert_rc "0" "锁被占用时 skip 退出 0（不算失败）"
assert_contains "$CASE_LOG" "skip name=verify lock busy" "记录 skip 与锁忙"
assert_absent "$BUSY_OUT" "并发时第二条命令未执行"

new_case "C3-cron-run-退出码透传"
LAST_RC=0
DATA2X_LOCK_DIR="$CRON_LOCKS" DATA2X_SERVICE=control bash "$CRON_RUN" verify -- bash -c 'exit 7' >"$CASE_LOG" 2>&1 || LAST_RC=$?
assert_rc "7" "子命令非 0 退出码透传"
assert_contains "$CASE_LOG" "done name=verify exit=7" "done 日志记录退出码"

new_case "C4-cron-run-非法任务名拒绝"
LAST_RC=0
DATA2X_LOCK_DIR="$CRON_LOCKS" DATA2X_SERVICE=control bash "$CRON_RUN" ../evil -- /bin/true >"$CASE_LOG" 2>&1 || LAST_RC=$?
assert_rc "2" "非法任务名退出 2"
assert_contains "$CASE_LOG" "非法任务名" "拒绝路径穿越任务名"
assert_absent "$WORK/evil.lock" "未在锁目录之外创建文件"

# =====================================================================
section "4. P1-02 data2x-scheduler（解析/匹配/leader 唯一/真实 tick）"
# =====================================================================
new_case "T1-scheduler-真实crontab解析与匹配"
if python3 - "$SCHEDULER" "$REPO_CRONTAB" <<'PY' >"$CASE_LOG" 2>&1
import importlib.machinery, importlib.util, sys
from datetime import datetime
p, crontab = sys.argv[1], sys.argv[2]
# 注意：镜像里的调度器路径是 /usr/local/bin/data2x-scheduler（无 .py 后缀），
# spec_from_file_location 对无后缀文件返回 None；显式用 SourceFileLoader。
loader = importlib.machinery.SourceFileLoader("d2x_sched_under_test", p)
spec = importlib.util.spec_from_loader(loader.name, loader)
m = importlib.util.module_from_spec(spec)
loader.exec_module(m)
env, tasks = m.load_crontab(crontab)
assert len(tasks) == 2, f"应有 2 条任务，实际 {len(tasks)}"
assert env.get("TZ") == "Asia/Shanghai", env
assert "PATH" in env and "SHELL" in env
a, b = tasks
assert a.matches(datetime(2026, 12, 16, 4, 0, 30)), "对账任务应在 04:00 命中"
assert not a.matches(datetime(2026, 12, 16, 4, 1, 0)), "对账任务不应在 04:01 命中"
for hhmm in [(4, 0), (4, 10), (4, 20), (23, 50)]:
    assert b.matches(datetime(2026, 12, 16, hhmm[0], hhmm[1], 0)), f"刷快照应在 {hhmm} 命中"
for hhmm in [(4, 1), (4, 5), (4, 9)]:
    assert not b.matches(datetime(2026, 12, 16, hhmm[0], hhmm[1], 0)), f"刷快照不应在 {hhmm} 命中"
# 字段解析边界
assert m.parse_field("*/15", 0, 59, False) == frozenset({0, 15, 30, 45})
assert m.parse_field("0-10/5", 0, 59, False) == frozenset({0, 5, 10})
assert m.parse_field("1,3,5", 0, 59, False) == frozenset({1, 3, 5})
assert m.parse_field("7", 0, 7, True) == frozenset({0}), "周日 7 归一为 0"
assert m.parse_field("1-5", 0, 7, True) == frozenset({1, 2, 3, 4, 5})
for bad in ["monday", "60", "*/0", "5-1", ""]:
    try:
        m.parse_field(bad, 0, 59, False)
    except m.CronConfigError:
        pass
    else:
        raise AssertionError(f"非法字段 {bad!r} 应被拒绝")
# 日/周 OR 语义（Vixie cron）：dom 与 dow 都受限 → 任一命中
t = m.Task(1, ["0", "0", "1", "*", "0"], "true")
assert t.matches(datetime(2026, 12, 6, 0, 0)), "周日（dow=0）应命中"
assert t.matches(datetime(2026, 12, 1, 0, 0)), "1 号（dom=1）应命中"
assert not t.matches(datetime(2026, 12, 2, 0, 0)), "周三且非 1 号不应命中"
# 每行 5 个时间字段 + 命令（无 user 字段）；缺字段/无法解析的行应报错。
# 注意：系统 crontab 风格的 `0 4 * * * root /bin/true` 在本格式里语法上是合法的——
# 第 6 个 token 起的 `root /bin/true` 整体是命令；迁移系统 crontab 时必须去掉 user 列。
import tempfile, os
d = tempfile.mkdtemp()
for i, text in enumerate(["* * * * *\n", "* * * *\n", "bad line here\n"]):
    fp = os.path.join(d, f"bad{i}.cron")
    open(fp, "w").write(text)
    try:
        m.load_crontab(fp)
    except m.CronConfigError:
        pass
    else:
        raise AssertionError(f"非法 crontab 应被拒绝: {text!r}")
fp = os.path.join(d, "system_user_col.cron")
open(fp, "w").write("0 4 * * * root /bin/true\n")
_, ut = m.load_crontab(fp)
assert ut[0].command == "root /bin/true", "无 user 字段：root 应被当作命令的一部分"
print("scheduler parse/match OK: tasks=%d tz=%s" % (len(tasks), env.get("TZ")))
PY
then ok "crontab 2 条任务解析/调度匹配/非法输入均符合预期"; cat "$CASE_LOG" | sed 's/^/    /'; else bad "scheduler 解析/匹配测试失败"; cat "$CASE_LOG" | sed 's/^/    /'; fi

new_case "T2-scheduler-非法crontab退出2"
printf 'this is not a crontab\n' >"$WORK/t2_bad.crontab"
LAST_RC=0
DATA2X_LOCK_DIR="$WORK/t2_locks" python3 "$SCHEDULER" "$WORK/t2_bad.crontab" >"$CASE_LOG" 2>&1 || LAST_RC=$?
assert_rc "2" "非法 crontab fail-closed 退出 2"
assert_contains "$CASE_LOG" "配置错误" "日志点明配置错误"

new_case "T3-scheduler-leader锁唯一"
mkdir -p "$WORK/t3_locks"
flock "$WORK/t3_locks/scheduler.lock" -c 'sleep 3' &
HOLDER=$!
sleep 0.7
LAST_RC=0
DATA2X_LOCK_DIR="$WORK/t3_locks" DATA2X_SERVICE=control DATA2X_ENABLE_CRON=auto \
  timeout 5 python3 "$SCHEDULER" "$REPO_CRONTAB" >"$CASE_LOG" 2>&1 || LAST_RC=$?
wait "$HOLDER" 2>/dev/null || true
assert_rc "0" "已有调度器持锁时本实例快速退出 0"
assert_contains "$CASE_LOG" "未启动调度" "说明未启动调度"
assert_contains "$CASE_LOG" "另一个调度器已持有" "说明锁被另一个调度器持有"
assert_not_contains "$CASE_LOG" "data2x-scheduler（" "不打印启动行"

new_case "T4-scheduler-真实跨分钟tick并调用cron-run"
if [ "${DATA2X_SELFTEST_SKIP_LIVE:-0}" = "1" ]; then
  ok "按 DATA2X_SELFTEST_SKIP_LIVE=1 跳过实时 tick（已在报告中注明）"
else
  TICK_FILE="$WORK/t4_tick.txt"
  T4_LOCKS="$WORK/t4_locks"
  mkdir -p "$T4_LOCKS"
  cat >"$WORK/t4.crontab" <<EOF
SHELL=/bin/bash
PATH=/usr/local/bin:/usr/bin:/bin
TZ=Asia/Shanghai
* * * * * /bin/bash "$CRON_RUN" selftest_tick -- /bin/bash -c 'echo tick >>"$TICK_FILE"'
EOF
  # 等到距下一个整分钟约 2 秒再启动，避免空等整分钟边界丢失后最多等 60s（最坏仍 <= 64s）
  sec=$((10#$(date +%S)))
  if [ "$sec" -le 55 ]; then sleep $((58 - sec)); fi
  DATA2X_LOCK_DIR="$T4_LOCKS" DATA2X_SERVICE=control DATA2X_ENABLE_CRON=on \
    timeout 12 python3 "$SCHEDULER" "$WORK/t4.crontab" >"$CASE_LOG" 2>&1 &
  SPID=$!
  # 等到新的一分钟并给子进程留出执行时间
  for _ in $(seq 1 24); do
    [ -s "$TICK_FILE" ] && break
    sleep 0.5
  done
  wait "$SPID" 2>/dev/null || true
  assert_contains "$CASE_LOG" "[cron] 启动：role=control" "调度器启动日志含 role=control"
  assert_contains "$CASE_LOG" "到点" "命中整分钟并记录到点"
  assert_contains "$CASE_LOG" "run name=selftest_tick role=control" "经 data2x-cron-run 执行（含 flock 锁）"
  assert_contains "$CASE_LOG" "done name=selftest_tick exit=0" "任务完成 exit=0"
  if [ -s "$TICK_FILE" ] && grep -qF tick "$TICK_FILE"; then ok "定时命令真实执行并写入 tick 文件"; else bad "定时命令未产生 tick 文件"; fi
  assert_exists "$T4_LOCKS/selftest_tick.lock" "任务锁文件已生成"
fi

# =====================================================================
printf '\n==================== 自测汇总 ====================\n'
printf '通过：%s  失败：%s\n' "$PASS" "$FAIL"
if [ "$FAIL" -ne 0 ]; then
  printf '失败用例：\n%b' "$FAILED_CASES"
  exit 1
fi
printf '全部通过。工作目录（已自动清理）：%s\n' "$WORK"
exit 0
