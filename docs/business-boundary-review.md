# DATA2X 业务边界评审

日期：2026-12-24  
基线：`main@a530566`（五服务 quadlet 已上线，feature gate 已加入）  
决策修订：2026-12-24 用户确认，平台首页（概览 Dashboard）归「身份与平台管理」，
**不归数据集成核心域**。

## 结论摘要

**现有五个进程是有依据的「运行/故障域」拆分，但不能称为业务上抽象出来的最优服务边界。**

- `control` 实际是：集成控制面 + 数据治理 + 身份/权限 + 系统管理 + MCP 的模块化单体。
- `control` 归「身份与平台管理」的平台控制面，包含用户能直接看到的概览首页 Dashboard；
  数据集成核心域只指同步执行的数据面（`executor`），不能把控制面算进去。
- `dataapi`（数据服务）和 `modeling`（数据开发）的边界清楚，`notify` 是独立的支撑域。
- 五个服务共享同一个 SQLite schema、同一个 `.d2xkey`、同一个数据卷，没有数据所有权隔离；代码依赖也有跨域复用。
- **建议：保留当前 5 个部署单元，不继续拆成更多在线服务；先把业务域和数据所有权定清楚。**
  真正的 crate / 镜像拆分应等边界确认后再做，否则只是把现在的耦合搬到新的 crate 里。

## 评审方法与限制

证据来自当前仓库（不是印象）：

- 现有文档的设计理由：`README.md`「拆成多进程（2026-12-04）」明确写的是故障会连坐——dbt 起 Python、对外接口被刷、推送连外网，都可能拖垮「看任务列表、发一个运行」；拆分的直接理由是故障隔离和资源特性。
- `db.rs` 的 41 张业务/系统表。
- `api/` 模块的 `.route(` 静态扫描：源码里约 129 处 API 路由调用，其中 `control` 挂载的模块约占 109 处，`dataapi` 12、`modeling` 8；另有 `notify.rs` 里 6 处。`.route` 调用数不是 HTTP 方法/路径数，但与 `api/policy.rs` 的 180 条 method+path 策略表合计的 135 次调用一致。
- 按当前 `crate::` 引用做的模块闭包粗算（去掉测试代码、非精确运行时调用图）：

| feature | 被编译的业务模块数 | 源文件量级（含测试代码，仅示意） |
| --- | ---: | ---: |
| `svc_control` | 76 / 76 | ≈2.35 MB |
| `svc_executor` | 36 | ≈1.05 MB |
| `svc_notify` | 36 | ≈1.05 MB |
| `svc_dataapi` | 28 | ≈0.96 MB |
| `svc_modeling` | 28 | ≈0.78 MB |
| 五者公共闭包 | 25 | ≈0.70 MB |

限制：没有做产品/团队负责人访谈，没有生产调用量与事务链路采样；以下结论是「代码与部署证据驱动的边界评审」，
最终业务 ownership 仍应由负责人确认。

## 当前五个部署单元的业务位置

| 部署单元 | 现有职责 | 更像什么 | 判断 |
| --- | --- | --- | --- |
| `control` | 连接/元数据、任务、调度、运行、队列、回填、对账、预检、权限、指标、质量、异常、数据健康、MV、血缘、目录、统计、MCP、系统/备份、前端 SPA | 多个业务域组成的模块化单体 | 边界过宽，是当前最大问题 |
| `executor` | 同步执行、并发限流、lease、spool、Stream Load | 数据集成的执行 worker | 运行时隔离合理，但不是独立业务域 |
| `dataapi` | `/open/*`、接口定义、API Key、配额、限流、调用审计 | 数据服务（数据产品出口） | 边界清楚，适合独立部署 |
| `modeling` | dbt 项目/模型、构建、Python 子进程 | 数据开发工作台 | 边界清楚，适合独立部署 |
| `notify` | 渠道、模板、发送记录、投递 | 通知支撑域 | 独立故障域合理，但不拥有核心业务数据 |

按「控制面 / 数据面」口径，五个进程里实际有 **平台控制面 + 3 个业务域 + 1 个支撑域**：

1. **身份与平台管理（平台控制面）**：`control`。登录/会话、权限、设置、系统管理、
   数据治理，以及平台首页 Dashboard（SPA 壳 + `/api/overview` + `/api/stats/overview`
   + `/api/stats/series`）。**数据集成执行域挂掉时，这个服务必须还活着，首页要能打开查看。**
