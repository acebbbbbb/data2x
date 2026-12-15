# DATA2X 部署加固说明（P1-02 / P1-10 / P2-10 / P2-11）

适用版本：`0.12.9`。本文覆盖第四轮集中整改中「部署加固」这一组改动：容器以非 root 运行、拆分卷的最小挂载、cron 唯一归属、镜像不再打包本地 `tools/`、镜像构建与 secret 门禁、种子库原子导入。文中的命令默认在仓库根目录执行，镜像名以实际构建的 tag 为准（示例用 `data2x:0.12.9-hardened`；仓库的 compose 默认 image 是 `data2x:latest`）。命令里的 `$IMG` 代表实际构建的镜像，可先 `export IMG=data2x:0.12.9-hardened`（或 compose 使用的 tag）。

> 这些改动只涉及部署层：`Dockerfile`、`.dockerignore`、`docker/entrypoint.sh`、`docker/scheduler.py`、`docker/cron-run.sh`、`docker/crontab`、`tools-runtime/`、`docker/selftest_seed.sh`、`docker/scan-image-secrets.sh`、五个 compose 文件、`docker/quadlet/*`。Rust 源码、CI 工作流、E2E 脚本、README 不在本组改动范围内（Rust 侧 cron 门禁由控制面整改负责，已与 entrypoint 的规则对齐）。

---

## 1. 改动总览

| 编号 | 原来的问题 | 现在的行为 | 验证入口 |
|---|---|---|---|
| **P1-02** Cron 唯一 | 容器里装了 Debian `cron`，同时每个角色都试图起 Rust 调度器；拆分部署时 5 个容器都可能跑同一批 04:00 对账 / 10 分钟刷快照任务。Debian cron 还要求 root，与非 root 镜像冲突。 | 镜像**移除 cron 包**，由 `/usr/local/bin/data2x-scheduler` 读取专用 `/etc/data2x/crontab`。entrypoint 与 Rust 调度器**双重门禁**：只有 `DATA2X_SERVICE=all\|control` 且 `DATA2X_ENABLE_CRON` 为 `auto\|on` 才启动；非 all/control 即使 `on` 也拒绝并打明确日志。每条任务经 `data2x-cron-run` 做 `flock -n /data/.locks/<name>.lock` 互斥；调度器自身再用 `/data/.locks/scheduler.lock` 保证同一数据卷只有一个调度器。 | §3、§8-B/§8-H、`docker/selftest_seed.sh` |
| **P1-10** 镜像最小化 | `Dockerfile` 里 `COPY tools ./tools` 把整个本地 `tools/`（含内网运维脚本、默认 DSN 等）带进镜像；前端直接 `COPY web/dist`，依赖本地已构建产物。 | 不再 COPY `tools`；只把 cron 真正需要的 7 个脚本放进白名单目录 `tools-runtime/`，并把内网主机/凭据改为环境变量注入。Dockerfile 新增 `web-builder`（`node:22-bookworm-slim`）stage 重新 `npm ci && npm run build` 生成 `web/dist`。`.dockerignore` 排除 `tools/`、`.env*`、`data/`、`web/dist`、`docker/*14059*.py`、`deploy_*`/`ssh_exec.py` 等。新增镜像 secret 扫描脚本。 | §2、§8-A/§8-C/§8-D |
| **P2-10** 非 root + 最小挂载 | 容器默认 root；拆分部署 5 个服务都挂整个 `/data`，dbt 工程和备份也在共享卷里。 | 镜像创建 `10001:10001` 用户并 `USER 10001:10001`；compose 显式 `user: "10001:10001"`，quadlet 显式 `User=10001:10001`。拆分部署：`modeling` 单独挂 `data2x-dbt:/data/dbt`，`control` 单独挂 `data2x-backups:/data/backups`，其它角色不挂这两个卷；`/data`（DB、`.d2xkey`、logs）仍是 5 个角色共享卷。**共享卷属于同一信任域，不是安全隔离**。entrypoint 只在 `all\|modeling` 创建 dbt 目录、只在 `all\|control` 创建备份目录。 | §2、§5、§8-E |
| **P2-11** seed 导入 | 首次启动直接复制种子库，失败可能留下半成品或覆盖已有库；缺 key 时服务会生成新 key 让旧密文永久解不开。 | 只有目标库不存在时才导入；缺 key 且种子含 `enc:` 凭据 → 拒绝且不生成新 key；先复制到 `.seed.tmp.$$` 并校验临时副本，再原子 rename 发布（先 key 后 DB，DB 出现即成功）；失败 trap 回滚未发布 key 并清理；`/data/.seed.lock` 跨进程互斥 + 陈旧锁清理；支持 `sha256sum` manifest（可强制要求）。目标库存在时永不覆盖。 | §4、§8-F、`docker/selftest_seed.sh` |

---

## 2. 镜像内容与运行脚本白名单（P1-10）

### 2.1 不再打包本地 `tools/`

旧 `Dockerfile` 的 `COPY tools ./tools` 会把仓库本地 `tools/` 整目录带进镜像；该目录含 `*_14059.py`、内网地址、默认 DSN、运维/备份/SSH 辅助脚本等，既扩大攻击面也可能泄漏内网拓扑和凭据。现在：

- `Dockerfile` 不 COPY `tools`；`.dockerignore` 直接排除 `tools`、`tools-*`（仅放行 `!tools-runtime`）。
- 只保留 cron 实际调用的脚本，放到 `tools-runtime/`，镜像内路径 `/app/tools-runtime`：

| 文件 | 作用 | 敏感信息处理 |
|---|---|---|
| `_d2x_auth.py` | 登录平台、读取/缓存 `.verify_creds.json` | 无内置凭据；环境变量 `DATA2X_BASE`、`DATA2X_CREDS`、`DATA2X_USER`、`DATA2X_PASSWORD` |
| `_d2x_params.py` | 校验/解析对账参数 | 无 |
| `_d2x_doris.py` | Doris 连接参数解析 | **无默认主机/账号/口令**；必须设置 `DATA2X_DORIS_HOST`、`DATA2X_DORIS_USER`；可选 `DATA2X_DORIS_PORT`（默认 9030）、`DATA2X_DORIS_PASSWORD`、`DATA2X_DORIS_DB`（默认 `SAPDATA`）。缺失抛 `DorisConfigError` 并提示通过环境变量注入 |
| `refresh_table.py` | 刷新单张快照表 | 已移除硬编码内网 DSN；优先用 `_d2x_doris` 的连接参数；仅当无 `mysql.connector` 时用 `DATA2X_DORIS_DSN` 兜底（仍由运维注入）；`D2X_SQL_BIN` 可选 |
| `verify_sync.py` | 04:00 对账/同步 | `refresh_table.py` 默认从 `HERE/tools-runtime/refresh_table.py` 解析（镜像里是 `/app/tools-runtime/refresh_table.py`），可用 `DATA2X_REFRESH_TABLE` 覆盖；缺 Doris 配置时先打印 `[verify_sync] 配置错误：...` 返回 2，不会连到写死的主机 |
| `refresh_snaps.py` | 每 10 分钟刷两张快照 | DB 名取 `DATA2X_DORIS_DB` 或 `SAPDATA`；主机/账号/口令来自 `_d2x_doris` |
| `cron_notify.py` | 任务包装：写日志、发平台通知 | 平台地址/登录同样来自环境变量；不内置地址与口令 |

- `tools/` 本地目录**没有删除也没有修改**（不归本组改），只是不再进入镜像、也不再被 COPY。`docker/*_14059.py`、`remote_recon.py`、`ssh_exec.py`、`backup_script.py`、`deploy_*.py` 等本地运维脚本保持本地未跟踪状态，不进入仓库提交、不进镜像。
- 新增/调整脚本时：只改 `tools-runtime/`，并同步更新 `docker/scan-image-secrets.sh` 里的白名单；任何主机、账号、口令、token 一律用环境变量或运维只读挂载，不得写回仓库。

### 2.2 前端改为构建期产物

`Dockerfile` 新增独立 stage：

```dockerfile
FROM node:${NODE_VERSION}-bookworm-slim AS web-builder   # 默认 NODE_VERSION=22
WORKDIR /web
COPY web/package.json web/package-lock.json web/.npmrc ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build && test -s dist/index.html && ! grep -rIlE 'enc:v1:|BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY|192\.168\.140\.|DATA2X_INTERNAL_TOKEN=' dist
```

runtime 阶段 `COPY --from=web-builder /web/dist ./web/dist`，不再从构建上下文拿 `web/dist`；`.dockerignore` 也排除了 `web/dist`、`web/node_modules`、`web/.vite`，保证不会误用本地旧产物。`web/.npmrc`（`registry=https://registry.npmmirror.com`）随 `package*.json` 一起进 builder。E2E/CI 的自检脚本按 `FROM ... AS web-builder` 与 `COPY --from=web-builder /web/dist <dest>` 检查，改动时保持这两行格式。

