# DATA2X 隔离环境 E2E 手册（P3-03）

> 定位：把「五角色拆分部署、重启、迁移竞争、大 LOB、备份恢复」做成**可重复、自清理、默认只打隔离环境**的
> 自动化脚本；把**必须依赖真实 HANA / MySQL / Doris 4.0.8 与真实证书**的 TLS、权限、Stream Load、
> 一致性验证写成**人工步骤 + 验收判据**。
>
> 本文档不替代真实验收：自动化脚本完成了离线自检与 dry-run；**最终镜像已 clean-context 构建成功，并通过
> secret scan（31 PASS / 0 FAIL）与容器 selftest（124/124）**；但 **managed 五角色 E2E 全量场景仍未在本机执行**，
> 也**没有连过任何真实 HANA / Doris**（见 §6 实测记录、§9 未执行清单）。

## 1. 交付物

| 文件 | 作用 |
| --- | --- |
| `scripts/e2e/run_e2e.py` | 主入口：自管 compose 栈或 `--base-url` 指向隔离环境；6 个场景；生成脱敏 JSON 报告 |
| `scripts/e2e/guard.py` | 隔离护栏：默认只允许 loopback；远程目标需显式 opt-in + 白名单 + `ISOLATED` 确认；生产主机名拒绝；秘密收集/脱敏 |
| `scripts/e2e/db_checks.py` | 纯函数：TLS 状态分类、`SHOW GRANTS` 只读违规判定、拒绝/连接错误识别、SQLite 快照分析 |
| `scripts/e2e/docker-compose.e2e.yml` | 仅测试用五角色栈（control/executor/notify/dataapi/modeling）+ 可选 `mysql:8.0` fixtures |
| `scripts/e2e/sql/mysql-init.sql` | fixtures MySQL 8.0 初始化（e2e 库、`e2e_lob` 4 MiB/8 MiB LOB 数据、只读夹具账号占位口令） |
| `scripts/e2e/ci_selfcheck.py` | CI/YAML/命令自检（workflow 必需命令、占位符、无内网地址/真实口令、compose 解析） |
| `scripts/e2e/.gitignore` | 忽略 `.artifacts/`、`__pycache__` 等运行产物（可能含本次随机口令/令牌） |

脚本只依赖 Python 标准库；`ci_selfcheck.py` 与 `run_e2e.py --selftest` 在校验 YAML 时需要 PyYAML
（缺失时该项 SKIP，不算失败）。无需 Node/Rust 才能做 guard 自检；`--restore-drill` 需要 PATH 上有 `cargo`。

## 2. 隔离与安全契约（先读再跑）

1. **默认只允许回环地址**：managed 模式只把 control / dataapi 绑到 `127.0.0.1:<随机空闲端口>`，
   其余四个角色只在 compose 内部网络；fixtures MySQL 不发布宿主端口。
2. **绝不碰生产**：脚本自建随机 compose 项目名 `d2x-e2e-<run_id>` 与独立卷；镜像默认 `data2x:e2e`，
   不覆盖 `data2x:latest`；`restart: "no"` 让故障暴露；结束时 `down -v` 清卷。
3. **远程目标必须显式 opt-in**（全部满足才放行）：
   - `D2X_E2E_ALLOW_REMOTE=1`
   - `D2X_E2E_ALLOWED_HOSTS=<精确主机名/IP，逗号分隔>`（`--base-url` 的主机必须在名单内）
   - `D2X_E2E_CONFIRM=ISOLATED`（原文大写）
   - `D2X_E2E_ENV` 不能是 `prod` / `production` / `prd`
   - 主机名中带 `prod` / `prd` / `production` / `live` 段的直接拒绝；`localhost` 永远不行
   - 远程地址必须是 `http://` 或 `https://`；凭据只从环境变量 `D2X_E2E_ADMIN_PASSWORD` 读，**无默认值、不接受命令行参数**。
4. **不写真实凭据**：managed 模式在进程内随机生成管理员口令 `D2x-E2e-Root-<24位hex>` 与
   `D2X_E2E_INTERNAL_TOKEN`（32 字节随机），只注入 compose 子进程环境，不落盘、不进日志；报告统一经
   `Redactor` 脱敏（URL userinfo、`Bearer`、`d2x_session`、敏感 KV、≥32 位 hex）。fixtures MySQL 的口令是
   公开的占位值，仅存在于一次性容器内网，不是任何真实环境凭据。
5. **`--base-url` 外部模式是只读探针**：不重启对端、不写备份目录；`restart` / `schema-migration` /
   `large-lob` / `backup-restore` 会整场景 SKIP。它**不能**代表真实 DB、重启、恢复演练已通过。
6. `--keep-up` 保留栈用于排障时，终端会打印手工清理命令；**离开前务必 `down -v`**，避免遗留随机口令与容器。

## 3. 环境矩阵