2. **数据集成（核心域的数据面）**：`executor`。同步执行、并发限流、lease、spool；
   连接/任务/调度/运行的定义与可见性留在平台控制面，执行不放在平台进程里。
3. **数据开发**：`modeling`，拥有 dbt 工程文件与构建过程。
4. **数据服务**：`dataapi`，拥有对外接口、API Key、配额和调用审计。
5. **通知（支撑域）**：`notify`，拥有渠道、模板、发送日志。

数据治理（质量、指标、异常、数据健康、物化视图、血缘、目录、统计）和
`app_user/app_session/perm/column_mask`、`setting`、`backup_log`、`system` 同属
身份与平台管理的 `control` 服务。这是控制面/数据面口径，不再声称 `control` 属于
数据集成核心域。

## 主要发现

### F1（高）control 不是一个业务域，而是模块化单体

`routes_control()` 聚合了连接、任务、运行、概览、探针、对账、预检、指标、质量、异常、数据健康、统计、系统、DAG、权限、目录、MCP 等约 109 处路由注册；
`svc_control` 的编译闭包仍是全部 76 个模块。命名上的「控制面」掩盖了它同时承担的数据治理与身份平台职责。
如果把 control 直接当成一个微服务边界，后续任何治理/指标/血缘改动都会触发控制面整体重建与发布。

### F2（高）没有数据所有权边界

五服务共用同一份 SQLite（`data2x.db`）、同一个 `.d2xkey`、同一套 schema 和同一个数据卷；所有角色都通过 `boot::init → db::open` 打开同一库，没有按服务限制连接、表或写权限。
若干明显的跨域读写：

- `notify` 为渲染通知，直接读 `run` / `run_table` / `chain_run` / `job`；写自己的 `notify_channel` / `notify_log`。
- `executor` 直接读 `job` / `job_table` / `conn`，写 `run` / `run_table` / `run_event` / `resource_lease`。
- `dataapi` 直接读 `conn`（连接配置）和 `data_api` / `api_key` / 配额表，写 `api_call` 等。
- `modeling` 读 `conn`、任务元数据和 dbt 工程文件。
- `control` 能读几乎所有表（管理、备份、对账、概览）。

这说明「每个服务拥有自己的数据」尚未成立。现在拆 DB 只会立刻暴露跨库 JOIN / 同步一致性问题，不能先拆 schema。

### F3（高）代码层仍有跨域依赖，feature gate 只是编译裁剪

- `api::mcp`（control）直接调用 `api::dataapi::verify_key`，所以 control 仍必须编译 dataapi 模块。
- `api::lineage`、`engine::backup`（control）直接使用 `modeling::base_dir`，所以 control 仍必须编译 modeling；control 的 backup 也跨到了建模域。
- `engine::{runner,scheduler,health,quality,stats,anomaly}` 调用 `notify::{send_alert,after_run,...}`，通知是横切支撑，但这让 executor/control 都依赖 notify 实现。
- `boot` 的公共 AppState 直接持有 `native::Hub`、`resource::Gate`、`ratelimit::Limiter`、SeaTunnel client；不搬数据的角色也会依赖执行引擎的数据结构。

这些依赖有些是合理的共享内核（认证、DB、meta、state），但 dataapi key 校验、modeling 目录、通知发送目前仍不是清晰的契约。

### F4（中）部分拆分是合理的

- `executor` 独立：长运行、并发/内存/网络负载大，控制面重启不该中断同步，支持单独扩容；**作为同域 worker 分离是合理的**。
- `dataapi` 独立：外部只读流量、API Key、限流、配额、审计，面向外部系统，单独限制 blast radius 合理。
- `modeling` 独立：Python/dbt 子进程可能慢、占内存，独立目录/发布节奏合理。
- `notify` 独立：外部 webhook 超时会拖慢调用方；独立重试/记录合理，但它是**支撑域**，不要包装成核心业务服务。

### F5（中）治理域值得讨论，但现在不适合拆成第 6 个服务

`api::quality`、`metrics`、`anomaly`、`datahealth`、`mv`、`lineage`、`catalog`、`stats`、`compare`、`precheck`、`reconcile` 这些模块像是一个「数据治理」域的候选。
但它们与 control 的 task/run/connection 元数据紧密耦合、经常做跨表查询，且当前是同一团队/同一发布节奏。
拆出去会马上需要读模型、事件/同步和一致性问题；在当前规模和单 SQLite 的约束下，**先作为 control 内的模块化边界**更划算。

## 边界判断