### 2.3 `.dockerignore` 关键排除项

`.git`、`.idea`、`.vscode`、`.env*`/`*.env`/`.envrc`、`*.pem`/`*.key`/`*.p12`/`*.pfx`、`target/`、`node_modules/`、`web/dist`、`web/.vite`、`data/`、`seed/`、`*.db*`、`*.sqlite*`、`.d2xkey`、`*.log`、`logs/`、`tools`（`!tools-runtime`）、`docker/*14059*.py`、`docker/remote_recon.py`、`docker/ssh_exec.py`、`docker/backup_script.py`、`docker/build_linux.sh`、`docker/Dockerfile.overlay`、`docker/jvm_options`、`docker/linux-out`、`docker/selftest_*.sh`、`docker/scan-image-secrets.sh`、`*.tar*`、`docs/`、`.github/`、`scripts/`、`__pycache__/`、`*.pyc`。完整清单见文件本身；构建后由 §8-C 的扫描再兜底验证。

### 2.4 镜像 secret 门禁

`docker/scan-image-secrets.sh [镜像]`（Linux / macOS / Git Bash；需要 Docker CLI，不联网）分两层：

1. 宿主机 `docker image inspect`：`Config.User` 必须是 `10001:10001`；`Config.Env` 不得固化非空 `DATA2X_INTERNAL_TOKEN`、`DATA2X_ADMIN_PASSWORD`、`DATA2X_DORIS_PASSWORD`、`DATA2X_DORIS_HOST` 等。
2. 临时 `docker run --rm --user 0 --entrypoint bash -i <image> -s -- --inside`（**仅扫描时用 root，不是运行身份**）扫描 rootfs：
   - 无 `/app/tools`、无 `/app/docker`、无 `cron`/`crond`；
   - `/app/tools-runtime` 只允许上表 7 个文件；scheduler/cron-run/entrypoint/crontab/web dist/dbt 在位且权限正确；
   - 禁止文件名：`*14059*`、`.env*`、`*.d2xkey`、`data2x.db*`、`*.sqlite*`、`.verify_creds.json`、`deploy_*.py`、`ssh_exec.py`、`remote_recon.py`、`backup_script.py`、`selftest_*.sh`、`*.pem`（`/app/venv` 的公开 CA 证书按目录跳过文件名规则）；
   - 文本内容命中即失败：私钥头 `-----BEGIN ... PRIVATE KEY-----`、`enc:v1:`、`192.168.140.`、`DATA2X_INTERNAL_TOKEN=<值>`、`DATA2X_*_PASSWORD=<值>`、常见云 token（`ghp_`/`github_pat_`/`AKIA`/`xox?-`）；
   - `/data` 属主 `10001:10001`、755，`/data/{runs,.locks,dbt,backups}` 属于 10001，且 `/data` 下没有预置文件（不烘种子/库/key）；发现项只打印文件名/模式名，不回显匹配内容。

脚本是**启发式门禁**，代替不了对构建上下文做 `git grep` 和最小权限评审；局限见 §7。

---

## 3. Cron 唯一归属（P1-02）

### 3.1 为什么不用 Debian cron

实测（Debian 12 `cron` 包）：

- 以 10001 运行：`cron: can't open or create /var/run/crond.pid: Permission denied`；
- 把 `/run` 换成 10001 可写的 tmpfs 后：`seteuid: Operation not permitted`；
- Debian 的 `busybox` 包不提供 `crond` applet；apt 安装 busybox 后 `busybox crond` 报 `crond: applet not found`。

因此镜像**不再安装 `cron`**。调度改由镜像内静态脚本 `/usr/local/bin/data2x-scheduler`（`docker/scheduler.py`）承担：它是普通 Python 3 进程，以当前容器用户 10001 运行，读 `/etc/data2x/crontab`，不需要 root、不需要 pid 文件。

> 这不是系统 crontab 的替代品：格式是项目自定义的「5 个时间字段 + 命令、无 user 字段」，支持 `*`、`,`、`-`、`/`、`*/n`，日/周字段按 Vixie cron 的 OR 语义；不支持 `@reboot`、月份/星期英文名、`%` 换行。解析失败 exit 2（fail-closed，不会忽略坏行）。**没有 user 列**：若把系统 crontab 的 `0 4 * * * root /bin/true` 直接粘进来，语法上会被解析为命令 `root /bin/true`（到点会 `root: command not found`）；从系统 crontab 迁移时必须删掉 `root`/`data2x` 那一列。

### 3.2 归属矩阵（entrypoint 与 Rust 双重门禁）

`DATA2X_ENABLE_CRON=auto|on|off`（默认 `auto`；大小写不敏感；非法值打警告并按 `auto`）。为与 Rust `scheduler::cron_decision` 对齐，入口层同样接受布尔别名：`true/1/yes` 等价 `on`，`false/0/no` 等价 `off`，日志里打印归一后的值。`DATA2X_SERVICE` 决定角色。

| 角色 (`DATA2X_SERVICE`) | `auto` / `on` | `off` | 日志（entrypoint） |
|---|---|---|---|
| `all`（单容器） | **启动**调度器（负责角色） | 不启动 | `cron enabled role=all DATA2X_ENABLE_CRON=auto reason=owner…` / `cron disabled role=all … reason=explicit-off` |
| `control`（拆分控制面） | **启动**调度器（唯一负责角色） | 不启动 | `cron enabled role=control … reason=owner` / `cron disabled role=control … reason=explicit-off` |
| `executor` / `notify` / `dataapi` / `modeling` | **拒绝启动**，即使 `on` | 不启动 | `cron disabled role=<role> DATA2X_ENABLE_CRON=<值> reason=role-not-owner（只有 DATA2X_SERVICE=all|control 负责 cron…）` |

Rust 侧同样门禁（`boot.rs` 调 `scheduler::cron_decision`）：

- 仅 `all`（`main.rs` → `boot::init("all", true)`）与 `control`（`data2x-control.rs` → `boot::init("control", true)`）会进入 `cron_decision`；`executor` / `notify` / `dataapi` / `modeling` 的 bin 都传 `spawn_scheduler=false`，`boot.rs` 的 `if spawn_scheduler` 块整体不执行，因此**这些角色的 Rust 侧不会打 `cron disabled` 日志**，拒绝日志由 entrypoint 打出（`cron disabled role=<role> … reason=role-not-owner`）。
- `all` / `control` 且 `auto|on`：`[<role>] cron 启动：service=<role> mode=<auto|on>（单例：仅控制面运行调度循环）`；
- `all` / `control` 且 `off`：`[<role>] cron disabled：service=<role> 显式 DATA2X_ENABLE_CRON=off`；
- `cron_decision` 纯函数本身仍对非 `all|control` 做防御：若被要求 `spawn_scheduler=true` 且 `on`，返回 `cron disabled：service=<role> 只有 all/control 可承载调度（请求模式 <mode>，已拒绝）`（有单测覆盖）；`spawn_scheduler=false` 时返回 `cron disabled：service=<role> 该角色/进程不承载调度器`。

即：入口层先挡住非负责角色并在日志里说明原因；即使入口被绕过/单独运行某个二进制，非 control/all 的 bin 传 `spawn_scheduler=false`，Rust 侧也不会让它们启动调度循环。入口层与 Rust 的判定对 **owner（all/control）**、`off` 与布尔别名的解释一致；两者分别管「容器内 crontab 调度器」与「Rust 进程内调度循环」，不要混为同一个进程。

### 3.3 调度器与任务级互斥

- 启动顺序：entrypoint 先根据角色开关登记日志；负责角色在后台拉起 `data2x-scheduler /etc/data2x/crontab`，然后 `exec` 主服务（主服务成为 PID 1）。调度器退出不会拖垮主服务（entrypoint 只打警告）。
- **调度器单例**：`scheduler.py` 启动即对 `/data/.locks/scheduler.lock` 做 `flock(LOCK_EX|LOCK_NB)`；拿不到锁打印 `[cron] 未启动调度：另一个调度器已持有 …` 并 exit 0（本实例不调度，主服务继续）。同一数据卷即使误起两个 all/control 也只有一个调度器在跑。
- **任务互斥**：crontab 每条命令形如 `/usr/local/bin/data2x-cron-run <name> -- <command…>`；`cron-run.sh` 在 `$DATA2X_LOCK_DIR/<name>.lock`（默认 `/data/.locks/<name>.lock`）上 `flock -n`，拿不到锁打印 `[cron] … skip name=<name> lock busy…` 并 exit 0（上一次同名任务仍在跑，本次跳过，不算失败）；拿到锁打印 `run name=<name> role=<role> lock=… cmd=…`，结束后 `done name=<name> exit=<rc>` 并透传退出码。任务名只允许 `[A-Za-z0-9._-]` 且不能以 `.` 开头，防止路径穿越。
- 当前任务（`/etc/data2x/crontab`，时区 `Asia/Shanghai`）：
  - 每天 04:00：`verify` → `cron_notify.py --job verify --name 对账 --log /data/verify-$(date +%Y%m%d).log -- verify_sync.py --jobs "${DATA2X_VERIFY_JOBS:-…}" --sync --max-table-rows "${DATA2X_VERIFY_MAX_TABLE_ROWS:-2000000}"`；
  - 每 10 分钟：`snaps` → `cron_notify.py --job snaps --name 刷快照 --log /data/refresh_snaps-$(date +%Y%m%d).log -- refresh_snaps.py`。
  - `DATA2X_VERIFY_JOBS` / `DATA2X_VERIFY_MAX_TABLE_ROWS` 可从环境覆盖（compose 已透传，默认值与旧脚本一致）。
