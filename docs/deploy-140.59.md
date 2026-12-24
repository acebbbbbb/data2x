# 部署到 192.168.140.59（Rocky Linux 9 + podman）

> **2026-12-24 当前拓扑：五服务拆分（quadlet + nginx 网关）**。
> 140.59 运行 `d2x-control / executor / notify / dataapi / modeling` 五个容器（UID 10001，
> 健康检查与 `HealthOnFailure`），不再运行单体 `data2x`。2026-12-24 单服务发布验证后：
> `d2x-notify` 独占镜像 `data2x:20261224-notify-svc1`，其余四个仍在
> `data2x:20261224-notify-boundary`；五个 unit 的 Image= 可以独立指向各自 tag。
> 公开入口仍是 `http://192.168.140.59:8787`；host nginx 将 `/api/notify/*`、`/api/dataapis*`、
> `/api/keys*`、`/open*`、`/api/modeling/*` 转到对应服务，其余转到 `127.0.0.1:8788` 的 control。
> 数据目录已拆为 `/data/data2x`（DB、key、runs）、`/data/data2x-dbt`（仅 modeling 挂载）、
> `/data/data2x-backups`（仅 control 挂载）；共享卷 SELinux 标签必须是 `:z`，不能用 `:Z`。
> 配置在 `/etc/data2x/internal.env`，单元在 `/etc/containers/systemd/d2x-*.container` + `d2x.network`，
> 目标为 `d2x.target`。`python docker\release_14059.py` 现在默认走这套拆分部署
> （`docker/deploy_14059.py --topology split`）；下面「远端怎么跑」描述的单容器单元仅保留作历史/回滚参考。
>
> 拆分网关配置文件见 `docker/quadlet/data2x.nginx.conf`；安装依赖 `nginx`、SELinux
> `httpd_can_network_connect=1` 和 `http_port_t` 的 8787 端口定义。
>
> **按服务编译**：`data2x-server` 新增 `svc_control / svc_executor / svc_notify / svc_dataapi /
> svc_modeling` feature（`default=full` 为五者并集），五套 feature 的最小构建均已通过。
> 单服务构建：
> `cargo build --release --no-default-features --features svc_notify --bin data2x-notify`。
> Dockerfile 默认全量发布仍用 `default=full` 一次构建（逐服务分别编会让共享库按 feature
> 集合重编五次，实测 30m42s，反而更慢）。
> `d2x-executor.container` 显式带 `DATA2X_NOTIFY_URL=http://d2x-notify:8792`：
> 通知边界解耦后 executor 的运行结束推送经 notify 服务，不再编入 notify 实现。
>
> **独立服务镜像**：`Dockerfile` 的 `--build-arg BUILD_SERVICE=<role>` 只编该服务的 feature bin
> + sql（默认 all 全量路径不变）；本地已装凭据时：
> `python docker/release_14059.py --skip-frontend --service notify --tag <unique-tag>`。
> 这条路径只改目标机现有 `d2x-notify.container` 的 `Image=` 并重启该 unit，其它四个 unit 和
> nginx 不动；不要拿单服务 tag 做全量发布，反之亦然。

> 2026-12-03 首次部署验证通过：容器 healthy、4 条连接（HANA/Doris）实测连通、页面 200。

> **第四轮增量（2026-12-16，上线前必读）**：容器已改非 root（UID/GID `10001:10001`），升级时需对现有卷
> `/data/data2x`（及拆分部署的 `/data/dbt`、`/data/backups`）执行 `chown -R 10001:10001`；
> HANA/MySQL TLS 默认 `verify-full`，需配置受信 CA/主机名；反向代理后登录审计/限流需设 `DATA2X_TRUSTED_PROXIES`，
> 非同源前端需设 `DATA2X_CORS_ORIGINS`；建模需 `DATA2X_DBT_USER/PASSWORD`（不得用同步主账号）。
> 完整迁移/回滚、新环境变量与拆分部署见 [`deploy-hardening.md`](./deploy-hardening.md)；本轮统一报告见
> [`audit/DATA2X_REMEDIATION_REPORT.md`](./audit/DATA2X_REMEDIATION_REPORT.md) §11。镜像已 clean-context 构建
> （`sha256:941eba65…d75d9a`）并通过 31 项 secret 扫描与 124 项容器自测，**尚未在 140.59 实机升级/验证**。