| 环境 | 启动方式 | 脚本覆盖 | 真实 DB / TLS | 说明 |
| --- | --- | --- | --- | --- |
| 本机 managed compose（首选自动化） | `run_e2e.py`（自动 `docker build -t data2x:e2e .` + `compose -p d2x-e2e-<id> up`） | 6 场景全部自动；`restore_drill` 需 `--restore-drill` | **否**（fixtures 是 `mysql:8.0` 明文夹具，无 TLS） | 需要 Docker Engine + Compose v2；`web/dist` 由镜像构建产出 |
| 既有隔离测试栈（外部） | `run_e2e.py --base-url http://<隔离主机>:8787 --dataapi-url http://<隔离主机>:8793` + 4 个 opt-in 变量 | 仅 `five-roles` / `auth` 的只读/认证部分；其余 SKIP | 否（探针不碰业务源库） | 用于不重启对端的冒烟；管理员口令只从环境变量注入 |
| 真实 HANA 2.0 隔离环境 | 运维按 §5.1 执行 | 人工 | **是**（TLS 证书链/主机名校验） | 需要 HANA 测试实例、测试 CA、测试账号 |
| 真实 MySQL 8 隔离环境 | 运维按 §5.2 执行 | 人工 | **是**（TLS、`SHOW GRANTS`、`REVOKE`） | 用于只读账号最小权限与撤销后隔离 |
| 真实 Doris 4.0.8 隔离环境 | 运维按 §5.3 执行 | 人工 | **是**（FE/BE HTTPS、Stream Load、权限、一致性） | 需要 FE/BE 测试证书、Doris 测试库与账号 |
| 多 executor / lease 回收 | 运维按 §5.4 执行 | 未自动化（仅 `schema-migration` 校验租约列/表存在） | 否 | 当前脚本无「双 executor 抢资源 + 杀进程回收」场景，见 §9 |

## 4. 本地自动化：步骤与预期

前置：Docker Engine 可运行、`docker compose version` 可用、Python ≥ 3.10；要跑恢复演练还需 Rust 工具链
（`cargo` 在 PATH）与已解析的 `cargo test` 依赖。仓库根目录执行。

### 4.1 先做不产生副作用的检查

```bash
# Linux / macOS / Git Bash
python3 scripts/e2e/run_e2e.py --dry-run     # 打印将执行的 compose 命令/端口/场景，不建容器
python3 scripts/e2e/run_e2e.py --selftest    # guard + db_checks 纯函数自测
python3 scripts/e2e/run_e2e.py --list        # 场景清单
python3 scripts/e2e/ci_selfcheck.py          # workflow / compose YAML / 必需命令 / 占位符
```

Windows PowerShell：

```powershell
C:\Python313\python.exe scripts\e2e\run_e2e.py --dry-run
C:\Python313\python.exe scripts\e2e\run_e2e.py --selftest
# ci_selfcheck 需要 PyYAML；未装时该项 SKIP
$env:PYTHONPATH = "$PWD\scripts\e2e\.artifacts\pydeps"
C:\Python313\python.exe scripts\e2e\ci_selfcheck.py
```

预期：`--selftest` 输出 `ALL PASS`（退出码 0）；`--dry-run` 退出码 0 且只打印计划；`ci_selfcheck.py`
在 PyYAML 可用时输出 `FAIL=0` 并退出 0（数字随断言新增会变化，以 `FAIL=0` 为准；Dockerfile 多 stage `web-builder`、
docker job 内置镜像 secret 门禁均已转硬断言，最终自检 `PASS=80 FAIL=0 WARN=0`）。

### 4.2 全量 managed E2E

```bash
# 1) 可先单独构建镜像（脚本默认也会构建；--no-build 可跳过）
docker build -t data2x:e2e .
# 2) 全量 6 场景；默认结束后 down -v 清卷
python3 scripts/e2e/run_e2e.py
# 3) 只跑部分场景 + 保留栈排障
python3 scripts/e2e/run_e2e.py --scenarios five-roles,auth,restart --keep-up
# 4) 复用已有镜像，并追加 restore_drill（需要 cargo）
python3 scripts/e2e/run_e2e.py --no-build --restore-drill
```

产物：`scripts/e2e/.artifacts/e2e-report-<时间戳>.json`（已脱敏）、失败时的诊断信息；该目录已被
`scripts/e2e/.gitignore` 忽略。退出码非 0 表示有 FAIL/异常；SKIP 会记录原因，不应算通过。

### 4.3 场景与验收判据（脚本自动断言）