- Doris/对账凭据：拆分配置里只在 **control** 的环境里注入 `DATA2X_DORIS_HOST/PORT/USER/PASSWORD/DB`；单容器 all 里由同一容器环境提供。均未配置时，到点任务在 `_d2x_doris.settings()` 处失败并以明确配置错误退出（再由 `cron_notify` 告警），不会连到写死的主机。`DATA2X_USER` / `DATA2X_PASSWORD`（或 `/data/.verify_creds.json`，0600、属主 10001）用于登录平台。
- 手动触发运行（API/UI）不受 `DATA2X_ENABLE_CRON=off` 影响；off 只关闭容器内定时调度。
- 想完全关掉拆分部署的 cron：给整个 compose 环境设 `DATA2X_ENABLE_CRON=off`（或只给 control 设）；其它服务即便设为 `on` 仍被拒绝。

### 3.4 日志排查

```bash
docker logs d2x-control 2>&1 | grep -E '\[entrypoint\].*(cron|初始化)|\[cron\]|cron 启动|cron disabled' | head -40
docker logs d2x-executor 2>&1 | grep -E 'cron|初始化' | head
```
预期：control 出现 `cron enabled role=control … reason=owner`、`cron 调度器已在后台启动`、`[cron] 启动：role=control …`、`[control] cron 启动`；其它角色只有 `cron disabled role=<role> … reason=role-not-owner` 与 `[<role>] cron disabled…`，不出现 `[cron] 启动` 或 `[cron] 到点`。004:00 前可用 `docker logs -f` 观察 `[cron] 到点` 与子进程 exit。

---

## 4. 种子导入：原子发布与 fail-closed（P2-11）

### 4.1 输入与默认值

| 变量 | 默认 | 说明 |
|---|---|---|
| `DATA2X_SEED_DB` | `/seed/data2x.db` | 种子 SQLite 路径；把含 `data2x.db` 的目录**只读**挂到 `/seed`（compose 中 `./seed:/seed:ro` 为注释示例） |
| `DATA2X_SEED_KEY` | `/seed/.d2xkey` | 种子密钥；加密种子必须提供 32 字节原始密钥，且 **uid 10001 可读**（属主 10001、mode 0400 或 0444） |
| `DATA2X_SEED_MANIFEST` | 空 | `sha256sum` 兼容清单路径；为空时跳过哈希校验并打警告 |
| `DATA2X_SEED_REQUIRE_MANIFEST` | `0` | `1/true/yes/on` 时没有 manifest 直接拒绝导入 |
| `DATA2X_SEED_LOCK_STALE_SECONDS` | `120` | 跨容器/无法判断 PID 时，锁龄超过该秒数视为陈旧锁可清理 |
| `DATA2X_SEED_LOCK`（内部） | `/data/.seed.lock`（目录锁） | 非配置项，仅说明位置 |

真实种子/密钥**不得放进仓库、镜像或构建上下文**；由运维在目标主机挂载。`seed/`、`*.db*`、`.d2xkey` 已在 `.dockerignore` 中排除。数据库 seed 只负责平台库；Doris 数据不在 seed 里。

### 4.2 决策流程

1. **目标库已存在**（`/data/data2x.db`）：永不覆盖、跳过导入；若发现崩溃残留的 `.seed.tmp.*` / `.seed.lock` 则清理（仅当目标库已就绪）；随后进入「已有库与密钥检查」。
2. **目标库不存在、种子库不存在**：正常首次启动；服务建库并生成 `.d2xkey`（无加密凭据可迁移）。
3. **目标库不存在、种子库存在**：进入导入：
   1. `inspect_db`：检查 SQLite 文件头（空文件按 0 条处理），**只读**打开，遍历所有非 `sqlite_%` 表的所有列统计 `enc`（`CAST(col AS TEXT) LIKE 'enc:%'`，含 `enc:v1:`）与 `plain`（`conn.password` / `conn.data_ro_password` / `notify_channel.secret` 中非空且不以 `enc:` 开头的值）。不是 SQLite/读不了 → 直接拒绝。
   2. key 校验：若 `DATA2X_SEED_KEY` 存在，必须普通文件、uid 10001 可读、恰好 32 字节；否则拒绝。若 `enc>0` 且没有 key → **拒绝**（打印 enc 数量与缺 key 原因），绝不为导入生成新 key 覆盖旧密文。若 `enc==0` 且无 key → 允许导入并记录 `明文凭据 N 条`；服务首次启动会生成新 `.d2xkey` 并把明文迁移为 `enc:v1:`。
   3. manifest（若提供或强制）：解析 `sha256sum` 行（`<64位hex>  <basename 或绝对路径>`，允许 `*` 二进制标记、`#` 注释），校验 seed DB 与 seed key 的哈希；缺条目/格式错/哈希不符 → 拒绝。key 文件不存在但 manifest 列出 key → 拒绝；key 文件存在但 manifest 没列 key → 拒绝。
   4. 取 `/data/.seed.lock`（`mkdir` 原子目录锁）。被占用时：同一主机名且 owner PID 已死，或锁龄 ≥ `DATA2X_SEED_LOCK_STALE_SECONDS` → 清锁重试；等待期间每秒检查目标库是否已出现（别的进程导入完成则跳过）；最长等 300s，超时失败。持锁后再次确认目标库不存在，并清理上次崩溃残留的 `.seed.tmp.*`。
   5. 复制到 `/data/.seed.tmp.$$`（0700，DB/key 0600），对**临时副本**重算 sha256 与 manifest 比对、重新 `inspect_db`（防源文件在校验后被替换）；`sync` 落盘。
   6. **原子发布顺序：先 key 后 DB**（均为同目录 `mv -f` rename）。DB 出现即代表导入完成；发布后 `sync`。
   7. 成功日志 `种子导入完成：DB=…，key=…`，清理临时目录与锁，退出 0。
   8. **任何一步失败/中断**：`EXIT` trap 清理临时目录、释放本进程持有的锁；若 key 已 rename 但 DB 未发布，则恢复旧 key（若之前有）或删除新 key，保证「完全不生效」。错误日志 `失败（exit=N）：已清理临时目录与种子锁并回滚未发布密钥；目标库未被写入…`。
4. **已有库与密钥检查**（每次启动）：
   - DB 存在且 key 存在：必须是普通文件、uid 10001 可读、恰好 32 字节；否则拒绝启动（不覆盖现有 key）。进入服务后与 DB 配对错误会在运行时解密时报错，请用同一份备份恢复 DB+key。
   - DB 存在但 key 缺失：库内 `enc>0` → **拒绝启动**（不生成新 key）；`enc==0`（明文/空库）→ 允许启动，服务生成新 key 并迁移明文。DB 存在但不可读/不是 SQLite → 拒绝并提示修复属主。

### 4.3 manifest 生成与使用

```bash
# 在种子所在主机上生成清单（与真实种子同目录；清单本身不含秘密）
( cd /srv/data2x-seed && sha256sum data2x.db .d2xkey > SHA256SUMS )
# 典型只读挂载（compose 示例）：
#   - /srv/data2x-seed:/seed:ro
# 环境：
#   DATA2X_SEED_MANIFEST=/seed/SHA256SUMS
#   DATA2X_SEED_REQUIRE_MANIFEST=1        # 生产建议：无清单不导入
```
清单按 basename 匹配（也支持绝对路径条目）；`DATA2X_SEED_DB`/`DATA2X_SEED_KEY` 改名时按实际 basename 生成清单。种子目录权限示例：目录 0555，`data2x.db` 0444、`.d2xkey` 0400 属主 10001（只读挂载；key 需要 uid 10001 可读）。

### 4.4 失败矩阵（期望行为）