## 目标机现状

| 项 | 值 |
| --- | --- |
| 系统 | Rocky Linux 9.7，x86_64，4 核 / 15 GB，SELinux **Enforcing** |
| 根盘 | 240 GB（`/`） |
| 数据盘 | **`/data` 独立挂载 240 GB** —— 容器卷落 `/data/data2x` |
| 容器运行时 | 自带 **podman 5.6**，**没有 docker**；`download.docker.com` 不通，别试图装 docker-ce |
| 网络 | 可达 192.168.180.6:30015（H4P）、192.168.180.5:30015（H4D）、192.168.140.57:9030/8030（Doris） |
| 访问 | http://192.168.140.59:8787 |

## 日常发布：一条命令

```powershell
cd "E:\SW Upload\DATA2X Project\data2x"
python docker\release_14059.py                    # 前端 + 镜像 + 传输 + 重启
python docker\release_14059.py --skip-frontend    # 只改后端
python docker\release_14059.py --no-deploy        # 只打镜像包
```

内部四步（每一步都单独可跑）：

1. `npm run build` → `web/dist`（镜像里的静态文件来自宿主，容器里没有 Node）
2. `docker buildx build --load -t data2x:<tag> .`（cargo-chef + BuildKit cache mount，改源码只编变化的 crate）
3. `docker save -o data2x-<tag>.tar` → OCI 格式，约 175 MB（blob 已是压缩的，不要再 gzip）
4. `python docker\deploy_14059.py --archive ... --tag ...`：SFTP 上传 175 MB（约 13 秒，12–16 MB/s）→ `podman load` → 写 quadlet → 重启

## 远端怎么跑

单元文件 `/etc/containers/systemd/data2x.container`（podman quadlet，systemd 直管，不需要 compose）：

```ini
[Container]
Image=docker.io/library/data2x:<tag>
ContainerName=data2x
PublishPort=8787:8787
Volume=/data/data2x:/data:Z
Environment=TZ=Asia/Shanghai
Environment=DATA2X_ADDR=0.0.0.0:8787
Environment=DATA2X_MAX_RUNS=3
[Install]
WantedBy=multi-user.target
```

- 改完 `.container` 必须 `systemctl daemon-reload`，然后 `systemctl restart data2x`
- quadlet 生成的单元是 `generated`，**不能** `systemctl enable`；开机自启靠 `[Install] WantedBy`（`/run/systemd/generator/multi-user.target.wants/data2x.service` 已生成，重启后会自动拉起）
- 4 核机器 `DATA2X_MAX_RUNS=3`（compose 里原来写 6，是按 16 核开发机）

## 踩过的坑（都已在脚本里处理）

1. **SELinux**：Rocky 默认 Enforcing，bind mount 不加 `:Z` 会 `mkdir: /data/runs: Permission denied`，容器秒退。卷必须写 `/data/data2x:/data:Z`。
2. **远端没有 docker**：镜像用 `podman load` 吃 docker save 出来的 OCI tar，镜像名会变成 `docker.io/library/data2x:<tag>`（不是 `localhost/...`），quadlet 里要写全名。
3. **防火墙**：firewalld 默认开，已 `firewall-cmd --permanent --add-port=8787/tcp`。
4. **镜像包别 gzip**：OCI tar 里的 blob 已经压缩，gzip 基本压不动还多花时间。C 盘只剩 ~9 GB，release 脚本只保留最近 3 个包。

## 数据

