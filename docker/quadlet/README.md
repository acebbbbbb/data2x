# DATA2X 拆分部署（Podman quadlet，生产用这套）

单体容器（`docker-compose.yml` / 140.59 现有的 `data2x.service`）适合现在这种单机部署；
真要拆成五个进程时，用本目录的 quadlet 单元——每个服务一个 systemd 服务，
谁崩了重启谁，互不牵连。

## 和 compose 的区别

| | `docker-compose.split.yml` | 本目录（quadlet） |
|---|---|---|
| 适用 | 本地验证、开发机 | 生产宿主机（systemd 托管） |
| 自启 | `restart: unless-stopped`（要 Docker 守护进程在） | 开机自启、`Restart=always`、`RestartSec=5` |
| 假死 | 健康检查只标 unhealthy，不重启 | `HealthOnFailure=restart` → 探活失败自动重启 |
| 分组 | `docker compose up -d` | `systemctl start d2x.target` 一次起全部 |

## 安装（Podman ≥ 4.5，140.59 是 5.6）

```bash
# 1) 放单元文件（.container / .network 归 quadlet 管，.target 归 systemd 管）
cp docker/quadlet/*.container docker/quadlet/*.network /etc/containers/systemd/
cp docker/quadlet/d2x.target /etc/systemd/system/

# 2) 准备内部令牌并改两处再启（SEC-01：单元文件不再内置任何默认令牌）
#    - 生成高熵内部令牌，写入 root-only 环境文件；五个单元都通过
#      EnvironmentFile=/etc/data2x/internal.env 读取同一份值：
install -d -m 700 /etc/data2x
( umask 077; printf 'DATA2X_INTERNAL_TOKEN=%s\n' "$(openssl rand -hex 32)" > /etc/data2x/internal.env )
#      令牌可重复使用；不要写进 *.container、shell 历史或仓库。sudo 执行时用 sudo sh -c 包住上面两行。
#    - 所有 *.container 里的 Image=docker.io/library/data2x:0.7.1 → 你要的 tag
#    - d2x-dataapi.container 的 PublishPort（默认只给回环，前置 Caddy/Nginx 做 TLS）
#    - 若 /etc/data2x/internal.env 缺失或令牌不合规（<32 字节、占位值等），五个服务会拒绝启动。

# 3) 数据卷目录（和单体共用同一份，切模式不用搬数据）
install -d -m 755 /data/data2x

# 4) 生效
systemctl daemon-reload
systemctl start d2x.target
systemctl status d2x-control.service --no-pager
```

> 单元文件里的 `Image=` 是**写死的 tag**，升级时改这一行 + `systemctl daemon-reload` +
> `systemctl restart d2x.target`。也可以用 `docker/release_14059.py` 的方式先 `podman load`。

## 验证

```bash
# 控制面（含库探活）
curl -s http://127.0.0.1:8787/api/health
# 五个服务的依赖汇总：谁挂了这里一眼能看到
curl -s http://127.0.0.1:8787/api/health/deps | python3 -m json.tool
# 各自单看
systemctl status d2x-{control,executor,notify,dataapi,modeling}.service --no-pager
```

## 崩溃行为

| 崩的服务 | 影响 | 恢复 |
|---|---|---|
| control | API/前端 502；执行器里在跑的同步**继续跑完**并写库 | 进程退出 → 自动重启；重启后 `boot.rs::reconcile_orphan_runs` 把遗留 RUNNING 运行标成 FAILED |
| executor | 该次运行被 control 判 FAILED（`remote.rs` bail）；盘上 spool 分片保留 | 自动重启；下次重跑从分片续灌（`DATA2X_SPOOL` 功能） |
| notify | 推送失败，不影响同步 | 自动重启 |
| dataapi | 对外接口 502，内部功能正常 | 自动重启 |
| modeling | dbt 构建失败并留日志 | 自动重启 |

**已知限制**：控制面目前没有反向代理 dataapi / modeling 的路由，所以拆分模式下
「对外接口」与「建模台」两个页面要单独访问（`127.0.0.1:8793` / 内网 `8794`），
或者前置一层 Nginx/Caddy 按路径转发。单体模式没有这个问题。