| 场景 | 结果 | 目标 DB / key |
|---|---|---|
| 种子不是 SQLite / 空/损坏 | 拒绝，`种子库不是可检查的 SQLite` | 不写 |
| 种子含 `enc:` 且无 key | 拒绝，`含 N 个加密凭据…但缺少种子密钥` | 不写、不生成新 key |
| 种子 key 不是 32 字节 / 不可读 / 非普通文件 | 拒绝 | 不写 |
| manifest 哈希不符 / 缺条目 / 缺 manifest 且强制要求 | 拒绝 | 不写 |
| 目标库已存在 | 跳过导入；不覆盖；清残留锁/临时目录 | 保留原库 |
| 已有库缺 key 且含 `enc:` | 拒绝启动 | 保留原库与旧密文，不生成新 key |
| 已有库缺 key 但 `enc=0` | 允许启动；服务生成 key 并迁移明文 | 服务接管 |
| 成功导入 | 原子发布 key → DB；打 `种子导入完成` | 两者齐全 |
| 发布 DB 前失败（如 rename 错误） | trap 回滚 key；清理临时目录/锁 | 不生效 |
| 并发两个容器同时首次启动 | 一把 `.seed.lock`；一个导入，另一个等目标库出现后跳过（或超时退出，重启重试） | 一致 |
| SIGKILL 残留锁 | 同机 owner PID 已死或锁龄超阈值 → 清理；跨容器按锁龄（默认 120s） | 下次重试 |

> 限制：若一次导入本身超过 `DATA2X_SEED_LOCK_STALE_SECONDS` 且等待方在另一个容器（无法看 PID），等待方可能误判陈旧锁；超大种子请调大该值。`sync` 降低落盘顺序风险，但不构成对掉电语义的正式证明。

### 4.5 自测

`docker/selftest_seed.sh` 用**合成 SQLite + 临时随机测试密钥**覆盖：缺 key 加密种子、错误 sha256、成功导入（先 key 后 DB、内容哈希）、无 manifest、REQUIRE_MANIFEST、明文种子无 key、同机/跨容器陈旧锁、已有库缺 key 拒绝、已有库不覆盖、非 SQLite seed、错误 key 长度；以及 entrypoint cron 角色矩阵、`cron-run.sh` flock 并发 skip/退出码、`scheduler.py` 解析/leader 锁/跨分钟 tick。不读真实 seed、不联网，只写 `/tmp`，可在默认非 root 镜像内跑：

```bash
docker run --rm --entrypoint bash \
  -v "$PWD/docker/selftest_seed.sh:/selftest.sh:ro" \
  data2x:0.12.9-hardened /selftest.sh
# 跳过约 1 分钟实时 tick：
#   docker run --rm --entrypoint bash -e DATA2X_SELFTEST_SKIP_LIVE=1 -v "$PWD/docker/selftest_seed.sh:/selftest.sh:ro" data2x:0.12.9-hardened /selftest.sh
```

---

## 5. 非 root 运行与升级时的数据属主（P2-10）

### 5.1 镜像/编排

- 镜像：`groupadd --gid 10001 data2x`、`useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin data2x`；`mkdir -p /data/{runs,.locks,dbt,backups} && chown -R 10001:10001 /data && chmod 755 /data`；`USER 10001:10001`。
- `docker-compose.yml`：`user: "10001:10001"`；`docker-compose.split.yml` via `x-common` 同上；quadlet 各 `.container`：`User=10001:10001`。
- named volume 首次创建时 Docker 用镜像内 `/data` 目录的属主/权限初始化空卷（→ `10001:10001`、755），所以「空卷 + named volume」开箱可用。**bind mount 不继承**，必须 `chown -R 10001:10001 <宿主目录>`。
- uid 10001 在镜像内有 `/etc/passwd` 条目（`data2x`）；宿主上不要求同名用户，只需数字 uid/gid 10001 对目录可读写。
- entrypoint 启动前 `[ -w "$DB_DIR" ]`、已有 DB/key 可读性检查失败时给出明确修复提示，而不是 `wc: Permission denied` 或生成新 key 覆盖。

### 5.2 从旧 root 镜像升级：卷/目录属主修复

旧镜像默认 root，多数已有 named volume 的 `data2x.db`、`.d2xkey`、`runs/`、`backups/`、`dbt/` 都是 root 属主（key/DB 可能是 0600）。升级前先停旧容器并**备份**（见 §6.1），然后做一次性的属主修复：

```bash
# 1) 停服务（不要加 -v）
docker compose -f docker-compose.split.yml down
# 2) 单容器（all）：卷名通常是 data2x_data2x-data，以 docker volume ls 为准
docker run --rm --user 0 --entrypoint chown -v data2x-data:/data "$IMG" -R 10001:10001 /data
#    拆分布署（按实际存在的卷执行；卷名以 docker volume ls 为准）：
for v in data2x-data data2x-dbt data2x-backups; do
  docker volume inspect "$v" >/dev/null 2>&1 && \
  docker run --rm --user 0 --entrypoint chown -v "$v:/data" "$IMG" -R 10001:10001 /data
done
# 3) 或绑定挂载的宿主目录：
#    sudo chown -R 10001:10001 /srv/data2x /srv/data2x-dbt /srv/data2x-backups
# 4) 启动新镜像，确认日志：
docker compose -f docker-compose.split.yml up -d
docker logs d2x-control 2>&1 | grep -E '\[entrypoint\]|错误|初始化|密钥检查'
```

- **只 chown，不 chmod -R 777**：`data2x.db` 600/640、`.d2xkey` 600、目录 700/750 均可；关键是属主为 `10001:10001`。不要删除 `.d2xkey` 或数据库来「让启动通过」。
- 若 `.verify_creds.json` 放在 `/data`，属主改 `10001:10001`、mode `0600`（脚本以 10001 读写）。
- 旧版本若把 cron 作为 root 跑并生成 `verify-*.log` / `refresh_snaps-*.log`（root 属主），`chown -R` 一并修好；否则调度器（10001）写入会失败。`chown` 前确认这些日志不含你需要保留的 ACL/特殊扩展属性（普通日志无）。
- 旧 `Dockerfile`/镜像若写过 `/app` 下运行期文件（不应有），重建镜像是干净层，不受影响。

### 5.3 卷与绑定挂载的「最小挂载」清单（详见 §2/§6 与 quadlet README）

拆分布局：

| 服务（role） | `/data`（data2x-data：DB/.d2xkey/logs/runs/.locks） | `/data/dbt`（data2x-dbt） | `/data/backups`（data2x-backups） |
|---|---|---|---|
| `control` | ✅ 共享 | ❌ | ✅ 仅 control |
| `modeling` | ✅ 共享 | ✅ 仅 modeling | ❌ |
| `executor` / `notify` / `dataapi` | ✅ 共享 | ❌ | ❌ |
| 单体 `all`（docker-compose.yml） | ✅ 唯一的 `data2x-data`，dbt/backups 都在同一卷内 | 同左 | 同左 |

说明：

- **所有角色**启动时都会调用 `crypto::init`（Rust 侧行为，本组未改），因此 `.d2xkey` 必须对每个角色可读——也就是 `.d2xkey` 所在的 `/data` 必须挂给所有角色。这是为什么不能把「最小挂载」理解成「只给 control 挂 .d2xkey」。
- 「dbt/backups 单独卷」只是**缩小误写/误挂载面**：DB、`.d2xkey`、运行日志仍在共享 `data2x-data`，五个容器依然处在**同一信任域**；任一角色进程被攻破或有权限读该卷，就能读库和密钥。真正的隔离需要分主机/分数据库/外部密钥服务；dbt 建模由管理员编写，可执行任意 SQL，本身不是弱信任组件。
- 单容器 all 无法拆分 dbt/backups 卷（一个 `/data`），仍属于完全共享；只有拆分布局才有独立卷。

---

## 6. 升级、备份、单容器 ↔ 拆分迁移与回滚

### 6.1 升级前备份（两种模式都适用）

```bash
docker compose -f docker-compose.split.yml stop control executor notify dataapi modeling 2>/dev/null || \
  docker compose stop data2x
# 关键：DB 与 .d2xkey 必须成对备份；只拷其中一个等于没有备份
TS=$(date +%Y%m%d-%H%M%S)
mkdir -p "backup-$TS"
docker run --rm --user 0 --entrypoint bash \
  -v data2x-data:/data:ro -v "$PWD/backup-$TS:/backup" data2x:0.12.9-hardened \
  -c 'cp -a /data/data2x.db /data/.d2xkey /data/verify-*.log /data/refresh_snaps-*.log /data/.verify_creds.json /backup/ 2>/dev/null || true; ls -la /backup'
chmod -R go-rwx "backup-$TS"     # 备份含密钥，按机密保管
```
- 最稳妥的是停写后备份（上面先 stop）；在线备份可能拿到 WAL 中段，请用应用的备份接口或确保停写。`docker-compose.yml` 单容器的卷名通常是 `data2x_data2x-data`，拆分是固定名 `data2x-data`；先 `docker volume ls | grep data2x` 核对。
- 备份/恢复含 `backups/` 历史备份目录（如需要）与 `/data/.verify_creds.json`。**不要把真实备份目录、种子或密钥提交到仓库**（`.gitignore`/`.dockerignore` 已排除同类文件名）。
- 恢复时成对恢复 DB + `.d2xkey` 并 `chown -R 10001:10001`；只有 DB 无 key 会被 entrypoint 拒绝（若库含密文）。