- 全部状态在 `/data/data2x`：`data2x.db` + **`.d2xkey`**（丢了所有连接密码解不开，必须一起备份）+ `runs/` + `dbt/` + 两条例行任务日志。
- 首次部署已经把开发机 `data/data2x.db` + `.d2xkey` 灌进去（4 连接 / 123 任务 / 历史运行记录都在）。
- 想重新从某份备份灌：停容器 → 覆盖 `/data/data2x/data2x.db` 和 `.d2xkey` → 起容器。

## 切流注意

Windows 上原来那套（`data2x.exe` + 两个计划任务）**别再同时跑**：容器里 cron 每天 04:00 对账、每 10 分钟刷快照，两边都跑会重复写 Doris / 抢同一批任务。

2026-12-03 已处理：Windows 端 `Data2X-FillAcDoca` / `Data2X-FinishAcDoca` / `Data2X-RefreshSnaps` / `Data2X-Server` / `Data2X-VerifySync` 计划任务全部 Disabled；本机 Docker Desktop 里那个 `data2x` 容器已 stop 并把 restart policy 改成 `no`（不会随 Docker Desktop 自启；要回滚 `docker start data2x` 即可）。

## 备份与恢复

每晚 **02:30** 由 systemd timer 自动备份（赶在 04:00 对账任务之前），落在 **/data/backup**，保留最近 **14 份**。

- 脚本：`/usr/local/bin/data2x_backup.py`（仓库里是 `docker/backup_script.py`，用 `python docker/setup_backup_14059.py` 安装/更新）
- 单元：`/etc/systemd/system/data2x-backup.service` + `.timer`
- 做法：SQLite **在线备份 API**（只读连接，不锁写、不用停容器）→ 生成自包含的 `data2x.db`（不带 WAL 副文件）→ 连同 **`.d2xkey`**、`dbt/` 工程、`MANIFEST.txt`（时间、逐表行数、integrity）打成 `data2x-<时间戳>.tar.gz`
- 每次写完都**自己解包验一遍**：`PRAGMA integrity_check` 必须 ok，且每张表行数要和实时库一致，不一致返回非 0（systemd 里显示 failed）

实测 2026-12-03 15:06：0.8 MB / 0.3 秒 / 14 张表 / integrity ok；恢复演练解包后逐表比对 0 处不一致。

```bash
systemctl start data2x-backup.service        # 手动备一次
python3 /usr/local/bin/data2x_backup.py --list   # 备份清单
systemctl list-timers data2x-backup.timer    # 下次触发时间
python docker\verify_backup_14059.py         # 恢复演练（本机执行）
```

真实恢复：停容器 → 解包 → 用备份里的 `data2x.db` 和 `.d2xkey` 覆盖 `/data/data2x/`（属主 root，`.d2xkey` 权限 600）→ 起容器 → 打开页面确认连接可用。

### 异地副本（Windows 本机）

服务器那份和数据库在同一块 `/data` 盘上，盘挂了就一起没，所以每天再往开发机拉一份：**`E:\DATA2X_BACKUP`**。

- 计划任务 **`Data2X-PullBackup`**（SYSTEM，每天 **03:00**，`StartWhenAvailable` 关机错过会在开机后补跑），日志 `E:\DATA2X_BACKUP\pull.log`
- 本机保留 **30 份**（服务器 14 份，本机多留一层）
- 只在本地没有时才下载；**每个包落地前先解包验一遍**（`PRAGMA integrity_check` + `MANIFEST.txt` + `.d2xkey`），验不过改名 `.bad` 保留证据、不参与计数
- 脚本 `docker/pull_backup_14059.py`（`--list` 看清单、`--verify-all` 重验全部、`--install-task` 重装计划任务）

```powershell
python docker\pull_backup_14059.py              # 立刻拉一次
python docker\pull_backup_14059.py --list       # 本机有哪些
python docker\pull_backup_14059.py --verify-all # 全部重新验一遍
```

实测 2026-12-03 15:16：服务器新出一条备份 → 12 秒后本机拉到 → 解包 integrity ok / 14 张表 / key 32B。

> 注意：备份包里含 `.d2xkey`，等于所有数据库连接密码的钥匙。`E:\DATA2X_BACKUP` 别放在共享盘 / 别给无关账号读权限。