| 场景 | 覆盖的 P3 项 | 做了什么 | 预期/判据 |
| --- | --- | --- | --- |
| `five-roles` | 五角色同时首次启动、角色边界、cron 唯一 | 全新卷一次起 5 角色并等 healthy；逐角色读 `/api/health.role`；管理员登录取 token；未认证 `/api/connections`、`/api/auth/me` 应 401；dataapi 角色挂管理面 `/api/dataapis`（管理员 200、匿名 401）与 `/open`（200），不挂 `/api/jobs`（404）；executor `/internal/*` 匿名应 401/403；采集各角色日志找 cron 启动/租约关键字 | 5 角色均 `running/healthy` 且自证角色一致；匿名管理面 401；非 control 角色无 `/api/jobs`；cron 启动/租约日志**仅** control 出现（弱证据：关键字匹配，脚本对「cron 自动判定」标 SKIP，需按 §5.5 人工确认） |
| `auth` | 登录/会话/角色权限拒绝/登出失效 | 错误口令 401；管理员列出/创建 viewer；viewer 登录、`/api/auth/me` 角色 viewer；viewer 访问用户管理 403、创建用户 403；viewer 登出后旧 token 401；管理员删除 viewer | 所有断言如上；**任一 200/放行即 FAIL** |
| `restart` | 五角色同时首次启动/单角色重启/活动中重启 | 先写一条 conn 标记；对 `control,executor,notify,dataapi,modeling` 逐个 `docker compose restart <role>`，期间开两个活动探针（control `GET /api/connections` + dataapi `GET /api/health`）；重启后确认 healthy、control/dataapi 恢复 200，非重启方探针**零失败**，被重启方观察到连接中断（证明确实重启过）；重启后标记行仍在、管理员会话仍有效；最后 `/api/health/deps` 200 且 `ok=true` | 每角色：被重启服务恢复 healthy、对侧服务恢复 200；未重启的 control 读接口/dataapi 健康探针 failures==0；被重启角色对应探针 failures≥1；标记行与会话持久化；依赖汇总 OK。恢复时间 `recovery≈` 记入报告 |
| `schema-migration` | 五角色同时首次启动 / schema migration 竞争 / 重复迁移 | 每轮 `down -v` 后用 `up -d --no-deps` **同时**拉起 5 角色（不等依赖），healthy 后从容器拷出 SQLite 快照做 `PRAGMA integrity_check` 与 schema 检查；默认 2 轮（`D2X_E2E_MIGRATION_ROUNDS`） | 每轮：integrity `ok`；`schema_migration` 版本无重复且连续 `1..N`（N≥2）、名称不重复；`app_user/conn/job/run/run_table/resource_lease/backup_log` 表存在；`run` 含 `owner/heartbeat_at/lease_until`；`resource_lease` 含 `res_key/run_id/owner/lease_until/acquired_at`；新库管理员可登录 |
| `large-lob` | 大 LOB / 大数据响应（MySQL 夹具 + Data API） | 启动 fixtures `mysql:8.0`（`e2e_lob`：4 MiB 单字段、2×4 MiB 多行）；创建指向夹具的 MySQL 连接（含 Data API 专属只读账号）并测试；创建 3 个 Data API 定义（4 MiB 单字段、~8 MiB 多行、9 MiB 超单字段上限）并签发密钥；无效密钥应 401；`dataapi` 上限在本次一次性栈中调为 8 MiB 单字段 / 16 MiB 响应 | 4 MiB 单字段返回 200、内容完整未截断（含 4096 连续 `x`）；多行响应 200 且 `len(body)>8MiB`、两行都在；9 MiB 单字段返回 **413**；无效密钥 401 |
| `backup-restore` | 备份/完整校验/下载/篡改拒绝/恢复演练 | 建含加密 `data_ro_password` 的 conn 标记；`POST /api/system/backup`；列出新 `.db`；校验 manifest sha256、`GET /api/system/backups?verify=1`、下载响应头（octet-stream、attachment、Content-Length 一致、nosniff/no-store、sha256 与容器内 .db 逐字节一致）；依次篡改 `.db`/`.key`/`.manifest.json` 后 verify 必须失败，再还原恢复 ok；最后 `DELETE` 备份且下载 404；`--restore-drill`/`D2X_E2E_RESTORE_DRILL=1` 时才跑宿主机 `cargo` 恢复演练 | 响应 `recoverable=true`、`integrity=ok`、`problems` 为空；产物与 manifest 摘要一致；篡改任一件后 verify 判失败；还原后 ok；恢复演练 verdict=ok、恢复库 integrity=ok、每个产物 ok、加密凭据可解密（`enc:v1:` ≥1）、problems 为空；删除后下载 404 |

> 说明：`large-lob` 的 `mysql:8.0` 是**本机明文夹具**，只验证 Data API 的大响应预算/截断/超限拒绝与只读账号路径；
> 它不验证 TLS、Doris Stream Load、真实 HANA。

### 4.4 清理

```bash
docker compose -p <d2x-e2e-项目名> -f scripts/e2e/docker-compose.e2e.yml --profile fixtures down -v
docker image rm data2x:e2e   # 可选
```

## 5. 真实数据库 / 多 executor：未在本机执行的人工步骤

> 以下 5.1–5.4 全部标注 **「未在本机执行，需运维在隔离环境执行」**。不要把这里的命令或预期当作已实测结果。
> 主机、账号、口令、证书路径均为占位符，从隔离环境的密钥库/文件挂载注入，不要写进仓库或命令历史。
> Data2X 控制面统一先用管理员登录拿 Bearer token：
>
> ```bash
> # 在隔离环境执行；口令从密钥库注入环境变量，避免落命令历史
> export D2X_BASE=http://<隔离控制面>:8787
> TOKEN=$(curl -fsS -X POST "$D2X_BASE/api/auth/login" -H 'Content-Type: application/json' \
>   -d "{\"username\":\"admin\",\"password\":\"$D2X_ADMIN_PASSWORD\"}" | jq -r .token)
> ```