### 6.2 从单容器 all 迁到拆分（卷名不同！）

单容器 `docker-compose.yml` 的卷是 compose 隐式名（默认项目目录 `data2x` → `data2x_data2x-data`，以 `docker volume ls` 为准）；拆分是固定名 `data2x-data` + `data2x-dbt` + `data2x-backups`。直接执行 `-f docker-compose.split.yml up` 会创建一个**空的新卷**，看起来像「数据丢了」。迁移步骤：

```bash
# 0) 记录源卷名并备份（§6.1 用真实源卷名）
docker compose down                                   # 停单容器，不删卷
SRC=$(docker volume ls -q | grep -E 'data2x.*data2x-data$' | head -1)
echo "SRC=$SRC"                                        # 例如 data2x_data2x-data

# 1) 建目标卷并复制（源只读；复制后把属主改成 10001）
docker volume create data2x-data
docker run --rm --user 0 --entrypoint bash \
  -v "$SRC":/from:ro -v data2x-data:/to data2x:0.12.9-hardened \
  -c 'cp -a /from/. /to/ && chown -R 10001:10001 /to'

# 2) 拆出 dbt 与 backups（仅拆分后对应服务需要；旧卷里它们在 /data/dbt、/data/backups）
docker volume create data2x-dbt
docker volume create data2x-backups
docker run --rm --user 0 --entrypoint bash \
  -v "$SRC":/from:ro -v data2x-dbt:/dbt -v data2x-backups:/backups data2x:0.12.9-hardened \
  -c 'cp -a /from/dbt/. /dbt/ 2>/dev/null || true; cp -a /from/backups/. /backups/ 2>/dev/null || true; chown -R 10001:10001 /dbt /backups'
```
（若源卷里没有 `dbt/` 或 `backups/`，`cp` 被 `|| true` 吞掉后目标为空目录即可；首次启动 modeling 会 init dbt 工程。）

3. 准备环境变量后启动拆分配置（五个服务必须同一个 `DATA2X_INTERNAL_TOKEN`；`DATA2X_ADMIN_PASSWORD`、cron 所需 `DATA2X_DORIS_*` 只在 control；`DATA2X_ENABLE_CRON` 默认 auto）：
```bash
export DATA2X_INTERNAL_TOKEN="$(openssl rand -hex 32)"   # 已有部署请沿用原 token，避免其它调用方 401
export DATA2X_ADMIN_PASSWORD='…'                          # 已有部署沿用原口令或不设
export DATA2X_DORIS_HOST='…' DATA2X_DORIS_USER='…' DATA2X_DORIS_PASSWORD='…'   # control 的 cron；按需
docker compose -f docker-compose.split.yml up -d
docker compose -f docker-compose.split.yml ps
curl -fsS http://127.0.0.1:8787/api/health
docker logs d2x-control 2>&1 | grep -E '\[entrypoint\]|\[cron\]|cron 启动|cron disabled|错误'
```
4. 核对：control 有 `cron enabled role=control` 与 `[cron] 启动：role=control`；executor/notify/dataapi/modeling 只有 `cron disabled role=… reason=role-not-owner`；五个服务都是 uid 10001（`docker compose -f … exec control id`）；`/data/data2x.db` 大小/哈希合理；旧卷仍保留，确认稳定后再清理（`docker volume rm "$SRC"`，先备份）。

单容器侧的 `DATA2X_DBT_DIR=/data/dbt`、`DATA2X_WORK=/data/runs` 等路径在拆分后保持一致（`/data` 根内）；`/data/dbt` 与 `/data/backups` 在 `data2x-data` 里仍可能有旧副本，但被独立卷覆盖挂载，不再使用，可后续清理。

### 6.3 从拆分布局回退单容器（all）

- 回退镜像前先停拆分五服务（`docker compose -f docker-compose.split.yml down`）；同样不要 `-v`。
- 若回退期间不产生新写入、只是回退镜像版本：旧单容器卷（`$SRC`）仍在，直接 `docker compose up -d` 旧镜像即可。
- 若拆分上线后已有新数据：回退前用 `data2x-data` 当前内容恢复/覆盖旧卷（或让旧容器改用 `data2x-data` 卷），并 `chown -R 10001:10001`（新镜像）或 `0:0`（旧 root 镜像）。更稳的回退是**成对恢复 §6.1 的 DB+key 备份**，因为新版本二进制可能已做不可逆的 schema 迁移；不要假设旧二进制能读新库。回退命令（恢复备份示例）：
```bash
# 仅示意：确认目标卷后执行；先停所有写入方
docker run --rm --user 0 --entrypoint bash \
  -v "$SRC":/to -v "$PWD/backup-<TS>":/backup:ro data2x:0.12.9-hardened \
  -c 'cp -a /backup/data2x.db /backup/.d2xkey /to/ && chown -R 10001:10001 /to'
```
- 拆分部署内部回滚到上一份 **应用版本**：保留卷，停服务后把 `image:`/quadlet `Image=` 改回上一固定 tag 再起；同样先备份 DB+key，并确认版本兼容性。

### 6.4 Quadlet（systemd 原生）升级要点

完整安装/升级/回退见 `docker/quadlet/README.md`：目录 `/data/data2x`、`/data/data2x-dbt`、`/data/data2x-backups` 由运维创建并 `chown 10001:10001`；unit 里 `User=10001:10001`、`Image=` 改成实际构建的固定 tag（仓库默认写 `data2x:latest`，生产建议固定版本如 `data2x:0.12.9-hardened`）；`/etc/data2x/internal.env` 为 root-only（0600）环境文件，含 `DATA2X_INTERNAL_TOKEN`、可选 `DATA2X_ADMIN_PASSWORD`、cron 的 `DATA2X_DORIS_*`/`DATA2X_USER`/`DATA2X_PASSWORD`。注意五单元目前共用同一个 `EnvironmentFile` 是便利折中；更严格时给非 control 单元单独的 env 文件，仅 control 含 Doris/平台凭据。`systemctl daemon-reload && systemctl restart d2x.target` 后按 §8-E 查日志与属主。quadlet 未在真实 systemd 主机验证（§7）。

### 6.5 回滚旧镜像时特别注意

- 新镜像默认 uid 10001、旧镜像默认 root：旧 root 镜像读 10001 属主的文件没问题；反过来不行（本 §5.2 的 chown 是单向升级，回滚无需 chown 回 root）。
- 旧镜像带 Debian cron，会按旧行为运行（可能在每个容器都跑 cron）；回滚只作为应急，仍需尽快重新升级并确保只有一个 control/all 负责调度。
- 不要删除新卷/旧卷；不要把 `.d2xkey` 与 DB 分开恢复；不要在日志或工单里贴 key/种子内容。

---

## 7. 未验证边界与已知限制