「最优」取决于判据。按微服务常用标准逐项看当前五服务：

| 判据 | 当前状态 |
| --- | --- |
| 独立故障域、独立重启 | 五服务已做到；executor/dataapi/modeling/notify 优势明显 |
| 独立扩缩容 | 有，但共用 SQLite 写入串行，扩缩容收益受库限制 |
| 独立业务 ownership | control 是身份与平台管理的平台控制面（含首页/治理）；executor 是数据集成执行域；仍没有纯 DDD 的一服务一域 |
| 独立数据所有权 | 不通过，五服务共库共卷 |
| 独立编译/部署 | feature gate 已实现部分编译裁剪，但还不等于独立 crate/镜像；control 闭包仍是全量 |
| 独立变更频率/团队 | 未做组织/访谈确认，不能认证 |
| 独立发布故障不连坐 | 部分做到；共有库和同步锁/重启仍会连坐 |

因此：**作为当前单机/内网、小团队的运行拓扑，五个是可辩护的；作为业务限界上下文或最终目标架构，它还不是最优解。**

## 建议的目标边界（不改部署数量）

| 目标业务域 | 归属 | 包含能力 | 现在是否独立部署 |
| --- | --- | --- | --- |
| 身份与平台管理 | `control` | 登录/会话/权限/设置/系统管理、治理模块、**平台首页 Dashboard** | 是 |
| 数据集成（核心域数据面） | `executor` | 同步执行、并发限流、lease、spool、Stream Load | 是 |
| 数据集成（管理面） | `control` 的平台管理能力 | conn/meta、job、chain、backfill、run 定义与调度 API | 在 control 内，不另拆服务 |
| 数据开发 | modeling | dbt 模型、构建、日志、dbt 卷 | 是 |
| 数据服务 | dataapi | `/open`、api_key、配额、API 审计 | 是 |
| 数据治理 | control 的内部模块 | quality、metrics、lineage、catalog、mv、health、anomaly | 否，先模块化 |
| 通知（支撑域） | notify | channel、template、log、投递 | 是 |

核心判断：**按用户的可用性要求，control 是平台控制面，不是数据集成核心域。**
平台首页必须由 control 自己提供；不要把它做成「先调 executor/integration 服务再渲染」的页面。
现有首页三个 API 都直接读共享 SQLite（`api/overview.rs`、`api/stats.rs` 没有
reqwest 调用 executor/notify/dataapi/modeling），结论是：

- 首页 SPA 静态资源、`/api/overview`、`/api/stats/overview`、`/api/stats/series`
  及登录/会话 API 必须留在 `control` 路由表；
- `executor` 是数据集成核心域的数据面；它停了只会让新同步停住，平台登录、首页、
  历史统计仍可打开；
- 不因为把 data integration 叫「核心域」就把 control/首页划进去，也不为了纯 DDD
  把 control 进一步拆成在线服务。

## 进入 crate / 镜像拆分前的前置条件

1. 给每个表写唯一 owner（或明确 shared read-only / shared-write 例外），并标注跨域读取。
2. 先收口三个具体耦合：dataapi key 校验抽到 shared auth contract；modeling 路径抽成接口；通知发送成为明确的异步边界/HTTP 客户端。
   首页读模型也要单独收口：`api/overview.rs` 目前 `use crate::api::runs::{list_runs, RunOut}`，
   未来拆 crate 时不能因此让平台控制面运行时依赖 integration 服务；应把 `RunOut`/最近运行
   查询放进平台自有的只读模型（或 shared read-model crate），平台只读自己的快照/SQLite，
   不通过 HTTP 调 executor/integration。
3. `boot` 的 AppState 只保留各服务真正需要的共享能力，去掉所有角色都携带 native/runner/notify/modeling 类型的问题。
4. 确认「独立部署」的目标形态：如果仅为了发布效率，可先做每服务镜像（保留已完成的 feature gate），不必再改业务域。
5. 每个域有可度量的单独扩容理由、故障演练和回滚策略；否则保持粗粒度拆分。

## 决策建议

- **本轮不改服务数量，不做 control 的进一步拆域；control 整体归身份与平台管理。**
- 把当前五服务文档中的定位改为「身份与平台管理 control（含首页/治理）+ 数据集成执行
  executor + 数据开发 modeling + 数据服务 dataapi + 通知 notify」。
  **平台首页 Dashboard 的归属必须写死在 control，不能归数据集成核心域。**