### 5.1 HANA 2.0：TLS 证书链与严格校验（P2-06 / P3-03）

**未在本机执行，需运维在隔离环境执行。**

1. 准备隔离 HANA 测试实例，把测试 CA（PEM）挂到服务容器/主机可读路径（例如 `/etc/data2x/certs/hana-ca.pem`，权限仅服务账号可读）。
2. 严格模式启动/重启 `control`（或 `all`）：
   ```bash
   DATA2X_HANA_TLS_MODE=verify-full
   DATA2X_HANA_TLS_CA_FILE=/etc/data2x/certs/hana-ca.pem
   # 可选：DATA2X_HANA_TLS_HOSTNAME=<证书 SAN 中的主机名>（HANA 要求必须等于连接 host，不支持分离）
   # 不要设置 DATA2X_TLS_ALLOW_DOWNGRADE
   ```
3. 创建 HANA 连接并测试：
   ```bash
   CID=$(curl -fsS -X POST "$D2X_BASE/api/connections" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{
     "name":"hana-tls-e2e","kind":"hana","host":"<hana-test-host>","port":39015,
     "database":"<TEST_SCHEMA>","username":"<test_user>","password":"<from vault>",
     "options":"{\"tls_mode\":\"verify-full\"}"}' | jq -r .id)
   curl -fsS -X POST "$D2X_BASE/api/connections/$CID/test" -H "Authorization: Bearer $TOKEN"
   ```
4. **验收判据**
   - 正例：`/test` 返回 `ok=true`，`server` 为 HANA 版本串，`elapsed_ms` 合理；再用该连接读元数据（`GET /api/connections/$CID/schemas`）成功。
   - 负例 A（错误 CA）：`DATA2X_HANA_TLS_CA_FILE` 换成无关 CA（或连接 `options.tls_mode="verify-full"` 不提供该 CA）→ `/test` 必须**失败**并报证书链错误，绝不能回退明文。
   - 负例 B（主机名不匹配）：证书 SAN 不含连接 `host` → `/test` 必须失败报主机名错误。
   - 负例 C（降级开关）：仅设 `DATA2X_HANA_TLS_MODE=disable`、不设 `DATA2X_TLS_ALLOW_DOWNGRADE=1` → 连接/启动被拒；显式设置 `DATA2X_TLS_ALLOW_DOWNGRADE=1` 才放行且日志有 WARN（仅隔离环境验证降级路径，验证后立即移除）。
   - 负例 D（HANA 不支持项）：`tls_mode=verify-ca` 或 `tls_hostname` ≠ 连接 host → 明确报错，不得静默按更弱模式连接。
   - 抓包/日志抽查：39015 上为 TLS 握手（如 `openssl s_client -connect <hana-host>:39015 -starttls` 不适用 HANA 时用 `tcpdump -i any -n port 39015` 观察握手包），日志不得打印口令/完整 URL 凭据，只记录引擎/模式/主机名。

### 5.2 MySQL 8：TLS、SHOW GRANTS、REVOKE 与只读隔离（P2-06、DATA-02、P3-03）

**未在本机执行，需运维在隔离环境执行。**

1. 隔离 MySQL 8 启用 TLS（测试 CA 签发 server 证书，SAN 含连接主机名）；为 Data2X 建最小权限测试账号：
   - 同步账号 `d2x_sync`：仅源库 `SELECT`（以及必要的同步权限）；
   - Data API 只读账号 `d2x_ro`：仅 `SELECT ON e2e.*`，**无** `INSERT/UPDATE/DELETE/DDL/SUPER/GRANT OPTION`。
2. 严格 TLS 配置（MySQL 与 Doris 的 MySQL 端口共用）：
   ```bash
   DATA2X_MYSQL_TLS_MODE=verify-full
   DATA2X_MYSQL_TLS_CA_FILE=/etc/data2x/certs/mysql-ca.pem
   DATA2X_MYSQL_TLS_HOSTNAME=<证书 SAN 中的主机名>   # 可选，默认用连接 host
   ```
   在 Data2X 建 MySQL 源连接，连接 `options` 可含 `{"tls_mode":"verify-full"}`，并在连接上填
   `data_readonly=true`、`data_ro_username=d2x_ro`、`data_ro_password=<vault>`（只读口令加密存储、不回显）。
3. 查看权限（在隔离 MySQL 上执行，或通过 `mysql --ssl-mode=VERIFY_IDENTITY --ssl-ca=...`）：
   ```sql
   SHOW GRANTS FOR 'd2x_ro'@'%';
   SHOW GRANTS FOR 'd2x_sync'@'%';
   SELECT user, host, ssl_type FROM mysql.user WHERE user IN ('d2x_ro','d2x_sync');
   ```