## 例行任务告警（cron_notify.py，2026-12-03 新增）

平台自带的「任务失败推送」只看 `run` 表，而两条独立 cron（04:00 对账、每 10 分钟刷快照）不经过 run 表——它们挂了群里是安静的。`tools/cron_notify.py` 补的就是这一段：包着命令跑，退出码非 0 就往企业微信推。

```bash
# crontab 里的实际写法（-- 之后才是真正要跑的命令）
/app/venv/bin/python /app/tools/cron_notify.py --job verify --name 对账 \
    --log /data/verify-$(date +\%Y\%m\%d).log \
    -- /app/venv/bin/python /app/tools/verify_sync.py --jobs 97,98,99,113,114 --sync --max-table-rows 20000000
```

行为：

- **成功**：不推（从失败中恢复时推一条「例程恢复」，带上次连续失败次数）
- **失败**：首次立刻推；持续失败**每 6 小时最多一条**（刷快照每 10 分钟一次，不节流一天能刷 144 条）
- 消息带退出码、耗时、完整命令行、日志路径 + 末尾 12 行输出
- 推送目标从 `notify_channel` 表读（`enabled=1 AND kind='wecom'`），发完往 `notify_log` 写一行 `event=cron`，平台「推送设置 → 日志」能看到
- 状态文件 `/data/.cron_notify.json`（每个 job 的连续失败次数、上次推送时间）

手动验证（在容器里跑，会给群里发两条：失败 + 恢复）：

```bash
podman exec data2x bash /data/selftest_cron_notify.sh
```

改脚本后的发布方式：改仓库 `tools/cron_notify.py` / `docker/crontab` → `python docker\release_14059.py --skip-frontend --tag <新tag>`。这两个文件是**打进镜像**的，`podman cp` 进容器没用——quadlet 重启会用镜像重建容器、丢掉可写层（2026-12-03 实测踩到）。

## 安全整改上线检查（2026-12-15，SEC-02 / SEC-03 / SEC-05）

这次把三条边界收紧，发布后按下面核对（管理面和 `/open*` 的行为都有变化）：

1. **管理面仅管理员**：`/api/dataapis*`（含 `test` / `try` / `calls`）和 `/api/keys*` 全部要求 admin 会话：
   未登录 **401**，editor / viewer **403**。`dataapi` 页面的「检测 SQL」「试跑」、以及密钥的列表 / 新建 /
   修改 / 删除 / 用量都要用**管理员**登录。`DATA2X_AUTH=off` 只用于隔离的本地联调，生产不要关。
2. **对外目录与 OpenAPI**：`GET /open`、`GET /open/openapi.json` 都要 API Key 且 Key 的 `apis` 含
   `_catalog`（无 Key 401、没有该 scope 403、合法 200）；`/open/{name}` 行为不变（按 Key 的 `apis`
   精确匹配接口名）。历史 Key 的 `apis` 为空 = 全部允许，仍可访问 `/open` 与 openapi；只配了接口名、
   或只配了 `*` 的 Key 访问 `/open` / openapi 会 403——需要管理员补 `_catalog`，或另发一把 `_catalog`
   Key 给生成客户端的调用方。`*` 只在 MCP 里是全权通配符，不是 `/open` 的通配符。