1. **quadlet/systemd 未在真实主机验证**：本机是 Windows Docker Desktop，无 systemd；`.container`/`.network`/`.target` 只做了静态检查与 README 校对，未 `systemctl start`，未验证 SELinux `:Z` 重标与 `/etc/data2x/internal.env` 的 systemd 加载行为。上线前按 `docker/quadlet/README.md` 与 §8-G 在目标主机人工验收。
2. **CI 之外未跑完整 E2E**：`scripts/e2e/**`、`.github/**`、`docs/ci.md`、`docs/E2E*.md` 由 ci-e2e-dev 维护，本组未修改也未运行完整 E2E 套件；本组只保证 `docker compose config`、镜像构建、镜像扫描、entrypoint/scheduler/seed 自测与真实镜像的角色日志/启动冒烟（见 §9）。CI 构建环境（Linux runner、npm/pip 网络）未在本机复现。
3. **镜像标签非固定 digest**：`FROM rust:1-bookworm`、`node:22-bookworm-slim`、`debian:bookworm-slim` 是浮动 tag，上游更新会导致重建产物漂移；生产应将最终镜像固定 tag/digest 并留存 SBOM/来源。未做多架构（仅 linux/amd64）构建验证。
4. **容器隔离仍有限**：只做了非 root + 最小卷挂载。未启用 `read_only: true` rootfs、`cap_drop: ALL`、`no-new-privileges`、自定义 seccomp/AppArmor；`/data` 共享卷仍是同一信任域（§5.3）。Docker socket 未挂载到容器；镜像内无 `cron`，但主服务/模型脚本本身仍以 10001 权限运行时拥有对 `/data` 的读写。dbt 建模可执行任意 SQL 的信任假设未变。
5. **自定义调度器不是完整 cron**：不支持 `@reboot`、月份/星期名、`%`；不补偿容器停机期间错过的任务；`scheduler.py` 若因 crontab 配置错误退出，entrypoint 只打警告，主服务继续（未自动重启调度器）；调度器是 entrypoint 后台子进程、随后 `exec` 主服务，`docker stop` 的 SIGTERM 不会显式转发给调度器，宽限期后由运行时统一终止——在跑任务可能被中断，依赖 `flock` 与任务幂等。未做高并发/长时稳定性压测。
6. **cron 业务脚本未连接真实数据源验证**：`tools-runtime/` 的 7 个脚本仅做了脱敏静态检查、Python 语法编译、缺配置 fail-closed 冒烟；未连接真实 Doris/SAPDATA，未验证 `verify_sync.py --sync`、`refresh_snaps.py`、`refresh_table.py` 的真实 SQL/接口行为与告警送达。它们的行为应与旧 `tools/` 版本保持等价（只改配置来源），但仍需在测试环境用只读账号先验收。
7. **seed 导入**：自测用合成 SQLite（含人工 `enc:v1:` 标记与随机 32 字节 key），未使用真实 seed；「明文种子 → 服务自动加密迁移」由 Rust `crypto::init` 负责，本组未单独做迁移后读回验证；跨主机时钟偏差/长时间导入超过 `DATA2X_SEED_LOCK_STALE_SECONDS` 可能误清锁；断电级原子性未证明（`sync` 只降低风险）。旧库升级时「DB/key 配对性」只能运行时解密验证，entrypoint 只验证长度与可读性。
8. **非 root 属主继承**：仅在 Docker Desktop 29.9.2 Linux 引擎验证 named volume 空卷初始化；rootless Docker、Podman、Kubernetes 的 `fsGroup` 语义不同，需按平台验证；bind mount 的 `chown` 需真实 Linux 主机按 §5.2 验收（本机未做 Linux 宿主 chown 实测）。旧卷属主修复（§5.2）命令未用生产数据实测。
9. **secret 扫描是启发式**：只看最终 rootfs（不看镜像历史层中删除的文件、不解析二进制/压缩包/加密内容），模式有限（不能发现任意格式自研凭据或编码后的秘密），白名单目录跳过 `.pem` 文件名（但公开 CA 内容仍扫私钥头）。它不能代替 `git grep`、代码评审、凭据轮换和外部扫描器（trivy/gitleaks 等）。本机未跑 gitleaks/trivy。
10. **本地敏感文件**：`docker/*_14059.py`、`deploy_*`、`ssh_exec.py`、`remote_recon.py`、`backup_script.py`、`docker/linux-out/` 等仍留在开发者本地且被 `.gitignore` 忽略，本组未删除、未提交；验证过它们不在镜像/构建上下文。仓库历史中若曾跟踪过敏感文件，本组未改历史，需另行评估轮换与清理。
11. **Docker 构建网络**：本机首次构建两次因 Docker Hub token 连接被重置（`failed to fetch anonymous token … node:22-bookworm-slim … wsarecv: An existing connection was forcibly closed`）失败，`docker pull node:22-bookworm-slim` 后重试成功（见 §9）；CI/其他网络若拉不到 Docker Hub 需配置镜像或预拉基础镜像。构建时 BuildKit 警告 PATH 无 git（仅影响 VCS 元数据，不影响构建产物）。
12. **未验证 `DATA2X_ENABLE_CRON=on` 在真实控制面触发业务任务的运行结果**：§9 的冒烟只覆盖启动/日志与角色拒绝，无法替代 04:00 实际对账/刷快照验收（需在测试环境等待或用临时 crontab 演练）。

---

## 8. 人工验收命令

以下以 `IMG=data2x:0.12.9-hardened` 为例（构建后自行替换）。所有验证不需要真实种子/生产凭据；带 `...` 的为占位符，不要执行成真实值。

### A. 构建（清洁上下文）

```bash
docker build --progress=plain -t "$IMG" .
# 预期末行：naming to docker.io/library/<tag> … done；失败时保留完整日志
```

### B. 镜像元数据与文件系统

```bash
docker image inspect "$IMG" --format 'User={{.Config.User}}'
# 期望 User=10001:10001
docker image inspect "$IMG" --format '{{range .Config.Env}}{{println .}}{{end}}' | grep -E 'TOKEN|PASSWORD|DORIS|ENABLE_CRON' || true
# 期望：DATA2X_ENABLE_CRON=auto（无凭据/内网主机值）
docker run --rm --entrypoint id "$IMG"
# 期望 uid=10001(data2x) gid=10001(data2x)
docker run --rm --entrypoint bash "$IMG" -c '
  set -e
  test ! -e /app/tools; test ! -e /app/docker; ! command -v cron
  ls -la /app/tools-runtime
  ls -ld /data /data/runs /data/.locks /data/dbt /data/backups
  test -s /app/web/dist/index.html && echo "web dist ok"
  test -x /app/venv/bin/dbt && echo "dbt ok"
  python3 --version; echo "has flock: $(command -v flock)"'
```
期望：`/app/tools-runtime` 恰为 7 个脚本；`/data` 及 4 个子目录 `10001:10001`、`/data` 755；没有 `/app/tools`、`/app/docker` 与 `cron`。

### C. 镜像 secret 扫描（Linux / macOS / Git Bash）

```bash
docker/scan-image-secrets.sh "$IMG"        # 退出码 0 才通过；会先 inspect 再容器内扫描
```
在纯 Windows PowerShell 没有 bash 时，至少执行容器内部分（等价逻辑）：
```powershell
docker run --rm --user 0 --entrypoint bash -i "$IMG" -s -- --inside < docker\scan-image-secrets.sh
```
并手工核对 B 中的 `Config.User`/`Config.Env`。

### D. 部署加固自测（合成数据）

```bash
docker run --rm --entrypoint bash -v "$PWD/docker/selftest_seed.sh:/selftest.sh:ro" "$IMG" /selftest.sh
# 期望末尾：PASS=N FAIL=0；无真实 seed、不改仓库
```
Windows Git Bash 下 `$PWD` 形如 `/e/SW Upload/...`，Docker Desktop 可识别；若路径含空格失败，可用 `MSYS_NO_PATHCONV=1 docker run ... -v "E:/SW Upload/DATA2X Project/data2x/docker/selftest_seed.sh:/selftest.sh:ro"`。

### E. 角色/非 root/cron 冒烟（真实入口，一次性容器）

```bash
TOK="$(openssl rand -hex 32)"; ADM="$(openssl rand -hex 16)"
# 1) control 默认 auto：应出现 enabled/owner、cron 启动、[control] cron 启动；服务健康
docker run -d --rm --name d2x-smoke-control -e DATA2X_SERVICE=control \
  -e DATA2X_INTERNAL_TOKEN="$TOK" -e DATA2X_ADMIN_PASSWORD="$ADM" \
  -e DATA2X_ENABLE_CRON=auto "$IMG"
sleep 4
docker logs d2x-smoke-control 2>&1 | grep -E 'cron|初始化|启动主服务|错误' | head -20
docker exec d2x-smoke-control id -u; docker exec d2x-smoke-control id -g      # 期望 10001 / 10001
docker rm -f d2x-smoke-control

# 2) executor 即使 on 也必须拒绝：应只有 cron disabled … role-not-owner / 不承载调度器
docker run -d --rm --name d2x-smoke-exec -e DATA2X_SERVICE=executor \
  -e DATA2X_INTERNAL_TOKEN="$TOK" -e DATA2X_ENABLE_CRON=on "$IMG"
sleep 3
docker logs d2x-smoke-exec 2>&1 | grep -E 'cron|启动主服务' | head -20
docker rm -f d2x-smoke-exec

# 3) control + off：不启动调度器
docker run -d --rm --name d2x-smoke-off -e DATA2X_SERVICE=control \
  -e DATA2X_INTERNAL_TOKEN="$TOK" -e DATA2X_ADMIN_PASSWORD="$ADM" -e DATA2X_ENABLE_CRON=off "$IMG"
sleep 4
docker logs d2x-smoke-off 2>&1 | grep -E 'cron' | head -20
docker rm -f d2x-smoke-off
```
（真实 control 第一次启动会在匿名 `/data` 生成库与 key；容器 `--rm` 后丢弃，不接触生产数据。若 8787 端口被占用，这些命令未发布宿主端口，不受影响。`DATA2X_INTERNAL_TOKEN` 是随机测试值，不是生产凭据。）

### F. 种子导入验收（用真实种子的测试环境；别在仓库目录放置 seed）