4. **验收判据**
   - 正例：`/api/connections/$CID/test` 成功；`SHOW GRANTS FOR 'd2x_ro'@'%'` **只**出现 `GRANT USAGE ...` 与 `GRANT SELECT ON \`e2e\`.*`（或 `e2e.*`），不得含 `INSERT/UPDATE/DELETE/CREATE/DROP/ALTER/INDEX/GRANT OPTION/SUPER/FILE`；`mysql.user.ssl_type` 非空（`ANY`/`X509` 等），或 `SHOW STATUS LIKE 'Ssl_cipher'` 非空。
   - 只读边界：用 `d2x_ro` 直接执行 `INSERT INTO e2e.e2e_lob ...`、`CREATE TABLE`、`GRANT ...` 均应被 MySQL 拒绝（如 `ERROR 1142`）；通过 Data API `/open/<name>` 只能读，定义若尝试写/DDL 应被拒。
   - TLS 负例：错误 CA 或主机名不匹配 → `/test` 失败；`DATA2X_MYSQL_TLS_MODE=disable` 无 `DATA2X_TLS_ALLOW_DOWNGRADE=1` → 拒绝；显式降级才放行且 WARN；`verify-ca`（MySQL 支持）仅校验证书链，须日志 WARN。
   - **REVOKE 生效**：
     ```sql
     REVOKE SELECT ON `e2e`.* FROM 'd2x_ro'@'%';
     SHOW GRANTS FOR 'd2x_ro'@'%';   -- 预期不再含 SELECT ON e2e.*
     ```
     随后用未缓存的查询/新 Data API 定义或新密钥再次请求 `/open/...`：预期被拒（记录实际 HTTP 状态与错误码，不得返回数据；若命中缓存需先清缓存/换参数验证，不得把缓存成功当成权限通过）。`FLUSH PRIVILEGES` 后重复确认；验证完可按隔离环境流程恢复授权。
   - 交叉验证：同步账号 `d2x_sync` 应没有目标库写权限，源库仅读；`SHOW GRANTS` 无多余 `ALL PRIVILEGES ON *.*`、无 `GRANT OPTION`。

### 5.3 Doris 4.0.8：TLS、SHOW GRANTS、REVOKE、Stream Load、一致性（SEC-04、P3-03）

**未在本机执行，需运维在隔离环境执行。** 需要至少 1 FE + 1 BE 的隔离 Doris 4.0.8；按 Doris 官方文档为 FE/BE 启用 HTTPS（FE 查询端口 9030 的 MySQL 协议 TLS 与 HTTP 8030；BE 8040/8041）并使用测试 CA 签发证书。

1. **元数据连接 TLS**（FE 9030，走 `DATA2X_MYSQL_TLS_*`）：启动时设 `verify-full` + 挂载 Doris 测试 CA；建 `kind=doris` 连接（`host=<fe-test-host>`, `port=9030`, `database=<test_db>`）。
2. **Stream Load TLS**（SEC-04）：连接上显式配置 `doris_scheme="https"`（留空/新建默认即 `https`）、`doris_tls_verify=true`（默认）、`doris_ca_pem=<Doris 测试 CA PEM>`（或经运维挂载/环境提供可信 CA）；若 FE 重定向到 BE 主机名与连接 host 不同，用 `doris_be_hosts=<host[:port],...>` 明确允许（默认 host 对应 8040/8041），不得关闭校验来「让它通」。
   - 验收正例：从隔离 MySQL 源到 Doris 目标建一个最小同步任务并 `POST /api/jobs/{id}/run`；任务成功、目标表行数/值符合预期；日志中 Stream Load 走 HTTPS 且无明文 `http://...:8030/8040` 的 load 请求、无证书校验告警；可用 `tcpdump -i any -n 'port 8030 or port 8040 or port 8041'` 抽查为 TLS 握手而非明文 `PUT /api/.../_stream_load`。
   - 负例：CA 不匹配/主机名不符时 Stream Load 必须失败并显式报 TLS 证书错误，**不得**自动降级到 `http`；只有显式 `doris_scheme="http"` 才允许明文（仅限隔离网络验证，验证后改回 https）；`doris_tls_verify=false` 属降级，验收中不得使用。
3. **权限 `SHOW GRANTS` + `REVOKE`**（在隔离 Doris 上通过 mysql 客户端执行，语法以 4.0.8 实际支持为准）：
   ```sql
   SHOW GRANTS FOR 'd2x_sync'@'%';
   SHOW GRANTS FOR 'd2x_ro'@'%';
   -- 预期：d2x_ro 仅 SELECT_PRIV（或实际输出中的等价 SELECT 权限）于测试库/表；
   --        d2x_sync 具备目标库 LOAD_PRIV 等同步所需最小权限；无 ADMIN_PRIV、无 GRANT OPTION、无 *.* 级 ALL。
   ```
   - **撤销演练**：先跑通一次 Data API 只读查询/同步任务并记录结果；随后
     ```sql
     REVOKE SELECT_PRIV ON `<test_db>`.* FROM 'd2x_ro'@'%';   -- 若 4.0.8 的 GRANT 输出不是 SELECT_PRIV，按实际权限名替换
     SHOW GRANTS FOR 'd2x_ro'@'%';
     ```
     验收：`SHOW GRANTS` 已不含该 SELECT 权限；用未缓存的查询/新 Data API 定义再访问应被 Doris 拒绝（记录 HTTP 状态与错误信息，不得回显凭据/SQL 细节）；同步账号撤销 `LOAD_PRIV` 后新任务必须失败且不产生部分成功假象；验证后恢复授权。
