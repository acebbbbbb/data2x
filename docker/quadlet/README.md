# DATA2X 拆分部署（Podman quadlet，生产用这套）

单体容器（`docker-compose.yml` / 现有 `data2x.service`）适合单机部署；要拆成五个进程时，
用本目录的 quadlet 单元——每个服务一个 systemd 服务，谁崩了重启谁，互不牵连。

> 部署加固（P1-02 cron 唯一 / P1-10 镜像不含本地 `tools/` / P2-10 非 root 与最小挂载 /
> P2-11 种子导入原子化）的完整设计、回滚与验收清单见 [`docs/deploy-hardening.md`](../../docs/deploy-hardening.md)。
> 本文只给 quadlet 的安装与运维要点。

## 和 compose 的区别

| | `docker-compose.split.yml` | 本目录（quadlet） |
|---|---|---|
| 适用 | 本地验证、开发机 | 生产宿主机（systemd 托管） |
| 自启 | `restart: unless-stopped`（要 Docker 守护进程在） | 开机自启、`Restart=always`、`RestartSec=5` |
| 假死 | 健康检查只标 unhealthy，不重启 | `HealthOnFailure=restart` → 探活失败自动重启 |
| 分组 | `docker compose up -d` | `systemctl start d2x.target` 一次起全部 |
| 数据 | 命名卷 `data2x-data` + `data2x-dbt` + `data2x-backups` | 宿主目录 `/data/data2x` + `/data/data2x-dbt` + `/data/data2x-backups` |

## 角色、挂载与 cron 归属（P1-02 / P2-10）

镜像默认 `USER 10001:10001`；单元里也显式写了 `User=10001:10001`。**不再以 root 运行**。

| 单元 | 角色 | 共享目录 `/data/data2x` → `/data` | 专属目录 | 容器内 cron 调度器 |
|---|---|---|---|---|
| `d2x-control` | control | ✅（DB、`.d2xkey`、logs） | `/data/data2x-backups` → `/data/backups` | **唯一启用**（`auto`/`on`） |
| `d2x-executor` | executor | ✅（DB、`.d2xkey`、logs） | — | disabled（即使设 `on` 也拒绝） |
| `d2x-notify` | notify | ✅（DB、`.d2xkey`、logs） | — | disabled（即使设 `on` 也拒绝） |
| `d2x-dataapi` | dataapi | ✅（DB、`.d2xkey`、logs） | — | disabled（即使设 `on` 也拒绝） |
| `d2x-modeling` | modeling | ✅（DB、`.d2xkey`、logs） | `/data/data2x-dbt` → `/data/dbt` | disabled（即使设 `on` 也拒绝） |

**为什么每个角色都挂共享目录**：`boot.rs` 对所有角色都会 `crypto::init`，需要同目录的
`.d2xkey` 解库里的密文凭据；SQLite 库也在同一目录。因此 `data2x.db`、`.d2xkey`、`logs/`
属于**同一信任域**：能读该目录的容器（或能进容器的人）就能读库和密钥。`/data/dbt` 与
`/data/backups` 拆成独立目录，只是最小权限/缩小误写面，**不是**安全隔离。真正隔离需要
分主机、分库或外部密钥服务；dbt 模型由管理员编写，可以执行任意 SQL/脚本。

**cron 两条任务**（04:00 对账、每 10 分钟刷快照）由 control 容器内的 `data2x-scheduler`
读取 `/etc/data2x/crontab` 触发，每条都经 `/usr/local/bin/data2x-cron-run` 的
`flock -n /data/.locks/<name>.lock` 做跨进程互斥，重复触发会记录 `skip ... lock busy`
而不会重叠执行。`DATA2X_ENABLE_CRON=auto`（默认）/ `on` / `off`：

- `auto` / `on`：**只有** control（或单体 all）启动调度器；executor/notify/dataapi/modeling
  即使设成 `on` 也拒绝启动，日志为 `[entrypoint] cron disabled role=<角色> ...`；