- 下一阶段的工程工作按两条线分开：
  - **发布工程线**：每服务独立镜像/独立发布（低风险，和业务域无关）。
  - **业务架构线**：先做 ownership 契约与 control 内部模块治理，再决定是否拆「数据治理」。
- 这份评审的「最优解」结论是：**当前保留 5 个部署单元；按控制面/数据面分离，
  control 属于身份与平台管理且保留首页，executor 属于数据集成执行核心域。**
  领域模型上 control 仍需继续模块化，但不能再把它拆成第 6 个在线服务来解决 DDD 纯度问题。

## 附：验证口径

- `db.rs`：41 个 `CREATE TABLE IF NOT EXISTS`。
- `api/policy.rs`：180 条 method+path 策略；源码 `.route(` 合计 135 次（control 109 / dataapi 12 / modeling 8 / notify 6，基于非测试区静态计数）。
- feature 闭包为 `crate::` 引用粗算，用于比较归属和依赖，不是编译期精确连接图。
- 本报告起初是评审；2026-12-24 已开始第一轮边界契约落地（见下），服务拓扑不变；
  当前生产仍是 `data2x:20261224-notify-boundary` 五服务拆分版。

## 2026-12-24 第一轮落地（边界契约）

按用户确认「control 归身份与平台管理，首页归 control」开始改代码，只收口编译依赖，
不改运行拓扑、不加服务：

- **共享 API Key 鉴权契约**：`api::key_auth` 承接 `verify_key` / `KeyCtx` / 限流配额和
  sha256 常量时间比对；`api::dataapi` 与 `api::mcp` 分别调用它。`api::dataapi` 不再
  编进 `svc_control`（只 `svc_dataapi` 编译），MCP 不再依赖整个对外接口模块。
- **dbt 路径契约**：新增 `paths::dbt_dir(&work_dir)`；`modeling`、`api::lineage`、
  `engine::backup` 共用。`modeling` 现在只由 `svc_modeling` 编译，control 不再因
  备份/血缘而编译 dbt 业务模块。
- **首页只读模型**：新增 `api::run_view::{RunOut, list_runs}`；`api::overview` 只读这个
  平台自己的摘要查询，不再 import `api::runs`。`api::runs` 仍供任务管理 API 使用，
  但首页没有对执行/控制路由的编译依赖。
- 验证：`svc_control`、`svc_dataapi`、`svc_modeling`、`svc_executor`、`svc_notify`
五套 `cargo check -p data2x-<role>` 全通过（第五轮拆分服务 crate 后的现行命令）；
  `cargo check --all-features --all-targets` 通过；`cargo test --lib` **424 passed / 1 ignored**。

## 2026-12-24 第二轮落地（通知边界）

- 新增 `notify_client`：control/executor 的调用方只依赖 `after_run` / `after_chain` /
  `send_alert` / `send_stat_alert`。有 `DATA2X_NOTIFY_URL` 时走
  `/internal/notify/{run,chain,alert,stat}`；只有 `full` 单体且未配 URL 时才走进程内
  本地实现。未配 URL 的拆分角色会告警并返回 0，不再悄悄把 notify 实现编进来。
- 新增 `api::internal_notify`（只随 `svc_notify` 编译）承接四个 notify 内部端点及
  `InternalAuth`；`api::internal_http` 提供共享内部令牌提取器与 `/internal/health`。
  `api::internal` 只保留 `/internal/sync/*`，notify 不再编入 runner/调度引擎。
- `notify` 模块现在只由 `svc_notify` 编译；`engine::{runner,chain,scheduler,health,quality,anomaly,stats}`
  的通知调用改走 `notify_client`。指标规则告警实现移到 `notify::send_stat_alert`，
  HTTP 契约只传渠道 id/文本，不在服务间传解密后的 webhook secret。
- `d2x-executor.container` 显式补 `DATA2X_NOTIFY_URL=http://d2x-notify:8792`：
  executor 的历史 `after_run` 仍发通知，现在经 notify 服务投递。
- 验证：五套 feature check 全通过；`cargo check --all-features --all-targets` 通过；
  `cargo test --lib` **424 passed / 0 failed / 1 ignored**。`api::policy` 的 source scan
  对账通过（137 个 `.route` 调用 / 182 条 method+path / 18 条 Public）。

## 2026-12-24 第三轮落地（AppState 与 engine 类型裁剪）

- `AppState` 按 feature 条件编译字段：`st / native / running / sem / gate` 只给
  control + executor（真正需要执行状态的两个角色）；`limiter` 只给 control + dataapi
  （API Key 限流）；notify/dataapi/modeling 只剩 `db + cfg`。