3. **Data API 专属只读账号（第二轮起必须，代码强制）**：
   - **不要复用同步主账号**：Data API 只使用连接管理里单独填写的只读账号，主账号继续给同步任务使用。
     在「连接管理 → 编辑连接」勾选 **启用 Data API 只读访问**，填写 **只读用户名** 与 **只读密码** 并保存
     （口令加密存储、只写不回显；接口只返回 `has_data_ro_password`；编辑时留空=不修改）。旧连接默认
     `data_readonly=0` / 无只读凭据，Data API 会返回 **400** 且不建连、不执行。
   - `conn_id=0` 时优先取「已启用且只读凭据完整」的最小 id Doris 连接；若没有任何可用只读连接，则回落
     第一条 Doris 并返回明确的未启用/缺凭据错误。多 Doris 连接请显式传 `conn_id` 或确认首条连接。
   - **每次执行前的 `SHOW GRANTS` 校验**：应用用只读账号本身执行 `SHOW GRANTS`，仅放行
     `SELECT` / `SELECT_PRIV`（Doris）、`SHOW VIEW`、`SHOW DATABASES`、`USAGE` / `USAGE_PRIV`；
     出现任何写/管理权限、`WITH GRANT OPTION`、角色/未知授权、空结果或解析失败一律拒绝（fail-closed）。
     因此只读账号**只能**授所需库表的查询权限，不要附带任何写权限、管理权限或角色。
   - 参考授权（口令用强口令；具体语法按你的 Doris/MySQL 版本调整）：

     ```sql
     CREATE USER 'd2x_ro'@'%' IDENTIFIED BY '<强口令>';
     GRANT SELECT ON `<业务库>`.* TO 'd2x_ro'@'%';
     -- 在应用将要连接的账号/主机上确认：
     SHOW GRANTS FOR 'd2x_ro'@'%';
     ```

   - `sql_readonly`（`select`/`with` 前缀 + 无分号）仍保留，但只是辅助校验，**不是 SQL AST 沙箱**，
     不能覆盖 `SELECT ... INTO`、部分库的 `WITH ... DELETE`、带副作用的函数等；不要把高权限账号用于对外接口。
   - **未连真实 MySQL/Doris 验证**：`SHOW GRANTS` 解析目前仅通过单元测试的文本 fixture 验证（MySQL 列级
     `SELECT`、Doris `SELECT_PRIV`/`USAGE_PRIV` 等）。首次上线请实际执行一次只读查询并查看后端日志/响应；
     若真实数据库的只读授权文本含白名单之外的权限名被 fail-closed 拒绝，按实际 `SHOW GRANTS` 输出补充
     `api/dataapi.rs::readonly_grant_privilege_allowed` 白名单及 `readonly_grants_parser_accepts_only_read_privileges` 测试。
   - **API Key 审计**：`GET /api/keys/audit?key_id=&limit=`（仅 admin）可查创建/修改/启停/删除记录
     （只含元数据与 `old_meta`/`new_meta`，不含明文 Key/hash）；它是应用层审计，不是防篡改日志。
4. **发布后自检**（把 `<host>` / `<key>` 换成实际值）：

```bash
# 管理面未登录应 401
curl -s -o /dev/null -w '%{http_code}\n' http://<host>:8787/api/dataapis
curl -s -o /dev/null -w '%{http_code}\n' http://<host>:8787/api/keys
# openapi：无 Key 401、没有 _catalog 的 Key 403、含 _catalog 的 Key 200
curl -s -o /dev/null -w '%{http_code}\n' http://<host>:8787/open/openapi.json
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer <无 _catalog 的 key>" \
  http://<host>:8787/open/openapi.json
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer <含 _catalog 的 key>" \
  http://<host>:8787/open/openapi.json
# 已对外接口仍可用（原 Key、原接口名）
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer <接口 key>" \
  "http://<host>:8787/open/<接口名>?<参数>"
```

发布前可先查现有 Key 的 scope，决定哪些需要补 `_catalog`：

```bash
podman exec data2x sqlite3 /data/data2x/data2x.db \
  "SELECT id, name, prefix, apis, enabled FROM api_key;"
```

检查 Data API 只读边界是否生效（管理面需 admin 会话）：

```bash
# 旧连接未启用只读/缺只读凭据时，/open/<接口名> 应报 400（不执行 SQL），在连接管理补全后重试
# 查看审计（需要 admin Cookie；未登录 401、非 admin 403）
curl -s -o /dev/null -w '%{http_code}\n' "http://<host>:8787/api/keys/audit"
```

## 第三轮复审上线检查：Data API 缓存身份与失效（2026-12-15 第三轮）