4. **Stream Load 一致性**（原子/幂等/对账）：
   - 目标表用 UNIQUE KEY 模型（与平台默认建表/同步语义一致），源表准备可重复数据；连续执行同一任务两次（幂等），比较源/目标行数与主键集合。
   - 用平台对账：`POST /api/jobs/{id}/reconcile`（若任务开启 `reconcile_after` 可先 `PUT` `{"reconcile_after":true}`），然后 `GET /api/jobs/{id}/reconcile` 读取 `src_rows/dst_rows/missing/extra/deleted/status`。
   - 中途故障一致性：在一次较大同步运行中 `docker kill`（或 `kill -9`）执行该任务的 executor，然后重启/等待回收；验收：该 run/表状态为失败/中断而非假成功；重跑后目标表与源表一致（无重复行、无缺失；UNIQUE KEY 下重复导入同一数据不翻倍）；对账 `missing=0, extra=0`（允许的 deleted 按同步模式解释）；Doris 侧 `SELECT COUNT(*)`、主键 `MIN/MAX`/哈希抽样与源一致。
   - 也可用接口对比：`POST /api/compare/table`，body 需含 `source_conn_id,target_conn_id,target_db,source_schema,source_table,target_table`（可选 `keys/map`），记录报告中的差异数为 0。
   - 说明：平台/驱动在 Stream Load 失败或中断后的重试/幂等行为最终以真实 Doris 4.0.8 结果为准；本机未执行，不得宣称一致。

### 5.4 多 executor 同资源互斥 / lease 回收

**未在本机执行，且当前 `run_e2e.py` 没有该场景的自动化断言**（`schema-migration` 只证明 `resource_lease` 表与 `run` 租约列存在）。需运维在隔离环境执行。

1. 用 managed 栈加第二个 executor 共享同一 SQLite 卷（示例，先确认 compose 健康检查/依赖在 scale 下可用）：
   ```bash
   docker compose -p d2x-e2e-lease -f scripts/e2e/docker-compose.e2e.yml --profile fixtures \
     up -d --scale executor=2
   ```
   或部署两份共享 `/data/data2x.db` 的隔离 executor，控制面 `DATA2X_EXECUTOR_URL`/内部调用能路由到两者。保持 `DATA2X_RUN_LEASE_SECS=10`、`DATA2X_HEARTBEAT_SECS=3`（E2E 默认短窗口）便于分钟级观察。
2. 准备两个任务，其源连接与目标库相同（同 `(source_conn_id, target_db)` 资源键），分别触发并发运行（`POST /api/jobs/{id}/run`，尽量同时）；对资源键相同的任务，同一时刻只允许一个持有 lease。
3. 在与 DB 共享的挂载点（或 `docker compose cp` 出 SQLite 快照）检查：`resource_lease` 中同一 `res_key` 不存在两行有效/重叠租约（`lease_until > now`）；`run.owner/heartbeat_at/lease_until` 随心跳更新；另一任务表现为等待/跳过并写明原因，而不是双写。
4. 回收：在一个 run 持锁且处于 `RUNNING` 时，对持有它的 executor 做 `docker kill`（模拟宕机，不走优雅释放）；等待超过 `RUN_LEASE_SECS`（10s）+ 心跳/巡检窗口后，确认：
   - 租约被回收（`resource_lease` 过期行被清除/接管，或 run 被标记失败/中断并释放）；
   - 新触发的同资源任务能重新获得 lease 并成功；
   - 原 run 不会被另一个 executor 同时继续，目标表无并行双写。
   - 同时检查 `boot.rs` 的启动收尾：重启后遗留 `RUNNING` 运行被标为 `FAILED`/「中断」，表状态为 `FAILED`，不会假成功。
5. **当前实现现状**：`engine/resource.rs` 的 `Gate` 已是**跨进程**文件锁 + `resource_lease` 表租约（进程内另有 `Mutex<HashMap<ResKey,...>>` 快路径）；`engine/lease.rs` 实现 `run` 的 owner/heartbeat/lease_until 续租、过期回收与 `spawn_reaper`，`boot.rs` 启动时收尾遗留 `RUNNING` 运行。单测 `engine::lease` 5 条、`engine::resource` 3 条通过；**但尚无两个真实 executor 互抢/杀进程的端到端实测**，因此本项在 managed E2E 实跑前仍只能记为「有代码与单测、缺 E2E 证据」。

### 5.5 cron 唯一性人工判定（补充 `five-roles` 的弱证据）

**未在本机执行。** 脚本只做日志关键字弱检查并自动 SKIP 判定。人工验收：