- `off`：任何角色都不启动容器内调度器（手工点击运行不受影响）。

调度器把任务日志写到 control 的 `/data/verify-YYYYMMDD.log` 与
`/data/refresh_snaps-YYYYMMDD.log`（即宿主 `/data/data2x/` 下）。
不要在别的角色上设 `on` 期待"接管"：它们不是调度器的所有者。

## 安装（Podman ≥ 4.5，建议 5.x；需 systemd 与 SELinux 允许 `:Z` 重标签）

```bash
# 1) 宿主机数据目录：先建好并交给 10001:10001（镜像/容器都不再是 root，不能替你 chown）
sudo install -d -o 10001 -g 10001 -m 750 /data/data2x
sudo install -d -o 10001 -g 10001 -m 750 /data/data2x-dbt        # 仅 modeling
sudo install -d -o 10001 -g 10001 -m 750 /data/data2x-backups    # 仅 control
# 从旧 root 镜像/旧目录升级：已有文件也要改属主
# sudo chown -R 10001:10001 /data/data2x /data/data2x-dbt /data/data2x-backups

# 2) 放单元文件（.container / .network 归 quadlet 管，.target 归 systemd 管）
sudo cp docker/quadlet/*.container docker/quadlet/*.network /etc/containers/systemd/
sudo cp docker/quadlet/d2x.target /etc/systemd/system/

# 3) 内部令牌 / 管理员口令 / cron 凭据（root-only 环境文件；不要再写进 unit）
sudo install -d -m 700 /etc/data2x
sudo sh -c '( umask 077; printf "DATA2X_INTERNAL_TOKEN=%s\n" "$(openssl rand -hex 32)" > /etc/data2x/internal.env )'
# 首次部署可选：显式管理员口令（需过口令策略）；不写则首次启动随机生成并只打印一次
# sudo sh -c 'printf "DATA2X_ADMIN_PASSWORD=%s\n" "<强口令>" >> /etc/data2x/internal.env'
# cron 对账/刷快照（control 需要；不配置则到点任务以清晰错误退出，不影响主服务）：
#   DATA2X_DORIS_HOST / DATA2X_DORIS_PORT（默认 9030）/ DATA2X_DORIS_USER /
#   DATA2X_DORIS_PASSWORD / DATA2X_DORIS_DB（默认 SAPDATA）
#   以及登录平台用的 DATA2X_USER / DATA2X_PASSWORD，或宿主 /data/data2x/.verify_creds.json
#   （0600、属主 10001）。示例（不要在 shell 历史里留明文，用编辑器写入 root-only 文件）：
# sudo sh -c '( umask 077; cat >> /etc/data2x/internal.env ) <<EOF
# DATA2X_DORIS_HOST=<doris-fe-host>
# DATA2X_DORIS_USER=<doris-user>
# DATA2X_DORIS_PASSWORD=<doris-password>
# DATA2X_USER=<platform-login>
# DATA2X_PASSWORD=<platform-password>
# EOF'
# 说明：EnvironmentFile 由 systemd（root）读取后注入容器，文件本身不必给 10001 赋权。
#   本目录单元让五个容器共用这一个 EnvironmentFile，因此 DATA2X_DORIS_* 对五个角色都可见，
#   这是便利性对最小权限的折中；若要把 Doris 凭据只给 control，可拆出
#   /etc/data2x/cron.env，仅 d2x-control.container 加一行 EnvironmentFile=/etc/data2x/cron.env，
#   并从 internal.env 移走这些变量（compose 拆分文件默认已只给 control）。
#
# 4) 镜像 tag：单元里写的是 Image=docker.io/library/data2x:latest，请改成你实际
#    build/podman load 的版本 tag（生产建议固定版本，回滚可预测）。
#    例如：sudo sed -i 's#data2x:latest#data2x:0.12.9-hardened#' /etc/containers/systemd/d2x-*.container
#    另外按需改 d2x-dataapi.container 的 PublishPort（默认仅回环，前置 Caddy/Nginx 做 TLS）。
#    拆分模式下页面入口需要把 `/api/dataapis*`、`/api/keys*`、`/open*`、`/api/modeling/*`、
#    `/api/notify/*` 分别转到 dataapi/modeling/notify（控制面自己不代理）；仓库给了
#    `data2x.nginx.conf` 作为 8787 网关示例（control 改为监听 127.0.0.1:8788）。
#
# 5) 生效
sudo systemctl daemon-reload
sudo systemctl start d2x.target
systemctl status d2x-control.service --no-pager
```

> **SELinux / 权限**：五个服务共享同一个宿主卷，**必须用 `Volume=...:z`（shared）而不是 `:Z`**。
> `:Z` 会给每个容器分配不同的 MCS 标签、相互覆盖，140.59 实测导致
> `SQLite locking protocol` / `/data/dbt: Permission denied`。目录属主必须能被容器内 uid 10001 读写；
> 若宿主启用了 rootless Podman，请确认 10001 映射（本目录按系统级 Podman 写）。
> **升级**（含从旧 root 镜像升级）：停服务 → `chown -R 10001:10001` 三个数据目录 →
> 更新 Image tag → `systemctl daemon-reload && systemctl restart d2x.target`。
> entrypoint 会先校验已有库与 `.d2xkey`（加密库缺 key 会拒绝启动而不是生成新 key）。
> 旧 root 镜像写出的 `root:root` 文件在改名后会导致新容器无法写：**先 chown 再启动**。

## cron 凭据（P1-10）

镜像不再内置任何内网主机、账号、口令；`tools-runtime/` 里的 `verify_sync.py`、
`refresh_snaps.py`、`refresh_table.py` 只从环境变量读 Doris 配置（`DATA2X_DORIS_*`），
缺 `DATA2X_DORIS_HOST` / `DATA2X_DORIS_USER` 会打印明确错误并非 0 退出。
平台登录用 `DATA2X_USER`/`DATA2X_PASSWORD` 或 `/data/data2x/.verify_creds.json`（0600）。
镜像里 **不再有** 本地 `tools/` 的其余脚本，也没有 `docker/*_14059.py`、`deploy_14059.py`
等本地运维文件。`/data/verify-*.log`、`/data/refresh_snaps-*.log` 在共享目录里，
含运行输出，按需控制宿主目录读权限（750 + 属主 10001）。

## 验证

```bash
# 控制面（含库探活）
curl -s http://127.0.0.1:8787/api/health
# 五个服务的依赖汇总
curl -s http://127.0.0.1:8787/api/health/deps | python3 -m json.tool
# 各服务状态
systemctl status d2x-{control,executor,notify,dataapi,modeling}.service --no-pager
# 进程是 10001 而不是 root；只有 control 的日志有 cron enabled/启动，其它是 cron disabled
podman inspect d2x-control --format '{{.Config.User}} {{.Config.Image}}'
podman logs d2x-control 2>&1 | grep -E '\[entrypoint\].*cron|cron (启动|disabled)'
for s in executor notify dataapi modeling; do podman logs d2x-$s 2>&1 | grep -E 'cron (启动|enabled)' && echo "异常：$s 不应启动 cron"; done
# 确认挂载：control 有 backups 无 dbt；modeling 有 dbt 无 backups；其它只有 /data
podman inspect d2x-control --format '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}'
podman inspect d2x-modeling --format '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}'
```

升级/回滚与故障排查见 [`docs/deploy-hardening.md`](../../docs/deploy-hardening.md)。
**未验证边界**：本目录的 systemd/quadlet 行为（`HealthOnFailure`、`User=`、`:Z`、开机自启）
只在文档层面按 Podman 语法核对，未在真实 systemd 主机上执行；`podman` 不是 Docker，禁止直接
`systemctl start` 前请 `systemd-analyze verify` + `podman run` 手工试跑一个单元。