第三轮复审只改了 Data API 的缓存与只读校验顺序（见报告 §10），**无数据库/环境变量迁移**；上线后请按下面核对。核心行为变化：

- 缓存 key 从 `id|k=v;...` 改为 `v2:` + 结构化 JSON 的 SHA-256：覆盖接口 `id`/`name`/`updated_at`/SQL/参数 schema/`method`/`max_rows`/`timeout_secs`/`cache_secs`、显式 `conn_id`、实际解析出的只读连接 id、整行连接配置摘要（含 `data_readonly` 与只读凭据密文）、`SHOW GRANTS` 摘要以及 `BTreeMap` 形式的完整参数。参数里的 `= ; ,`、多值边界、空值/未传、键顺序都不会再碰撞或误命中。
- **每次 `/open` 请求（包括缓存命中）**都先重新解析当前只读连接、校验 `data_readonly`/只读凭据，并以只读账号执行 `SHOW GRANTS`（白名单同前）。关闭只读、清空凭据、权限被 `REVOKE`/变更授权文本、或源库不可达时一律 fail-closed（400/504/500），**不会回退到旧缓存**；缓存命中现在会多一次 `SHOW GRANTS` 往返（每请求一次，超时计入同一 `timeout_secs` 预算）。
- 修改接口 SQL/定义（`updated_at` 变）/参数 schema/行数上限/超时/接口名，改连接 id 或连接配置（host/端口/库/账号/只读凭据/`data_readonly`），或在数据库侧 `GRANT`/`REVOKE` 导致 `SHOW GRANTS` 行变化，都会使旧 key 失配、重新计算，旧条目不会再被返回。
- 仍保留的边界：TTL 内**源表数据本身**变化按 `cache_secs` 刷新（需要即时数据请把 `cache_secs` 设为 0 或缩短 TTL）；缓存仍是**进程内内存**、不跨实例共享；旧缓存条目不会主动清理（4096 上限 + 过期惰性淘汰），只是不再被读取。

发布后自检（`<host>` / `<admin cookie>` / `<key>` 换成实际值；先准备一个 `cache_secs>0`、已启用只读凭据的 Data API 接口并成功调用一次填充缓存）：

```bash
# 1) 调一次旧定义，确认返回旧 SQL 的结果（填充缓存）
curl -s -H "Authorization: Bearer <key>" "http://<host>:8787/open/<接口名>?<参数>"
# 2) 管理面改该接口 SQL（例如加一列/换 WHERE），保存后立刻用同一 URL 再调：
#    应返回新 SQL 的结果，不能等 TTL 才变
# 3) 把该接口 conn_id 改成另一条 Doris 连接，或改连接配置/只读凭据/主机，保存后立刻再调：
#    应走新连接，不能返回旧连接的数据
# 4) 在连接管理取消「启用 Data API 只读访问」并保存，立刻再调同一 URL（旧缓存仍在内存）：
#    必须返回 400，响应中不能出现旧结果；重新启用并补回只读凭据后再调才恢复正常
# 5) 在 Doris/MySQL 侧 REVOKE 该只读账号的 SELECT（或改为有写权限）后立刻再调：
#    应被 SHOW GRANTS 校验拒绝（fail-closed），不能返回旧缓存；恢复只读授权后应重新计算
# 6) 停掉/断网源库后立刻调一个此前命中的缓存接口：
#    应失败（不会返回旧缓存）；恢复源库后再调应正常
```

401/403 管理面与 `/open/openapi.json` 的 `_catalog` 检查同前。若第 4/5/6 步仍看到旧数据，先确认请求打到了新代码实例（`podman ps` 镜像 tag/滚动重启）并查看后端日志中的 `SHOW GRANTS`/只读校验错误；不要用「清缓存」规避，缓存身份与每次校验本身就是验收点。

回滚提示：第三轮无 schema 变更，可随镜像回退；回退后恢复旧版「仅按 API id + 参数缓存、命中不校验只读」的行为，旧缓存串用/关只读仍命中的风险会回来，仅作紧急止损。