```bash
# 1) 准备真实 seed 目录（权限：目录 0555，db 0444，key 0400 属主 10001）
#    生成 SHA256SUMS 见 §4.3；确认目录在仓库和构建上下文之外
# 2) 用空卷 + 真实只读种子启动一次性容器（默认 DATA2X_SERVICE=all，含 API/调度器，不发布宿主端口）：
docker volume create d2x-seed-accept
docker run -d --rm --name d2x-seed-check \
  -v d2x-seed-accept:/data -v /srv/data2x-seed:/seed:ro \
  -e DATA2X_INTERNAL_TOKEN="$(openssl rand -hex 32)" \
  -e DATA2X_ADMIN_PASSWORD="$(openssl rand -hex 16)" \
  -e DATA2X_SEED_MANIFEST=/seed/SHA256SUMS -e DATA2X_SEED_REQUIRE_MANIFEST=1 \
  "$IMG"
sleep 5
docker logs d2x-seed-check 2>&1 | grep -E '种子|seed|manifest|密钥检查|初始化|cron' | head -30
docker rm -f d2x-seed-check
```
也可把种子目录挂到 control（或单容器）后 `up -d`，同样看以下日志与文件：
```bash
docker logs <container> 2>&1 | grep -E '种子|seed|manifest|密钥检查|初始化|错误'
docker run --rm --user 0 --entrypoint bash -v <卷>:/data "$IMG" \
  -c 'ls -la /data /data/.d2xkey /data/data2x.db; test ! -e /data/.seed.lock && echo lock-clean; ls -d /data/.seed.tmp.* 2>/dev/null || echo tmp-clean'
```
期望成功日志含 `种子导入完成`、`密钥检查通过`（加密种子），`lock-clean`、`tmp-clean`；目标库 sha256 与种子一致（`sha256sum /data/data2x.db` 对 manifest）。失败样例按 §4.4 在临时目录构造（或直接看自测）。验收后清理：`docker volume rm d2x-seed-accept`（确认其中只是测试数据且已另行备份后再删）。

### G. Compose 与 Quadlet 静态检查

```bash
# 拆分需要必填 token；仅在当前 shell 临时设置占位值，不要写进 .env 提交
DATA2X_INTERNAL_TOKEN="$(openssl rand -hex 32)" \
  docker compose -f docker-compose.split.yml config --quiet
DATA2X_INTERNAL_TOKEN="$(openssl rand -hex 32)" \
  docker compose -f docker-compose.split.yml -f docker-compose.split.dev.yml config --quiet
docker compose -f docker-compose.yml config --quiet
docker compose -f docker-compose.yml -f docker-compose.dev.yml config --quiet
# 注：dev 文件是 override，必须与基础文件合起来用；单跑 `-f docker-compose.dev.yml config` 会报无 image/build（预期）。
DATA2X_INTERNAL_TOKEN=x DATA2X_ADMIN_PASSWORD=x \
  docker compose -f docker-compose.split.yml config | grep -E 'DATA2X_ENABLE_CRON|user:|source: data2x-(dbt|backups)|DATA2X_DORIS_HOST'
```
期望拆分输出：5 个服务 `user: 10001:10001`；control 有 `source: data2x-backups`，modeling 有 `source: data2x-dbt`，其他服务只有 `data2x-data`；`DATA2X_ENABLE_CRON: auto`（默认）；`DATA2X_DORIS_*` 只出现在 control。

```bash
grep -nE '^(User|Image|Volume|Environment|ExecStart)=' docker/quadlet/*.container
# 期望：全部 User=10001:10001；control 挂 data2x-backups；modeling 挂 data2x-dbt；全部挂 data2x-data
grep -nE '^\s*User=' docker-compose*.yml
```
（quadlet 的 `systemd-analyze verify`/起停只在目标 Linux 主机做，见 §7.1。）

### H. 属主失败提示（可选，模拟旧卷）

```bash
# 用 root 在一次性卷里造 root 属主的假 DB/key，然后以 10001 启动应看到明确 chown 提示且不改文件
docker volume create d2x-owner-test
docker run --rm --user 0 --entrypoint bash -v d2x-owner-test:/data "$IMG" -c \
  'head -c 32 /dev/urandom > /data/.d2xkey; chmod 600 /data/.d2xkey; printf "SQLite format 3\0" > /data/data2x.db; chown -R 0:0 /data'
docker run --rm -e DATA2X_INTERNAL_TOKEN=x --entrypoint /usr/local/bin/entrypoint.sh \
  -v d2x-owner-test:/data "$IMG" 2>&1 | head -5
# 期望：错误：目标库 /data/data2x.db 存在但当前用户（uid=10001 …）不可读；…请先 chown -R 10001:10001 …
# 修复后（chown 卷）再启动应通过属主/密钥检查（假 DB 会在服务侧解析失败，这是预期）
docker run --rm --user 0 --entrypoint chown -v d2x-owner-test:/data -R 10001:10001 /data
docker volume rm d2x-owner-test
```

---

## 9. 本次实测记录（2026-12-16，Windows + Docker Desktop 29.9.2）

> 以下为本机真实执行的命令与结果摘要；完整构建日志在 `%TEMP%\data2x-build-hardened.log`、`%TEMP%\data2x-build-hardened-2.log`、`%TEMP%\data2x-build-hardened-3.log`（不进仓库）。未执行的项见 §7 与 §9.6。

### 9.1 镜像构建（clean 上下文，无宿主机 cargo/Node）

- 环境：Windows + Docker Desktop 29.9.2（Linux 容器）；工作目录仓库根 `data2x/`。
- 共构建 3 次，**最终交付为第 3 次**（均由 `docker build --progress=plain -t data2x:latest .` 从 clean 上下文构建，无宿主机 cargo/Node 参与）：
  - 第 1 次（约 02:33–03:06）：**rc=0**，约 34 分钟（builder 步 1833.5s，导出 179.7s）；该次上下文（开始构建时快照）的 `Dockerfile` 的 web-builder 阶段、`USER 10001:10001`、`tools-runtime` 都已在其中，但**不含**之后才落盘的 `docker/entrypoint.sh` 小修与 `_d2x_doris.py` 去 IP 修改。
  - 第 2 次（03:25:42 启动，耗时 1681s）：修正上述两处后的重建，**rc=0**（builder 步 1627.0s，导出 18.7s）；image ID `sha256:04d7019109b8164f5f89bd74714dcf65f8b9193bff5ec079a2de289811b55383`，`Created=2026-12-15T19:52:43Z`，`Size=920357286`。该镜像产出于 03:25 源码快照，之后 Rust 源树又有变化，**已不是当前树的最终交付**（仅作为 §9.4 首轮角色矩阵与历史记录）。
  - 第 3 次（**最终**，2026-12-16 04:06:32–04:34:02）：在 03:25 之后的 Rust 变更（`db.rs` 的 `ensure_wal_mode` 内存库分支、`engine/resource.rs`、`api/dataapi.rs` 测试修复、`cargo fmt` 全量格式化等）全部落盘后，从**当前工作树**重新 clean-context 构建 → **rc=0**，耗时 **1650s**（builder 步 1598.4s，导出 22.3s）：
    - `data2x:latest` 镜像 ID：`sha256:941eba659e06c7e0e8c4e7a33f5ce9409c8e262aaaa1976046e0acf473d75d9a`；`Created=2026-12-15T20:33:36.630875889Z`；`User=10001:10001`；`Size=920357285` bytes。
    - 一致性核对：构建开始于 04:06:32；04:40:53 对 `git ls-files` + 未跟踪非忽略文件中属于镜像上下文的生产路径（`crates/`、`docker/`、`tools-runtime/`、`web/`、`Dockerfile`、`.dockerignore`、`Cargo.toml`、`Cargo.lock`）做 mtime 检查 → **NONE**（没有文件在 04:06:32 之后被修改）。因此该镜像对应 04:06:32 时当前工作树的生产文件；若之后生产文件再变仍需重建。
    - 构建日志末尾同样只有 `WARNING: current commit information was not captured by the build: git was not found in the system`（BuildKit provenance 取不到 git 信息，不影响镜像产物）。
  - 前端 `web-builder` 阶段在三次构建中都执行 `npm ci && npm run build` 与 dist 内容门禁；未使用本地 `web/dist`。
- 未执行：`--no-cache` 从零重建、断网构建、构建期间只读根文件系统验证；见 §9.6。

### 9.2 镜像静态验收与 secret scan

| 命令 | 实际结果 |
|---|---|
| `docker run --rm --entrypoint id data2x:latest` | `uid=10001(data2x) gid=10001(data2x) groups=10001(data2x)`（最终镜像实测） |
| `docker run --rm --entrypoint bash data2x:latest -c 'ls -ld /data /data/dbt /data/backups /data/.locks /data/runs; ...'` | `/data`、`/data/runs`、`/data/.locks`、`/data/backups`、`/data/dbt` 均存在、`drwxr-xr-x data2x data2x`；`/app` 下只有 `bin tools-runtime venv web`（**没有 `/app/tools`**）；`/app/tools-runtime` 恰好 7 个白名单脚本；`/app/web/dist` 有 `index.html` 与 `assets`；无 `cron`/`crond` 可执行文件；`/etc/data2x/crontab` 25 行 |
| `docker run --rm --entrypoint bash data2x:latest -c 'grep -c ... /usr/local/bin/entrypoint.sh; grep -c ... /app/tools-runtime/_d2x_doris.py'` | entrypoint 含「存在但当前用户」校验 3 处、含布尔别名分支；entrypoint 中 `enc:v1:` 字面量 **0** 处；`_d2x_doris.py` 中 `192.168.140.` **0** 处 |
| `bash docker/scan-image-secrets.sh data2x:latest`（Git Bash，最终镜像） | **rc=0；PASS=31，FAIL=0**；`[scan] 容器内扫描 PASS（0 项失败）`、`[scan] 镜像扫描 PASS: data2x:latest（0 项失败）`。7 个白名单脚本、无禁用文件（.env/.d2xkey/DB/14059/私钥等）；private-key / enc:v1: / 内网 IP / inline token / inline password / cloud token 六类内容扫描全部无命中；`/data` 属主 10001:10001、755、无预置文件 |

