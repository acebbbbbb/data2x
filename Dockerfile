# DATA2X —— 一个镜像跑全部功能：平台 + dbt 建模台 + 对账/快照的计划任务
#
#   docker buildx build --load -t data2x:0.3 .
#   docker run -d --name data2x -p 8787:8787 -v data2x-data:/data data2x:0.3
#
# 镜像里包含：
#   - linux/amd64 的 data2x 主程序 + sql 小工具（仓库里只有 Windows 的 exe，这里在容器里编）
#   - web/dist 前端静态文件（P1-10：在本 Dockerfile 的 web-builder 阶段用 Node 构建，
#     不再 COPY 本地 web/dist；宿主机不需要装 Node，也不信任本地构建产物）
#   - python3 + dbt-core + dbt-doris + mysql-connector（建模台、对账脚本都要）
#   - tools-runtime/ 白名单运行脚本（P1-10：镜像**不包含**本地 tools/ 里含真实内网主机、
#     口令、令牌的运维脚本；也不含 docker/ 下的 *_14059.py / deploy 等本地敏感运维文件）
#   - data2x-scheduler + 两条例行计划任务（04:00 对账、每 10 分钟刷快照）；P1-02：不再安装
#     Debian cron（非 root 无法运行），调度器只由 entrypoint 在 control/all 角色启动，
#     每条任务再经 data2x-cron-run 的 flock 做跨进程互斥
#   - 以非 root 用户 10001:10001 运行（P2-10）；所有可写数据都在 /data
#
# 构建优化（按 2026-11-30 的 Docker Desktop Rust 构建模板调整）：
#   - cargo-chef 把「依赖清单」和「业务源码」分成两层，改源码不重编 362 个 crate
#   - BuildKit cache mount 持久化 cargo registry / git / target：
#       首次构建慢，之后改源码只编变化的 crate（target 里其余产物直接复用）
#   - CARGO_BUILD_JOBS 默认 6（本机 16 核，实测 6 时 CPU 未打满、内存峰值约 6GB；
#     要更快可 --build-arg CARGO_BUILD_JOBS=8）
#   - runtime 阶段只留二进制 + python venv，Rust 工具链不进最终镜像

# syntax=docker/dockerfile:1.7

# PT-05：精确到小版本，避免大版本浮动（1.101 → 1.102）让 clippy 新规则直接使构建飘红。
# 固定为 1.101（rustc 1.101.0，与开发机 `rustc -V` 及 CI 工具链一致；更新工具链时三处同步）。
# 不使用 rust-toolchain.toml 在此 pin 版本：rustup 可能当成另一套工具链重新下载；
# 版本固定由本 ARG、CI 的 toolchain 与 Cargo.toml 的 rust-version 共同表达。
ARG RUST_VERSION=1.101
ARG CARGO_CHEF_VERSION=0.1.78
ARG CARGO_BUILD_JOBS=6
# 国内直连 PyPI 只有 400KB/s，dbt 依赖两百多兆，换清华源快一个数量级
ARG PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
ARG NODE_VERSION=22

# ============================================================
# Stage W: web-builder —— 在容器内构建前端（P1-10：不再 COPY 本地 web/dist）
#   复用 docker-compose / CI 的同一份 web/package-lock.json（npm ci 可复现）；
#   BUILD 上下文由 .dockerignore 排除 web/node_modules、web/dist、web/.vite。
# ============================================================
FROM node:${NODE_VERSION}-bookworm-slim AS web-builder
WORKDIR /web
COPY web/package.json web/package-lock.json web/.npmrc ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build \
 && test -s dist/index.html \
 && ! grep -rIlE 'enc:v1:|BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY|192\.168\.140\.|DATA2X_INTERNAL_TOKEN=' dist


# ============================================================
# Stage 0: chef —— 装 cargo-chef（这一层会被缓存）
# ============================================================
FROM rust:${RUST_VERSION}-bookworm AS chef
ARG CARGO_CHEF_VERSION
WORKDIR /src
RUN cargo install cargo-chef --version "${CARGO_CHEF_VERSION}" --locked

# ============================================================
# Stage 1: planner —— 从源码里提取依赖清单（recipe.json）
# ============================================================
FROM chef AS planner
WORKDIR /src
COPY . .
RUN cargo chef prepare --recipe-path recipe.json