1. `DATA2X_ENABLE_CRON=auto` 下五角色同时启动；执行 `docker compose -p <project> -f scripts/e2e/docker-compose.e2e.yml logs control executor notify dataapi modeling | grep -Ei 'cron|定时|调度|lease'`。预期只有 control（或 `all`）出现 cron 调度器启动/租约日志（entrypoint 启用日志含 `cron 启动`）；按 P1-02 实现，`DATA2X_SERVICE=all|control` 之外的角色即使显式 `DATA2X_ENABLE_CRON=on` 也**拒绝启用**并打印 `[entrypoint] cron disabled role=<r> ...`，不会出现 `cron 启动` / `cron tick` / `cron started` 等行使者日志。`scripts/e2e/docker-compose.e2e.yml` 只设 `DATA2X_ENABLE_CRON=auto`（可由外部 `D2X_E2E_ENABLE_CRON` 覆盖），**脚本不会给非 control 服务设 `on`**。
2. 建一个每分钟触发的测试任务，观察 3 分钟内只产生一条调度触发/一次运行，不重复。
3. 停止/重启 control（其它角色继续运行），确认期间无第二个调度器补触发；control 恢复后调度恢复且仍唯一。

## 6. 本机实测记录（如实记录，不夸大）

执行环境：Windows，Python 3.13（`C:\Python313\python.exe`），Docker 29.9.2 / Compose v5.6.1（`--dry-run` 探测），
PyYAML 6.0.5 临时安装于 `scripts/e2e/.artifacts/pydeps`（不入库）。时间：2026-12-16 凌晨（Asia/Shanghai）。

| 命令 | 结果 |
| --- | --- |
| `python scripts/e2e/run_e2e.py --selftest` | guard 10/10 PASS、db_checks 10/10 PASS、yaml 项 SKIP（当时未装 PyYAML）、`selftest ALL PASS` |
| `python scripts/e2e/run_e2e.py --dry-run` | 退出 0；打印 managed compose 计划与镜像/端口/场景；无容器/构建动作 |
| `python scripts/e2e/ci_selfcheck.py`（装 PyYAML 后） | **PASS=80 FAIL=0 WARN=0**；校验 ci.yml 必需命令/占位符/无内网地址与真实口令、4 份 compose + e2e compose 可解析、Dockerfile 多 stage `web-builder`↔docker job 一致性、docker job 含 P1-10 镜像 secret 门禁 `docker/scan-image-secrets.sh data2x:ci`（deploy-hardening 的 Dockerfile 落地后复跑；过渡期曾 `PASS=77 WARN=1`，现 WARN 已消除） |
| `cargo test -p data2x-server engine::backup::tests::restore_drill_cli -- --ignored --nocapture` | **已执行（backup-dev，2026-12-16 01:29 / 02:00）**：对真实备份目录还原到 `data/_testtmp/restore-drill-manual-*`，exit 0，`ok=true`；DB/key/2 份 dbt 配置 4 个文件 sha256 全部一致，`restored_db_integrity=ok`。该样例 `encrypted_credentials=0`；带 `enc:v1:` 凭据的解密恢复由单测 `restore_drill_restores_db_key_dbt_and_decrypts_credentials` 覆盖（restored 2 / decrypted 2） |
| `docker build -t data2x:e2e .` + managed 全量 E2E | **镜像已构建并自测**：`docker build -t data2x:latest .` 三次 clean-context 重建，最终 2026-12-16 04:34:02 完成（UID/GID 10001:10001，size 920,357,285，image `sha256:941eba65…d75d9a`）；`docker/scan-image-secrets.sh` **31 PASS / 0 FAIL**；`docker/selftest_seed.sh` **124/124**。**但 managed 五角色 6 场景全量 E2E 尚未执行**（脚本与镜像均已就绪，`run_e2e.py` 真跑待排期） |
| 真实 HANA / MySQL 8 / Doris 4.0.8 / 多 executor E2E | **未在本机执行**，需运维按 §5 在隔离环境执行 |

## 7. 备份恢复演练（人工，若脚本 `--restore-drill` 跳过）

**函数级恢复演练已在本机执行并通过（见 §6）；managed 栈内的 `--restore-drill` 尚未执行。**

- 脚本 `backup-restore` 已自动覆盖：备份产物/manifest/verify/下载/篡改拒绝/删除；恢复演练默认 SKIP，`--restore-drill` 时调用宿主 `cargo test ... restore_drill_cli -- --ignored --nocapture`。
- 人工等价命令（在 managed 栈运行、备份已生成后，从容器拷出 `/data/backups` 到宿主隔离目录）：

  ```bash
  docker compose -p <project> -f scripts/e2e/docker-compose.e2e.yml cp control:/data/backups ./backups-copy
  cargo test -p data2x-server engine::backup::tests::restore_drill_cli -- --ignored --nocapture
  ```

  参数/环境变量以该 ignored 测试当时的实际要求为准（需把备份目录、恢复目标目录指到**隔离临时目录**，不得指向生产数据目录）；验收：输出 `verdict == ok`、恢复库 `integrity_check == ok`、每个产物 ok、加密凭据可解密（`enc:v1:` ≥1）、`problems` 为空，恢复后的库可启动读接口并登录（用备份时的测试账号）。**本机函数级已执行并 `ok=true`（见 §6），但 managed 栈内自动步骤与带密文凭据的真实样例仍未跑。**