**首跑 scan 的 2 项 FAIL 与处理（真实记录，不隐藏）**：
1. `tools-runtime/_d2x_doris.py` 顶部 docstring 仍写着旧内网 IP `192.168.140.57` → 规则 `internal-ip(192.168.140.*)` 命中（**真实残留**）。已把该句改为「内网 Doris 主机、默认账号（root）与空口令」，源码与最终镜像均无该 IP。
2. `/usr/local/bin/entrypoint.sh` 的两条日志文案里出现字面量 `enc:v1:` → 规则 `encrypted-credential(enc:v1:)` 命中（**误报**：只是说明文字，不是密文）。已把日志文案改成「加密格式」，源码与最终镜像均不含该字面量；扫描规则本身未放宽。
重建后 scan 为上面的 31 PASS / 0 FAIL。

### 9.3 容器自测（`docker/selftest_seed.sh`）

```bash
docker run --rm --entrypoint bash \
  -v "E:/SW Upload/DATA2X Project/data2x/docker/selftest_seed.sh:/selftest.sh:ro" \
  data2x:latest /selftest.sh
```

- **最终镜像结果：rc=0，通过 124，失败 0**（`全部通过`）。覆盖：P2-11 缺 key 加密种子拒绝、坏 sha256、好 manifest 成功导入（key 先 DB 后）、无 manifest、REQUIRE_MANIFEST、无加密凭据的明文种子、同机与跨容器陈旧锁清理、已有库缺 key 拒绝、已有库不覆盖并清残留、非 SQLite seed、错 key 长度；P1-02 entrypoint 角色闸门全矩阵（all/control/executor/modeling/notify/dataapi × auto/on/off、未知角色、无 enabled 日志）；cron-run 正常执行/退出码透传/非法任务名拒绝/同名并发 flock skip（第二条命令未执行、不产生越界文件）；scheduler 真实 crontab 解析与字段边界、非法 crontab exit 2、leader 锁唯一、真实跨分钟 tick 经 cron-run 写入 tick 文件并生成任务锁。
- 自测首跑为 123 PASS / 1 FAIL：`AttributeError: 'NoneType' object has no attribute 'loader'`——`/usr/local/bin/data2x-scheduler` 无 `.py` 后缀，`importlib.util.spec_from_file_location` 返回 None；改为 `SourceFileLoader` 后进入下一处：对 `0 4 * * * root /bin/true` 断言「带 user 列应报错」失败，因为自定义格式中第 6 个 token 起整段都是命令，`root /bin/true` 语法合法（会被当命令执行）。这不是调度器缺陷，已把该用例改为断言 `command == "root /bin/true"` 并在 §3.1 明确「无 user 列、迁移系统 crontab 必须删 root 列」；再跑 124/0。自测过程中未使用任何真实 seed 或凭据（合成 SQLite、随机 32 字节 key、dummy 密码）。

### 9.4 角色矩阵与布尔别名 smoke（主矩阵在首建镜像；布尔别名在最终镜像复测）

用真实入口启动（`docker run -d --rm ... -e DATA2X_SERVICE=... -e DATA2X_ENABLE_CRON=...`，随机 `DATA2X_INTERNAL_TOKEN`/`DATA2X_ADMIN_PASSWORD`，不发布宿主端口）观察 3.5s。下表主矩阵在首建镜像上执行；首建后只改了 entrypoint 日志文案与 `_d2x_doris.py` docstring，随后在最终镜像上复测了布尔别名与 selftest/scan：

| 角色/开关 | 实际日志与状态 |
|---|---|
| `all` / `auto` | 状态 `running`；`cron enabled role=all DATA2X_ENABLE_CRON=auto reason=owner`；`[cron] 启动：role=all data2x-scheduler（DATA2X_ENABLE_CRON=auto，任务 2 条，时区 CST…）`；`cron 调度器已在后台启动 pid=...`；`启动主服务：/usr/local/bin/data2x（role=all…）`；`id` → uid=10001 |
| `control` / `auto` | `cron enabled role=control … reason=owner`；scheduler 启动并列出 2 条任务；主服务 `/usr/local/bin/data2x-control`；uid=10001 |
| `control` / `off` | entrypoint：`cron disabled role=control DATA2X_ENABLE_CRON=off reason=explicit-off`；Rust：`[control] cron disabled：service=control 显式 DATA2X_ENABLE_CRON=off`；无 `[cron] 启动`、无 `cron 调度器…已启动`；主服务正常运行 |
| `executor` / `on` | entrypoint：`cron disabled role=executor DATA2X_ENABLE_CRON=on reason=role-not-owner（只有 DATA2X_SERVICE=all\|control 负责 cron；非 control/all 即使 on 也拒绝启动）`；无 `[cron] 启动`；主服务 `/usr/local/bin/data2x-executor` 运行；uid=10001 |
| 布尔别名（`/bin/true` 桩，仅看门禁日志） | `control/false` → `cron disabled … DATA2X_ENABLE_CRON=off reason=explicit-off`；`control/yes` → `cron enabled … DATA2X_ENABLE_CRON=on reason=owner`；`executor/yes` → `cron disabled … on … reason=role-not-owner`；`all/true` → `cron enabled … on reason=owner`；`control/bogus` → 警告「非法…按 auto 处理」+ `cron enabled … auto`。与 Rust `scheduler::cron_decision` 的 `on/true/1/yes`、`off/false/0/no`、未知→`auto` 完全一致。 |

### 9.5 tools-runtime 脱敏与 fail-closed（容器内、无 Doris 环境变量）

| 命令 | 实际结果 |
|---|---|
| `/app/venv/bin/python tools-runtime/verify_sync.py --jobs 179 --max-table-rows 10` | **rc=2**；`[verify_sync] 配置错误：缺少 Doris 连接配置：DATA2X_DORIS_HOST、DATA2X_DORIS_USER。镜像不再内置任何内网主机/账号…` |
| `/app/venv/bin/python tools-runtime/refresh_snaps.py` | **rc=2**；`[refresh_snaps] 配置错误：缺少 Doris 连接配置：DATA2X_DORIS_HOST、DATA2X_DORIS_USER。…` |
| `/app/venv/bin/python tools-runtime/refresh_table.py --help` | rc=0，打印参数列表（未带环境变量时因 `--help` 不连接） |

### 9.6 未在本机执行 / 未验证边界

- **未做真实 seed 导入验收**（不接触真实 seed/生产数据）；实际导入只在 `selftest_seed.sh` 的合成 SQLite 上验证。人工验收命令见 §8-F。
- **未实连 Doris 跑 verify_sync / refresh_snaps / refresh_table**：无授权凭据、不碰生产主机；只验证了无配置时 fail-closed（rc=2）。真实表刷新/对账需运维用注入的 `DATA2X_DORIS_*` 在测试库执行。
- **未在真实 systemd/quadlet 主机验证**（本机 Windows，仅做了 `docker compose config` 与 quadlet 文件级检查）；Podman 不在本机，未跑；`docs/deploy-hardening.md` 的 quadlet 步骤需在目标 Linux 主机人工验收。
- **未做 bind-mount 旧卷属主错误→修复的实机回放**（§8-H 命令保留为人工验收）；镜像静态检查确认 `/data` 及子目录属主 10001、named volume 首次初始化继承该属主（`docker run` 实测默认匿名卷启动成功，uid=10001 可写 /data）。
- **未做 `--no-cache` 构建、离线/断网构建、ARM64 构建**；未做真实多容器 compose 全栈启动（CI/E2E 由 ci-e2e-dev 负责）；未运行 rust 测试（由 lead/其他同学执行）。
- **未做断电级 crash consistency 证明**：seed 导入靠「写临时文件 → 校验 → rename」与锁，未注入 SIGKILL/power-loss；跨主机时钟偏差下陈旧锁判断（默认 120s）是启发式，极端长导入需调大 `DATA2X_SEED_LOCK_STALE_SECONDS`。
- **entrypoint 与 Rust 的关系**：二者对 owner（all/control）与 off/别名的判定一致；但非 owner 角色的 Rust bin 传 `spawn_scheduler=false`，不会进入 `cron_decision`，因此非 owner 的 `cron disabled` 日志来自 entrypoint，而非 Rust（详见 §3.2）。