# ============================================================
# Stage 2: builder —— 先编依赖，再编业务代码
# ============================================================
FROM chef AS builder
ARG CARGO_BUILD_JOBS
ARG CACHE_SCOPE=data2x
ARG TARGETARCH
# sccache 是可选的：默认 0，只有 buildx prune 把 target cache 清掉之后才值得开
ARG USE_SCCACHE=0
# all = 旧的全量镜像（单体 + 五服务 + sql）；指定角色时只编该服务的 feature bin + sql。
ARG BUILD_SERVICE=all
WORKDIR /src

# 本项目的 .cargo/config.toml 打开了 `[net] offline = true`（为了不受别的项目 vendor 影响），
# 容器里没有本地缓存，必须让它联网下载依赖。
ENV CARGO_HOME=/usr/local/cargo \
    CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS} \
    CARGO_INCREMENTAL=0 \
    CARGO_NET_OFFLINE=false \
    SCCACHE_DIR=/root/.cache/sccache

# 0) cargo 包装器：USE_SCCACHE=1 时接上 sccache，否则原样执行。
#    sccache 只在开了开关时才装（单独一层，默认构建也缓存得住）。
COPY docker/cargo-d2x.sh /usr/local/bin/cargo-d2x
RUN chmod +x /usr/local/bin/cargo-d2x \
 && if [ "${USE_SCCACHE}" = "1" ]; then \
      cargo install sccache --locked --version 0.10.0; \
    fi

# 1) 只拿依赖清单，编全部第三方依赖。改业务源码时这一层缓存命中。
COPY --from=planner /src/recipe.json ./recipe.json
RUN --mount=type=cache,id=cargo-registry,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=cargo-git,target=/usr/local/cargo/git,sharing=locked \
    --mount=type=cache,id=sccache,target=/root/.cache/sccache,sharing=locked \
    --mount=type=cache,id=rust-target-${CACHE_SCOPE}-${TARGETARCH},target=/src/target,sharing=locked \
    cargo-d2x cargo chef cook --release --recipe-path recipe.json

# 2) 再拷真实源码。默认 all 编全量；BUILD_SERVICE=notify 时只编 notify feature
#    及其二进制（仍编 sql 小工具给运行时复用），不会连带编其它服务。
COPY . .
# 服务入口已经拆成独立 crate：all 编整个 workspace；单服务只编对应 -p crate
# （该 crate 的 Cargo.toml 已把 data2x-server 的 feature 精确固定为 svc_<role>）。
# sql example 仍属于 data2x-server；单服务路径用 no-default-features 单独编它。
RUN --mount=type=cache,id=cargo-registry,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=cargo-git,target=/usr/local/cargo/git,sharing=locked \
    --mount=type=cache,id=sccache,target=/root/.cache/sccache,sharing=locked \
    --mount=type=cache,id=rust-target-${CACHE_SCOPE}-${TARGETARCH},target=/src/target,sharing=locked \
    set -eux; \
    case "${BUILD_SERVICE}" in \
      all) \
        cargo-d2x cargo build --release --locked --workspace --bins --example sql; \
        for b in data2x data2x-control data2x-executor data2x-notify data2x-dataapi data2x-modeling; do \
          install -D "target/release/$b" "/out/$b"; \
        done; \
        install -D target/release/examples/sql /out/sql ;; \
      control|executor|notify|dataapi|modeling) \
        cargo-d2x cargo build --release --locked -p "data2x-${BUILD_SERVICE}" \
          --bin "data2x-${BUILD_SERVICE}"; \
        cargo-d2x cargo build --release --locked -p data2x-server \
          --no-default-features --example sql; \
        install -D "target/release/data2x-${BUILD_SERVICE}" "/out/data2x-${BUILD_SERVICE}"; \
        install -D target/release/examples/sql /out/sql ;; \
      *) echo "unsupported BUILD_SERVICE=${BUILD_SERVICE}" >&2; exit 2 ;; \
    esac


# ============================================================
# Stage 3: runtime —— 只留跑起来要用的东西
# ============================================================
FROM debian:bookworm-slim AS runtime

ARG PIP_INDEX_URL
# PT-01：镜像可追溯到构建时的 git commit。构建时传：
#   docker build --build-arg GIT_REVISION=$(git rev-parse HEAD) -t data2x:ci .
# 未传时为 unknown（不伪造 revision）。
ARG GIT_REVISION=unknown
LABEL org.opencontainers.image.revision="${GIT_REVISION}"