## 8. 边界与说明

- E2E 栈与 `docker-compose.split.yml` 的差异：不写死 container_name/卷名（随机 `-p` 项目隔离）；镜像固定 `data2x:e2e` 不覆盖 `data2x:latest`；仅 control/dataapi 绑 `127.0.0.1` 临时端口；`restart: "no"`；租约窗口缩短（`DATA2X_RUN_LEASE_SECS=10`/`DATA2X_HEARTBEAT_SECS=3`）；`DATA2X_ENABLE_CRON=auto`；dataapi 大响应上限临时调为 8 MiB/16 MiB 仅用于验证 4 MiB/8 MiB 通过与 9 MiB 超限拒绝（生产默认仍由服务端 `result_limits` 决定）。
- 真实 HANA/Doris 的 TLS/权限/Stream Load 依赖测试环境证书、账号、Doris 版本配置；任何一项没做都必须记为「未验证/未执行」，不能用本机 fixtures 或 mock 代替。
- `--base-url` 外部模式行为受限（只读、不重启、不碰备份），且需运维显式 `ALLOW_REMOTE/ALLOWED_HOSTS/CONFIRM=ISOLATED`；默认拒绝远程是特性不是缺陷。

## 9. 真实 DB 未执行清单与剩余风险

未执行（全部需运维在隔离环境按 §5 执行并留痕：命令、时间、环境标识、报告/抓包/日志）：

- [ ] HANA 2.0 TLS：`verify-full` 正例 + 错 CA/主机名不匹配/降级开关/不支持模式负例。
- [ ] MySQL 8 TLS：`verify-full` 正例 + 错 CA/主机名负例；`SHOW GRANTS` 最小权限核对；Data API 只读账号直接写/DDL 被拒；`REVOKE SELECT` 后访问被拒。
- [ ] Doris 4.0.8：FE/BE HTTPS 下元数据连接与 Stream Load 正例；错 CA/主机名负例且无静默降级；`SHOW GRANTS` 最小权限；`REVOKE` 后拒绝；UNIQUE KEY 幂等/中断重跑/中途杀 executor 后的一致性对账。
- [ ] 多 executor 同资源互斥与 lease 过期回收的**端到端**验证（`engine/lease.rs` 跨进程租约与 `engine/resource.rs` 文件锁 Gate 已实现，单测 5+3 通过；但尚未用两个真实 executor 互抢/杀进程验证）。
- [x] 备份恢复 `restore_drill` 函数级演练：exit 0、`ok=true`、4 文件 sha256 一致、DB integrity ok（01:29 / 02:00，样例无加密凭据）；加密凭据恢复由单测覆盖。仍未在真实数据量/真实源库上演练。
- [x] 镜像 clean-context 构建与 secret scan/selftest（见 §6）；[ ] managed 6 场景全量实跑、cron 唯一性自动/人工判定。

剩余风险：

1. **自动化仅覆盖本机 compose 栈 + MySQL 夹具**：真实 HANA/Doris 的 TLS 行为（证书链、主机名、重定向到 BE、FE/BE 证书不同）可能暴露脚本/服务端未预料问题；未经 §5 执行前，P2-06/SEC-04 只能视为「有代码与单元测试、缺真实 E2E 证据」。
2. **跨进程 lease/回收缺端到端自动化断言**：实现已落地（`engine/lease.rs` 跨进程租约 + 心跳/回收；`engine/resource.rs` 文件锁 Gate 跨进程互斥），但脚本 `schema-migration` 只检查表/列存在，无法发现互斥/回收语义缺陷；上线前需按 §5 用多 executor 实跑。
3. **cron 唯一性**只有日志弱证据和人工步骤，无自动负例（如 `DATA2X_ENABLE_CRON=on` 的非 control 角色仍不起调度）。
4. **Dockerfile 已在本机 clean-context 构建并自测，但 managed E2E 尚未实跑**：`docker build -t data2x:e2e .` 会重新构建（约 27 分钟）；最终 `data2x:latest` 镜像快照构建于 04:06–04:34，之后只做了 clippy 清理与文档修订（无行为变化），因此镜像 digest 不等于最终提交的逐字节重建结果。
5. 随机端口/临时卷依赖本机 Docker 可用与网络可拉 `mysql:8.0`、`rust`/`node` 基础镜像；离线 runner 需预拉镜像。
6. `--restore-drill` 的**函数级**演练已手工通过，但脚本调用宿主 `cargo` 自动执行该步骤（含 managed 栈内环境变量/路径传递）尚未实跑。
7. 真实环境 `REVOKE` 后是否因 Data API 响应缓存出现「旧数据仍可读」需按 §5.2/§5.3 用未缓存查询或换参数复测；本脚本未覆盖真实 DB 缓存失效语义。
8. 真实数据量下的大 LOB/大数据响应（>8 MiB 响应、字段截断/413）只在夹具 4–9 MiB 范围验证；生产默认上限（1 MiB/8 MiB）与超大结果的内存/连接行为未做压测。