- `boot::init` 只为对应 feature 构造这些字段；未启用的角色不再携带同步执行器 memory/gate 状态。
- 清除上一轮通知边界遗留的门：notify 不再编译 `engine::{conf,health,params,precheck,quality,remote,runner}`
  和 `ddl`；`engine::{native,seatunnel}` 只给 control/executor，`ratelimit` 只给
  control/dataapi；`notify_client` 只在 control/executor/notify 编译。
- 按 cargo depfile 实测的编译源文件数（去测试模块的近似，仅比较前后）：

| feature | 第三轮前 | 第三轮后 |
| --- | ---: | ---: |
| control | 79 | 79 |
| executor | 40 | 39 |
| notify | 41 | 30 |
| dataapi | 33 | 30 |
| modeling | 32 | 28 |

- 验证：五套 feature `cargo check -p data2x-<role>` 全通过；`cargo check --all-features --all-targets` 通过；`cargo test --lib`
  **424 passed / 0 failed / 1 ignored**。

## 2026-12-24 第四轮落地（独立镜像发布流水线）

- `Dockerfile` 新增 `BUILD_SERVICE`（默认 `all`，全量单次构建路径不变）。传
  `control|executor|notify|dataapi|modeling` 时只跑该 feature 的 `--bin data2x-<role>
  --example sql`，runtime 改为 `COPY --from=builder /out/ /usr/local/bin/`，单服务镜像内
  不再塞进另外四个不可用的二进制。
- 本地（含凭据、被 .gitignore 排除）`release_14059.py`、`deploy_14059.py` 增加 `--service`：
  只构建该 feature tag；部署时只改目标机现有 `d2x-<role>.container` 的 `Image=` 并重启
  该 unit，不改其它四个 unit，不重写 nginx。`--service` 默认必须配五服务 split 拓扑。
- 实测：`--service notify --tag 20261224-notify-svc1` 产出镜像 `/usr/local/bin` 仅有
  `data2x-notify`（检查 `/usr/local/bin/data2x-control` 不存在）并带 sql；上传 181.5MB；
  部署后 `d2x-notify` 变为 `data2x:20261224-notify-svc1` 且 healthy，**其余四个容器
  保持 `notify-boundary`、Up 54 分钟未被重启**，`/api/health/deps` 四项（含 notify）ok。
  该单服务镜像仍共享 runtime 基础层（Python/dbt venv/web 资源），本轮独立的是二进制/tag/
  发布单元，不是把 runtime 层也裁到最小；每服务镜像真正 slim 是后续优化。

## 2026-12-24 第五轮落地（服务入口独立 crate）

- workspace 从 1 个 package 变为：`data2x-server`（业务 lib + 单体 `data2x`）+
  `data2x-control / data2x-executor / data2x-notify / data2x-dataapi / data2x-modeling`
  五个服务 package。原 `data2x-server/src/bin/*.rs` 全部删除，入口迁到各自
  `crates/data2x-*/src/main.rs`。
- 每个服务 package 以 `default-features=false, features=["svc_<role>"]` 依赖
  `data2x-server`；`cargo tree -p data2x-notify -e features -i data2x-server` 实测只为
  `svc_notify`。因此单服务构建/发布现在从 crate 入口开始：`cargo build --release -p data2x-notify`。
- Dockerfile 同步改为：all 用 `--workspace --bins --example sql`；BUILD_SERVICE 用
  `-p data2x-<role> --bin data2x-<role>`，sql 用 `-p data2x-server --no-default-features
  --example sql`。本地 release/deploy 的 `--service` 流程沿用上一轮。
- 这是入口/构建/发布单元的**独立 crate 化**；业务实现仍共享 `data2x-server` library，
  还不是按业务域把内部模块拆成多个 library crate。要拆共享 lib 仍需继续收紧依赖。
- 验证：`cargo check --workspace --bins --examples` 通过；五个 `cargo check -p data2x-<role>`
  通过；`cargo test --workspace --lib` **424 passed / 0 failed / 1 ignored**。
- 再次用 `BUILD_SERVICE=notify` 构建 `data2x:20261224-notify-crate` 并单服务部署成功：
  镜像仍只含 `/usr/local/bin/data2x-notify`；`d2x-notify` 的 Image 变为该 tag，其余四个
  保持 `notify-boundary` 且已 Up 约 1 小时未重启；`/api/health/deps` 四项 ok。