# ca-certificates：rustls 要根证书才能访问 https（企业微信 / webhook）
# tzdata：容器默认 UTC，不设会让调度时间偏 8 小时
# python3 + venv：entrypoint（seed 检查/原子导入）、dbt 建模台、tools-runtime 运维脚本
# util-linux：flock（data2x-cron-run 的跨进程任务锁；基础镜像已有，显式声明）
# procps：容器内排查（ps）
# 注意：不安装 cron（P1-02）——Debian cron 拒绝非 root（实测 crond.pid/seteuid 报错），
#       改由 /usr/local/bin/data2x-scheduler（Python）读取 /etc/data2x/crontab。
# passwd：useradd/groupadd（创建 uid/gid 10001 的非 root 用户）
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates tzdata python3 python3-venv util-linux procps passwd \
  && rm -rf /var/lib/apt/lists/* \
 && ln -snf /usr/share/zoneinfo/Asia/Shanghai /etc/localtime \
 && echo 'Asia/Shanghai' > /etc/timezone \
 && groupadd --gid 10001 data2x \
 && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin data2x

# dbt 装在独立 venv 里，版本与开发机实测可用的一致（dbt-doris 只支持 dbt-core>=1.10.4）
ENV VIRTUAL_ENV=/app/venv
RUN python3 -m venv /app/venv \
 && /app/venv/bin/pip install --no-cache-dir --upgrade pip -i "${PIP_INDEX_URL}" \
 && /app/venv/bin/pip install --no-cache-dir -i "${PIP_INDEX_URL}" \
      "dbt-core==1.12.6" "dbt-doris==1.0.0" "mysql-connector-python==26.10.0"

WORKDIR /app
# 全量镜像含单体 + 五服务；BUILD_SERVICE=notify 的单服务镜像只含 notify 二进制。
COPY --from=builder /out/ /usr/local/bin/
COPY --from=builder /out/sql /app/bin/sql
# P1-10：前端产物来自 web-builder 阶段；运行脚本只来自 tools-runtime/ 白名单，不 COPY tools/
COPY --from=web-builder /web/dist ./web/dist
COPY tools-runtime ./tools-runtime
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY docker/scheduler.py /usr/local/bin/data2x-scheduler
COPY docker/cron-run.sh /usr/local/bin/data2x-cron-run
COPY docker/crontab /etc/data2x/crontab
RUN chmod 755 /usr/local/bin/entrypoint.sh /usr/local/bin/data2x-scheduler /usr/local/bin/data2x-cron-run /app/bin/sql \
 && chmod 644 /etc/data2x/crontab \
 && chmod 755 /etc/data2x \
 && mkdir -p /data/runs /data/.locks /data/dbt /data/backups \
 && chown -R 10001:10001 /data \
 && chmod 755 /data

# P2-10：默认非 root。named volume 首次创建时会从镜像内 /data 目录拷贝 10001:10001 属主；
# bind mount 需要运维先 `chown -R 10001:10001 <hostdir>`（见 docs/deploy-hardening.md）。
USER 10001:10001

ENV TZ=Asia/Shanghai \
    PATH=/app/venv/bin:/usr/local/bin:/usr/bin:/bin \
    # all = 单体（默认，兼容旧部署）；control/executor/notify/dataapi/modeling = 拆分后的各服务
    DATA2X_SERVICE=all \
    # P1-02：auto=control/all 启动容器内调度器、其它角色不启动；on=仅 control/all 接受；off=全关
    DATA2X_ENABLE_CRON=auto \
    DATA2X_ADDR=0.0.0.0:8787 \
    DATA2X_DB=/data/data2x.db \
    DATA2X_WORK=/data/runs \
    DATA2X_WEB=/app/web/dist \
    DATA2X_DBT_DIR=/data/dbt \
    DATA2X_DBT_BIN=/app/venv/bin/dbt \
    D2X_SQL_BIN=/app/bin/sql

# 数据全部落在这里（uid/gid 10001）：SQLite 库 + .d2xkey 密钥 + 运行日志 + dbt 工程 + 对账日志 + 备份
# 注意：拆分部署时 dbt 与 backups 各自是独立命名卷，只给 modeling / control 挂载；
#       DB、.d2xkey、logs 仍在共享 data2x-data 卷里，属于同一信任域（不是安全隔离）。
VOLUME ["/data"]

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD bash -c 'exec 3<>/dev/tcp/127.0.0.1/8787 && printf "GET /api/health HTTP/1.0\r\n\r\n" >&3 && head -1 <&3 | grep -q 200'

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
