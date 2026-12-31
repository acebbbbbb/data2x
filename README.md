# Data2X

HANA / MySQL → Doris 的可视化同步平台。单机运行，替代原来 DolphinScheduler + 手写 conf 的做法。

- **后端**：Rust · axum · SQLite · **原生直连引擎**（hdbconnect / mysql_async → Doris stream load）
- **前端**：Vue 3 · Vite · 液态玻璃（liquid glass）设计
- **范围**：一个任务包含多张表，表之间无依赖；调度、并发保护、失败重试、失败告警都在平台内完成
- **不再需要 SeaTunnel 容器**：`DATA2X_ENGINE=native` 是默认值，旧通路保留一个环境变量可回退

## 界面截图（2026-12-19 实拍）

部署环境 `http://192.168.140.59:8787`（Data2X v0.12.9）的 16 张真实页面截图，统一 1440×900：
概览、连接管理、资产目录、数据健康、同步任务、运行监控、物化视图、血缘、建模台、数据接口、指标、数据质量、推送设置、设置，另附登录页和新建任务设计器。
索引、采集校验与页面状态见 [`docs/screenshots/2026-12-19/README.md`](docs/screenshots/2026-12-19/README.md)。

![Data2X 概览（2026-12-19 部署环境实拍）](docs/screenshots/2026-12-19/01-dashboard.png)

## 快速开始

```powershell
# 开发（后端 8787 + 前端 5173 热更新）
.\scripts\dev.ps1

# 生产（前端 dist + release 二进制，后端直接托管页面）
# SEC-01：生产必须先提供服务间内部令牌（≥32 字节高熵随机值，例如 `openssl rand -hex 32`）；
# 缺失、过短、占位或低熵值会拒绝启动。仅本机单进程试跑可改用 `$env:DATA2X_DEV_MODE='1'`（一次性随机令牌）。
$env:DATA2X_INTERNAL_TOKEN = '<openssl rand -hex 32 的输出>'
.\scripts\build.ps1
.\target\release\data2x.exe
# 打开 http://127.0.0.1:8787
```

首次运行会在 `data/data2x.db` 建库，并在「连接管理」里录入 HANA / Doris 的地址与密码。
首次启动会创建管理员 `admin`（仅在用户表为空时创建）：初始口令取 `DATA2X_ADMIN_PASSWORD`；显式设置时必须通过强口令校验（≥12 字符、非弱口令/非账号名/非连续序列，首尾空白忽略），不合规直接拒绝启动且不建号；未设置且认证开启时随机生成并**只在本次启动日志里打印一次**（不再有生产默认 `admin/admin`）；登录后请立即在「用户」里改成 ≥12 字符的新口令。

## 目录

```
crates/data2x-server/src
  main.rs           启动、路由、静态托管
  db.rs             SQLite schema（conn/job/job_table/run/run_table）
  error.rs          统一 JSON 错误
  state.rs          运行期配置（SeaTunnel 地址、重试、告警）
  meta/             元数据读取（hana.rs / mysql.rs），Schema→表→字段
  engine/
    native.rs       原生引擎：reader → 有界通道 → N 路 uploader，进度/取消/行数
    source.rs       源端流式读（hdbconnect / mysql_async）
    csv.rs          CSV 编码（0x01 分隔、引号双写、NULL）
    doris.rs        stream load 客户端（PUT、Expect: 100-continue、307 跟随）
    conf.rs         生成 SeaTunnel 作业 DTO + 人读 HOCON（回退通路用）
    seatunnel.rs    SeaTunnel REST 客户端（回退通路用）
    runner.rs       一次运行：逐表提交 → 轮询 → 重试 → 校验 → 落库（两个引擎共用）
    scheduler.rs    cron 调度（15s 扫描、重叠跳过）
  api/              connections / meta / jobs / runs / overview / chains / modeling / mv / dataapi / diag
web/src
  styles/glass.css  液态玻璃设计系统（变量、玻璃层、光晕背景）
  views/            Dashboard / Connections / Jobs / JobDesigner / Modeling / DataApi / Runs
```

## 同步引擎（原生直连，默认）

```
HANA / MySQL ──读取线程──► CSV（0x01 分隔，8MB 一块）──有界通道──► 4 路 uploader ──► Doris _stream_load
```

- 一张表 = 一个 reader + N 个 uploader（默认 4 路并发 stream load）。SeaTunnel 只能给一张表一个 sink writer，
  并行度受源端 split 数限制，SAP 的 CHAR 主键切不了。
- 目标表不存在时按 `ddl.rs` 生成 `CREATE TABLE IF NOT EXISTS` 自动建（Unique Key 用源表主键）。
- 进度、停止、重试、行数校验、单表重跑全部由平台自己管，不再依赖容器。
- `DATA2X_ENGINE=seatunnel` 可切回旧通路；切换不需要改任务。

实测（同一台 HANA、同一台单 BE Doris）：

| 场景 | SeaTunnel | 原生直连 |
| --- | --- | --- |
| MARA 30 列（800,513 行） | 10,800 行/秒 | **75,673 行/秒** |
| MARA 328 列（800,513 行，1.16GB） | 2,139 行/秒 | **9,236 行/秒** |

能力对照、架构、验收记录见 [`docs/native-engine.md`](docs/native-engine.md)。

## SeaTunnel 3.0.0 接口约定（实测，回退通路）

`POST /submit-job` 吃的是**引擎侧作业 DTO**，不是 config 文件里的 HOCON：

```json
{
  "env": { "parallelism": "4", "job.mode": "BATCH" },
  "jobName": "HANA_主数据_MARA",
  "source": [
    { "plugin_name": "Jdbc", "plugin_output": "src",
      "url": "jdbc:sap://host:30015", "driver": "com.sap.db.jdbc.Driver",
      "user": "...", "password": "...", "query": "SELECT ... FROM ... WHERE ..." }
  ],
  "sink": [
    { "plugin_name": "Doris", "plugin_output": "sink",
      "fenodes": "host:8030", "username": "...", "password": "...",
      "database": "warehouses", "table": "MARA",
      "sink.label-prefix": "d2x_mara_r12",
      "schema_save_mode": "CREATE_SCHEMA_WHEN_NOT_EXIST",
      "data_save_mode": "APPEND_DATA" }
  ]
}
```

要点：

- `plugin_name` / `plugin_output` 必须放在数组元素里；HOCON 的 `source { Jdbc {} }` 会被判 `Miss <Source> config`
- `fenodes` 用 FE 的 **HTTP 8030**，不是 MySQL 9030
- **`doris.config` 是必填的**，且必须带 `format`：`"doris.config": {"format": "json"}`。
  少了它，提交阶段直接报 `Unable to create a sink for identifier 'Doris'`，
  容器日志里真正的异常是 `SeaTunnelRowSerializerFactory.createSerializer` 的空指针（拿不到格式）。
- `strip_outer_array` 不要加：ST 自己按行发 JSON，加了会让 Doris 判定 "too many filtered rows"，整批数据被过滤掉
- 提交时 SeaTunnel 就会建连校验，账号密码错会在 `/submit-job` 直接报错
- `/job-info/{id}` 返回 `metrics.SinkWriteCount`，用来记录写入行数
- 状态字符串：`RUNNING / FINISHED / FAILED / CANCELED`

## HTTP API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/overview` | 概览（连接数、任务数、今日运行、SeaTunnel 状态） |
| GET/POST | `/api/connections` | 连接列表 / 新建 |
| PUT/DELETE | `/api/connections/{id}` | 修改 / 删除 |
| POST | `/api/connections/{id}/test` | 连接测试 |
| GET | `/api/connections/{id}/schemas` | Schema 列表 |
| GET | `/api/connections/{id}/schemas/{s}/tables?q=&limit=&offset=` | 表列表（分页 + 表名搜索，返回 `{total, items}`） |
| GET | `/api/connections/{id}/schemas/{s}/tables/{t}/columns` | 字段列表 |
| GET | `/api/connections/{id}/objects?schema=&kind=view\|procedure&q=&limit=` | HANA 视图 / 存储过程列表（`{total, items}`） |
| GET | `/api/connections/{id}/objects/deps?schema=&name=` | 该视图/存储过程用到的基础表（`{items, unresolved}`） |
| GET/POST | `/api/jobs` | 任务列表 / 新建 |
| PUT/DELETE | `/api/jobs/{id}` | 修改 / 删除 |
| POST | `/api/jobs/preview` | 生成 SeaTunnel 配置（不落库） |
| POST | `/api/jobs/ddl` | 给设计器里未保存的任务生成 Doris 建表语句 |
| GET | `/api/jobs/{id}/ddl` | 已保存任务的建表语句 |
| POST | `/api/jobs/groups` | 建「总任务」，body `{"name":"BSEG 表同步","ids":[166,169,171]}` |
| PUT | `/api/jobs/{id}/enabled` | 单独启停一个任务（`{enabled}`）；总任务调用时连带子任务 |
| PUT | `/api/chains/{id}/enabled` | 启停一条变更队列（`{enabled}`），不用回传整条记录 |
| PUT | `/api/jobs/{id}/children` | 覆盖式设置总任务下的子任务 `{"ids":[…]}`；`ids:[]` 即全部摘出 |
| POST | `/api/jobs/{id}/run` | 手动触发一次运行；可带 `{"params":{"docs":["A","B"]}}`；总任务则按顺序跑完所有子任务 |
| GET | `/api/runs?limit=` | 运行记录 |
| GET | `/api/runs/{id}` | 运行明细（逐表 + 过程日志 events） |
| POST | `/api/runs/{id}/stop` | 停止运行（同时停 SeaTunnel 作业） |
| GET | `/api/runs/all?from=&to=&kind=all\|table\|view&limit=` | 统一同步历史（表同步 + 视图同步，可按类型与日期筛） |
| GET | `/api/mv/base` | 每张物化视图的底表清单 + 底表是否有表同步任务 |
| GET | `/api/mv?db=` | 物化视图列表：状态/调度/RefreshInfo/MvProperties/分区策略/作业设置（`refresh_partition_num`、`grace_period`、`use_for_rewrite` 等） |
| PUT | `/api/mv/{name}/settings?db=` | 保存 MV 作业设置（admin-only）：`{refresh_method?, every_minutes?, refresh_partition_num?, grace_period?, use_for_rewrite?}`；仅对真实变化的项发 Doris 在线 `ALTER`，分区策略/Query SQL/列定义等重建级参数不在此接口 |
| POST | `/api/runs/{id}/retry` | 重跑这次运行里失败/停止的表 |
| POST | `/api/runs/tables/{rt}/retry` | 单表重跑 |
| POST | `/api/compare/job/{id}` | 整任务对账（`{run_id?, only?, max_keys?, sample?, buckets?}`） |
| POST | `/api/compare/table` | 单表对账（指定连接、库表、条件、主键映射） |
| GET/POST | `/api/chains` | 变更队列列表 / 新建 |
| PUT/DELETE | `/api/chains/{id}` | 修改 / 删除 |
| POST | `/api/chains/{id}/run` | 立刻跑一轮（后台执行，进度看 `/runs`） |
| GET | `/api/chains/{id}/runs` | 最近 50 轮记录（窗口、单数、落到的 run、状态） |
| GET | `/api/modeling/status` | 建模台状态（dbt 在不在、项目建没建、有几个模型） |
| POST | `/api/modeling/init` | 建 dbt 项目骨架 + 按 Doris 连接写 `profiles.yml`（`{conn_id?,schema?}`） |
| GET/PUT | `/api/modeling/sources` | 读 / 生成 `sources.yml`（`{job_id}` 时表清单从同步任务里取） |
| GET/POST | `/api/modeling/models` | 模型列表 / 新建 |
| POST | `/api/modeling/scaffold` | 从一张 Doris ODS 表读列、生成 `select` 骨架模型（`{table,name?,database?}`） |
| GET/PUT/DELETE | `/api/modeling/models/{name}` | 读 / 存 / 删一个模型 |
| GET/POST | `/api/modeling/builds` | 构建记录 / 提交一次 `dbt run\|test\|compile\|debug` |
| GET | `/api/modeling/builds/{id}` | 某次构建的状态与日志尾部（跑着也能读） |
| GET/POST | `/api/dataapis` | 对外数据接口列表 / 新建（**仅管理员**；一条只读 SQL = 一个接口） |
| POST | `/api/dataapis/test` | 存之前先跑一遍 SQL（**仅管理员**；返回真实列名 / 行数 / 耗时） |
| GET/PUT/DELETE | `/api/dataapis/{id}` | 读 / 改 / 删（**仅管理员**） |
| POST | `/api/dataapis/{id}/try` | 试跑（**仅管理员**；不写审计、不吃配额） |
| GET | `/api/dataapis/calls` | 调用审计（**仅管理员**；`?limit=&api=`） |
| GET/POST | `/api/keys` | 调用密钥列表 / 新建（**仅管理员**；明文只在创建响应返回一次） |
| PUT/DELETE | `/api/keys/{id}` | 改（scope / 启停 / 有效期 / 配额）/ 删（**仅管理员**） |
| GET | `/api/keys/{id}/usage` | 单把密钥的用量（**仅管理员**） |
| GET | `/api/keys/audit` | API Key 生命周期审计（**仅管理员**；`?key_id=&limit=`，`key_id` 非整数返回 400；记录创建/修改/启停/删除的前后 scope、启停与完整元数据，不含明文/前缀/哈希） |
| GET | `/open` | 接口目录（**要 API Key 且 `apis` 含 `_catalog`**；空 `apis` 视为全部允许） |
| GET | `/open/openapi.json` | OpenAPI 3.0 描述（**同 `/open`：要 `_catalog` scope**） |
| GET | `/open/{name}` | **对外数据接口**（`Authorization: Bearer <key>`，`apis` 要含该接口名） |

## 对外数据接口（把一条 SQL 变成一个有配额的 HTTP 接口）

先说结论：**`/api/probe/rows` 不能直接对外**。它是诊断工具——没有鉴权、能跑任意
`select`、`limit` 是取回全部行之后才截断、而且为了拿列名会把同一条 SQL 跑两遍。局域网里
一条 curl 就能把整个仓库（含薪资、客户、凭证）拖走。所以对外走单独的 `/open/{name}`：

```
curl -H "Authorization: Bearer d2x_xxxxxxxx" \
     "http://127.0.0.1:8787/open/billing_by_area?since=20260101"
```

```json
{"ok":true,"api":"billing_by_area","at":"2026-11-16T18:37:00+08:00","cached":false,
 "ms":312,"rows":20,"truncated":false,
 "columns":["AREA","cnt","amt"],"data":[["0000000000","53200","105907097.58"]]}
```

`ms` 永远是**这一次请求**用了多久；命中缓存时 `cached: true` 且多一个 `compute_ms`（当初算这条
结果花了多久）。这样调用方的超时日志不会因为「缓存里存着上一次的 13 秒」而误判。

### 五个设计决定

| 决定 | 为什么 |
|---|---|
| **只读**：SQL 必须以 `select` / `with` 开头，且不许出现分号 | 宁可拒掉合法写法，也不让一次手滑把 `delete` 打到生产库 |
| **行数下推**：`select * from (<你的 SQL>) _d2x_api limit max_rows+1` | 多取一行只为判断「是不是被截断」；先取回再截断等于白拉一遍网络 |
| **单连接、单次执行**（`meta::mysql::query_once`） | 诊断接口那套双连接 + 跑两遍，对外就是双倍延迟、双倍源端压力 |
| **API Key 只存 sha256**，前缀存明文 | 前缀是为了能按前缀定位到行；漏库也拿不到可用密钥 |
| **每次调用写 `api_call`** | 出问题先查这张表（谁、哪个接口、几行、多久、什么错），不看日志 |

### 参数：写 `:name`，别写在引号里

- 参数在接口定义里声明（`[{"name":"since","required":true,"default":"20260101"}]`），
  调用方多传一个没声明的 → 400；必填没给 → 400。
- 占位符**必须在引号外**：`FKDAT >= :since` 对，`FKDAT >= ':since'` 不替换，会原样发给
  Doris 然后报语法错（2026-11-15 那 5 次 `cannot use parameter variable: YESTERDAY`
  就是这个坑，所以现在保存接口时就会扫一遍：未声明的 `:xxx` 当场拒绝）。
- 内置时间占位符可以直接用，不用声明：`:today` / `:yesterday` / `:month_begin` /
  `:prev_month_begin` / `:next_month_begin` / `:gjahr` / `:poper` / `:pkey` / `:periods`。

### 默认值与配额

| 项 | 默认 | 说明 |
|---|---|---|
| `max_rows` | 1000 | 上限 10000；超了返回 `truncated: true` |
| `timeout_secs` | 20 | 上限 60。冷查询实测 7–9 秒（见下），10 秒会误杀 |
| `cache_secs` | 0 | 开了就按「接口定义 + 连接配置 + `SHOW GRANTS` 摘要 + 结构化参数」缓存，适合给看板轮询；定义/连接/权限变化后旧条目自动失配 |
| `per_minute`（密钥级） | 60 | 内存滑窗，进程重启清零（配额本来就是软的） |

### 鉴权与安全边界（2026-12-15 安全整改）

- **管理面仅管理员**：`/api/dataapis*`（定义的增删改查、`test`、`try`、`calls`）和 `/api/keys*`
  （列表、新建、修改、删除、用量）在 handler 内先做 `require_admin`：未登录 **401**，非 admin
  （editor / viewer）**403**；拒绝发生在 SQL 校验 / 读定义 / `conn_for` 建连接之前。
  `DATA2X_AUTH=off` 的本地联调模式仍放行（与全局鉴权开关语义一致），生产必须开着。
- **`/open` 与 `/open/openapi.json`**：都要 `Authorization: Bearer <Key>`（或 `X-API-Key`），
  且 Key 的 `apis` 含 `_catalog`；无 Key **401**、没有 `_catalog` scope **403**、合法 **200**。
  `/open/{name}` 仍只看 Key 的 `apis` 是否含该接口名。`apis` 是**逗号分隔的精确 token 匹配**，
  **空串保留老语义 = 不限制接口名**（因此它和 `*`、`mcp:write` 一样只有管理员能签发）；
  `*` 只在 MCP 表示全权，在 `/open` 不是通配符。会话 Cookie 不能当 API Key 访问 `/open*`。
- **密钥与 scope**：`POST /api/keys` 是唯一返回明文的机会；列表 / 用量只回前缀等元数据，不回明文。
  `mcp:write`、`*`、空串等高权限 / 敏感 scope 只能由管理员签发或修改（普通用户即使绕过集中策略直接
  打 handler 也会 403），普通用户任何 `/api/keys*` 请求都 403。MCP 的 `scope_ok` 仍在服务端独立校验，
  写工具必须 `mcp:write` 或 `*`。
- **Data API 只读边界（专属只读凭据 + SHOW GRANTS 校验）**：连接管理新增「启用 Data API 只读访问」与
  **独立只读用户名/口令**（`data_ro_username` / `data_ro_password`，口令加密存储、接口不回显，
  只回 `has_data_ro_password`）。Data API 的 `/open`、试跑、`try_run` 与 `test_run` 只使用这组只读凭据；
  同步/任务仍用主账号，互不影响。未启用、或启用但未配置只读账号/口令 → **400**（旧连接 fail-closed）。
  **每次请求（包括缓存命中的请求）**进入缓存前都先重新解析只读连接，并以该只读账号执行 `SHOW GRANTS`：
  只允许 `SELECT`/`SELECT_PRIV`、`SHOW VIEW`、`SHOW DATABASES`、`USAGE`/`USAGE_PRIV`；出现任何写/管理权限、
  `WITH GRANT OPTION`、角色授权、无法解析、查询失败或源库不可达一律拒绝（不会执行用户 SQL，也不会回退到旧缓存）。
  `sql_readonly`（`select`/`with` 开头、无分号）与
  `max_rows`（默认 1000、上限 10000，多取 1 行判断 `truncated`）、`timeout_secs`（默认 20、上限 60，
  超时 **504**）继续保留。这仍是**应用层声明 + 数据库权限校验**，不是 SQL AST 沙箱：上线前仍须在
  数据库侧创建只授予只读权限的账号，并用真实 MySQL/Doris 验证 `SHOW GRANTS` 输出格式。
- **Data API 缓存身份与失效（2026-12-15 第三轮复审 P1）**：缓存 key（`v2:` + SHA-256）不是手工拼接字符串，
  而是对结构化 JSON 取摘要：接口 `id`/`name`/`updated_at`/SQL/参数 schema/`method`/`max_rows`/`timeout_secs`/`cache_secs`，
  接口配置的 `conn_id`、实际解析出的只读连接序号与整行 `conn` 配置摘要（含 `data_readonly` 与只读凭据密文），
  当前 `SHOW GRANTS` 摘要，以及 `BTreeMap<String, Vec<String>>` 形式的完整参数。效果：
  ①参数含 `= ; ,` 等分隔符或多值边界不会碰撞；②改 SQL/参数定义/行数超时/接口名会换 key；
  ③换连接、改连接配置、轮换只读凭据会换 key；④外部 GRANT/REVOKE 会改变 `SHOW GRANTS` 摘要而换 key；
  ⑤每次 `/open`（含缓存命中）都先校验当前连接 `data_readonly`、只读凭据完整性与 `SHOW GRANTS`，
  关闭只读、清空凭据、数据库不可达或权限校验失败一律 fail-closed，不返回旧缓存（显式 `conn_id` 指向被关闭/
  缺凭据的连接 → 400；`conn_id=0` 时按前述规则重新选可用的只读连接，key 随连接变化，不会命中旧连接数据）。
  残余边界：TTL 内**数据本身**的变化（不是授权）仍按 TTL 刷新，需要即时看到源表变化请用 `cache_secs=0` 或缩短 TTL；
  缓存为进程内内存（不跨实例共享），每个实例的每次请求都独立重新校验只读连接与 `SHOW GRANTS`。
- **API Key 生命周期审计**：创建、修改 scope/配额/限速/有效期/名称、启用/停用、删除都会在**同一 SQLite 事务**
  内写 `api_key_audit`（失败随事务回滚）；记录操作者、key 不可变 id、名称快照、前后 `scope`/`enabled`
  与完整可变元数据 JSON（`per_minute`/`qps`/`quota_per_day`/`expires_at`），不记录明文/前缀/哈希。
  `GET /api/keys/audit` 仅管理员；`key_id` 非整数严格返回 400。
- **回归**：`cargo test -p data2x-server --lib api::dataapi::tests`；第二轮补齐只读凭据轮转/清空、默认连接回退、
  SHOW GRANTS 白名单/黑名单解析（含 MySQL 列级授权与 Doris `*_PRIV`）、Key 审计载荷与 `key_id` 校验等；
  第三轮新增 4 条缓存回归：分隔符碰撞（含多值边界/插入顺序/空值）、SQL/`updated_at`/参数 schema/行数上限或
  `SHOW GRANTS` 摘要变化后旧 key 失配、连接 id/连接配置变化后旧 key 失配、关闭 `data_readonly` 后即使旧缓存
  条目仍在内存也返回 400 且响应不含旧结果哨兵。

### 实测（2026-11-16，Doris 4.0.8 单 BE）

- 冷查询（`ZTBI_FICO_BILLING_ALL_OPT` 1.8M 行按 AREA 聚合）：**7.0–8.9 秒**；热查询
  0.3–0.5 秒。所以默认超时给 20 秒，不是 10 秒。
- `tools/check_data_api.py` **26 项全过**：健康、建接口、写语句被拒、未声明占位符被拒、
  非法名字被拒、发密钥、列表不含明文、无密钥 401、假密钥 401、不存在 404、缺必填 400、
  未声明参数 400、查询 200、`truncated`、配额第 3 次 429、试跑不吃配额不写审计、
  审计有 200 与 4xx、catalog、openapi、删后 404。
- `tools/check_dataapi_ui.py`：`/dataapi` 页面三张卡都在、接口行数 = 后端、无横向溢出。
- `tools/style_audit.py` 把 `/modeling`、`/dataapi` 也纳入 1600/1440/1366/1280 四档宽度
  扫描，全部 0px 溢出。

自验（本机，服务在 8787）：

```bash
# 管理接口要管理员会话：先登录拿 Cookie（admin 口令按实际部署填）
curl -s -c cookies.txt -X POST localhost:8787/api/auth/login -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"<管理员口令>"}'

# 检测 SQL 能不能跑、顺便拿列名（不落库）
curl -s -b cookies.txt -X POST localhost:8787/api/dataapis/test -H 'Content-Type: application/json' \
  -d '{"sql":"select AREA, count(*) as cnt from warehouses.ZTBI_FICO_BILLING_ALL_OPT where FKDAT >= :since group by AREA","params":{"since":"20260101"}}'

# 按列过滤（SQL 里没有占位符的那种）
curl -s -H "Authorization: Bearer d2x_xxx" "localhost:8787/open/billing_by_area?AREA=-1536000.00000000"
```

### 缓存相关的三个坑（前两个是 2026-11-16 现场踩出来的，第三个是 2026-12-15 第三轮复审发现的）

1. **`static` 不能声明在两个函数体里**。第一版 `cache_get` 和 `cache_put` 各写了一个同名
   `static CACHE`，函数级静态是两块不同的内存，于是写进去的永远读不出来——接口每次都在
   Doris 上重算，只是 Doris 自己的 SQL cache 让它看起来是 0.4 秒。改成模块级
   `fn cache() -> &'static Mutex<CacheMap>` 之后第一次 13.9 秒、第二次 **17 毫秒**。
   这一条现在有单测守着（`cache_respects_its_own_ttl`）。
2. **TTL 必须是每条记录自己的**。`cache_get` 原来硬编码 `elapsed() < 3600`，等于把
   `cache_secs=30` 的接口缓存一小时。现在条目里存 `(写入时刻, ttl, 值)`，读的时候比自己的 ttl。
3. **缓存身份不能用字符串拼接**。第一版 key 是 `id|k=v;...`：参数值里合法的 `;` `=` `,` 能让两组不同参数
   得到同一个 key（如 `{a:"1;b=2", b:"3"}` 与 `{a:"1", b:"2;b=3"}` 都拼成 `api_id|a=1;b=2;b=3;`），
   而且 key 不含 SQL 定义、连接、只读状态或权限，改定义/换连接/关只读/外部 REVOKE 后旧条目仍可能命中。
   现在 key 是结构化 JSON 的 SHA-256（接口定义 + 连接整行配置摘要 + `SHOW GRANTS` 摘要 + 结构化完整参数），
   并且每次请求（含缓存命中）都先重新解析只读连接、校验 `data_readonly` 与 `SHOW GRANTS`；
   关闭只读、清空凭据或源库不可达一律 fail-closed。由 `cache_key_is_structured_and_delimiters_cannot_collide`、
   `cache_identity_changes_when_api_definition_or_grants_change`、`cache_identity_changes_when_connection_changes`、
   `disabling_readonly_rejects_even_when_cached_entry_exists` 四条测试守着。

### 新建接口不用手写配置（2026-11-20 改版）

原来的新建表单要求「参数用 JSON 数组自己写」，等于把配置负担丢给使用者。现在改成：

| 你要填的 | 系统自动做的 |
|---|---|
| 接口名、标题、SQL | — |
| 方法选 **GET** 或 **POST** | 参数位置随之固定：GET 只收 query string，POST 只收 JSON body；用错方法直接 **405** 并说清该怎么调 |
| SQL 里写了 `:xxx` | 自动长出一个参数行（类型按名字猜、默认必填），**不用再去声明**；内置时间占位符（`:yesterday` 等）不算参数，只提示 |
| SQL 里没有占位符 | 入参改成下拉：「按某一列过滤」，选项就是 `SELECT` 出来的列，**SQL 不用改**——服务端在外面套一层 `where` |
| 点「检测 SQL」 | 先用 `/api/dataapis/test` 真跑一遍：返回真实列名、行数、耗时；失败就是 SQL 的问题，不会存进去 |
| — | 输出列从 `SELECT ... FROM` 之间自动识别（认 `AS 别名` / `表.列` / 省略 AS 的写法），可手工增删 |

几条实现上的硬要求：

1. **参数绑定必须转义**。数据接口的 SQL 来自界面，没走引擎那套绑定，所以
   `bind_params()` 自己拼字面量，单引号翻倍（`O'Brien` → `'O''Brien'`），字符串里的
   `:name` 不动，`::` 不误伤。有单测 `bind_params_quotes_and_escapes` 守着。
2. **别名过滤也只能拼字符串**，同理由 `filter_wrap()` 转义列名与取值
   （单测 `filter_wrap_escapes_ident_and_value`）。
3. **响应体固定**：`{ok, api, at, cached, ms, rows, truncated, columns, data}`，
   `data` 永远是 JSON 数组、每行一个数组，`columns` 给列序——调用方不用猜顺序。
4. **`/open/openapi.json` 跟着方法走**：POST 的接口生成 `requestBody`（`application/json`
   的 object schema + `required`），GET 的生成 `parameters[in=query]`。

自己验一遍（本机，不依赖浏览器）：

```bash
# 1) 不存，先试 SQL（管理员登录会话）
curl -s -b cookies.txt -X POST localhost:8787/api/dataapis/test \
  -H 'Content-Type: application/json' \
  -d '{"sql":"select AREA, count(*) as cnt from warehouses.ZTBI_FICO_BILLING_ALL_OPT where FKDAT >= :since group by AREA","params":{"since":"20261001"},"max_rows":5}'

# 2) 建一个 POST 接口，再用密钥调它
curl -s -X POST localhost:8787/open/{名字} -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' -d '{"AREA":"国内"}'
```

### 状态码怎么读

| 码 | 含义 | 先看哪 |
|---|---|---|
| 401 | 没带密钥 / 密钥无效 | `api_call` 里 `key_name` 是空的 |
| 403 | 密钥停用、过期，或这把 key 没有这个接口的权限 | 密钥的「允许接口」列 |
| 404 | 接口名不存在或已停用 | 接口列表里名字拼错没有 |
| 405 | 用错了方法（GET 接口用 POST 调，或反过来） | 看接口列表的「方法」列 |
| 429 | 超过每分钟配额 | 密钥的 `per_minute` |
| 504 | 超过 `timeout_secs` | 把 SQL 改窄，或调大超时 / 开缓存 |

### 实例：用 VBAK.ZUPDTIMESTAMP 驱动单据级增量（2026-11-17）

SAP 在 `VBAK` 上加了 `ZUPDTIMESTAMP`（`TIMESTAMP(7)`，**UTC**，改单就更新）。
这一条链路现在是这样跑的，全部实测定过：

| 环节 | 配置 |
|---|---|
| 队列 `chain 7`「SO 变更队列（ZUPDTIMESTAMP）」 | `interval_secs=900`（每 15 分钟）、`overlap_secs=900`、`lookback_secs=3600`、`max_docs=20000`、`batch_size=800` |
| 队列 SQL | `SELECT DISTINCT "VBELN" FROM "SAPHANADB"."VBAK" WHERE "MANDT"='800' AND "ZUPDTIMESTAMP" >= ADD_SECONDS(TO_TIMESTAMP(:since,'YYYYMMDDHH24MISS'), -28800) LIMIT :limit` |
| 目标任务 `job 113`「SO 单号增量」 | 5 张表：`VBAK` / `VBAP` / `VBKD` / `VBPA`（`"VBELN" IN (:docs)`）+ `PRCD_ELEMENTS`（`"KNUMV" IN (SELECT …)`），全部 `delete_before=true` 的 4 张单据表 |

**为什么减 28800 秒**：`ZUPDTIMESTAMP` 是 UTC，而队列水位是本地时间（Asia/Shanghai），
减 8 小时才能对上。**为什么要 `TO_TIMESTAMP`**：HANA 不会把字符串隐式转成 TIMESTAMP——
实测 `"ZUPDTIMESTAMP" >= '20261117100000'` 返回 **0 行**（不报错，静默错），必须显式转换。

实测数据（2026-11-17 11:00）：

- 变更量很小：15 分钟 53 张单、1 小时 229 张、24 小时 490 张。
- 首轮实测：窗口 45 分钟 → **229 张单** → run #684 SUCCEEDED（5 张表全过），水位推进到 `20261117104409`。
- 逐单核对（`0020111279` / `0111108922` / `0180057272`）：VBAK 1=1、VBAP 11=11、VBKD 1=1、VBPA 5=5、PRCD 14=14，**HANA 与 Doris 完全相等**。
- `ZUPDTIMESTAMP` 落库格式：HANA `2026-11-17T02:54:20.4883440` → Doris `2026-11-17 02:54:20.488344`（`datetime(6)`，UTC，与源一致）。
- 注意：Doris 的 `VBAK` 原来**没有**这一列（用户以为有），已 `ALTER TABLE … ADD COLUMN ZUPDTIMESTAMP datetime(6)` 补上（HANA 里它正好是第 216 列，Doris 追加在末尾，位置对齐）。

同步链路在页面上的位置：`/jobs` 页面新增「变更队列」表，能看到每条队列的间隔、水位、
最近一次状态，带「立即跑一轮 / 暂停·启用」两个按钮——之前队列只能通过 API 建，页面上看不见。

## 关联同步、视图穿透与统一历史（2026-11-17）

### 1. 关联同步：主表选中后，子表跟着走

以前要实现「只搬改过的那几张单的明细」，得在子表的 WHERE 里手写
`"VBELN" IN (SELECT "VBELN" FROM "SAPHANADB"."VBAK" WHERE … AND "VBELN" IN (:docs))`——
写错一个引号就静默跑成全表。现在在任务设计器里配：选中主表后，点子表那行的「关联」，
选主表 / 主表字段 / 本表字段（可选附加过滤），保存后 `job_table` 多三列
`link_table` / `link_col` / `link_self`。

渲染出来的条件长这样（子表没有自己的过滤时）：

```sql
"VBELN" IN (SELECT "VBELN" FROM "SAPHANADB"."VBAK" WHERE "MANDT" = '800' AND "VBELN" IN ('0160227325'))
```

**为什么用子查询、不把单号取回内存再拼**：Doris 的 `IN (…)` 硬上限 1,024 个元素
（`errCode = 2: Element num of in predicate should not be more than 1024`），
HANA 那边塞几千个字面量会报 `cannot use parameter variable`。子查询两边都不受限，
而且主表的 WHERE 会先按本次运行渲染好再嵌进去。

三个必须做对的地方（都是实机踩出来的）：

| 点 | 不做的后果 | 现在的做法 |
|---|---|---|
| 子表那半句要「宽松渲染」 | 子表自己的 WHERE 只有 `"MANDT"='800'`，`:docs` 用在主表那半句上，严格渲染会报「没有用到任何参数」 | `params::render_at_lenient()` 只补 SQL 里真正出现的占位符；主表仍走严格版 |
| 重试路径要重新拼一遍 | 重试时只读 `job_table.where_condition` 原文，关联条件直接丢掉 | `render_input()` 里对配了关联的表重新查主表、重渲染、再 `compose_link` |
| **删除条件要用目标侧主表** | 删除语句跑在 Doris 上，而子查询写的是 `"SAPHANADB"."VBAK"` → `Database [SAPHANADB] does not exist.(line 1, pos 71)`；更糟的是删除失败后又被重试队列重新提交，**旧行没删、新行照写**，DUPLICATE 表直接翻倍 | 删除条件用 `` `warehouses`.`VBAK` `` 拼；删除失败不进重试队列（`items` 里不 push） |

实测（`job 113` 全部改成关联配置后连跑两次，run 811 / 812）：

- 5 张表全 `SUCCEEDED`，删除条件原文：
  `("VBELN" IN (SELECT "VBELN" FROM "warehouses"."VBAK" WHERE "MANDT" = '800' AND "VBELN" IN ('0160227325'))) AND ("MANDT" = '800')`
- doc `0160227325` 连跑两次后 Doris 仍是 VBAK 1 / VBAP 3 / VBKD 1 / VBPA 5 / PRCD 9，
  与 HANA 同条件**完全相等**——没有叠行。

### 2. 视图同步：在建模台里看得见、点得开、穿透到底表

物化视图是 Doris 的对象，`/api/mv` 只告诉你它刷得怎么样，看不出「它依赖的表到底有没有在同步」。
新增 `GET /api/mv/base`：17 张 MV → 每张的底表清单，每张底表标出
「有没有表同步任务 / 任务名 / 是否启用 / 最近一次状态」。

**解析 MV 依赖的坑**：Doris 会把 `QuerySql` 规范化成
`` `internal`.`warehouses`.`T`.`COL` ``，并把多表 join 用括号包起来。第一版用
`split('`')` 按下标取，取出来的全是 `T`/`N`/`M` 这种别名；最终按「`FROM`/`JOIN` 之后紧跟的
全限定名、且容忍左括号」来取才对。另外 `mv_infos` **没有** `RecurringStrategy` 列
（刷新计划在 `jobs('type'='mv')` 里），选错列会直接报 `Unknown column`。

实测解析结果：`ZTBI_FICO_FIDOC` 23 张底表（22 张有表同步任务）、`ZTBI_FICO_BILLING_ALL_OPT` 25 张、
`ZTBI_FICO_SALES_ALL_OPT` 29 张、`ZTBI_FICO_POSTING_OPT` 27 张、
`ZTBI_FICO_INVENTORY` 9 张（含 `ZTBI_MAT_PROP_SNAP`、`ZCDS_BATCH_SNAP` 两张快照）、`fidoc_base` 2 张。

页面：`/modeling` 新增「视图同步 · 17」卡，每张 MV 一行，点开展开底表；
绿色「在同步 · 任务名」、黄色「已暂停」、灰色「没有表同步任务」。

### 3. 同步历史：表同步和视图同步在一张表里，可按类型与日期筛

`GET /api/runs/all?from=2026-11-10&to=2026-11-17&kind=all|table|view&limit=200`：
表同步来自平台自己的 `run` 表，视图同步来自 Doris `tasks('type'='mv')` 的 `CreateTime`，
两边合并按开始时间倒序。**坑**：`crate::meta::mysql::query_rows()` 返回的是
`Vec<Vec<String>>`（按位置），不是按列名索引的 map。

页面：`/runs` 顶部新增「同步历史」卡——类型下拉（全部 / 表同步 / 视图同步）+ 起止日期 + 查询；
表同步的行可以点开原来的明细弹层，视图同步的行「耗时」直接显示 `DurationMs`
（如 `ZTBI_FICO_ITABAL 6,933 ms`、`ZTBI_SD_CUSTOMER_SALES 33,218 ms`）。

## 按单号增量同步（变更队列 chain）

全量同步永远追不上源端：跑一次几小时，跑完那一刻的数据又开始变了。对「单据 + 明细」
这种天然带主键的结构，正确做法是**只搬改过的那几张单**，而且必须是「先删后插」——
stream load 只做 upsert，源端删掉的行不会自己消失。

这套东西由三部分组成，都在引擎里：

### 1. WHERE 里用占位符

任务表的 `where_condition` 可以写 `:name`，运行时用参数渲染：

```sql
MANDT = '800' AND "VBELN" IN (:docs)
```

```bash
curl -X POST http://127.0.0.1:8787/api/jobs/113/run \
  -H 'Content-Type: application/json' \
  -d '{"params": {"docs": ["0230009854", "0230009853"]}}'
```

渲染成 `MANDT = '800' AND "VBELN" IN ('0230009854','0230009853')`。

- 只替换**参数表里有的名字**，不认识的 `:xxx` 原样保留（HANA 的 `::` 转换、
  字符串里的 `12:30:00` 不会被误伤）
- 单引号字符串内部不替换；值统一做 `'` → `''` 转义
- 传了参数却一个都没用上，直接报错（防止名字写错后静默跑全量）

### 2. 单据级「先删后插」

任务表上打开 `delete_before`：写入前先按**同一个 WHERE** 删掉目标表里这批旧行。

```json
{"source_table": "VBAP", "target_table": "VBAP",
 "where_condition": "MANDT = '800' AND \"VBELN\" IN (:docs)",
 "delete_before": true}
```

条件里的 HANA 双引号标识符会自动换成 Doris 的反引号；含子查询的 WHERE 会拒绝执行
（拼不出确定的删除范围），并明确报错。

### 3. 变更队列（chain）：读变更表 → 按单号触发任务

```json
{"name": "SO 变更队列", "source_conn_id": 6, "target_job_id": 113,
 "param_name": "docs", "max_docs": 20000, "batch_size": 800,
 "overlap_secs": 300, "lookback_secs": 86400, "enabled": true, "interval_secs": 300,
 "queue_sql": "SELECT DISTINCT \"VBELN\" FROM ( ... ) t"}
```

- 队列 SQL 可用 `:since`（`YYYYMMDDHHMMSS`）、`:since_date`（`YYYYMMDD`）、
  `:since_time`（`HHMMSS`）、`:limit`；第一列就是单号
- 水位只在**成功**且没撞到 `max_docs` 时才前进；失败/超限都原地重试同一窗口
- 窗口往前重叠 `overlap_secs`，边界上正在提交的单据不会漏（重复消费无害，因为幂等）
- 单批上限两个硬限制：Doris 的 `DELETE ... IN (...)` **最多 1024 个**元素，HANA 一句
  SQL 塞几千个字面量会报 `cannot use parameter variable`。所以按 `batch_size`（默认
  800）分批，一批一个 run，顺序执行
- `enabled=1` 时由调度器按 `interval_secs` 自动跑

### 实测（销售订单 VBAK + VBAP + PRCD_ELEMENTS）

| 项目 | 结果 |
| --- | --- |
| 首轮窗口（2 天） | 3,147 张单 → 4 批（800/批），全部 SUCCEEDED |
| 次轮（10 分钟窗口） | 16 张单，1 批 |
| 今天新建销售订单覆盖率 | 源 1,565 / Doris **1,565（100%）** |
| 抽 20 单对账 | VBAK 20/20、VBAP 47/47、PRCD_ELEMENTS 192/192 |
| 先删后插 | 目标表插一行假明细（379 列整行复制，POSNR=999999）→ 按单重跑 → 假行 0、真实行 2 |

### 为什么不能只用 CDHDR

这是实测踩出来的（`tools/cdhdr_coverage.py`、`tools/aedat_coverage.py`）：

| 日期 | 新建销售订单 | CDHDR 有记录 | 覆盖率 |
| --- | --- | --- | --- |
| 20261103 | 1,563 | 96 | 6.2% |
| 20261102 | 1,459 | 128 | 8.8% |
| 20261031 | 1,998 | 182 | 9.1% |

- **新建单不写变更文档**（今天 CDHDR 里 VERKBELEG 的操作码只有 VA02 173、VA22 14、
  空 77，没有一条 VA01）
- **AEDAT 也不行**：今天新建的 1,559 张单里 1,492 张的 AEDAT 是 `00000000`
  （VBAK 的变更日期根本没维护，EKKO 反而 99.3% 有值、LIKP 73.4%）

所以队列 SQL 必须是「新建（`ERDAT`+`ERZET`）∪ 修改（CDHDR）」：

```sql
SELECT DISTINCT "VBELN" FROM (
  SELECT "VBELN" FROM "SAPHANADB"."VBAK"
   WHERE "MANDT" = '800'
     AND ("ERDAT" > :since_date
       OR ("ERDAT" = :since_date AND "ERZET" >= :since_time))
  UNION ALL
  SELECT "OBJECTID" FROM "SAPHANADB"."CDHDR"
   WHERE "MANDANT" = '800' AND "OBJECTCLAS" = 'VERKBELEG'
     AND ("UDATE" || "UTIME") >= :since
) t
```

只用 `ERDAT >= :since_date` 会在同一天里每轮都把当天所有新单重捞一遍（实测 10 分钟
窗口捞回 1,566 张），必须配上 `ERZET` 才是真正的增量（同样的窗口 16 张）。

**残留缺口**：既没写 CDHDR、又不更新 `ERDAT`/`AEDAT` 的改动（某些接口/批量程序直接改表）
这套机制抓不到，需要每天跑一次兜底对账，或在 SAP 侧加出口写自定义变更表。

## 按时间窗口增量同步（BSEG / ACDOCA / ZTMM31）

超大表（BSEG 6,401 万、ACDOCA 1.19 亿、ZTMM31 5,095 万）不能每轮全量重灌。做法是给任务
的 WHERE 加**运行时时间占位符**：任务定义写一次，每次开跑按「那一刻」算值。

### 先说结论：ACDOCA 不能用创建时间做增量

`ACDOCA` 449 列里只有 `TIMESTAMP`（decimal 15 位）这一个时间戳，它就是「记账那一刻」，
**没有变更时间字段**。而这张表有大量**就地改行**：

| 判据 | 行数（Doris 实测） | 说明 |
|---|---|---|
| `AUGDT`（清账日）晚于创建日 | **789,505** | 清账是把 `AUGDT/AUGBL` 改在原始行上 |
| `XREVERSED = 'X'` | **2,416,010** | 冲销会新建一组负数行（`XREVERSING='X'`），同时把**原凭证行**的 `XREVERSED` 置 X |

这两种改动都不会动 `TIMESTAMP`。所以按创建时间增量会漏掉「今天冲销了一张 3 月的单」这类变更，
而我们的物化视图正在用这个标记（`fidoc_base` 选了 `XREVERSED/XREVERSING`，
`ZTBI_FICO_FIDOC` 里是 `CASE A.XREVERSED WHEN 'X' THEN A.XREVERSED ELSE A.XREVERSING END`）——
标记漏了，报表会把「已冲销」当「未冲销」算钱。

于是口径定为：**按 SAP 期间（`GJAHR‖POPER` / `H_BUDAT`）取数 + 清账日兜底 + 年度全扫兜底**。

### 七个任务（`tools/make_window_jobs.py` 一次建好，可重复跑）

```
增量·BSEG（昨天起，每 15 分钟）
  WHERE  "MANDT" = '800' AND ("H_BUDAT" >= :yesterday OR "AUGDT" >= :yesterday)

增量·ACDOCA（本月期间，每 15 分钟）
  WHERE  "RCLNT" = '800' AND (("GJAHR" || "POPER") = :pkey OR "AUGDT" >= :yesterday)

兜底·BSEG（本月+上月，每小时 :20）
  WHERE  "MANDT" = '800' AND "H_BUDAT" >= :prev_month_begin
                          AND "H_BUDAT" < :next_month_begin

兜底·ACDOCA（本月+上月，每小时 :25）
  WHERE  "RCLNT" = '800' AND ("GJAHR" || "POPER") IN (:periods)

增量·ZTMM31（昨天起，每天 12:00 与 20:00）
  WHERE  "MANDT" = '800' AND "ZDATES" >= :yesterday

年扫·BSEG（本年度，每天 03:10）       WHERE "MANDT" = '800' AND "GJAHR" = :gjahr
年扫·ACDOCA（本年度，每天 03:40）     WHERE "RCLNT" = '800' AND "GJAHR" = :gjahr
```

- `AUGDT >= :yesterday` 是抓「清账」这种就地改行，成本几乎为零：全库近两天被清账的行
  **只有 2 行**（BSEG、ACDOCA 都是 2）。
- 年扫是抓「跨月冲销」：11 月冲一张 3 月的单，变的是 3 月那行的 `XREVERSED`，15 分钟窗口
  和「本月+上月」都看不到它。年扫只扫本年（ACDOCA 2,600 万行 ≈ 9 分钟、BSEG 约 2,000 万行）。
- **跨年冲销**（今年冲前年的单）不专门处理：用户明确接受「不为此加『反查原凭证』的条件」，
  也明确否决了「每月全量扫一遍」。真遇到时手工跑一次全量即可。

可用占位符（实现在 `crates/data2x-server/src/engine/params.rs` 的 `time_params`）：

| 占位符 | 2026-11-14 14:05 跑出来的值 | 说明 |
|---|---|---|
| `:today` / `:yesterday` / `:tomorrow` | `'20261114'` / `'20261113'` / `'20261115'` | YYYYMMDD |
| `:ym` / `:ym_prev` | `'202611'` / `'202610'` | YYYYMM |
| `:month_begin` / `:prev_month_begin` / `:next_month_begin` | `'20261101'` / `'20261001'` / `'20261201'` | 月的第一天 |
| `:gjahr` / `:gjahr_prev` | `'2026'` / `'2026'` | 四位年份 |
| `:poper` / `:poper_prev` | `'011'` / `'010'` | SAP 期间，三位 |
| `:pkey` | `'2026011'` | `GJAHR\|\|POPER`，本月 |
| `:periods` | `'2026011','2026010'` | 本月 + 上月 |
| `:months` | `'202611','202610'` | YYYYMM，本月 + 上月 |

**占位符要写在引号外面**：`H_BUDAT >= :yesterday` 对，`H_BUDAT >= ':yesterday'` 不对
（单引号里的内容按规矩不替换，会原样发给 HANA 然后报 `cannot use parameter variable`）。

**改完占位符要重新编译**：`params.rs` 改动后如果只 `cargo check` 没重建二进制，服务跑的
还是旧版，表现为「`:pkey` 没被替换、HANA 报 `cannot use parameter variable: PKEY`」。
这个坑真踩过一次（源码 21:18 改、exe 21:12 编）。

### 为什么必须分成「快窗 + 慢窗」两个任务

用户最初的口径是「每 15 分钟重读本月 + 上月」。实测成本：

| 窗口 | BSEG 行数 | 单轮耗时（实测） | 每 15 分钟跑一天 |
|---|---|---|---|
| 本月 + 上月（20261001–20261201） | 1,570,303 | **255 秒** | 1.5 亿行 / 约 300 GB |
| 昨天起（20261113 起） | 54,872 | **约 9 秒** | 520 万行 / 约 10 GB |

一天 1.5 亿行版本，UNIQUE 表 6,400 万行，等于每天把整表重写 2.3 遍，compaction 必然追不上。
所以 15 分钟那个任务只跑「昨天起」，另有一个**每小时**的两月窗任务兜住「旧期间补记 / 冲销」。

### 前提：目标表必须是 UNIQUE 模型

重读同一个窗口要幂等，表就得是 UNIQUE（按 key 覆盖）。三个表的现状：

| 表 | 模型 | key |
|---|---|---|
| `BSEG` | `UNIQUE KEY(MANDT, BUKRS, BELNR, GJAHR, BUZEI)`，`AUTO PARTITION BY LIST(GJAHR)` | 原本就对 |
| `ZTMM31` | `UNIQUE KEY(…, ZDATES, …)`，`AUTO PARTITION BY LIST(ZDATES)` | 原本就对 |
| `ACDOCA` | 原来是 `DUPLICATE KEY`，**改成 UNIQUE** | `RCLNT, RLDNR, GJAHR, BELNR, DOCLN, BUZEI, AWTYP, AWORG, AWREF, AWITEM, SUBTA, RACCT` |

ACDOCA 那个 12 列 key 是实测定出来的（HANA 全表 119,206,552 行）：

- `(RCLNT,RLDNR,GJAHR,BELNR,DOCLN,BUZEI)` → 2026 年 26,230,963 行只去重出 17,210,744，**不唯一**
- 再加上 `RACCT` → 20,575,329，还是不唯一
- 再加 `AWTYP,AWORG,AWREF,AWITEM,SUBTA` → 119,206,552 = 119,206,552，**唯一**

`ACDOCA` 里没有 `RVERS` 列，所以不能照抄 S/4 文档里的标准 key。重灌脚本
`tools/acdoca_unique.py`（`--dry-run` / `--copy` / `--swap`）：449 列、12 列 key 前置、
`AUTO PARTITION BY LIST(GJAHR) ()`、按年分 6 段拷贝（2021 506s / 2022 271s / 2023 273s /
2024 318s / 2025 418s / 2026 597s，合计 **2,385 秒** 拷完 119,117,254 行），
换表后 12 列 key `distinct` = 行数，零重复。换完要重建依赖它的 `fidoc_base`（111 秒）
与 `ZTBI_FICO_FIDOC`，收尾脚本 `tools/after_acdoca_swap.py`。

### 实测（2026-11-14）

- `增量·BSEG`：写入 **55,097 行 / 16 秒**（昨天起 + AUGDT），UNIQUE 覆盖，无叠行。
- `增量·ACDOCA`：写入 **568,777 行 / 112 秒**（本月期间 + AUGDT）。
- `兜底·BSEG`：写入 **1,570,303 行 / 255 秒**；跑完 Doris `BSEG` 从 64,010,782 涨到
  64,071,424（+60,642）。
- `增量·ZTMM31`：写入 **189,928 行 / 约 12 秒**（昨天 + 今天的两个日快照）；
  Doris `ZTMM31` 50,951,522 → 51,047,499。
- 占位符单测 5 条（`params::tests::time_tokens_*`），含跨年：2026-01-05 算出的
  `:periods` 是 `'2026001','2025012'`。

### 实例：CDHDR 按 UDATE 做日增量（2026-11-24）

CDHDR 是「变更凭证头」，行数一直在涨（2026 年 1–10 月每月 61 万–357 万行），
但它**只追加不修改**：一条变更记录写进去就不动了。所以增量条件只要一个日期列。

| 项 | 值 |
|---|---|
| 任务 | `底表·CDHDR（UDATE 日增量，每 30 分钟）`（id 192，挂在「物化视图底表 · 同步」组下） |
| WHERE | `"MANDANT" = '800' AND "UDATE" >= :yesterday` |
| cron | `*/30 * * * *`（半小时一轮，每轮只搬昨天+今天，2026-11-24 实测 5 万行 / 11 秒） |
| 目标 | `warehouses.CDHDR`，`UNIQUE KEY(MANDANT, OBJECTCLAS, OBJECTID, CHANGENR)` |
| `delete_before` | **必须关**。它是给「按单号重搬」用的，勾了会在 stream load 之前先删一遍；表上没配限制条件时等于把整张表删掉 |

为什么能半小时跑一次：昨天的变更今天不会再改，重读只是重复写同样的行，
`UNIQUE KEY` 上这是幂等的（实测连跑两轮，行数只涨了当天新增的 222 行，
71,836,632 → 71,836,854，键 `distinct` 仍等于行数）。

**踩过的两个坑**：

1. `delete_before` 被顺手勾上，第一次跑就报「开了『先删除再写入』，但 WHERE 为空（或含子查询），
   无法拼出删除条件」。这是护栏救了一次 —— 真要放开，删除条件就是整表。
2. 增量只能覆盖「从今天往前的昨天」。历史空洞要靠一次单独的大窗口补：

```bash
# 一次性补齐 2026-11-12 ~ 2026-11-22（只改 WHERE 和 cron=空，跑完再改回去）
curl -X POST http://127.0.0.1:8787/api/jobs/192/run   # 先把 WHERE 改成 UDATE >= '20261112'
```

补历史前先对一遍每日行数，缺口能直接定位到具体哪几天（`select UDATE, count(*) ... group by UDATE`）。

### 别让一个表散成七八个任务：总任务 / 子任务

BSEG 一张表要「增量（15 分钟）+ 兜底（每小时）+ 年扫（每天）+ 一次全量」，在任务列表里
就是四条，ACDOCA 又是四条，再加上 ZTMM31 —— 一屏全是名字相近的任务，管不过来。
所以加了一层「总任务」：

| 层 | 是什么 | 存哪儿 |
|---|---|---|
| 总任务 | 一个**空壳**任务：`tables = []`、`cron = NULL`，自己不搬数据 | `job` 里一行，`parent_id IS NULL` |
| 子任务 | 真正干活的任务，各自有自己的 `cron` / `WHERE` / 表 | `job.parent_id = 总任务 id` |

界面上的效果（`web/src/views/Jobs.vue`）：总任务一张卡片，头行是名字 + 子任务数 +
汇总状态（有失败→「有失败」，有在跑→「运行中」，全成功→「全部成功」），下面缩进列子任务；
总任务头上有三个按钮：

- **运行全部**：`POST /api/jobs/{总任务}/run` 返回 `{group:true, children:N}`，后台**按 id 顺序
  串行**跑子任务，前一个 `run` 结束才启动下一个（实测三张表并发时每张掉到 40–170 行/秒，
  串行是必须的）。
- **全部启用 / 全部停用**：`PUT /api/jobs/{总任务}` 会把 `enabled` 同步写给所有子任务
  ——否则「停掉总任务」只是停了个空壳。
- **管理子任务**：`PUT /api/jobs/{总任务}/children`（`{ids:[…]}`）覆盖式挂载；点「解散」只把
  子任务的 `parent_id` 清空，**不删子任务**。

建组接口：`POST /api/jobs/groups`（`{name, ids}`），源/目标连接继承第一个子任务。

#### 每个子任务都能单独停（2026-11-17）

原先只有「编辑页里改 enabled」这一条路，总任务卡片里看不到子任务自己的开关——想把
「兜底·BSEG」单独停掉，得点编辑、改状态、保存一次，而且保存总任务会连带所有子任务。
现在每行（子任务行、单独任务行）都有「暂停 / 启用」按钮，走
`PUT /api/jobs/{id}/enabled {"enabled":false}`，只改这一行；总任务自己有子任务时，端点
会连带子任务一起改（和保存总任务的联动保持一致）。`tools/check_jobs_ui.py` 现在会断言
「行数 = 带暂停按钮的行数」，防止以后改表格把按钮漏掉。

#### 定时触发时同组自动串行

子任务各有自己的 cron，撞在一起是常态：ACDOCA 的兜底（每月一小时的 `:25`）和增量（每 15 分钟）
必然重叠，两者读的是同一张表、同一个窗口，一起跑等于把同一批行读两遍，还互相抢源端链路。
所以调度器在起跑前加了一道闸（`crates/data2x-server/src/engine/scheduler.rs` 的 `busy()`）：

- 自己上一次还没跑完 → 本轮跳过；
- 同一个总任务下别的子任务在跑 → 本轮也跳过。

跳过会写一行日志（`任务 X 本轮跳过：同一总任务下的其它子任务正在跑`），漏掉的那次增量不会丢数据
——兜底窗口本来就把增量窗口盖住了，年扫再兜底一次。实测 2026-11-15 23:45 那一轮，ACDOCA 兜底
正在跑，同一时刻的增量被跳过，BSEG 那组不受影响照常跑。

#### 重试必须走同一条渲染路径（2026-11-15 的 5 次失败）

那天有 5 次失败都报 HANA `cannot use parameter variable: YESTERDAY / PKEY / PREV_MONTH_BEGIN`。
根因不是第一次提交，而是**重试**：`render_input()` 原来直接从库里取 `where_condition` 原文，
没走 `render_at()`，于是 `:yesterday` 原样发给 HANA。触发重试的是另一件事——任务跑完的句柄
被**别的 run** 结束时调用的 `prune()` 清掉了，正在轮询的那次 run 下一次就查不到自己的句柄，
记成「任务句柄丢失（服务可能重启过）」，这句话又是可重试的错误。

三处修法：`native.rs` 的 `prune()` 只清「结束超过 15 分钟」的句柄；`render_input()` 增加
`run_params` / `at` 参数并调用 `render_at()`；句柄丢失不再静默，写一条 error 事件。

**故意没有做「父运行」记录。** 每个子任务本来就跑出自己的 `run`，Runs 页照常显示、
单表重跑、失败重试、对账按 `run_id` 取当时条件的逻辑全都不用改；再加一层父运行只会让
「这次到底哪张表慢」变得更难查。总任务的状态是界面按子任务的最近一次运行**汇总**出来的。

实测（2026-11-15 02:04）：`POST /api/jobs/177/run` → `{"children":1,"group":true,"ok":true}`，
20 秒后 run 259（`增量·ZTMM31`）`SUCCEEDED`；启停联动实测「总任务 off → 子任务 enabled=false
→ 总任务 on → 子任务 enabled=true」。界面用 `tools/check_jobs_ui.py` 断言：3 张总任务卡、
8 行子任务、1440 宽零横向溢出。

## dbt 建模台（ODS → DWD 的最小闭环）

谁用：**实施 / 开发**。DATA2X 负责把 HANA/MySQL 的表搬成 Doris 里的 ODS 表；ODS 之上的
DWD 层不在 DATA2X 的字段映射里做——那层是业务口径，改一次就要 review、要 diff、要回溯，
交给 dbt 的 SQL 文件更合适。所以平台里给了一个「建模台」页：生成 `sources.yml` → 改模型
SQL → 点构建看日志。**就这三件事，不做 IDE，不做血缘图。**

### 它落在哪

| 东西 | 位置 |
| --- | --- |
| dbt 项目 | `data/dbt/`（`dbt_project.yml`、`models/`、`logs/`、`profiles.yml`） |
| dbt 可执行 | `data/.dbtvenv/Scripts/dbt.exe`（离线 venv，dbt-core 1.12.6 + dbt-doris 1.0.0） |
| 构建日志 | `data/dbt/logs/build-<编号>.log` |
| 换目录 | `DATA2X_DBT_DIR` / `DATA2X_DBT_BIN` |

`profiles.yml` 里是 **明文口令**（dbt 只认这种写法），所以它被写进了 `data/dbt/.gitignore`，
**别把这个目录提交进 git，也别把口令贴进日志**。

### 实测（2026-11-12，Doris 4.0.8）

用同步任务 #113「SO 单号增量」生成 `sources.yml`（3 张表：VBAK / VBAP / PRCD_ELEMENTS），
新建模型 `dwd_so_head`（`select ... from {{ source('ods','VBAK') }} where ERDAT >= '20261101'`），
点构建：

```
11:10:20  Unable to do partial parsing because saved manifest not found. Starting full parse.
11:10:23  Found 1 model, 3 sources, 478 macros
11:10:23  1 of 1 START sql view model d2x_dwd.dwd_so_head ......................... [RUN]
11:10:23  1 of 1 OK created sql view model d2x_dwd.dwd_so_head .................... [0 rows affected in 0.25s]
11:10:23  Completed successfully   Done. PASS=1 WARN=0 ERROR=0 SKIP=0
```

首次构建 **约 5 秒**（3 秒是解析/加载 manifest，真正建视图 0.25 秒）；`select count(*)` 回 3,228 行
= 源表同期行数。模型默认 `materialized='view'`，要落物理表就在模型里写
`{{ config(materialized='table') }}` 或 `'incremental'`。

### 三个坑（都踩过）

1. **中文 Windows 上 dbt 会 `UnicodeDecodeError: 'gbk' codec can't decode byte 0xb1`。**
   Python 默认用 GBK 读文件，模型 SQL 或 yml 里只要有一个中文字符就崩。服务端拉起 dbt 时
   强制注入 `PYTHONUTF8=1`（+ `PYTHONIOENCODING=utf-8`）解决，不用改系统区域设置。
2. **同一时刻只允许一个构建。** 再点会返回 409「上一次构建 #N 还在跑」。dbt 自己会抢
   `target/` 和 `logs/`，并发跑只会互相踩。
3. **`sources.yml` 里的库名 = 同步任务的 `target_db`，schema 取 Doris 连接的 schema。**
   两个都叫 `warehouses` 时是对的（dbt-doris 的 `database.schema.table` 在 Doris 里就是
   `库.库.表`）；如果以后 ODS 分库了，要重新生成，别手改。

### 为什么不是「套个 Studio」

试过 `dbt-doris` 的完整路子（`manifest.json` 血缘图 + 表单生成模型 + publish 按钮），
结论是**收益不抵成本**：venv 443 MB（`data2x.exe` 才 12.9 MB）、要维护一套 Python 运行时、
DAG 血缘对本项目「任务之间没有依赖」的拓扑也没有信息量。真正省时间的就是上面那三件事。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DATA2X_ADDR` | `0.0.0.0:8787` | 监听地址；默认局域网可访问（旧版默认 `127.0.0.1`，只能本机用） |
| `DATA2X_INTERNAL_TOKEN` | **无默认值** | 服务间内部令牌。生产/拆分部署必须显式提供 ≥32 字节、可见 ASCII、高熵随机值（如 `openssl rand -hex 32`）；五个服务必须一致；缺失/空白/过短/占位/低熵一律拒绝启动。仅本机单进程 `all` + `DATA2X_DEV_MODE=1` 时可不配置，由启动时生成一次性随机令牌 |
| `DATA2X_DEV_MODE` | `0` | 仅本机单进程开发：显式 `1`/`true` 且未配置内部令牌时生成进程级一次性令牌（重启即换，启动 WARN）。拆分角色（control/executor/notify/dataapi/modeling）或配置了下游地址时无效，仍必须显式共享令牌 |
| `DATA2X_AUTH` | `on` | 登录鉴权总开关。`off` 仅允许**同时**满足：显式 `DATA2X_DEV_MODE=1`、单进程 `role=all`且未配置下游 URL、`DATA2X_ADDR` 为 loopback 地址；否则拒绝启动（P1-08）。关闭后不创建 `admin/admin`，已有弱口令 admin 需在开启认证前按策略重置 |
| `DATA2X_SESSION_HOURS` | `168` | 登录会话有效期（小时），夹到 `1..2160`；DB 过期时间与 Cookie `Max-Age` 使用同一夹紧后的值 |
| `DATA2X_COOKIE_SECURE` | 裸二进制 `off`；仓库内生产 `docker-compose.yml` / `docker-compose.split.yml` 与 quadlet `d2x-control` **默认 `on`**；`docker-compose.dev.yml` 显式 `off` + `DEV_MODE=1` | Cookie `Secure` 属性：`on`/`1`/`true` 开启，其它值/缺省关闭；开启后登录、会话续期对应 Cookie 与登出清 Cookie 都带 `Secure`。应用不读取 `X-Forwarded-Proto`（避免客户端伪造）。HTTPS 生产用仓库模板即可；自建部署请显式设为 `on`；纯 HTTP 本地开发用 dev compose 或裸二进制保持 `off`。仅签发 Cookie 的 `all`/`control` 角色在未开启时打 WARN 告警 |
| `DATA2X_ENGINE` | `native` | 同步引擎：`native`（直连）或 `seatunnel`（旧通路） |
| `DATA2X_DB` | `data/data2x.db` | SQLite 路径 |
| `DATA2X_WEB` | `web/dist` | 前端静态目录 |
| `DATA2X_ST_URL` | `http://127.0.0.1:8080` | SeaTunnel REST |
| `DATA2X_WORK` | `data/runs` | 每次运行的 conf 落盘目录（排查用） |
| `DATA2X_RETRIES` | `1` | 单表失败重试次数 |
| `DATA2X_POLL_MS` | `5000` | 作业状态轮询间隔 |
| `DATA2X_WEBHOOK` / `DATA2X_WEBHOOK_KIND` | 空 / `dingtalk` | 告警（dingtalk / feishu / 其它=通用 `{"text":...}`） |
| `DATA2X_WEBHOOK_ON` | `fail` | 全局告警策略：`fail` 仅失败 / `all`（或 `always`）成功也发；任务里可单独覆盖 |
| `DATA2X_MAX_RUNS` | `6` | 同时进行的运行数上限，超出直接跳过并记日志 |
| `DATA2X_SINK_BUFFER_SIZE` | `33554432` | 每个 Doris 写缓冲的字节数（越大越少 stream load，默认 32MB） |
| `DATA2X_SINK_BUFFER_COUNT` | `4` | 写缓冲个数（注意：不是行数，调太大会把 ST 撑爆） |
| `DATA2X_SINK_CHECK_INTERVAL` | `2000` | 缓冲未满时的强制刷出间隔（毫秒） |
| `DATA2X_DORIS_FORMAT` | `json` | Doris 写入格式；`csv` 在本版连接器会空指针，别用 |
| `DATA2X_PARTITION_COLUMN` / `DATA2X_PARTITION_NUM` | 空 / `4` | 全表同步时的源端切分列（只对数值/日期列有效） |
| `DATA2X_UPLOADERS` | 空（按任务 `parallelism`，至少 4） | 单表写入并发（1–16）。实测对吞吐没有影响，仅用于复现/压测 |
| `DATA2X_FETCH_SIZE` | `10000` | HANA 每次 fetch 的行数（100–1000000）。实测调大没收益 |
| `DATA2X_CHUNK_MB` | `8` | 每个 stream load 分片的 MB 数（1–256） |

### 第四轮新增变量（2026-12-16，P1/P2/P3 集中整改）

完整迁移、部署、回滚与残余边界见 [`docs/deploy-hardening.md`](docs/deploy-hardening.md)、[`docs/deploy-140.59.md`](docs/deploy-140.59.md)、[`docs/security-auth-hardening.md`](docs/security-auth-hardening.md)、[`docs/audit/DATA2X_REMEDIATION_REPORT.md`](docs/audit/DATA2X_REMEDIATION_REPORT.md) §11；CI/E2E 见 [`docs/ci.md`](docs/ci.md)、[`docs/E2E.md`](docs/E2E.md)。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DATA2X_INSTANCE_ID` | `hostname:pid` | 运行/资源租约的 owner 标识；同机多 executor 必须唯一 |
| `DATA2X_RUN_LEASE_SECS` | `120`（5–86400） | RUNNING 运行租约时长；超时且仅执行角色可回收 |
| `DATA2X_HEARTBEAT_SECS` | `30`（≤租约 1/2） | owner 心跳间隔，同时续 run 与资源租约 |
| `DATA2X_ENABLE_CRON` | `auto` | `off`/`auto`/`on`；仅 `all`/`control` 角色在 auto/on 时启动内置调度器；非 owner 即使 `on` 也拒绝 |
| `DATA2X_CRON_GRACE_MIN` | `45` | 停机后补跑宽限（分钟），超过则跳过并留痕，避免重启补跑风暴 |
| `DATA2X_RECONCILE_HOURS` | `0`（关闭） | >0 时由调度器维护循环按此周期做删除对账 |
| `DATA2X_HANA_TLS_MODE` / `DATA2X_MYSQL_TLS_MODE` | `verify-full` | 源库 TLS：`verify-full`/`verify-ca`（仅 MySQL）/`require`/`disable`；降级除 `disable` 外均 WARN |
| `DATA2X_HANA_TLS_CA_FILE` / `DATA2X_MYSQL_TLS_CA_FILE` | 空 | 额外受信 CA 的 PEM 文件路径（与 `_CA_PEM` 二选一） |
| `DATA2X_HANA_TLS_CA_PEM` / `DATA2X_MYSQL_TLS_CA_PEM` | 空 | 额外受信 CA 的 PEM 文本；连接 `options` 的 `tls_mode/tls_ca_pem/tls_ca_file/tls_hostname` 优先于环境变量 |
| `DATA2X_HANA_TLS_HOSTNAME` / `DATA2X_MYSQL_TLS_HOSTNAME` | 连接 host | 期望的证书主机名（HANA 不支持与 TCP host 不同，会拒绝） |
| `DATA2X_TLS_ALLOW_DOWNGRADE` | 空 | 仅设 `1` 才允许 `disable`（明文），启动 WARN；生产不建议 |
| `DATA2X_TRUSTED_PROXIES` | 空（不信任任何代理） | 逗号分隔 IP/CIDR；仅当直连对端在列表内才采信 `X-Forwarded-For`/`X-Real-IP` 用于审计 IP 与登录限流；非法项拒启 |
| `DATA2X_CORS_ORIGINS` | 空（仅同源） | 逗号分隔完整来源（`https://host[:port]`）；禁止 `*`、路径、userinfo；精确匹配才回显 CORS 头 |
| `DATA2X_CORS_ALLOW_ANY` | 空 | 仅显式 `DATA2X_DEV_MODE=1` 时允许任意来源（WARN）；生产配置直接拒启 |
| `DATA2X_MCP_MAX_BATCH` | `32`（1–1000） | JSON-RPC batch 最大条数；逐项消耗 API Key 配额/QPS |
| `DATA2X_MCP_MAX_BODY_BYTES` | `1048576`（1 MiB） | MCP 请求体上限（64 B–16 MiB） |
| `DATA2X_MCP_BATCH_CONCURRENCY` | `4`（1–32） | batch 内并发执行数 |
| `DATA2X_MCP_BATCH_TIMEOUT_MS` | `30000` | batch 总时限（50–600000 ms），超时项返回 JSON-RPC error |
| `DATA2X_DATAAPI_MAX_COLUMNS` | `256`（1–4096） | Data API 结果最大列数，超出截断并标记 |
| `DATA2X_DATAAPI_MAX_FIELD_BYTES` | `1048576`（1 MiB） | 单字段最大字节数（64 B–16 MiB），超出截断并标记 |
| `DATA2X_DATAAPI_MAX_RESPONSE_BYTES` | `8388608`（8 MiB） | 序列化响应总字节上限；超出返回 413 |
| `DATA2X_DATAAPI_CACHE_MAX_ENTRIES` | `512`（1–100000） | 过期条目 LRU 上限（条） |
| `DATA2X_DATAAPI_CACHE_MAX_ENTRY_BYTES` | `4194304`（4 MiB） | 单条缓存上限；超大结果不入缓存（`cache:"skipped_too_large"`） |
| `DATA2X_DATAAPI_CACHE_MAX_TOTAL_BYTES` | `67108864`（64 MiB） | 缓存总字节上限（须 ≥ 单条上限）；管理面 `GET /api/data-api/calls` 的 `cache` 可观测 |
| `DATA2X_BACKUP_DOWNLOAD_MAX_BYTES` | `1073741824`（1 GiB） | 备份下载上限，超限 413 |
| `DATA2X_BACKUP_DOWNLOAD_CONCURRENCY` | `2` | 备份下载并发上限（进程内），超限 429 |
| `DATA2X_BACKUP_DOWNLOAD_TIMEOUT_SECS` | `1800` | 流式下载总超时；超时中断并写 `backup_download_audit` |
| `DATA2X_DBT_USER` / `DATA2X_DBT_PASSWORD` | 空 | dbt 专用只读/建模账号；两者必须同时提供，优先于连接的 `data_ro_*`。**绝不**把同步主账号写进 `profiles.yml` |
| `DATA2X_SEED_DB` / `DATA2X_SEED_KEY` | `/seed/data2x.db` / `/seed/.d2xkey` | seed 导入源；仅目标 DB 不存在时导入，缺 key 且含 `enc:` 凭据时拒绝且不生成 key |
| `DATA2X_SEED_MANIFEST` | 空 | 可选 `sha256sum` 风格清单；空则 WARN 跳过校验 |
| `DATA2X_SEED_REQUIRE_MANIFEST` | `0` | 设 `1` 时无 manifest 直接拒绝 seed（生产建议开启） |
| `DATA2X_SEED_LOCK_STALE_SECONDS` | `120` | seed 目录锁陈旧判定（秒；死 PID/过期锁可被清理） |

### 第四轮升级注意（从第三轮及更早版本）

- **会话**：数据库只存 `sha256:<hex>`；升级启动会清空旧明文会话，所有用户需重新登录。HTTPS 生产仍须 `DATA2X_COOKIE_SECURE=on`。
- **认证**：旧库若存在默认/弱口令 admin，开启认证启动时会要求 `DATA2X_ADMIN_PASSWORD`（必须符合新策略）强制重置，否则拒启；`DATA2X_AUTH=off` 仅本机 dev 组合可用。
- **TLS**：默认 `verify-full`；旧 HANA/MySQL 若未配置受信 CA 或证书主机名不符会连接失败。请在连接 `options` 或 `DATA2X_*_TLS_*` 配好 CA/主机名，不要用 `DATA2X_TLS_ALLOW_DOWNGRADE=1` 掩盖。
- **dbt**：为建模准备 `DATA2X_DBT_USER/PASSWORD` 或 `data_readonly=1` 的连接只读凭据，并重新生成 `profiles.yml`、轮换旧主账号口令；仅 `all`/`modeling` 角色创建/读取 profiles。
- **Cron**：不再用 Debian cron；调度器随 `all`/`control` 角色启动（`DATA2X_ENABLE_CRON=auto` 默认按角色）；拆分部署只有 owner 角色运行。
- **非 root 卷**：镜像 UID/GID `10001:10001`；升级旧 `/data`、`/data/dbt`、`/data/backups` 卷需 `chown`（见 `docs/deploy-hardening.md`）。
- **Seed**：生产建议设 `DATA2X_SEED_REQUIRE_MANIFEST=1` 并随 seed 提供 manifest；已有目标库永远不覆盖。

## 局域网访问

服务默认监听 `0.0.0.0:8787`，同一网段的电脑直接开 `http://<本机IP>:8787` 即可。

- 本机实测 IP：`192.168.140.38`（网卡 `vEthernet (minikube)`，和 Doris 同一个 /24 网段），
  所以别的电脑访问 `http://192.168.140.38:8787`。
- 本机 Windows 防火墙三个配置文件都是关闭状态，不需要额外放行端口。如果以后开了防火墙，需要一条入站规则：
  `New-NetFirewallRule -DisplayName "Data2X 8787" -Direction Inbound -Protocol TCP -LocalPort 8787 -Action Allow`
- 只允许本机访问时，启动前设 `DATA2X_ADDR=127.0.0.1:8787`。
- 注意：平台已有登录会话与 RBAC（`admin` / `editor` / `viewer`，见「登录、用户与权限」），但服务默认仍监听
  `0.0.0.0:8787` 且没有内置 TLS。只在可信内网使用；要跨网段/暴露到更大范围，请前置 Caddy/Nginx 终止 TLS，
  并确认 `DATA2X_COOKIE_SECURE=on`（仓库生产 compose/quadlet 已默认 `on`，自建部署需显式设置；`Secure` 只作用于 Cookie；反代转发头不被采信用于放宽鉴权），
  并**不要**用 `DATA2X_AUTH=off` 作为权限问题的解决办法（关闭后等同于匿名管理员）。
- 通过 `http://IP:8787` 打开时不是安全上下文，浏览器不给用 `navigator.clipboard`，
  所以「复制」按钮做了 `execCommand` 兜底。

## 同步模式

- **full**：每次都整表 upsert。Doris 目标表必须是 Unique Key 模型，否则会写重复。
- **slice**：按日期列回看 N 天（`ERSDA >= '20261029'`，CHAR(8) 用 yyyyMMdd，DATE 类型用 yyyy-MM-dd）。
  SAP 的 `AEDAT/LAEDA/ERDAT` 只有日期没有时间，**做不到真正的 CDC**，10 分钟增量靠反复回扫 + Unique Key 覆盖。

## 源 / 目标对账（同步之后：那 100 条到底到了没有）

同步只保证「发出去多少行」，不保证「目标端还是那些行」。对账是独立的一次读：源端读一遍、目标端读一遍，
按主键比集合，回答三个层级的问题：

| 层级 | 手段 | 能回答 | 代价 |
| --- | --- | --- | --- |
| L1 行数 | 两边 `COUNT(*)`（带同一套条件） | 总数差没差、差多少 | 2 次 count |
| L2 主键集 | 两边把主键拉回来做集合差 | **目标端少了哪几行**、多了哪几行 | 2 次 count + 2 次取键 |
| L3 分桶 | 主键超过 `max_keys` 时按数值区间切 N 桶，只比每桶行数 | 差异落在哪个区间 | N 次 count |

入口两处：**同步任务**列表的「对账」（比整个任务）、**运行记录**里的「对账」（比那一次运行）。

### 三个必须做对的地方

1. **条件要翻译到目标端。** 源端 `WHERE MANDT = '100' AND AEDAT >= '20261026'` 里的列名，
   到 Doris 可能已经改名（`MANDT → mandt`）。平台按 `columns` 的 `src→dst` 映射做整词替换再发到目标端，
   两边比的才是同一段数据。对账弹层里会把实际用的两条条件都打出来。
2. **切片条件必须用「运行当时」的。** `slice_days` 是相对今天算的，事后重算就会漂：
   今天比昨天那次运行，边界差一天，结论全错。所以运行时把解析好的条件写进 `run_table.src_where`，
   对账带 `run_id` 时读它，不带才按当前配置现算。
3. **值要归一。** 两端 `CHAR` 补空格、`100` vs `100.0`、`2026-11-02T08:00:00Z` vs `2026-11-02 08:00:00`
   不归一全是假差异。归一规则在 `compare.rs::norm`。

### 结论怎么读

| verdict | 含义 |
| --- | --- |
| `OK` | 行数一致且主键集合一致 |
| `MISSING` | 目标端少行（最常见：同步中途失败、被删、Unique Key 合并） |
| `EXTRA` | 目标端多行（多见于目标端没清、或源端删了但目标端 upsert 不删） |
| `DIFF` | 两边各有对方没有的键 |
| `COUNT_DIFF` | 只对上了数量层面的差异（没主键、或键太大分不了桶） |
| `COUNT_ONLY` | 表太大且主键不是数值，只能确认「行数一样」，内容没验 |

### 实测（Doris 本地造数，`warehouses.cmp_src` 100 行）

| 场景 | 结果 | 耗时 |
| --- | --- | --- |
| 全表同步 100 行后删掉目标端 id 7/23/99 | `MISSING`，缺 3 行，样例 `7；23；99` | 63 ms |
| 同上但带 `id < 50` 条件 | `MISSING`，缺 2 行（99 不在范围） | 86 ms |
| 切片模式（`biz_date >= '2026-10-26'`，15 行） | `OK`，15 / 15 | 约 90 ms |
| HANA H4D `SAPHANADB.T000`（只读） | `OK`，1 / 1 | 122 ms |
| HANA H4D `DD02L` 带 `AS4LOCAL='A'`（816,518 行） | `COUNT_ONLY`（主键是字符，分不了桶） | 130 ms |

回归脚本：`python tools/compare_ui.py`（11 条断言，两个入口各走一遍）。
弹层几何（顶栏留白、遮罩是否铺满视口、有没有祖先劫持 `position:fixed`、长内容是否被裁）：
`python tools/overlay_audit.py`，93 条断言、9 个弹层入口 × 2 个视口。
两者都靠 `python tools/compare_fixture.py` 造的固定装置（幂等）：Doris `cmp_src`(100 行) /
`cmp_dst_empty`(0 行) / `cmp_dst2`(同步过一次)，加上任务 `cmp-test`（期望缺 100）与
`cmp-test-run`（期望一致）。期望值与环境当前状态无关——以前用「同步完再删 3 行」，别人补一次数测试就红。

已知边界（没做，别当成能）：

- **只比「有哪些键」，不比「行的内容」。** 目标端某行 `amount` 被改坏了，键一样，这里查不出来。
  再往上一档是逐列指纹（`SUM/HASH` 聚合比对），HANA 侧要能算 `HASH_MD5`，Doris 侧要对得上同样的算法。
- **源端重复键会让行数天然不等**（Doris Unique Key 合并），弹层里会单独提示重复键数量。
- **分桶只支持数值型单主键**；字符主键、复合主键只能整取（受 `max_keys` 限制）。
- **对账是读，会占源端资源。** 生产库（H4P）上大表取键要控制 `max_keys`，别对着千万行表点。

## 视图 / 存储过程：选对象，自动带出它用到的表

新建任务的左侧面板现在有「表 | 视图 | 存储过程」三个页签（只对 HANA 源显示）。

1. 选一个视图或存储过程，后台沿 `SYS.OBJECT_DEPENDENCIES` **逐层展开**（视图套视图也拆到底），
   只留真正的 `TABLE`；
2. 列表给出表名和行数，可以单张点、也可以「全部加入」，直接进右边的「已选表」，字段默认全选、模式全量；
3. 加入时顺手把列取回来，所以右上角立刻显示列数，宽表提示也当场生效。

实测（H4P 生产库，SAPHANADB）：

| 对象 | 解析出的基础表 | 耗时 |
| --- | --- | --- |
| 视图 `ZTBI_FICO_BILLING_ALL_OPT` | 43 张（AUSP / EKKO / EKPO / KNA1 …） | 首次 1.3 s，缓存后 12–36 ms |
| 视图 `ZCDS_MAT_PROP` | 8 张（MARA / MAKT / MARM …） | 0.7 s |
| 视图 `ZTBI_FICO_INVENTORY` | 17 张 | 1.5 s |
| 存储过程 `…~GET_CPE_TERMINPUT_BAS` | 1 张（ACCGO_CPE_TRMINP） | 0.5 s |

**已经端到端跑通一次**：T023T（1,095 行）从视图依赖里加入 → 生成 DDL（Unique Key `MANDT, SPRAS, MATKL`）
→ 运行 SUCCEEDED → 源 1,095 行 / 目标 1,095 行一致。

已知限制（都在界面上有提示）：

- 依赖来自 HANA 目录表。**动态 SQL 拼出来的表、部分计算视图**查不到依赖，界面会显示「没有查到依赖」，
  这时回「表」页签手动选；
- AMDP 生成的内部对象（`...=>P00000#ttyp`、`*#covw`、`*#tft`、含 `#` 或 `=>` 的名字）会被过滤掉，
  不会出现在候选里；
- 只解析**基础表**，不会把视图本身物化成 Doris 表。要同步视图的结果集，目前只能先把它的底表同步过来
  （或者在 Doris 里建视图）；
- 解析结果在服务端缓存 10 分钟（所以第二次点开是毫秒级）；改了视图定义要等缓存过期或重启服务；
- 存储过程的依赖是 HANA 静态分析的结果，`EXEC` / `EXECUTE IMMEDIATE` 这类动态执行不在其中。

## 调度与执行

- cron 支持 5 段（`*/10 * * * *`）和 6 段（`0 */10 * * * *`），**按本机时区**解释；保存时就会校验，写错直接报错
- 调度器每 15 秒扫一次，只认最近 2 分钟内该触发的那一次；进程重启不补跑历史
- 同一任务重叠运行会被跳过（返回“任务正在运行中，已跳过”），不会堆作业
- 单表失败默认重试 1 次（`DATA2X_RETRIES`），重试会换 label 后缀，避免 Doris 因 label 重复拒绝
- 点“停止”会把该运行里还在跑的表一起停掉（原生引擎是取消位 + 丢弃未发 chunk），运行状态记为 `STOPPED`
- 运行结束时按告警策略推送钉钉 / 飞书 / 通用 webhook（任务级 `notify` 覆盖全局 `DATA2X_WEBHOOK_ON`）
- **全局并发上限** `DATA2X_MAX_RUNS`（默认 6）：把多个任务同时在跑的数量管住，超出直接跳过
- **资源互斥**（2026-11-18 加）：同一个 `(源库连接, 目标库)` 同一时刻只跑一个同步，抢不到的直接跳过并说明被谁占着。
  见下一节「为什么必须互斥」

### 为什么必须互斥：这不是「怕慢」，是怕互相拖死

三条实测（都是本项目现场跑出来的，不是估的）：

| 现象 | 实测数字 |
|---|---|
| 同一个 HANA 连接上两张大表同时灌 | 单张速率 **29.0K → 5–9K 行/秒** |
| 三张同时灌 | 掉到 **0.2–1K 行/秒**（EKET 4 张并发时只有 260 行/秒） |
| 两张 1.19 亿行的表同时重建 | Doris BE 直接 `MEM_LIMIT_EXCEEDED：Used=21.19 GB / Limit=21.97 GB` |

**判断标准只有一条：同一个 `(源库连接, 目标库)` 同一时刻只允许一个同步在跑。**
不按「一张表一把锁」，因为一个运行本来就是整体（5 张表一起跑，跑到一半放锁会让别的任务插进来）；
也不按「全部串行」，因为不同源库之间本来就不打架，硬串会让 ACDOCA 的大窗把队列顶到几小时。

实现：`crates/data2x-server/src/engine/resource.rs` 的 `Gate`（进程内 `HashMap<(conn, db), (run_id, since)>`），
`start_with` 在建 run 之前查一次、建 run 之后再 `try_acquire` 一次（兜住检查与占位之间的窗口），
运行结束（含 panic、出错）在清理段统一 `release`。

实测（2026-11-18 15:00）：

```
A 增量·BSEG   → run 939 跑起来了，事件里写「占用资源：源库#6 → warehouses」
B 兜底·BSEG   → 400 排队中：源库#6 → warehouses 正被 run #939（15:00:38 起）占用，本次跳过
C 增量·ZTMM31 → 同上被挡
run 939 SUCCEEDED 之后再跑 → run 940 正常启动（锁确实放掉了）
```

**为什么是「跳过」而不是「排队等」**：等下去的话，源端一个大表跑三小时，后面十几张表全挂在内存里，
界面上看起来像卡死。跳过的代价是这 15 分钟这一次不同步，但数据不会漏——定时任务下一轮还会来，
窗口是滚动的；变更队列的水位本来就只在成功后推进。日志里跳过记 `info`（不是 `warn`），
因为一小时内可能刷几十条，全红反而让真正的故障看不见。

被闸门挡住的还有**变更队列**：它本来每 15 分钟一轮，抢不到就记 `SKIPPED`（不是 `FAILED`），
水位不动，下一轮连 overlap 回看会重新捞到这批单据。实测 15:16:43 那条就是 `SKIPPED 0 触发同步任务失败：排队中…`，
而 15:16:14 那轮正常跑完 208 张单据。**记 `FAILED` 会让同步历史里一堆红字，看的人以为单据丢了。**

> 踩坑记录：第一版 `keys_of()` 写的是 `jt.source_conn_id`，而 `job_table` 里根本没有这一列
> （连接和目标库只在任务头上）。SQL 报 `no such column`，被 `unwrap_or_default()` 吞成空表，
> 于是闸门一个键都拿不到——**两个同源任务照样同时跑**，页面上看不出任何异常。
> 教训：这类「查不到就当没有」的兜底必须打日志，否则你会以为功能上线了。
- **行数校验**（任务级开关）：只有全表 / 无过滤的表才做，跑完各做一次 `COUNT(*)` 对比源与目标，
  结果写进 `run_table.src_rows/dst_rows`，不一致会在日志里给黄色提示（Doris Unique Key 重复跑不会多行）
- **单表重跑**：运行详情里每张失败/停止的表都有“重跑”，也可一键重跑整次运行里失败的表，都会新建一次运行（`trigger=retry`）
- 每次运行的全过程写进 `run_event`（提交、jobId、重试、写入行数、校验、告警），运行详情里按时间线看

## 页面卡顿排查与修复（HANA 元数据）

症状：在设计器里点表、搜表要等好几秒，页面像卡死。

定位过程：接口层计时 → `tower_http` 日志 → `[meta]`/`[api]` 分段计时，最后落在两条 HANA 查询上。

| 接口 | 修复前 | 修复后 | 原因 |
| --- | --- | --- | --- |
| `GET .../tables`（SAPHANADB，15.4 万张表） | 5,400 ms | **420–520 ms** | 主查询 `LEFT JOIN SYS.M_TABLES` 求行数，这个监控视图整 schema 扫一遍就要 5 秒；改成先查当前页（≤200 张），再按表名 `IN (...)` 点查行数 |
| `GET .../tables/{t}/columns` | 1,200 ms | **160 ms** | 主键查询 `SYS.INDEX_COLUMNS` 只按 `INDEX_NAME` 关联，HANA 会去扫整张索引表；补上 `TABLE_NAME` 条件后 1.1 秒降到 60 毫秒。列和主键还要共用一条连接，少一次握手 |
| 生成建表语句（10 张表） | **3,146 ms** | **104 ms** | 原来逐表串行读元数据，而且主键查了两遍（列接口已经带回来）；改成 `JoinSet` 并发 + 直接用列上的主键标记，只有拿不到才回查 |
| 设计器首屏 | 一片空白，要手选连接 + Schema | 打开就是 200 行表清单 | 新建任务时自动选源连接 + `SAPHANADB`，列元数据按表缓存 5 分钟，选中表时预取 |

浏览器里实测（CDP，非接口层）：打开 `/jobs/new` → 200 行表清单出现 **848 ms**（含 SPA 启动、连接列表、Schema 列表、表清单、行数）。
导航切换（概览/连接/任务/运行）**17–39 ms**，全程没有 >50ms 的长任务；任务列表点「建表语句」到弹窗出现 **155 ms**（修好前 3 秒多，按钮还没任何反馈，看着就像卡死）。

按钮反馈也补齐了：任务列表的「运行」「建表语句」点下去立刻变「启动中… / 生成中…」并禁用，不会出现“点了没反应”。

### 任务「一直运行中」、Doris 里一行都没有（三个 bug 叠在一起）

现象：BUT000（HANA `SAPHANADB.BUT000`，过滤 `CLIENT='800'`，9.5 万列宽表里的 95 列）点运行，
运行监控一直显示「运行中」，Doris 的 `warehouses.BUT000` 没数据。

一层层剥，是三个独立问题，每一个单独都会让现象一样：

| # | 真因 | 证据 | 修法 |
| --- | --- | --- | --- |
| 1 | 任务的**目标库留空**，拼出的 URL 是 `/api//BUT000/_stream_load`（双斜杠），Doris 直接 400 | 事件里是 `SAPHANADB.BUT000 → .BUT000`（库名是空的）；用同一台 Doris 手测 `/api//…` 返回 400 | 保存任务时用目标连接里配的默认库补齐（`warehouses`）；运行前再兜一次，两边都没有就直接报「目标库没填」 |
| 2 | 上传线程的 Doris 错误被读端的「已取消」**盖掉** | `native.rs` 里 `first_err` 先装了读端错误，上传线程的真实错误只在 `first_err.is_none()` 时才填 → 界面永远只显示「已取消」 | 上传线程的错误优先取（它才是原因，读端的取消是结果） |
| 3 | 运行页**只在进页面时拉一次**数据，之后不再问后端 | `Runs.vue` 只有 `onMounted(load)`，没有轮询 → 后端 10 秒前就 FAILED 了，页面还挂着「运行中」 | 有 RUNNING 记录时每 2 秒自动刷新，全跑完就停；离开页面清定时器 |

修完实测（同一台机器、同一条任务）：

```
run 92  SUCCEEDED  写入 65,531 行（约 5 秒，36.7 MB）
Doris   SELECT COUNT(*) FROM warehouses.BUT000 → 65531
运行页   t=0.7s 运行中  →  t=4.8s 成功   （全程没有刷新页面）
```

回归脚本 `python tools/runs_poll_check.py`：3 条断言（见过「运行中」、自己变成「成功」、全程无导航），
上面那两行就是它的输出。

#### 顺带发现：Doris 会**自动建表**，而且类型靠猜

排查时故意把目标表名写错（`BUT000_NOT_EXIST`），结果 Doris 在 stream load 时**直接把表建出来了**，
列名取 CSV 表头、类型靠猜（`CLIENT varchar(9)`），然后报「成功、写入 65,531 行」——一次手滑就在仓库里留一张垃圾表。

平台一直主张「不自动建表」（建表语句只给人抄），所以加了前置检查：目标表不存在就拒绝写入，并把这条错误标在表上。

```
目标表 warehouses.BUT000_NOT_EXIST 不存在，已拒绝写入（Doris 会自动建表、字段类型靠猜）。
先用「生成建表语句」建好表再跑。
```

实测：这次 Doris 里没有多出任何表；同一套检查也能挡住手抖改错表名。

#### 错误信息本身也修了

「已取消」这种话对排查没价值。现在失败信息是 Doris、HANA 的原文，例如映射到一个不存在的列时：

```
Database server responded with an error: Error[code: 260, sql state: HY000]
at position 16: "invalid column name: NO_SUCH_COL ..."
写入 Doris 失败（65531 行，label d2x_130_98_*）：[DATA_QUALITY_ERROR] ...
```

#### 一次失败的运行，现在日志长这样

同一个错误（映射列写错）现在会留下五条能查的东西，实测跑一次 **2.9 秒就结束**（以前要先白白重试一次，12 秒）：

```
[info]  运行开始（触发方式：手动）
[info]  提交原生直连同步（SAPHANADB.BUT000 → warehouses.BUT000，带过滤，2 列）
[info]  已启动原生同步
[error] Database server responded with an error: Error[code: 260, sql state: HY000]
        at position 16: "invalid column name: NO_SUCH_COL: line 1 col 17 (at pos 16)"
[error] 本次执行的配置：data/runs\run-102\BUT000.conf      ← 最终 SQL / 字段映射 / 切片条件都在这个文件里
[warn]  不重试：这类错误重试也没用（…invalid column name…）
[warn]  运行结束：FAILED（成功 0 / 失败 1 / 停止 0）
```

配套改了三处：

| 改动 | 之前 | 现在 |
| --- | --- | --- |
| 运行级 `message` | 空着，列表里只有「失败」两个字 | 取第一张失败表的原因（去换行、超 240 字截断） |
| 失败日志 | 只有一句错误 | 错误原文 + **本次执行的配置路径**（`run-N/表名.conf`） |
| 重试策略 | 一律重试一次，日志里两段一模一样的错误 | 配置/结构类错误（列名、表不存在、`DATA_QUALITY_ERROR`、目标库没填）**不重试**，并说明为什么不重试 |

运行列表也把原因显示出来了（第二行、超长省略、悬停看全文），不用点进去：

```
run 102  FAILED   probe-log
                  Database server responded with an error: Error[code: 260, sql state: HY000]
                  at position 16: "invalid column name: NO_SUCH_COL ..."
```

回归 `python tools/runs_reason_check.py`：5 条断言（列表里有原因、原因是具体错误、有 title、超长省略不撑破表格）。

> 历史记录改不了：运行 **#89** 那条日志是旧二进制写的，错误在写入时就被盖成「已取消」，
> 现在只能从它自己的「提交」行看出线索——`SAPHANADB.BUT000 → .BUT000`，库名位置是空的，
> 正是本文开头第 1 个 bug。同一条任务重跑之后，失败才会有上面这些内容。

### PARTNER_GUID 同步到 Doris 全是乱码（二进制被当成 UTF-8 文本）

现象：`warehouses.BUT000` 里 `PARTNER_GUID` 一列全是 `` 之类的乱码，
而 `CLIENT` / `PARTNER` 这些字符串列都正常。

查法：把 Doris 里那 16 字节 dump 出来和源端比 —— 源端 `BINTOHEX()` 是

```
FA163E1EFBAA1EDB9EC72EDE90E88091
```

Doris 里存的却是

```
EFBFBD 163E1E EFBFBD EFBFBD 1EDB9E EFBFBD 2EDE90E88091
↑U+FFFD                          ↑U+FFFD  ↑U+FFFD
```

`EF BF BD` 就是 U+FFFD 的 UTF-8 编码：**每个非 UTF-8 字节都被替换成「替换字符」，原字节永久丢失**。
根因在 `engine/source.rs`：HANA 的 `BINARY(Vec<u8>)` 和 `DBSTRING(Vec<u8>)` 两个分支都写成
`String::from_utf8_lossy(b)`——把一个随机字节串当文本解码，必然如此。
`BUT000` 里 `PARTNER_GUID`、`DB_KEY` 都是 `VARBINARY(16)`，正好中招。

改法：

| 值的种类 | 以前 | 现在 |
| --- | --- | --- |
| HANA `BINARY`（真二进制） | `from_utf8_lossy` → 乱码 | **大写十六进制**（16 字节 → 32 字符） |
| HANA `DBSTRING`（无编码标记的文本） | `from_utf8_lossy`（补充平面字符会坏） | 先 UTF-8，失败再按 **CESU-8** 解（HANA 的代理对），都失败才 lossy |
| MySQL `V::Bytes` | 一律当文本 | 按列字符集判断：`character_set == 63` 是 binary charset（BLOB/BINARY/VARBINARY），转十六进制；其余照旧 |

为什么不用 base64：十六进制能直接和 SAP 里的 GUID、HANA 的 `BINTOHEX()` 对上，肉眼可核对，也不用猜编码。

实测（`python tools/binary_hex_check.py`，抽样 200 行 × 2 个二进制列 = 400 个值）：

```
源端二进制列：['PARTNER_GUID', 'DB_KEY']
PASS  两侧行数一致（200 / 200）
PASS  400 个二进制值与源端逐字节一致（不一致 0）
PASS  全部是偶数长度的大写十六进制（异常 0）
十六进制长度：[32]（= 源端字节数 × 2）
```

全表校验：`SELECT COUNT(*) FROM BUT000 WHERE PARTNER_GUID NOT REGEXP '^[0-9A-F]{32}$' OR DB_KEY NOT REGEXP '^[0-9A-F]{32}$'` → **0**（65,546 行全部干净）。

想要 SAP 那种带横线的写法，查询时拼一下即可（顺序与源端字节一致）：

```sql
SELECT PARTNER, PARTNER_GUID,
       CONCAT(SUBSTR(PARTNER_GUID,1,8),'-',SUBSTR(PARTNER_GUID,9,4),'-',
              SUBSTR(PARTNER_GUID,13,4),'-',SUBSTR(PARTNER_GUID,17,4),'-',
              SUBSTR(PARTNER_GUID,21,12)) AS GUID_DASHED
FROM BUT000 LIMIT 5;
```

> 旧数据救不回来：U+FFFD 是替换后的结果，原始字节没留任何痕迹。这次是靠**重跑一次全量**把
> 65,546 行整表覆盖写成十六进制才干净的 —— 这也是为什么二进制列一旦写坏就很严重。

#### 顺带修正：建表语句的分布键不要用主键第一列

`BUT000` 的 `UNIQUE KEY(CLIENT, PARTNER)` + `DISTRIBUTED BY HASH(CLIENT)`，
而全表 `COUNT(DISTINCT CLIENT) = 1`（`1 / 65,546 / 65,546` 三个数分别是不重复 CLIENT、不重复 PARTNER、总行数），
也就是**8 个桶里只有 1 个装数据**，另外 7 个是空的。分布键改成主键最后一列（`PARTNER`）后，
建表语句变成 `DISTRIBUTED BY HASH(PARTNER) BUCKETS 8`。

> 撤回一个我一开始下的结论：我曾把「第二次全量写入要 48 秒（第一次 5 秒）」归因到分布键。
> 做了受控对比（同样 3 列、同样 65,546 行、只改分布键，各写两遍）：
> `HASH(CLIENT) 5 秒 / 5 秒`，`HASH(PARTNER) 6 秒 / 5 秒` —— **和分布键无关**。
> 95 列的 `BUT000` 再跑两次是 11 秒、5 秒，那次 48 秒是服务重启后第一次跑（冷启动+合并）。
> 分布键仍然该改，理由是**查询并行度**（数据只落 1 个桶），不是写入速度。

已按新分布键重建了 `BUT000`（2026-11-02，用户确认后执行）：

```
DROP TABLE BUT000  →  按新「建表语句」重建  →  重灌
run 117：SUCCEEDED  65,546 行  5 秒
重建前指纹：65,546 行 / 65,546 个客户 / SUM(CRC32(PARTNER))=140477034344313 / SUM(LENGTH(PARTNER_GUID))=2097472
重建后指纹：完全一致
源端 HANA 同条件：65,546 行 / 65,546 个客户
PARTNER_GUID 非十六进制的行：0
结构：UNIQUE KEY(CLIENT, PARTNER) / DISTRIBUTED BY HASH(PARTNER) BUCKETS 8 / 8 个 tablet
```

分布均匀性（`MURMUR_HASH3_32(PARTNER) % 8` 分组，作为代理指标）：每组约 4,000–4,300 行，
取模到非负数后约 8,193 行/桶；旧分布键 `CLIENT` 只有 1 个不同值，全部落进 1 个桶。
（`SHOW TABLETS` 在这个 Doris 4.0.8 上 `RowCount` 读出来是 0，`information_schema.tablets` 不存在，
所以桶级行数只能用哈希代理，不能直接读到。）

执行时踩到一个引号问题，记一下：生成的建表语句里 `PROPERTIES ("tag.location.default" = ...)`
和 `DEFAULT ""` 走 MySQL 文本协议执行会被当成标识符（`mismatched input '.'`），
执行前统一换成单引号即可，Doris 两种都认、`SHOW CREATE TABLE` 里照样显示双引号。
`tools/ddl_quotes.py` 做这个转换，`data/ddl_BUT000.sql` 是这次实际执行的 DDL。

#### 建表语句的 KEY 列必须排在所有 VALUE 列前面

Doris 的硬约束（实测，2026-11-06）：

```
CREATE TABLE t_bad (`a` int NOT NULL, `k` int NOT NULL, ... UNIQUE KEY(`k`))
→ errCode = 2, detailMessage = Key columns should be a ordered prefix of the schema.
  KeyColumns[0] (starts from zero) is k, but correspond...
CREATE TABLE t_ok  (`k` int NOT NULL, `a` int NOT NULL, ... UNIQUE KEY(`k`))
→ 建表成功
```

SAP 表的主键碰巧都在最前面，所以之前 67 张表都没踩到；但「只勾选部分字段」或换一个主键
在中间的源表就会直接建表失败。`ddl.rs` 现在会先按 key 顺序输出 KEY 列，再按源表顺序输出其余列，
有单测 `key_columns_come_first` 兜住。

### 弹窗点开/关闭要等一秒（背景层持续动画 + 全屏模糊）

现象：连接管理里点「新增连接」，要等约 1 秒才弹出；弹窗里点「取消」也要 1 秒才关。纯前端操作，跟网络无关。

定位：用 CDP 量「点击 → 双 rAF 真的画出来」，再逐个关样式做二分（1600×1000，headless 软件渲染）。

| 变量 | 打开 | 关闭 |
| --- | --- | --- |
| 原样 | 104–324 ms | 404–617 ms |
| 只去掉 `body::before` 的 `blur(30px)` | 108–189 ms | 209–232 ms |
| 只去掉 `body::before` 的 26s 漂移动画 | 4–19 ms | 113–198 ms |
| 只去掉 `.overlay` 的 `backdrop-filter` | 14–15 ms | 33–34 ms |
| 全关 | 12–16 ms | 33–34 ms |

根因：`body::before` 是一块 **1.5 倍视口大小（约 2400×1500）的 `blur(30px)` 图层，还在 26 秒无限漂移**，等于整屏背景每帧都要重新栅格化；`.overlay` 又叠了一层全屏 `backdrop-filter`，开/关弹窗时要把这块动画模糊层重新采样一遍，于是卡几百毫秒（用户机器上约 1 秒）。

改法：背景光晕改成静态（去掉漂移动画，保留模糊，视觉上几乎看不出差别）；`.overlay` 的 `backdrop-filter` 去掉，改用原有的 30% 深色底（浅色主题下 6px 全屏模糊本来也看不出来）。修完：打开 **13–77 ms**、关闭 **21–34 ms**，比修之前快 10–20 倍。

### 表格一多，右下角按钮就点不到（grid 行高被内容撑开）

现象：设计器里选一个视图、把 43 张表「全部加入」后，页面滚不动，底部「预览配置 / 生成建表语句 / 创建任务」全在屏幕外面，点不到。

根因不在这次的功能，而在全局骨架：`.shell` 是 grid，只写了列宽没写行高，**auto 行会被内容撑高**——
43 行表格把行撑到 `2820px`，`.main` 跟着变 2820px，`.view` 的 `clientHeight` 也变成 2744px（等于内容高度，
所以它自己没得滚）；而 `body` 是 `overflow:hidden`，超出窗口的部分直接看不到了。
实测：`.view` 2744/2744（滚不动），按钮 top=**2792**、视口 908、`elementFromPoint` 什么也命中不到。

改法三处：

1. `.shell` 加 `grid-template-rows: minmax(0, 1fr)`，`.main` 补 `min-height: 0` —— 行高不再被内容撑开，
   `.view` 正常滚动。这是全局修复，所有页面都受益；
2. 已选表区域 `.sel-scroll` 限高 `min(42vh, 460px)`、自己滚，表头 `position: sticky` 吸顶，
   43 行不会再把页面顶得很长；
3. 底部按钮栏 `.action-bar` 改成 `position: sticky; bottom: 0`，滚到哪都钉在视口底部。

修完实测（1600×1000）：`.view` **804/922**（可滚 118px），按钮 top **841**、视口 908，
`elementFromPoint` 命中按钮本身；1280×720、1366×768、1440×900 也都是「在视口内 + 可点击」。

### 窗口「点不动 / 最小化没反应」：先证明页面做不到，再装记录器

现象（用户报过两次，间隔 4 天）：浏览器窗口点「最小化」没有反应。

先说结论：**网页没有办法阻止操作系统最小化一个窗口。** 唯一会让「最小化按钮不可用」的页面状态是浏览器全屏
（F11 或 Fullscreen API 把窗口撑满、盖掉标题栏），而这个站没有用全屏 API。实测排除：

| 检查项 | 结果 |
| --- | --- |
| 前端有没有 `requestFullscreen` / `exitFullscreen` / `window.focus` / `beforeunload` | 全都没有 |
| `index.html` 有没有 web app manifest / service worker / `display-mode` | 没有 |
| 页面渲染：`/`、`/jobs`、`/runs`、`/connections`、设计器（53 张表） | `longtask` **0 条**，4 秒最大帧间隔 **2–3 ms** |
| `backdrop-filter` 元素个数 | 列表页 2 个（`rail`、`topbar`），设计器 3 个（多一个 `action-bar`） |
| `document.fullscreenElement` | `null` |
| 所有可见顶层窗口的 `WS_MINIMIZEBOX` | 全为 True（只有桌面 Program Manager 是 False） |
| 对窗口发 `WM_SYSCOMMAND / SC_MINIMIZE`（= 点最小化按钮同一条消息） | `IsIconic` 变 True，可以最小化 |
| 窗口标题栏右上角 `WindowFromPoint` | 没有被浮层/工具条盖住 |
| `IsHungAppWindow` / `WM_NULL` 应答 | 全部 False / ≤16 ms |

所以只剩两种解释：**当时窗口在全屏**，或者**当时浏览器主线程被卡住**（点最小化没反应）。两种都只在用户机器上偶发，
事后没有现场——于是加了一个记录器，把「偶发」变成「有记录」。

- 前端 `web/src/lib/jankwatch.ts`：rAF 帧间隔 + `setInterval` 实际延迟（rAF 在后台标签页会停，定时器互补），
  迟到 **> 600 ms** 才上报，一次卡顿 1.5 秒内只记一条；附 `fullscreenchange` 事件。
  记录含 `kind / gap_ms / route / vis / fullscreen / viewport / dpr / nodes / at`。`?nojank=1` 可关。
- `POST /api/diag/jank` 追加一行到 `data/jank.log`（> 2 MB 滚成 `jank.log.1`），同时打一条 WARN；
  `GET /api/diag/jank` 返回最近 100 条。
- 验证：在页面里人为死循环 **1300 ms** → 服务端立刻多一条
  `{"kind":"frame-gap","gap_ms":1286,"route":"/","nodes":162,"viewport":"1440x900"}`；正常浏览 4 个页面 0 条记录。

顺带补了服务端日志落盘：服务是从 WMI 起的**脱离进程**，stdout 没人接，等于没有日志（上次进程被连带杀掉，
事后连「几点死的」都查不到）。现在 `tracing` 同时写 stdout 和 `data/server.log`（> 16 MB 滚成 `server.log.1`），
并关掉 ANSI 颜色码，文件可以直接 grep。

### 界面功能回归测试（`tools/ui_smoke.py`）

之前的检查只看 DOM 文本和行数——「按钮在不在视口里、有没有被别的元素盖住、页面能不能滚」这类问题
一条都抓不到，所以这次补成了真正的冒烟：

```
python tools/ui_smoke.py     # 1600x1000 / 1440x900 / 1366x768 / 1280x720 四档
```

每档都走完整链路：视图页签 → 搜 `ZTBI_FICO_BILLING` → 点开 → 「全部加入」→ 断言

- 解析出 43 张表、已选表 43 行；
- 已选表区域限高且能内部滚动、页面无横向溢出；
- 「取消 / 预览配置 / 生成建表语句 / 创建任务」四个按钮**在视口内**且 `elementFromPoint`
  命中的就是按钮本身（= 没被遮挡、点得到）；
- 已选表滚到最底，最后一行的「配置字段」也能点。

`tools/pages_smoke.py` 另外跑概览 / 连接管理 / 同步任务 / 运行监控四个页面，确认 `.view` 高度不再超出视口。

### 表单校验必须把「要填的东西」指到眼前（`tools/name_required_check.py`）

用户实测反馈：「新建任务点创建，提示要填写任务名称，但我找不到哪里填」。

量一下就很清楚——任务名称原来塞在「目标与调度」卡片的第 3 格，位置 `top 429.9`：

- 窗口 1024×640 时不滚动就看不见它（卡片在折叠线以下）；
- 点「创建任务」只弹一句 `alert('请填写任务名称')`，屏幕上没有任何标记，人只能自己猜。

改了三处，不是改文案：

1. **任务名称提到页面第一张卡片**，位置从 `top 429.9` → `top 133.6`，四档窗口（1440×900 / 1366×768 / 1280×720 / 1024×640）都**不用滚动就能看到**；
2. 校验失败改成 `scrollIntoView({block:'center'})` + `focus()` + 标红（`.input.bad`）+ 字段下一行红字，不再用 `alert`；
3. 下一处缺项（源连接 / 目标连接 / 表）同样定位过去，错误信息进顶部的 `.pill.err`。

回归 `python tools/name_required_check.py`：12 条断言 × 2 档窗口，实测

```
PASS  页面上有任务名称输入框
PASS  不用滚动就能看到（top 133.6 / 视口 768）
PASS  给了可见的错误提示 / 输入框标红了 / 焦点落到了输入框里（可以直接打字）/ 报错的输入框就在视口里
PASS  没有再弹原生 alert（[]）
PASS  输入后标红消失 / 错误文案消失 / 字确实打进去了
PASS  下一处缺项提示的是表（至少选择一张要同步的表）
```

> 教训：**字段存在不等于用户找得到**。校验提示只说「请填写 X」而屏幕上看不到 X，等于没提示；
> 这类问题只有把「输入框在不在视口里、焦点在不在它身上」写成断言才抓得住。

> 附带修了测试工具自己的 bug：CDP 会先推事件消息再回响应，之前只读第一条，偶尔拿到事件就当成了返回值，
> 表现为测试忽好忽坏（比如「用到 —」）。现在一直读到 `id` 匹配为止。

## 视觉：图标按 Liquid Glass 的规范重画了

参考：Apple《Liquid Glass》技术总览、HIG《App icons》、《Materials》，以及
[apple-liquid-glass-ui-skill](https://github.com/ye666636/apple-liquid-glass-ui-skill) 对 HIG 的网页化翻译。

**之前的问题**：侧栏四个图标是 `stroke-width: 1.7`、`fill: none` 的细描边线条图标。HIG 里对这类做法
是明确打叉的（outline shape ✗ / filled shape ✓），原话是「避免极细的线宽和尖角，它们在图标变小时会糊掉」。

**改成**（`web/src/components/AppIcon.vue`，一个组件管全部图标）：

| HIG 要求 | 这里的做法 |
| --- | --- |
| 用填充的、可重叠的形状 | 每个图标 2–4 个 `fill` 形状，没有一条 `stroke` |
| 靠透明度分层做出层次 | 同一颜色的 opacity 分 `.3 / .5 / .72 / .92` 几档（hierarchical 渲染） |
| 不要自己画模糊、投影、斜面 | 只留 0.5px 的白色 drop-shadow 当高光；真正的模糊/高光交给 `.glass` 的 inset |
| 形状要有确定的边缘 | 全部是圆角矩形 / 圆，圆角半径 ≥ 图形高度的 1/4，没有尖角 |
| 图形占满网格、居中 | 19px 画布（20pt 网格）内墨迹 13–16px，`g` 元素居中 |
| 状态用材质和层级区分，不是描边颜色 | 选中项 = 一块**白色高光胶囊**（内阴影两层）浮在侧栏上，图标转强调色 |

四个图标：概览（四宫格）、连接管理（两个端点 + 斜向连杆）、同步任务（两层叠放的批次）、运行监控（三根圆角柱）。
Logo 也按「背景渐变 + 前景图形 + 镜面高光」重做：多了一层静态的左上角 `radial-gradient` 光斑，
静态不闪——上一轮刚把背景动画拿掉，不能又加回去。

**量化对比**（同样的 24×24 网格、同样 19px 显示，只量图标方框内的「墨迹」像素占比）：

| 图标 | 旧（1.7px 描边） | 新（填充分层） |
| --- | --- | --- |
| 概览 | 19.7% | **42.4%** |
| 连接管理 | 19.5% | **31.4%** |
| 同步任务 | 17.1% | **38.1%** |
| 运行监控 | 12.6% | **29.5%** |
| 平均 | 17.2% | **35.4%** |

墨迹翻倍不是「画得更粗」，而是从「一根线」变成「一块有面积的形」——这正是 HIG 说的
filled shape 与 outline shape 的差别，也是小尺寸下不再糊的原因。对比图见
`data/icons-compare.html`（用 `tools/icon_ink.py` 量，同一个脚本也能直接量真实侧栏）。

**没做的事**（故意）：没有给每个导航项都套玻璃底座。HIG 和那篇实践笔记都强调
「玻璃只用在导航和控件上」「避免 glass-on-glass 嵌套」——侧栏本身就是玻璃，里面再叠四块玻璃就是套娃。
所以默认态是透明的，只有 hover 和选中态才出现材质。

无障碍（这次一起补的，`glass.css` 末尾）：

- `prefers-reduced-transparency: reduce` 或 `prefers-contrast: more` → 去掉 `backdrop-filter`，改成实色，Logo 光斑隐藏；
- `prefers-reduced-motion: reduce` → 动画/过渡压到 0.001ms；
- 导航项 `:focus-visible` 有 2px 强调色描边（之前完全没有焦点样式）。

校验脚本 `tools/icon_check.py`：断言四个图标都是 `svg.app-ico`、形状数 ≥2、无 `stroke`、画布 19px、
墨迹 ≥12px、选中项取强调色 `rgb(47,107,255)`、未选中保持中性色、侧栏无横向溢出、Logo 有高光层，
并输出 `data/shot-icons.png`（整页）和 `data/shot-icons-rail.png`（侧栏放大 1.6×）。

### 按钮：从「玻璃拟物」换成 Liquid Glass 控件

之前是 `1px rgba(17,24,39,.17)` 灰描边 + `rgba(255,255,255,.66)` 平涂白底 + 9px 圆角，
再配一个 `0 1px 2px` 的投影——这正是那篇笔记说的 glassmorphism 静态配方，
不是液态玻璃（没有厚度、没有高光边、控件曲率也不对）。

改法（`glass.css` 的 `.btn` 一族）：

| 项 | 之前 | 现在 |
| --- | --- | --- |
| 形状 | 9px 圆角 | `border-radius: 999px` 胶囊（控件曲率更圆） |
| 边框 | 1px 灰描边 | 1px 白色高光边 |
| 填充 | 平铺 `rgba(255,255,255,.66)` | 上亮下暗的渐变（`0.94 → 0.62`） |
| 厚度 | 单层投影 | 内高光 + 内暗边 + 1px 近影 + 大面积负值柔影 |
| 悬停 | 变纯白 + 蓝边框 | 亮一档 + 上浮 1px + 阴影加大（边框不变色） |
| 按下 | `translateY(0)` | `scale(.985)` + 换深内阴影（“光被压掉”） |
| 主按钮 | 纯色渐变 `#4a86ff → #2f6bff` | 有色玻璃（内白高光 + 内暗底 + 强调色柔光） |
| 焦点 | 无 | `2px solid` 强调色，`outline-offset: 2px` |
| 禁用 | opacity .5 | opacity .42，阴影收掉 |

分段控件（表 / 视图 / 存储过程）也一起改了：轨道是凹进去的玻璃槽
（`inset 0 1px 2px` 内阴影 + 白色内亮边），选中段是浮起来的高光胶囊。
输入框顺带对齐同一套材质（白高光边 + 1px 外部发丝线 `0 0 0 1px`，不再用灰硬描边）。

**四态是打真事件验的**，不是看截图：`tools/button_check.py` 用 CDP
`Input.dispatchMouseEvent` 把鼠标移上去/按下去、用 `Input.dispatchKeyEvent` 发 Tab，
再读 `element.matches(':hover')` 和 `getComputedStyle`：

```
PASS  鼠标移上去匹配 :hover
PASS  hover：背景亮一档
PASS  hover：上浮 matrix(1, 0, 0, 1, 0, -1)
PASS  按下时匹配 :active
PASS  active：缩到 0.985（matrix(0.985, 0, 0, 0.985, 0, 0)）
PASS  active：阴影换成压下去的深内阴影
PASS  键盘 Tab 能走到主按钮
PASS  focus-visible：2px solid 描边
PASS  禁用态变淡（opacity 0.42）
```

> 踩到的坑：`CSS.forcePseudoState` 在这个页面里没生效（nodeId 拿得到、状态没应用）。
> 更靠谱的是发真实输入事件——顺便也验证了「键盘真的能走到这个按钮」。
> 另外 CDP 的 `objectId` 是**会话内**的，一条消息开一条 websocket 会拿不到，
> 测试脚本内部改成单连接复用。

冻结在 `data/buttons-compare.html` 的对比图见 `data/shot-buttons-compare.png`。

### 六个“反直觉”的坑（都踩过，都有数）

| 现象 | 真实原因 | 怎么修的 | 修完的数 |
| --- | --- | --- | --- |
| 侧栏/顶栏「破裂感」、沿口发毛 | 把玻璃拆成 ::before(blur)+::after(位移) 两层时，元素的 background/border 按 CSS 绘制顺序画在负 z-index 图层**下面**，那圈 1px 白高光边被上层又模糊了一遍 | 回到元素自身一层 ackdrop-filter: var(--lens) blur()；--lens 默认 lur(0px)（合法空操作），JS 换成 url(#…) | 跨边界像素 242→247→**254**→204：1px 高光回来了 |
| 弹层「顶住」上边栏（**修过一次又复发**） | 两层原因：① 顶栏是浮层、不占布局；② 页面容器的入场动画 `.fade-up` 用 `fill-mode: both`，动画结束后 computed `transform` 仍是 `matrix(1,0,0,1,0,0)` 而不是 `none` —— **这一层就成了 `position:fixed` 的包含块**，遮罩的 `inset:0` 从「视口」退化成「页面内容框」，高度只剩 192px，弹层比它高，居中时上下一起溢出，标题直接压到顶栏上 | `.fade-up` 改 `animation-fill-mode: backwards`；`.overlay` 用 `align-items: safe center` 兜底（容器被压矮时退化为顶部对齐） | 修前：建表语句弹层顶 **28** / 顶栏底 76（**−48px**，压在上面）；对账弹层顶 61.2（−14.8px）。修后：9 个弹层入口在 1440×900 与 1366×768 上留白 **12–296px**（12px 是设计下限：padding 88 − 顶栏底 76），遮罩全部 900/768px 铺满视口 |
| 打开新增连接后**浏览器最小化不了** | 弹层挂了折射：ResizeObserver → 重画整块位移图(700×900≈63万像素) → 改样式 → 再触发 的回路把主线程钉死 | 弹层彻底不做折射；ttachLens 加尺寸缓存 + 面积上限(42万像素) | 弹层打开时帧间隔 p50 16.7 / p95 17.9 / 最长 65ms（之前整窗卡死） |
| 上面那条**第一次是假修** | 只加了 `.overlay{padding-top:88px}`：页面内容矮的时候（连接页）看起来好了，内容一矮/一长就复发 | 找到真正的包含块（见上），并把断言从「连接页那一个弹层」扩到**所有入口** | `tools/overlay_audit.py`：93 条断言，9 个入口 × 2 个视口，0 FAIL；还会把「遮罩是否铺满视口」「有没有祖先劫持 fixed」「长内容是否被裁」一起测 |
| 弹层里表一多，**底部内容直接不见了** | 内容区的 `max-height: calc(100vh - 172px)` 是硬算的，没算标题行换行和 22px padding：行一多，弹层比可见区高 32px，`.sheet{overflow:hidden}` 把底部切掉，还滚不动 | 有内容区的弹层改成 flex 列（`.sheet:has(> .sheet-body)`），内容区 `flex:1; min-height:0`；各弹层内容统一包进 `.sheet-body` | 41 行自测：弹层 786 / 可见 786（不再溢出），内容区 2142 / 696 可滚 |
| 字体不像苹果 | 没装 SF/苹方，ont-family 里 Inter 也没打包，实际落到微软雅黑 | 打包 Inter Variable(352KB, woff2 变量字重)，中文用本机 Noto Sans SC（思源黑体，比雅黑更接近苹方） | CDP 实测：拉丁 Inter Variable(6)，中文 Noto Sans SC(2) |

### 跟 liqui.design 的差别：人家是折射，我是模糊

对照 [liqui.design](https://liqui.design/)（README 与 docs/handbook/glass）逐条比过。

| | 这套实现 | liqui |
| --- | --- | --- |
| 材质原理 | 半透明白 + ackdrop-filter: blur() | blur + **canvas 位移图 + eDisplacementMap** + tint + canvas specular |
| 边缘 | 直线穿过去还是直线 | bezel 带内的背景被**弯折**（真正的透镜） |
| 模糊量 | 34px（磨砂感） | 默认 **1px**（几乎不糊，靠折射） |
| 交代 | 「玻璃感」靠透色和高光边 | 明确要求壁纸有边缘，否则「就是一块发灰的方块」 |
| 分层 | 单层 backdrop-filter | 拆两层：A 负责 blur（首帧就有），B 只负责位移（feImage 解码时不拖累 A） |
| 控件材质 | 主按钮有色玻璃 | 强调色=实心，玻璃只给「动作」，实心才给「值」 |
| 降级 | reduced-transparency / motion | 同上 + Safari/Firefox 自动退回 frost |

**差距是被量化过的，不是我猜的**：

- 实验室：data/refract-lab.html 三条同宽竖线穿过三块玻璃，用加权质心读位移 ——
  纯 blur **0 px**（模糊是对称的，只会把线糊掉，不会挪），blur+位移 **+7.0 px**，纯位移 **−5.5 px**。
- 应用内：	ools/grating_shift.py 往侧栏背后铺 16px 周期正弦光栅，用基波相位算位移（模糊只削振幅、不改相位）：

  | 取样窗口 | 位移 |
  | --- | --- |
  | 玻璃中部 x=120..200 | **+0.0 px** |
  | 近右边缘 x=205..255 | **+1.5 px** |
  | 玻璃外 x=290..360 | **+0.0 px**（对照，证明测的是玻璃不是噪声） |

  中间不动、边缘才动 —— 拓扑对了。第一版把 blur 和位移塞在一条链上（url(#lens) blur(10px)），
  只量到 1.5px：模糊会把位移抹平，而且 Chromium 在 feImage 解码期间会把整条链当失效。
  拆成两层之后（::before 只 blur、::after 只位移，同一个 --lens 变量驱动）：

  | 取样窗口 | 位移 |
  | --- | --- |
  | 玻璃中部 x=104..200 | **+0.0 px** |
  | 近右边缘 x=208..256 | **−1.1 px** |
  | bezel 内 x=232..264 | **−4.7 px** |
  | 玻璃外 x=288..368 | **+0.0 px**（对照） |

  越靠边折得越多，中间完全不动 —— 这是透镜剖面。模糊同时降到 4px（侧栏）/6px（顶栏）/12px（弹层），
  栅格化反而更便宜了。

代价：拆分后任务设计器滚动 p95 **29.7ms**（34px 单层时是 45.5ms，10px+折射是 48.2ms）——
模糊半径降下来，比之前更快了。弹层打开 40ms（阈值 150ms）。
不支持 ackdrop-filter: url(#…) 的浏览器会静默跳过，CSS 里的磨砂继续生效。

### 为什么「按规范做了，却还是没有玻璃感」

第一版规范化把 21 个 `.glass` 砍到 2 个、内容面改成纯白——**规范是对的，但玻璃没东西可玻璃**。
三个具体原因，都能在代码里指出来：

| 原因 | 之前 | 现在 |
| --- | --- | --- |
| 背景没有可折射的东西 | `--bg-grad` 是一条近乎单色的浅蓝渐变，平均彩度 11% | 四团彩色雾斑（蓝 / 青 / 薄荷 / 紫），平均彩度 13%，两侧边缘 alpha 0.58–0.78 |
| 内容面 100% 不透明 | 卡片实白，整页八成是白纸 | 卡片 `rgba(255,255,255,.86→.74)`，背后颜色透得上来（不做模糊，原因见下） |
| 顶栏排在内容**前面** | 内容永远滚不到它底下，模糊/透色都看不出 | 顶栏 `position: absolute` 浮在内容上，`.view` 留 76px 内边距，滚动时内容从玻璃下面穿过 |

配套：chrome 的白从 `0.78/0.56` 降到 `0.52/0.30`（更透）、`saturate` 155%→210%、`blur` 22→34px，
并加了一圈内缩 1px 的亮边（`inset 0 0 0 1px rgba(255,255,255,.35)`）当"玻璃厚度"。

**验证方式不是看图**，是 A/B 拍两张：把 chrome 的 `visibility` 藏掉拍原始背景，再和带玻璃的同一区域对比
（`tools/glass_probe.py`，区域内的子元素也藏掉，否则测到的是文字的高频）：

| 指标 | 侧栏 | 顶栏 | 判定 |
| --- | --- | --- | --- |
| 高频能量（原图 − 自身模糊） | 1.27 → **0.55** | 1.25 → **0.63** | 模糊真的生效（<60% 才算） |
| 与背后背景的相关系数 | **0.87** | **0.92** | 是透色，不是一块白漆 |
| 平均亮度差 | **+18.0** | **+14.5** | 白玻璃提亮 |

留了两张 A/B 图：`data/probe-rail.png`、`data/probe-topbar.png`（左=原始背景，右=玻璃后面）。

#### 卡片为什么「透色但不模糊」

试过给 `.card`/`.stat` 加 `backdrop-filter: blur(18px)`，然后量滚动成本（`tools/scroll_perf.py`，
1440×620 强制溢出、连滚 70 帧、取 p95）：

| 页面 | 有磨砂 | 无磨砂 |
| --- | --- | --- |
| 任务设计器（可滚 239px） | p95 **94.5 ms**，>33ms 帧 7 个 | p95 **45.5 ms**，>33ms 帧 8 个 |

也就是**多花一倍帧时间**。而背景是平滑渐变，模糊在卡片这层几乎看不出来（真正被模糊掉的是
`body::after` 那层 3px 噪点）。花钱买不到效果，所以卡片只做透色、不做模糊——
这也正好符合 HIG「内容面保持安静、玻璃留给控件层」。

### 整套前端：两个物料层级

上一版的问题是「所有东西都是玻璃」——21 个元素挂 `.glass`，包括内容卡、统计块、弹层。
HIG 的原则是玻璃**只给浮在内容之上的控件层**，内容面要安静；否则层次全塌，而且贵。

现在只分两层，不允许第三种：

| 层级 | 用在哪 | 材质 |
| --- | --- | --- |
| **chrome**（`.glass`） | 侧栏、顶栏、弹层、吸底操作栏 | 半透明渐变 + `blur(22px) saturate(155%)` + 白色高光边 + 顶部 1px 镜面高光 |
| **surface**（`.card` / `.stat` / `.panel`） | 内容卡、统计块、表格、表单、代码块 | **不透明**，实白起渐变（`#fff → rgba(255,255,255,.93)`）+ 白高光边 + 发丝线 + 贴地投影 |

配套的几何与色彩令牌（`glass.css` 的 `:root`）：

| 令牌 | 值 | 依据 |
| --- | --- | --- |
| `--r-xl / --r-lg / --r-md / --r-sm` | 28 / 20 / 14 / 11 | 同心圆角：外壳 > 卡片 > 内嵌面板 > 输入 |
| `--capsule` | 999px | 所有控件（按钮、胶囊、标签、分段、勾选框圆角） |
| `--hairline` | `rgba(255,255,255,.92)` | 玻璃的边是亮的，不是灰线 |
| `--edge` | `0 0 0 1px rgba(15,23,42,.055)` | 发丝线用阴影画，不占 1px 布局 |
| `--shadow-chrome / -content / -float` | 三档 | 影子按功能分层：chrome 浮起、内容贴地、弹层最高 |
| `--muted` | `#5a6480` | 白底上 5.88:1 |

**顺手抓到一个真 bug**：`Runs.vue` 的日志区还留着旧深色主题的 `var(--text)` / `var(--text-dim)`，
这两个变量在方案 D 里不存在 → 颜色失效，日志是深底上继承深色字。已改成浅色代码底 + `--code-ink`，
标签切换也换成和设计器一致的分段控件材质。

### 怎么验的：`tools/style_audit.py`

46 条断言，全部读 `getComputedStyle` / 像素 / 时延，不靠看图：

```
[1] 材质层级
PASS  侧栏是玻璃（blur(22px) saturate(1.55)）
PASS  顶栏是玻璃
PASS  内容卡都不模糊 / 统计块都不模糊 / 表头不模糊
PASS  侧栏圆角 28，内容卡圆角统一 20
PASS  没有玻璃套玻璃（模糊元素的祖先里没有玻璃容器）
[2] 几何
PASS  按钮 999px 胶囊，输入框 11px，圆角同心递减 28 > 20 > 11
[3] 对比度
PASS  --muted 5.88:1 ≥ 4.5，--ink 17.85:1 ≥ 7，卡片底色是实白（不是半透明）
[4] 焦点
PASS  Tab 走过 8 个元素，8 个都有 2px 焦点环
[5] 弹层
PASS  弹层是玻璃（blur(20px) saturate(1.6)、圆角 28）
PASS  打开 11–15 ms、关闭 83–131 ms（阈值 150）
[6] 布局
PASS  1600/1440/1366/1280 四个宽度 × 4 个页面，横向溢出 0px
```

> 关于弹层的取舍：遮罩层**不做**全屏 `backdrop-filter`（那是之前「弹窗打开卡 1 秒」的元凶），
> 模糊只作用在 sheet 自己这块（约 980×600，不是整屏），遮罩用压暗实现。
> 实测打开 11–15 ms、关闭 83–131 ms，比修复前的 300–600 ms 低一个数量级。
> 内容面（卡片/表格）一律不模糊——这也是把 21 个 `.glass` 减到 2 个的原因。

页面截图：`data/shot-lg-dashboard.png`、`shot-lg-connections.png`、`shot-lg-jobs.png`、
`shot-lg-runs.png`、`shot-lg-sheet.png`（1440×900）。

## 验证记录（本机实测）

| 场景 | 结果 |
| --- | --- |
| Doris 连接测试 | 通过，21ms，server 5.7.99 |
| `warehouses` 表清单 | 286 张表，含行数 |
| 字段读取（T001W） | 68 列，varchar/decimal 类型与长度正确 |
| Doris→Doris 全表同步（T001W 91 行） | `SUCCEEDED`，`rows_written=91`，目标表 91 行 |
| 重叠触发 | 第二次返回“任务正在运行中，已跳过” |
| cron（`* * * * *`） | 到点自动触发，run 状态 `SUCCEEDED` |
| 停止（EKPO 全表） | run `STOPPED`，`stopped_jobs=1` |
| 失败告警 | 本地 webhook 收到钉钉格式报文，含失败表与原因 |
| HANA 连接 | `2.00.048.03.1605873454`，加密后的密码可直接建连 |
| HANA 元数据 | SAPHANADB 154,699 张表，表名搜索 `T001` → 107 张；T001W 68 列，主键 MANDT+WERKS 正确识别 |
| HANA→Doris（T001W 91 行） | `SUCCEEDED`，写入 91 行，行数校验 91/91 通过 |
| 已保存任务建表语句 | `GET /api/jobs/{id}/ddl` 返回 Doris DDL（`UNIQUE KEY(MANDT,WERKS)`，CHAR(3)→varchar(9)） |
| 单表重跑 | 新建 run，`trigger=retry`，只跑这一张表，7 秒完成 |
| 失败任务重跑 | 故意写坏 WHERE → `FAILED`（事件里有 ST 拒绝原因）→ 重跑失败表，新建 run 只跑失败表 |
| 并发上限（`DATA2X_MAX_RUNS=1`） | 第二个任务返回“已达并发上限（1 个运行同时进行），本次跳过” |
| 成功也告警（`DATA2X_WEBHOOK_ON=always`） | 本地 webhook 收到“运行完成(SUCCEEDED)，写入 91 行” |
| 密码加密 | `conn.password` 落库为 `enc:v1:...`（AES-256-GCM，密钥 `data/.d2xkey`），连接测试仍正常 |
| 宽表提速（MARA 30/328 列） | 2,139 → **10,800 行/秒**（SeaTunnel，已被原生引擎取代） |
| 3 表并发 × 30 列（SeaTunnel） | **15,454 行/秒**（中位数），峰值 16,305 |
| 原生引擎 MARA 30 列 | **75,673 行/秒**，800,513 行 10.6 秒 |
| 原生引擎 MARA 328 列 | **9,236 行/秒**，800,513 行 86.7 秒 |
| 原生引擎 PRCD_ELEMENTS 全表 | **72,754,252 行**，22.3GB，34.7 分钟，34,892 行/秒 |
| 原生引擎 EKPO 全表（380 列） | **1,769,967 行**，3.1GB，行数一致 |
| MySQL 源通路 | 用 Doris 的 MySQL 协议（9030）当源测：3 行 → 3 行，`decimal(12,2)` 精度、逗号/引号/换行/NULL 全部一致 |
| 停止（原生引擎） | 点停止 → 4.6 秒内运行 `STOPPED`，已写行数落库 |
| SeaTunnel 容器停掉后 | 平台照常同步（T001W + MARA 30 列 15.1 秒 `SUCCEEDED`），不再依赖容器 |

## 大表实测（HANA H4P → Doris 4.0.8 单 BE，8 核 / 62GB，1GbE）

### 原生直连引擎（当前默认，SeaTunnel 容器已停）

| 场景 | 行数 | 列数 | 数据量 | 用时 | 吞吐 |
| --- | --- | --- | --- | --- | --- |
| MARA | 800,513 | 30 | 150 MB | 10.6 s | **75,673 行/秒**（14.2 MB/s） |
| MARA | 800,513 | 328 | 1.16 GB | 86.7 s | **9,236 行/秒**（13.4 MB/s） |
| EKPO（与 PRCD 并发跑） | 1,769,967 | 380 | 3.14 GB | ~4.5 分 | 6,600 行/秒 |
| PRCD_ELEMENTS（与 EKPO 并发跑） | **72,754,252** | 69 | 22.3 GB | 34.7 分 | **34,892 行/秒** |
| 平台级：T001W + MARA 30 列一次运行 | 800,604 | — | — | 15.1 s | 53,076 行/秒（含建表 + 行数校验） |
| 停止测试 | — | — | — | 4.6 s | 点停止 → 运行 `STOPPED` |

四张表的行数校验全部 **源 = 目标**（800,513 / 800,513，1,769,967 / 1,769,967，72,754,252 / 72,754,252）。

### SeaTunnel 3.0.0（旧通路，可 `DATA2X_ENGINE=seatunnel` 回退）

| 场景 | 吞吐 | 说明 |
| --- | --- | --- |
| 调优前（默认 1024 行一刷） | 约 300 行/秒 | |
| 单表全列 MARA（328 列，5KB/行 JSON） | 2,139 行/秒 | 800,513 行跑了 374 秒 |
| 单表只同步 30 列（同一张 MARA） | 10,800 行/秒 | 800,513 行 91 秒 |
| 2 张表并发 × 30 列 | 14,043 行/秒 | 稳定段中位数 |
| 3 张表并发 × 30 列 | 15,454 行/秒 | 峰值 16,305，约 50MB/秒 |
| 6 张表并发、全列（平均 2.5KB/行） | 7,182 行/秒 | 宽表时 JVM 的 JSON 序列化成为瓶颈 |

同一台 Doris 的裸写上限（载荷预生成，直接 stream load，200 列 / 3.4KB 行）：

| 并发写 | 行/秒 | MB/秒 |
| --- | --- | --- |
| 1 | 5,002 | 17 |
| 4 | **15,030** | 51 |
| 8 | 19,348 | 66 |

结论（2026-11 重新实测，推翻上面第 2 条）：

1. **换原生引擎后 30 列表从 10.8k 涨到 52–78k 行/秒，328 列表从 2.1k 涨到 9.2k**——
   差别不在 Doris，而在 SeaTunnel 用 JSON 发数据（每行重复字段名）+ 一张表只有一个 sink writer。
2. **瓶颈不在单 BE 的写入带宽**（此前写“单 BE ≈ 50MB/s 上限”是错的）。实测：
   - 写入并发 `DATA2X_UPLOADERS` = 1 / 2 / 4 / 8，同一张 MARA 30 列：**51,966 / 51,844 / 51,820 / 51,586 行/秒**，完全一样；
   - 期间 Doris BE 的 CPU 峰值只有 **12–26%**（8 核），`doris_be_load_channel_count` 峰值 1；
   - `DATA2X_FETCH_SIZE` 10k / 50k / 200k：51,788 / 51,662 / 51,370 行/秒，也没区别。
   所以**加写并发没有任何收益**，写端根本没吃满。
3. **真正的瓶颈是“每条源端读取流”**：一个 reader = 一条 HANA 结果集 + 单线程编码，
   30 列约 52–78k 行/秒（≈10MB/s）。加 reader 数量是线性扩展的：

   | reader 数 | 总吞吐 | data2x 进程 CPU（1 核=100%） |
   | --- | --- | --- |
   | 1 | 52,234 行/秒 | 33% |
   | 2 | 103,573 行/秒 | 68% |
   | 3 | 155,183 行/秒 | 95% |
   | 10（一个任务里 10 张表） | **370,215 行/秒**（≈69MB/s） | 238% |

   也就是说：**一个任务里放 10 张表，本来就是 10 条流并发跑的**，不需要额外配置。
4. **单张大表**才是唯一吃不满的场景。验证过两条**同一张目标表**并发写 → 103,306 行/秒（翻倍），
   说明按主键区间把一张表切成 N 段、N 条流写同一张表是成立的，收益接近线性。
   这个功能还没做（见下节“还没做的”）。
5. 行宽决定一切：EKPO 380 列、PRCD 69 列并发时，PRCD 拿 34.9k 行/秒（宽表吃掉带宽），EKPO 只有 6.6k。
6. label 每次运行必须唯一，否则 Doris 静默丢批次。

踩过的坑（原生引擎）：

- **label 复用会静默丢数据**：早期 label 是 `d2x_{run}_{table}_{批次}`，第二次运行 label 重复，
  Doris 直接把这批当成“已提交”丢弃，日志显示 800,513 行全部写入成功，表里只有 752,509 行。
  现在 label 带毫秒时间戳，并且运行结束一定做行数校验兜底。
- stream load 必须用 **PUT**（POST 返回 `Request method 'POST' is not supported`），
  且必须带 `Expect: 100-continue`；首次请求 FE 会 307 到 BE，`Location` 里带着用户名（`http://root:@ip:8040/...`），
  解析时要先切掉 `@` 前面那段。
- CSV 里 `enclose` 和 `escape` 都设 `"`，值里的引号按 RFC4180 双写；逗号、换行、制表符、
  反斜杠、NULL（`\N`）、负数小数、时间戳都已 round-trip 验证过。

踩过的坑（SeaTunnel 旧通路，保留备查）：

- `doris.config.format=csv` 在本版连接器会在 `SeaTunnelRowSerializer.buildCSVString` 空指针（`serialize` 字段没初始化），**只能用 json**。
- `partition_column` 只对数值/日期列有效，SAP 主键基本都是 CHAR，用不上；强行用字符串列会被 ST 当成数值切分失败。
- 单表手动分片（4 个作业按主键区间并发写同一张 Doris 表）实测只能到 3.7k 行/秒，
  单 BE 上并发收益有限，不如“少选字段 + 多表并发”。
- 若要用回退通路，容器堆要给够，仓库里带了 `docker/jvm_options`（`-Xms2g -Xmx6g`，Metaspace 512m，容器 8G）：

```powershell
docker start seatunnel
docker update --memory 8g --memory-swap 12g seatunnel
docker cp docker/jvm_options  seatunnel:/opt/seatunnel/config/jvm_options
docker cp docker/jvm_options  seatunnel:/opt/seatunnel/config/jvm_master_options
docker cp docker/jvm_options  seatunnel:/opt/seatunnel/config/jvm_worker_options
docker restart seatunnel
```

默认镜像没写 `-Xmx`，堆只有容器内存的 1/4（3G 容器 ≈ 768MB），跑宽表会莫名其妙被系统杀掉（容器 `ExitCode 0` 但日志里是 `Killed`）。

## 部署：它为什么总能「访问不了」，以及怎么让它自己起来

用户报过两次「访问不了」、两次「最小化不了」。第二次访问不了查清了：

| 时间 | 事件 |
| --- | --- |
| 11/10 17:18 | 服务起来（PID 3908），正常服务 31 小时 |
| 11/11 09:34 | 最后一条日志（一条前端卡顿上报），之后**没有任何日志** —— 空闲时不打日志，不是死了 |
| 11/12 00:15:02 | `C:\WINDOWS\uus\AMD64\MoUsoCoreWorker.exe` 触发**重启**（事件 1074），Windows Update 干的 |
| 11/12 00:16:09 | 机器重启完成（`LastBootUpTime`） |
| 11/12 18:39 | 用户报「怎么又访问不了」——进程已经不在 18 小时 |

根因不是崩溃，是**没有自启**：`data2x.exe` 是一个普通进程，机器一重启就没了，
之前每次都是手工 `Start-Process`/WMI 拉起来。这次装成计划任务，一次解决。

`tools/install_service.ps1` 注册任务 `Data2X-Server`（需管理员，改完重跑一次即可）：

- 身份 `SYSTEM`（`S-1-5-18`），`RunLevel=HighestAvailable`，不依赖任何人登录；
- 三个触发点：**开机**（`BootTrigger`，延迟 20 秒等网络栈就绪）、**登录**（兜底）、**每 5 分钟**（看门狗）；
- `ExecutionTimeLimit=PT0S`（无超时，服务要长跑）、`MultipleInstancesPolicy=IgnoreNew`；
- 动作是 `tools/serve.ps1` 而不是 exe 本体：端口 8787 已在监听就直接 `exit 0`，
  所以「看门狗」不会硬起第二个实例；没在监听才拉起并 `wait`，
  于是任务实例的存活 = 服务的存活，进程死了下一轮 5 分钟自动补上。

踩过的两个坑，都记在脚本注释里：

1. **`New-ScheduledTaskTrigger` 表达不了「无限重复」**。传 `[TimeSpan]::MaxValue` 会生成
   `Duration=P99999999DT23H59M59S`，任务计划程序拒收：`The task XML contains a value which is
   incorrectly formatted or out of range. (16,42):Duration`。XML 里表达“无限”就是 `<Repetition>`
   里**不写** `<Duration>`，所以脚本直接拼 XML 用 `Register-ScheduledTask -Xml`。
2. **PowerShell 5.1 按 GBK 读没有 BOM 的 .ps1**，中文注释变乱码、把引号吃掉，
   报的是莫名其妙的一堆 `Unexpected token` / `Missing closing '}'`。脚本必须存成 **UTF-8 带 BOM**。

验证（实测，不是“应该可以”）：

| 步骤 | 结果 |
| --- | --- |
| 端口被占时触发任务 | 任务 `LastTaskResult=0`，进程仍是原来那个，没有第二个实例 |
| 强杀进程后 | 进程没了、端口不监听、`/api/health` 不可达 |
| `Start-ScheduledTask` | 新进程 **PID 14836**，属主 `NT AUTHORITY\SYSTEM`，`{"name":"data2x","ok":true}` |
| SYSTEM 身份读库 | `/api/jobs` 200（26 KB）、`/api/runs` 200、`/api/connections` 200、`/api/chains` 200、`/api/overview` 200 |
| 任务 XML 复查 | `BootTrigger`(Delay PT20S) + `LogonTrigger` + `TimeTrigger`(Interval PT5M，无 Duration)、`ExecutionTimeLimit PT0S`、`IgnoreNew` |
| 日志落盘 | `data/server.log` 追加成功（SYSTEM 也能写） |

### 顺带修掉的：全局 cargo vendor 配置把构建搞挂了

改完前端要重新构建时直接失败：

```
error: no matching package named `cron` found
location searched: directory source `E:\SW Upload\Share app\app\vendor` (which is replacing registry `crates-io`)
```

不是我们改了代码，是**机器级的** `~/.cargo/config.toml` 里有一段

```toml
[source.crates-io]
replace-with = "vendored-sources"
[source.vendored-sources]
directory = "E:/SW Upload/Share app/app/vendor"
```

它把**所有项目**的 crates.io 都指向另一个项目的 vendor 目录。那个目录 11/12 15:25
被重新生成过，data2x 需要的 **63 个 crate 没了**（`cron`、`mysql_async`、`hdbconnect`、
`sqlx` 的传递依赖…）。而那个项目自己的 `.cargo/config.toml` 里就写着 `directory = "vendor"`，
根本不需要这条全局配置。

处理：全局配置里**不再做任何 source 替换**（只留注释说明来龙去脉，备份在
`~/.cargo/config.toml.d2x-backup`），本项目加 `.cargo/config.toml` 写 `[net] offline = true`，
依赖走正常的 `~/.cargo/registry` 缓存。实测 `cargo build --release` 46.7 秒通过、0 warning。

离线构建能不能成，现在有脚本可以直接问：

```
python tools/offline_deps.py
# Cargo.lock 里来自 crates.io 的包：362
# 本机缓存命中：362，缺：0
# 离线构建可以成：所有依赖都在本机缓存里。
```

## Doris 表布局整治（分区 / 分布键 / 分桶）

背景：`warehouses` 库里 339 张表、8.7 亿行、**4,955 个 tablet**，但分配极度失衡——310 张
百万行以下的小表吃掉 4,518 个 tablet（91.2%），只装 2.07% 的行；同时有两张表的分区/分布键
是错的。完整盘点见 `data/_ddl_survey.md`（930 行）与 `data/_ddl/`（338 份 DDL 原文）。

### 为什么只能重建，不能改

Doris 4.0.8 实测（原文照抄）：

- 改分布键：非分区表报 `Only support change partitioned table's distribution.`
- 改分桶：分区表上 `MODIFY DISTRIBUTION` 返回 ok，但 60 秒后 `SHOW TABLETS` 还是 8 桶 / 16 tablet，**静默不生效**
- 改分区：`ALTER TABLE ... PARTITION BY` 这个语法不存在
- varchar 日期列不能做 RANGE 分区：`Column[D] type[VARCHAR] cannot be a range partition key.`
  （`CAST` / `date_trunc` / `str_to_date` 三种写法全被拒）

所以换布局的唯一路径是「建新表 → `INSERT ... SELECT` → 校验行数 → 换名 → 删旧表」。

### 工具：`tools/rebuild_layout.py`

```
python tools/rebuild_layout.py --dry-run          # 只打印 DDL
python tools/rebuild_layout.py --only VBPA,BKPF   # 指定表
python tools/rebuild_layout.py --auto-small       # 自动挑「小表多桶」的表
```

安全约束写死在脚本里：**新表行数必须和旧表完全相等才 rename**，否则保留旧表、把新表留在
`T__new` 供检查，绝不做“差不多就行”的换名。每张表都走这一套，所以中途 Ctrl+C 也不会把库
留在半截状态（最多留一张 `T__new`）。

### 实测结果（2026-11-12 19:15–19:25）

| 项目 | 前 | 后 |
|---|---:|---:|
| tablet 总数 | 4,955 | **2,815**（−43%） |
| 分区列选错的表 | BKPF：`LIST(BLART)` 23 个分区、5,162,741:1 倾斜、无 default 分区 | 不分区 + `HASH(MANDT,BUKRS,BELNR,GJAHR) BUCKETS 10` |
| 分布键低基数的表 | VBPA 用 `PARVW`（7 个值 → 3 个空桶）、EKET 用 `ETENR`（6 个空桶）、LIPS/VBKD/CSKT/D2X_STOP/D2X_LOADT/BSED/T043S | 全部换成真实主键散列 |
| 重建张数 | — | 69 张（10 张分布键 + 59 张小表分桶） |
| 重建吞吐 | 审计估 3–5 万行/秒 | **实测 42 万行/秒**（VBPA 23,933,236 行 / 56.5 秒；BKPF 14,988,088 行 / 34.9 秒） |
| `user_behavior` | 0 行占 1,410 个 tablet（141 个 RANGE 分区 × 10 桶） | 1 个 tablet |

按 42 万行/秒算，剩下 8 张千万级大表全部重建约 30–40 分钟，不是审计估的 4.6–7.6 小时。

### 三个已知口径问题（改布局时踩到的）

1. **审计报告给的列名有三处是错的**：`CSKT` 没有 `KTOPL`（实际 `KOKRS`）、`D2X_STOP` 没有
   `STOP_ID`（该表是 MARA 结构，用 `MATNR`）、`D2X_LOADT` 没有 `LOAD_ID`（PRCD 结构，用
   `KNUMV,KPOSN`）；`LIPS` 的 `MATNR` 不是 key 列，分布键写它会报
   `Distribution column[MATNR] is not key column`。
2. **`information_schema.table_rows` 会过期**：BKPF 重建换名之后它显示 0 行（实际 1,498 万行）。
   自动挑表必须用 `count(*)`，用估算值会把大表当小表处理。
3. **`PROPERTIES` 里不能写 `replication_allocation`**，单 BE 只认 `replication_num`：
   `Unknown properties: {replication_allocation=tag.location.default: 1}`。

### 大表为什么还没分区：这是一个要选的方案

8 张千万级大表（ZTBI_PD_170 5.06 亿行、CDHDR 7,146 万、BSEG 6,369 万、PRCD_ELEMENTS 4,753 万、
ACDOCA 3,116 万、ZTMM31 2,876 万、MATDOC 2,775 万、VBPA 2,393 万）现在都是「不分区 + 8~10 桶」。
要按日期分区，前提是把日期列从 varchar 改成 DATE，而这是 **ODS 语义变更**：

- 实测能改的（脏值 0，全部落在合理区间）：`ZTBI_PD_170.SDATE` 20240720–20260904、`CDHDR.UDATE`
  20210202–20261103、`MATDOC.BUDAT` 20210227–20261118
- 改不了的：`ACDOCA.BUDAT` 有 730,345 行脏值（2.3%，`'00000000'` 之类）、`BSEG` 没有
  `BUDAT`（只有 `H_BUDAT`/`H_BLDAT`）、`PRCD_ELEMENTS.KDATU` 是 14 位时间戳、
  `ZTMM31.ZDATES` 只有 8 位代码（2,103 万行不是日期）
- 改类型后现有 SQL 会变味：`substr(BUDAT,1,6)` 从 `'202601'` 变成 `'2026-0'`
- 灌数兼容性**已实测可行**：`'20260101'` 这样的字符串流式导入 DATE 列会被正确解析成
  `2026-01-01`（399 行验证，`min/max/count(distinct)` 全对）

所以这件事留作决策：要么保留 ODS 原样（分区留给 DWD 层做，`_OPT` 视图只有 180~229 万行，
全量刷物化视图的成本可以接受），要么把干净的三张表改成 DATE 换年分区。

### 顺带查到的运维事实

- **所有同步任务都没有 cron**（12 个任务的 `cron` 全为空、`enabled=false`），所以 ODS 停在
  9~10 天前：HANA 已到 20261112，Doris 最新只到 20261102/03。同窗口口径覆盖率 99.6%~100%，
  缺的 121 万行全在 2026-11-04~11-12 这段（`data/_coverage.md`）。
- `ZTBI_FICO_SALES_ALL_OPT` 里那个 `JCDS` 的 `LEFT JOIN` 在 HANA 定义里是 **被 `/* */` 注释掉的**，
  2,812 万行不参与计算（补它是为了血缘完整，不是为了数）。
- Doris 里原有的 `ZCDS_BATCH` 视图把 HANA 的 `INNER JOIN` 译成了 `LEFT JOIN`，会多出没有物料
  特性的行——移植 FICO 视图时已按 HANA 原文改正。

## Doris 异步物化视图实测（4.0.8，compose 单 FE + 单 BE）

结论先说：**能自动刷新，但刷的是全量**——Doris 的异步 MV 只有在基表已按日期分区时才能做
分区增量刷新，而我们的 ODS 基表全是 `UNPARTITIONED`，所以每次刷新等于把查询重算一遍。
三个 FICO 视图只有 180~229 万行，全量重算的成本可以接受（实测 8.66M 行 / 11 表 join
刷新 26.6 秒），所以这条路是通的。

八条实测（探针库 `d2x_mv_probe`，完整记录在 `data/_mv_probe.md`）：

| # | 结论 | 关键证据 |
|---|---|---|
| 1 | 最小异步 MV 可建 | 10,000 行 MV：建 10 ms，任务 `DurationMs=92` |
| 2 | 多表 join 可用 | 11 表 join 建 794 ms、刷新 26,617 ms / 8,662,279 行，与直查一致 |
| 3 | `UNION ALL` 可用 | 19 引用 / 2 段 union：建 545 ms、刷 10,140 ms |
| 4 | MV 套 MV **不级联刷新** | 底层刷到 4 行，上层仍 3 行，必须手工 refresh |
| 5 | 刷新策略：`ON MANUAL` / `ON SCHEDULE EVERY 1 HOUR` / `ON COMMIT` 都能触发 | 1 分钟调度实测 19:20:35 自动执行，`triggerMode=SYSTEM` |
| 6 | 分区增量 **做不到** | 基表 `information_schema.partitions` 全是 `UNPARTITIONED` → 建不出分区 MV |
| 7 | 46 张表塞一个 MV 不现实 | 19 引用的 `EXPLAIN` 已 725 行 / 294 ms；`max_join_number_of_reorder=63` 不是瓶颈，O(n) 的 join 重排才是 |
| 8 | 磁盘 | 9 张测试表 + 21 个 MV 净增 2.9 GB；`DROP DATABASE d2x_mv_probe` 一条清完 |

语法坑（写错就是一行报错，这里直接抄）：

- `REFRESH ASYNC` **不存在** → `extraneous input 'async'`。用 `REFRESH COMPLETE ON MANUAL`。
- 不写 `DISTRIBUTED BY HASH(...) BUCKETS n` → `Duplicate column name 'VBELN'`；不写
  `PROPERTIES ("replication_num" = "1")` → `replication num is 3, available backend num is 1`。
- `SHOW MATERIALIZED VIEWS` / `SHOW ASYNC MATERIALIZED VIEWS` **全部语法报错**，只能
  `select * from mv_infos('database'='warehouses')` / `tasks('type'='mv')` / `jobs('type'='mv')`。
- `REFRESH MATERIALIZED VIEW x COMPLETE` 只是**提交**异步任务，耗时看 `tasks().DurationMs`。
- 删 JOB 是 `drop job where jobName='...'`，不是 `drop job <name>`。

另一条路线（探针给的建议，暂不采用）：建 3 张实体宽表 + `INSERT INTO ... SELECT` 灌数，
用 Doris 原生 JOB 定时重灌，`ALTER TABLE x REPLACE WITH TABLE shadow` 原子换表，上面再套
三个薄视图。它比 MV 多一层运维，等视图 SQL 稳定、需要按分区增量时再考虑。

## 4K 高分屏下「窗口点不动、最小化没反应」的真因

前端有个卡顿记录器（`web/src/lib/jankwatch.ts` + `POST /api/diag/jank` → `data/jank.log`），
rAF 帧间隔超过 600 ms 就落一条记录。真机上抓到的是这些：

| 时间 | 路由 | 帧间隔 | DOM 节点 | 视口 | DPR |
|---|---|---|---|---|---|
| 19:33:27 | `/` | 1483 ms | 164 | 4073×2068 | 1.75 |
| 19:34:34 | `/runs` | 1428 ms | 696 | 4073×2068 | 1.75 |
| 19:34:44 | `/runs` | 1860 ms | 696 | 4073×2068 | 1.75 |

`vis=visible`、`hidden_ms=0`、`focus=true` 排除了「后台标签页被节流」。**首页只有 164 个节点也能
停 1.8 秒**，所以不是 JS、不是 DOM 复杂度，是合成器每帧要画的像素量。

`tools/perf_hover.py`（headless Edge + CDP，扫 20 行悬停取每帧间隔）量化了这一点：

| 环境 | 设备像素 | 最差帧 | p95 |
|---|---|---|---|
| 1440×900 @1 | 130 万 | 50 ms | 50 ms |
| 4096×2160 @1 | 880 万 | 150 ms | 150 ms |
| 4096×2160 @1.75 | 2580 万 | 467–683 ms | 467 ms |

玻璃的 `backdrop-filter` 占一半（注入 `*{backdrop-filter:none}` 后 p95 467→217 ms），
但**只关模糊不够**——`?flat=1` / `?nolens=1` 仍会掉到 200–1600 ms。

所以加了「高像素负载自动降级」：设备像素宽度 ≥ 5000 时 `html.lite`（玻璃转实色、停无限动画、
压投影），`?lite=1` 强制开、`?lite=0` 强制关。4K 实测 p95 **517 → 267 ms**。

排查用的一秒钟判定法：

1. `Win+↓` 能不能最小化？能 → 是全屏（F11）或窗口管理器的问题，跟页面无关。
2. `?lite=0` 与默认对比，看 `data/jank.log` 里帧间隔有没有变小 → 是渲染负载。
3. `chrome://gpu` 里 Compositing 是不是 `Software only`？是 → 硬件加速被关，2580 万像素
   全靠 CPU 画，先把加速开回来再谈 CSS。

## ODS 的口径：只覆盖 2025 年起（对账前必读）

任务里的 `where_condition` 不是空的，`full` 模式也会带上它。当前口径：

| 表 | 过滤条件 |
|---|---|
| `LIPS` | `MANDT='800' AND VBELN IN (SELECT VBELN FROM LIKP WHERE MANDT='800' AND LFDAT >= '20250101')` |
| `VBAP` | `MANDT='800' AND VBELN IN (SELECT VBELN FROM VBAK WHERE MANDT='800' AND AUDAT >= '20250101')` |
| `VBRP` | `MANDT='800' AND VBELN IN (SELECT VBELN FROM VBRK WHERE MANDT='800' AND FKDAT >= '20250101')` |
| `EKET/MCHA/VBKD/AUSP/BKPF/VBPA/MATDOC/BSEG` | `MANDT='800'` |
| `PRCD_ELEMENTS` | `CLIENT='800'`（列名是 CLIENT，不是 MANDT） |

后果：Doris 的 `LIPS` 只有 1,940,538 行（VBELN `0081284929`~`0084061340`），HANA 全表 5,164,235 行
（`0080000003`~`0084062456`）——差的是 2025 年以前。`VBAP` 同理（Doris 1,785,243 / HANA 4,949,452）。

**所以拿 Doris 的物化视图和 HANA 视图直接比行数一定会差 15% 左右**，其中还混着 9~10 天的尾部滞后。
正确的对账方法是取两侧基表行数完全相等的月份窗口（例如 2026-07~2026-10）再比，实测
`442,416 = 442,416`、金额相对误差 3.1e-11。

排查时差点踩的坑，记下来：`GET /api/jobs/{id}` 里过滤条件字段叫 **`where_condition`**，
不是 `src_where`；读错字段会得出「没有过滤、引擎丢数据」的错误结论。

### 同步跑起来页面就卡：`/api/mv` 每次都在数 17 张 MV 的行数（2026-11-17）

现象：只要同步任务在跑，`/runs`、`/jobs` 会明显卡顿，`data/jank.log` 里是 600–1 800 ms 的帧间隔。

定位（一步步量的，不是猜的）：

1. `data/jank.log` 里 16 条记录集中在 `/runs`（8 条）和 `/jobs`（7 条），DOM 节点 1 978，视口 1920×945 dpr 1——不是 4K，也不是后台标签页。
2. 同步正在跑的时候逐个接口计时：

   | 接口 | 空闲 | 同步中 |
   |---|---|---|
   | `/api/runs?limit=100` | 3 ms | 3–663 ms |
   | `/api/jobs` | 14 ms | 15 ms |
   | **`/api/mv`** | **2 ms**（现在） | **57–157 s**（当时） |
   | `/api/overview` | 6 ms | 6 ms |

3. 拆开看 `/api/mv` 为什么这么慢：它每次请求都对着 17 张 MV 各跑一次 `count(*)`，实测合计 **135.5 秒**，其中 `ZTBI_FICO_INVENTORY`（682 个分区）**78.2 s**、`ZTBI_FICO_FIDOC` 10.3 s、`ZTBI_MM_MATDOC` 8.7 s、`ZTBI_MM_ZMM017` 8.7 s；另外 `tasks('type'='mv')` 本身要 5.9 s。
4. 而前端每 30 秒轮询一次这个接口 → 请求永远跑不完，越堆越多，每一条都在 Doris 上扫分区、抢同步要用的 CPU 和 IO。这就是「同步时页面卡」的真因，不是渲染。

修法（三层，都已落地）：

- **服务端快照缓存**（`crates/data2x-server/src/api/mv.rs`）：整份结果缓存，超过 20 秒由**后台**刷新，请求永远立刻返回旧快照；行数单独一份缓存，有效期 15 分钟；每个 `count(*)` 带 60 秒超时；后台刷新有单飞开关，轮询不会把刷新叠起来。服务刚启动的第一次请求只查元数据（约 3 秒，不含 `count(*)`），行数先显示「—」，后台补上。
- **前端不再全量重渲染**（`web/src/views/Runs.vue`）：行上加了 `v-memo`，只拿真正影响显示的几个字段做记忆键；轮询回来的数据如果「看得见的内容」没变就不替换数组（`sigOf()` 比对）；RUNNING 时的轮询从 2 秒放宽到 3 秒。
- **新增测量工具** `tools/perf_page.py`：headless Edge + CDP，一次给出 rAF 帧间隔、longtask 列表、>300 ms 的 API 请求，并把「最长请求结束时刻」和 longtask 对齐——这三样对齐才能判断是脚本卡还是渲染卡。

修完实测（同步 `run 749` 正在跑的时候）：

| 指标 | 修之前 | 修之后 |
|---|---|---|
| `/api/mv` | 57–157 s | **2–11 ms** |
| `/runs` 22 秒内 longtask | 8 条（每次轮询 89–181 ms） | **1 条**（首屏 546 ms） |
| 慢 API（>300 ms） | `/api/runs` 663 ms | **0 个** |

一个测量上的坑要记住：`tools/perf_page.py` 的 headless 模式是**软件渲染**，帧间隔本身就有 100–200 ms 的底噪（拿 `/connections` 这种 140 节点的页面量，p50 也是 184 ms）。所以判断卡顿要看 **longtask 和慢 API**，不要看帧间隔的绝对值。

### 刷新节奏：可以做到每 5 分钟，代价是 25%–28% 的 BE 时间

2026-11-13 起三个视图改成 `REFRESH COMPLETE ON SCHEDULE EVERY 5 MINUTE`，三个**错开** STARTS（0 / +100 秒 / +200 秒），否则三个刷新撞在一起互相抢 CPU（实测同时提交时每张从 25 秒拖到 90–99 秒）。

错开后的实测（单 BE、8 核，安静时段两轮）：

| 视图 | 第 1 轮 | 第 2 轮 |
|---|---|---|
| `ZTBI_FICO_BILLING_ALL_OPT` | 24,550 ms | 22,776 ms |
| `ZTBI_FICO_SALES_ALL_OPT` | 32,443 ms | 28,802 ms |
| `ZTBI_FICO_POSTING_OPT` | 27,229 ms | 22,395 ms |
| **每 5 分钟合计** | **84.2 s** | **74.0 s** |

- 占空比：74–84 秒 / 300 秒 = **25%–28%**。因为错开，每个刷新基本独占 BE，两个刷新之间有 70–90 秒空闲。
- 查询不受影响：刷新进行中实测同一个复杂 SQL 仍是 **0.02 s**（冷启动 1.86 s 是建连 + 首次执行）。
- 数据新鲜度：最坏 5 分钟。

**什么情况下别用 5 分钟**：ODS 只在同步任务跑的时候才变。任务没挂 cron（当前 14 个任务全 `enabled=false`），5 分钟刷新就是 288 次/天纯空转，白白消耗约 6 小时 BE 时间。真想要「数据一变就刷」，用 `REFRESH COMPLETE ON COMMIT` 更准（已实测 2 表、3 表 join 的 MV 都能建），静态期间零开销。

改节奏/改策略（改刷新计划必须重建视图，Doris 不支持 ALTER 刷新计划）：

```
python tools/mv_schedule.py --every 5 --offset 0,100,200     # 5 分钟，错开
python tools/mv_schedule.py --every 60 --offset 0,0,0        # 回到每小时
python tools/mv_schedule.py --every 5 --dry-run              # 只打印要改的 DDL
```

脚本会同步改写 `data/fico/doris/ZTBI_*.sql`，保持 DDL 文件与线上一致。

### 2026-11-13 晚的扩容教训：12 个 MV 不能都挂 5 分钟

当天把 FICO 全家桶（BILLING/SALES/POSTING/FIDOC/EXPENSE/ITABAL/RECEIVED/MAT_PROP 等）
和 12 个业务视图都建成 MV 之后，**全部 `EVERY 5 MINUTE`**，单 BE 立刻崩：

| 现象 | 实测 |
|---|---|
| 同时 RUNNING/PENDING | 19:33 有 11 个 |
| `ZTBI_MM_MATDOC` 单次刷新 | 安静时 60–81 s → 积压时 **468 s** |
| `ZTBI_FICO_FIDOC` 单次刷新 | 平时 95 s → **756 s** |
| 2 秒级的小对象 `ZTBI_MAT_PROP` | 也开始 PENDING 51 s |
| 内存 | 手动刷 3 张直接 `MEM_LIMIT_EXCEEDED`（22.05 GB / 上限 21.97 GB） |
| `SyncWithBaseTables` | 积压期一直是 0（数据没错，但监控看着像坏了） |

根因不是「SQL 写得太重」，是**并发**。查 FE 配置发现两件事：

- `job_mtmv_task_consumer_thread_num = 10`：FE 最多同时推进 **10 个**刷新任务。16 张 MV
  一起到点，就会有 10 个全量重建（6,000 万行级的也有）挤在 8 核上抢 CPU 和内存。
- BE `mem_limit = 35%`（物理 62.76 GB → **21.97 GB**）。两个 1.19 亿行的重建同时跑，
  进程内存立刻顶到 22 GB，后到的直接被 Cancel。

这两个都是**静态配置、不能动态改**（`ADMIN SET FRONTEND CONFIG` 允许改线程数之外的东西，
`ADMIN SET BACKEND CONFIG` 在 4.0.8 里连语法都不认；改 `be.conf`/`fe.conf` 要重启进程）。
所以我先把周期压下来，并且用「暂停全部调度、逐个重建」的方式量了一遍**真实的单飞成本**：

| 对象 | 并发积压时 | **独占单飞** | 差 |
|---|---|---|---|
| `ZTBI_FICO_BILLING_ALL_OPT` | 170 s | **14.7 s** | 11.6× |
| `ZTBI_FICO_SALES_ALL_OPT` | 402 s | **21.2 s** | 19.0× |
| `ZTBI_FICO_POSTING_OPT` | 255 s | **30 s** | 8.5× |
| `ZTBI_MM_MATDOC` | 失败（OOM） | **60.9 s** | — |
| `ZTBI_SD_CUSTOMERBALANCE` | 323 s | **66.7 s** | 4.8× |
| `ZCDS_BATCH` | 7.6 s | **0.9 s** | 8.4× |

一句话：**同一个视图，独占时 15 秒，10 个挤在一起就 170 秒，还会 OOM**。所以班表按
「单飞耗时」分层，保证任意时刻大体只有一两个在跑（`tools/mv_plan.py` 的 `PLAN` 是唯一准绳）：

| 层 | 对象 | 单飞实测 |
|---|---|---|
| 5 分钟 | `ZCDS_BATCH`、`ZTBI_FICO_ITABAL` | 0.1 / 0.9 s |
| 10 分钟 | `ZTBI_MAT_PROP`、`ZTBI_FICO_EXPENSE` | 1.7 / 1.6 s |
| 15 分钟 | `ZTBI_SD_CUSTOMER`、`ZTBI_SD_CUSTOMER_SALES`、`ZTBI_MM_ZMM017`、`ZTBI_FICO_BILLING_ALL_OPT`、`ZTBI_FICO_POSTING_OPT`、`ZTBI_MM_MATDOC` | 6–61 s |
| 30 分钟 | `ZTBI_FICO_RECEIVED`、`ZTBI_SD_CUSTOMERBALANCE`、`ZTBI_FICO_SALES_ALL_OPT` | 21–67 s |
| 1 小时 | `fidoc_base`、`ZTBI_FICO_FIDOC`、`ZTBI_FICO_INVENTORY` | 108 / 95 s / 待建 |

每小时总刷新工作量约 1,000 s（占空比 27%），留了 3 倍余量给「偶尔两个撞上」。

**想要「全部 5 分钟」只有三条路**（都要改基础设施，不是改 SQL）：

1. 把 `be.conf` 的 `mem_limit` 从 `35%` 抬到 `70%`（≈44 GB），并重启 BE —— 机器物理 62.76 GB，
   当前只用 21.97 GB，这条最划算；
2. 把 `fe.conf` 的 `job_mtmv_task_consumer_thread_num` 从 `10` 降到 `2`，重启 FE —— 让刷新排队，
   而不是一拥而上；
3. 加 BE 节点。

或者在 Doris 里建**分区表**让 MV 走分区增量（`PARTITION BY (GJAHR)`，见上一节），
但那条路要求所有基表都按同一列分区，BSEG/ACDOCA 要重灌几小时。

**两个必须记住的坑**：

1. **STARTS 不能写死进 DDL 文件**。它是绝对时间，写进 `data/fico/doris/*.sql` 之后隔天再执行
   必然报 `starts time must be greater than current time`——而这时 `DROP` 已经执行过了，
   对象就没了。我在 19:44 就这么丢过 5 个 MV（BILLING/SALES/POSTING/MATDOC/MAT_PROP），
   靠 `data/mv_restore.log` 逐个重建回来。`tools/mv_plan.py` 现在只在执行时现算 STARTS、
   落盘时剥掉；`tools/mv_normalize.py` 负责把已有文件里的 STARTS 清干净。
2. **嵌套 MV 的 `SyncWithBaseTables` 不能当告警条件**。上游 MV 一刷新，下游立刻变成 0，
   即使下游 5 分钟前刚刷完。测健康的正确口径是「最近一次成功刷新距今 < 2×周期 且没有 PENDING」。
   前端「物化视图」卡展示的 `RefreshState` 就是这个口径。

### 分区跟踪：维表里有聚合就建不出来，以及快照表的三种「污染」

`ZTBI_FICO_INVENTORY` 是唯一按天分区的 MV（`PARTITION BY (ZDATES)`，682 个日分区）。
建它踩到一类必须记住的问题——**Doris 的分区跟踪要求「分区列不被聚合节点遮住」**：

```
Unable to find a suitable base table for partitioning, the fail reason is
partition column is not in group by or window partition by,
[Unsupported plan operate in track partition, the invalid plan node is LogicalGenerate]
```

二分下来：join `T001W`/`T001L`/`MBEW`/`MCHA`/`CEPCT` 都没事，**join `ZTBI_MAT_PROP` 或
`ZCDS_BATCH` 就报这个错**——这两个视图（现在是 MV）的定义里有 `MAX(CASE ATNAM WHEN …)` + `GROUP BY`，
哪怕它们已经是物化结果，视图展开后计划里仍带聚合。把 MV 包成普通 VIEW 也没用（视图会展开）。

**解法：把这两张维表落成物理快照**（`ZTBI_MAT_PROP_SNAP` 472,093 行、`ZCDS_BATCH_SNAP`
1,376,149 行，UNIQUE KEY 分别 `(MATNR)` / `(MANDT,MATNR,WERKS,CHARG)`），MV 只 join 快照。

然后踩到快照本身的三个坑（都实测过，报错一模一样，所以要看是不是「同一个表对象」）：

| 做了什么 | 结果 |
|---|---|
| `INSERT OVERWRITE TABLE snap SELECT …` | 之后这张快照**永久**挡住分区跟踪；同结构新表却正常 |
| MV 构建**进行中**执行 `ALTER TABLE snap REPLACE WITH TABLE new` | 快照对象被污染，MV 进 `SCHEMA_CHANGE`、`REFRESH` 直接 FAIL |
| `TRUNCATE TABLE snap` + `INSERT INTO snap SELECT …` | **正常**，跟踪不受影响 |
| 新建对象用 `CREATE TABLE … LIKE` + `INSERT` + `DROP 旧` + `RENAME` | **正常** |

所以快照的日常刷新走 `TRUNCATE + INSERT`（`tools/refresh_snaps.py`，每 10 分钟由计划任务
`Data2X-RefreshSnaps` 调用，实测 11.6 s 刷完两张、共 185 万行），换对象时用 `DROP` + `RENAME`
且不要在 MV 刷新期间动它。另外两个语法细节：

- **`SHOW CREATE TABLE` 对异步 MV 直接报错**（`not support async materialized view, please use
  show create materialized view`），要看分布键/分区必须用 `SHOW CREATE MATERIALIZED VIEW`。
- **分布键用 `DISTRIBUTED BY HASH(WERKS, MAT_GRP) BUCKETS 4`**。用户说的「matkl」在这张 MV 里
  叫 `MAT_GRP`——HANA 视图里就把它改名了（`mara."MATKL" AS "MAT_GRP"`），MV 的 64 列里没有 `MATKL`。
  分区键 `ZDATES` 也不能做 RANGE（varchar），只能用 `AUTO PARTITION BY LIST(ZDATES)` 跟着基表走。

刷新策略是 `BUILD IMMEDIATE REFRESH AUTO ON SCHEDULE EVERY 1 HOUR`：分区增量，基表没变化时再刷
只要 **19 ms**；换成 `REFRESH COMPLETE` 每次要把 682 个分区全部重算，实测 **16–19 分钟**。

## Doris 物化视图 vs HANA 视图：同一段复杂 SQL 的实测对比

2026-11-13 实测，两侧跑**同一份 SQL 文本**，只换表名（Doris `ZTBI_*`，HANA `"SAPHANADB"."ZTBI_FICO_*_OPT"`）。
SQL 是 5–6 个 CTE 层层套：CASE 兜 NULL → 单据级汇总 → 客户级 `COUNT(DISTINCT)`/`AVG`/`MAX` →
`ROW_NUMBER`/`RANK`/`NTILE`/`SUM() OVER ()` 占比/`SUM() OVER (ORDER BY … ROWS …)` 累计 →
客户 Top2 物料用 `MAX(CASE WHEN rn=1 …)` 行转列 → 环比 `LAG` + `NULLIF` 防除零 → 最后 `ROUND`/`CONCAT`/`UPPER`/`SUBSTRING` 出报表列。

| 用例 | Doris 物化视图 | HANA 普通视图 | 倍数 |
|---|---|---|---|
| Billing（81 列，176 万行 → 40 行） | 0.02 / **0.03** / 0.04 s | 4.86 / **5.16** / 6.50 s | **244×** |
| Sales（123 列，124 万行 → 40 行） | 0.02 / **0.02** / 0.03 s | 3.35 / **4.92** / 5.80 s | **200×** |

（最短 / 中位 / 最长，各 5 次；Doris 首次执行 0.15–1.01 s 含建连。）

**结果一致性**：Billing 前 40 行 **40/40 完全一致**，一列不差；Sales 22/40 一致，唯一差异是「占比」第 4 位小数，因为 Doris 侧 ODS 少 10 天、同窗口多 25 行，分母略大。

**为什么差这么多**：HANA 的 `_OPT` 是普通视图，每次查询都现场 join 几十张基表并算 100 多个计算列；Doris 的是异步物化视图，join 与计算已在每小时刷新时算完落成物理表，查询只剩扫表和聚合。本质是「每次算」换成「每小时算一次」——刷新 25–100 秒/次（占空比 0.7%–2.8%），换查询侧 200 倍。

复现：`data/.dbtvenv/Scripts/python.exe tools/mv_bench.py billing --runs 5 --compare`（`sales` 同理）。
详细报告与 SQL 全文见 `data/fico/BENCH_DORIS_VS_HANA.md`、`tools/mv_bench.py`。

### 换一段真实业务 SQL：POSTING 按公司代码归组，HANA 3.2 秒 vs Doris 0.43 秒

上面那段是「宽表聚合」；这一段是业务报表里真实在跑的：`ZTBI_FICO_FIDOC` 按 `GLT`（5 类主营业务收入）过滤、
`H_BUDAT <= 截止日` 截窗、`BILLING_ALL_OPT` 去重后左连拿 `BURT/KUNRG`、按 27 个公司代码映射成部门，
最后 `SUM(HSL)` 按 `SHKZG` 定符号并除以一万。两侧跑**同一段 SQL 文本**（只有表名不同）。

| 截止日 | HANA（`ZTBI_FICO_*` 普通视图） | Doris（MV 两层） | 倍数 |
|---|---|---|---|
| 20261231 | 3,220 / **3,384** / 3,442 ms | 375 / **411** / 492 ms | **8.2×** |
| 20261112 | 3,227 / **3,441** / 3,496 ms | 427 / **433** / 447 ms | **7.9×** |
| 20261031 | 3,070 / **3,208** / 3,363 ms | 410 / **435** / 474 ms | **7.4×** |

（最短 / 中位 / 最长；HANA 侧计时在服务端取，不含建连；Doris 侧只计 `execute + fetch`。各 5–6 轮。）

**结果一致性**：`截止日 = 20261031`（已结算窗口）**34 行全部一致，0 行有差异**——翻译没有问题。
`20261231` 有 25 行差、且全部是 Doris 偏小（如 OEM业务部 −211.21），原因是 ODS 快照滞后于 HANA 活库；
`20261112` 只剩 8 行、差额在 ±2 以内（HANA 侧事后冲销/改单所致）。这三组数放在一起才说明问题：
**差的是时间，不是口径。**

**Doris 侧 0.43 秒花在哪**（分阶段实测，各自独立计时）：

| 阶段 | 耗时 |
|---|---|
| 扫 `ZTBI_FICO_FIDOC` 并按 `GLT + H_BUDAT` 过滤（6,010 万 → 440 万行） | 78 ms |
| 加上 `sum(HSL)` | 95 ms |
| `BILLING` CTE 自身（180 万 → 89.5 万行去重） | 189 ms |
| 整段 SQL（含 join 与按部门分组） | 435 ms |

最大的单块是那句 `BILLING` 的 `GROUP BY`——它每次查询都要重算。把它也做成每小时刷新的小 MV（89.5 万行、5 列），
这段 SQL 预计能再降到 0.25 秒左右（未实施）。

**两个必须知道的坑**：

1. **Doris 4.0.8 默认开着 SQL 结果缓存**（`@@enable_sql_cache = 1`）。同一段 SQL 连跑第二次只要 **1.5 ms**——
   那是缓存，不是引擎。第一次做这个对比就栽在这里（差点报个 700 倍）。压测前必须
   `set enable_sql_cache = false; set enable_query_cache = false`，`tools/bench_gs.py` 里已经这么写死。
   关掉之后 `select count(*) from ZTBI_FICO_FIDOC` 是 14–18 ms，开着是 1.5 ms。
2. **Doris 有冷热差**：MV 刚建完、页缓存空的时候第一跑要 1.7 秒，热了之后稳定在 0.43 秒。对比时要么先跑一轮热身，
   要么把「冷启动」单独报出来，不要拿冷启动去对别人的稳态。

顺带：`GET /api/probe/rows` 现在会返回 `elapsed_ms`（服务端执行时间，不含建连），HANA 侧的计时就是它给的。
复现：`data/.dbtvenv/Scripts/python.exe tools/bench_gs.py --date 20261231 --runs 5`，结果写 `data/fico/BENCH_GS_<日期>.json`。

## ZTBI_FICO_FIDOC：6,000 万行的物化视图，得分两层建

HANA 的 `SAPHANADB.ZTBI_FICO_FIDOC` 是个 24 张表 join 出来的凭证级明细视图（63 列、6,014 万行）。
按名字原样搬到 Doris 做**单个**异步物化视图，试了三次，三次都死在 BE 内存上：

| 尝试 | 结果 |
|---|---|
| 原样（63 列 + `SELECT DISTINCT`） | `[MEM_LIMIT_EXCEEDED]Cancel Top Memory task … Memory(Used=20.35 GB, Limit=21.97 GB)`，18.4 秒失败 |
| 去掉 `DISTINCT` | 仍然 `Used=21.19 GB` 被杀（此时三张 FICO MV 已 pause，不是并发问题） |
| 先把 BSEG⋈ACDOCA⋈BKPF⋈BSED 单独做成 MV | 还是 OOM |

真正的原因在 `EXPLAIN` 里，不在数据量：

```
三表以上 →  INNER JOIN(PARTITIONED)      ← 按 join 键整体重分布，哈希表全量驻留
只有两表 →  INNER JOIN(BUCKET_SHUFFLE)   ← 按 8 个桶逐桶 join，内存降到 1/8
```

只要 join 里有三条以上的表，Doris 就选整体 shuffle；少到两条才用 bucket shuffle。所以拆成两层：

| 对象 | 内容 | 行数 | 首建耗时 | 刷新计划 |
|---|---|---|---|---|
| `warehouses.fidoc_base`（MV） | BSEG ⋈ ACDOCA，34 列（A 的 `BLDAT` 改名 `AC_BLDAT`） | 59,733,751 | 108.8 s | `EVERY 1 HOUR STARTS 19:18:46` |
| `warehouses.ZTBI_FICO_FIDOC`（MV） | `fidoc_base` ⋈ BKPF ⋈ BSED ⋈ SORG ⋈ 13 张维表 → **63 列同名同序** | **60,107,925** | 94.9 s | `EVERY 1 HOUR STARTS 19:25:00` |

外层的 `fidoc_base ⋈ BKPF` 也是 `BUCKET_SHUFFLE`，13 张维表全是 `LEFT OUTER JOIN(BROADCAST)`（几十万行，广播比 shuffle 便宜）。
两层错开 6 分钟，`fidoc_base` 刷完才开始建外层。DDL 在 `data/fico/doris/fidoc_base.sql` 与 `data/fico/doris/ZTBI_FICO_FIDOC.sql`。

### 为什么可以把 `SELECT DISTINCT` 去掉

HANA 定义里有 `SELECT DISTINCT`，但**它一行都删不掉**，只会在 6,000 万行上做一次整行哈希聚合——这正是压垮内存的那一下。逐条验过：

- LFA1 / KNA1 / T003T / T077Y / T053S / ZTFICO014 按连接键唯一；
- `ZTSD_BP_EXT` 21,237 行对 21,237 个 `(KUNNR,VKORG)` 唯一；
- `SKAT` 按 `(SAKNR,MANDT,SPRAS)` 有 1,270 个重复科目（最多 9 行），但 `BSEG.HKONT` 的**命中率是 0**——`avg(coalesce(k.c,1)) = 1.000`，64,010,782 行进、64,010,782 行出；
- 唯一的放大是 SORG（同一客户在同一公司代码下挂多个销售组织），但放出来的行 `VKORG` 各不相同，`DISTINCT` 合并不了：64,010,782 → 65,161,262（+1.8%）。

### 对账（同窗口，两侧完全相等）

| 窗口 | HANA 行数 / `SUM(HSL)` | Doris 行数 / `SUM(HSL)` |
|---|---|---|
| `H_BUDAT LIKE '202601%'` | 723,687 / 10,832,217,893.25 | 723,687 / 10,832,217,893.25 |
| `H_BUDAT LIKE '202506%'` | 1,136,561 / 213,664,921,281.63 | 1,136,561 / 213,664,921,281.63 |

全量 Doris 60,107,925 vs HANA 60,143,623 = **−35,698（0.059%）**，差额全在 ODS 快照滞后的那一段（HANA 是活库，计数时还在进数）。
列名：`SYS.VIEW_COLUMNS` 与 `information_schema.columns` 逐位比对，**63 个字段同名同序**。
全量 `sum(HSL)` = 1,615,994,208,604.64。

### 两个运维细节

- 建这两层时先 `pause materialized view job on ZTBI_FICO_BILLING_ALL_OPT / ZTBI_FICO_SALES_ALL_OPT / ZTBI_FICO_POSTING_OPT`，建完再 `resume`——否则 5 分钟一轮的三张 FICO MV 会和 6,000 万行的构建抢内存。pause 会把正在跑的那次标成 CANCELED，`refresh` 一下就恢复。
- `tools/doris_explain.py` 是看计划用的（`--file/--sql/--filter/--count`）：`sql.exe` 只回 20 行，EXPLAIN 的 join 节点根本看不到，判断 BUCKET_SHUFFLE 还是 PARTITIONED 必须用它。

## 补数：为什么不能直接 truncate 线上表，以及那两次「行数不一致」

ODS 落后时的补数是 `tools/refresh_table.py` 干的活，思路是**先装满、再原子切换**：

```
建 <表>__probe（结构照线上表） → 全量灌数 → 校验行数 → ALTER TABLE T REPLACE WITH TABLE T__probe → 删老表
```

直接跑 `job 98` 的 `truncate_before=1` 是危险的：`TRUNCATE` 之后只要有一行灌失败（历史上
`AUSP`/`BSEG` 都失败过），线上表就是空的，三个物化视图和看板同时没数据。探针表方案下，
失败时线上表一根手指都不动，重来一次即可。

**行数校验不能用等值**（这是踩过的坑）：源表是活的生产库，灌数的几十分钟里它还在新增几十行，
所以「灌完那一刻的源端计数」永远比快照多：

| 表 | 灌入行数 | 灌完后 HANA | 差 | 灌数耗时 | 折算 |
|---|---|---|---|---|---|
| `VBPA` | 24,125,560 | 24,125,619 | 59 | 820 s | 0.07 行/秒 |
| `CDHDR` | 71,786,418 | 71,786,494 | 76 | 2,081 s | 2.2 行/分 |

改成**区间判定**：`开跑前源端行数 − 容差 ≤ 探针行数 ≤ 跑完后源端行数 + 容差`，容差
`max(60, 行数/10 万)`。少了的那几十行属于灌数窗口内新增，下一次同步自然补上——这也正是必须挂
每日 cron 的原因。

### 两个把同步整条掐死的坑（都已在代码里修掉）

**① 二进制列被映射成 `text`，而它又是主键。** SAP 把 `MATDOC.KEY1..KEY6` 从 varchar 改成了
`VARBINARY(4/4/5/1/1/1)`。`ddl.rs` 原来把 `BINARY`/`VARBINARY` 统一映射成 Doris `text`，
而 MATDOC 的主键是 `(MANDT,KEY1..KEY5)`——text 不能做 key 列，Doris 直接拒建：

```
errCode = 2, detailMessage = String Type should not be used in key column[KEY1]
```

修法：二进制列映射成 `varchar(2×字节数)`，因为写入前 value 本来就被 hex 编码（4 字节 → 8 字符）。
回退验证写进了单测 `binary_key_becomes_varchar`。

**② 每次 run 都无条件执行建表语句。** Doris 是**先校验 DDL 的语法与 key 列类型、再判断表是否存在**，
所以 `CREATE TABLE IF NOT EXISTS` 在 Doris 上不能当幂等兜底：表明明好端端在那儿，一条非法 DDL
照样报错，于是 MATDOC 的每一次同步都死在「建表」这一步，与数据、与快慢都无关（11-03 那次成功之后
源端类型一变，这条路就断了，而且没人知道）。

修法：建表前先查 `information_schema.tables`，表已存在就跳过。要改表结构走界面上的
「生成建表语句」这条显式路径。

### 并发不是越多越好（实测）

同一批补数任务，只是并发数不同：

| 同时灌数的表数 | 单表速率 | 合计 |
|---|---|---|
| 1 张 | 16–29K 行/秒 | 16–29K |
| 2 张 | 5–9K 行/秒 | 10–18K |
| 3 张 | 0.2–1K 行/秒 | 0.6–3K |

瓶颈在源端链路与单 BE 的 memtable，不在引擎。补数时按 1–2 张排队跑，别一次全开。

## 对账：每天 04:00 比一遍行数，缺的自动补

`tools/verify_sync.py` 现在由**容器内 cron** 驱动（`/etc/cron.d/data2x`，源文件 `docker/crontab`），
每天 04:00 对**所有启用且带表配置的任务**逐口径比 `count(*)`（当前 96 个任务口径；`--jobs all` 默认，
`DATA2X_VERIFY_JOBS` 可覆盖成指定任务号）：

- 每个任务按**它自己的 `where_condition`** 比（`MANDT='800'`、2025/2026、近 3 月窗口等既定过滤都在里面），
  不再拿全表行数当口径，也不再把 BSEG/ACDOCA 这类大表排除在计数之外；
- 同一张目标表被多个任务按不同口径维护时（如 BSEG 昨日/月度/年度、ACDOCA 本月/上月/年度），
  每个任务口径分别对账，日志/报告里用 `表名#job号` 区分；
- 源连接不只 HANA：MySQL 源（SRM 表）按反引号库表计数；目标库按任务的 `target_db`
  （`SAPDATA` / `SRMDATA`）限定；
- HANA 侧带**该表自己的 `where_condition`**（窗口任务只比窗口），Doris 侧用**同一个 WHERE**：
  `_d2x_params.to_doris()` 负责把 `"SAPHANADB".` 前缀去掉、把 `TO_TIMESTAMP(x,'YYYYMMDDHH24MISS')` 换成 `STR_TO_DATE`。
- 登录态：走 `_d2x_auth.py`，服务账号 `cron_verify`（凭据 `/data/.verify_creds.json`，600）。
  2026-12-05 上线登录后裸调 `/api/*` 一律 401，这是对账从 12-04 起每天失败的第一个原因。
- 占位符：`:months3_begin`、`:yesterday` 这类由 `_d2x_params.render()` 本地渲染（复刻服务端 `engine/params.rs`），
  不会再原样发给 HANA 报 400。

判据：容差按任务触发频率给（下限 1000 行）：小时/日内多次 0.2%、每天固定时刻 0.5%、
周/月任务 1%。源端是活库，低频任务到下次触发前会累积漂移；容差只决定是否判 SHORT/OVER，
不改变按任务 WHERE 口径计数。

`--max-table-rows 2000000`：超过 200 万行的表只报不补（探针表整表重建太贵），人工处理。
`--sync` 才会真补，不加就是只对账。

实测（2026-12-31）：BSEG 1.01 亿行 HANA `count(*)` 服务端 11.9 ms、ACDOCA 1.85 亿行 9.3 ms、
PRCD_ELEMENTS 7515 万行 8.3 ms（都带各自 WHERE 计数也都在 ~1.6 s 内）；96 个任务口径全量只读对账
主流程约 10–16 秒，大表计数不是瓶颈。Doris 侧 `||` 是逻辑 OR，HANA 的字符串拼接
`GJAHR || POPER` 由 `_d2x_params.to_doris()` 改写成 `CONCAT(...)`；当前线上只剩
全量首轮发现 ZTMM31、LIPS#385、PRCD_ELEMENTS#431 三个小表差异（均低于 200 万行），
已由窗口内原位替换自动修好，96 个口径复核 0 个不一致（2026-12-31）。

### 0.13.0：04:00 维护窗口 + 持久化资源队列

所有触发（手动 / 定时 / 变更队列 / 补数 / 失败单表重跑）不再在资源被占时直接
`400 排队中…本次跳过`，而是先落一条 `run(status='PENDING')` 进持久化队列（`run`
新增 `priority`、`tables`，schema v5），由 `runner::dispatch_pending` 按
`priority DESC, id ASC` 在资源空闲时原子抢锁并启动。同一任务已有 RUNNING/PENDING
时本次触发跳过，不重复入队；重启不丢队列。

- 每天 **04:00–05:00** 为维护窗口（`DATA2X_CRON_QUIET`，默认 `04:00-05:00`，
  `off` 关闭）：窗口内只放行补数/刷新类运行（`priority=100`，或任务名 `刷新·*`），
  每小时/每 15 分钟的普通定时任务及变更队列留在队列里，窗口结束再按先后顺序执行。
- `refresh_table.py` 触发运行会带 `priority=100`；若目标表的任务带 `where_condition`
  / `link_table` / 非 `full` 模式，**不再做整表 REPLACE**（否则会把窗口外历史行删掉）：
  - 原任务开了安全的 `delete_before` / 关联主表 / `truncate_before` 时，用原任务
    `{"tables":[该表id]}` 只原位重灌这一张表；
  - 没开删除语义（或子查询 WHERE 会被 runner 的 DELETE 保护拒绝）时，改用「探针表
    只灌窗口（`CREATE TABLE LIKE` 保证同结构）→ 校验 → `DELETE FROM T WHERE 同一
    WHERE` 删窗口旧行 → `INSERT INTO T SELECT * FROM 探针` → 复核行数」，窗口外历史行
    一行不动。该类任务不再因缺 `delete_before` 而拒绝自动补数。
- `verify_sync.py` 日志文案改为「Doris 比 HANA 多/少 N 行」；`--sync` 触发遇到
  「正在运行/排队中」会等待重试（`DATA2X_QUEUE_WAIT_SECS` 默认 1800 秒），不再立即失败。
- 手动在页面点运行遇到资源忙时，现在返回 PENDING 的 run_id（页面显示排队中），
  可以用停止按钮取消 PENDING 的运行。

日志 `data/verify-YYYYMMDD.log`，报告 `data/_verify_sync.md`。
2026-12-13 22:35 用新脚本实跑 18 张：1 分钟、0 张不一致（这张清单就是当时的输出）。

### 历史：Windows 计划任务时代（11-13 起）

最早是 `Data2X-VerifySync`（SYSTEM、04:00、`run_verify.ps1`）跑 `--jobs 97,98,99,113,114 --max-table-rows 20000000`，
71 张表 6 秒出结果，第一次就抓出 VBRP/VBAP/LIPS/VBKD 各差 2–4 万行（自动重灌补齐），BSEG 差 32 万（跳过，人工重灌 4.9 小时）。
当时的坑：SYSTEM 控制台是 GBK，python 打印中文会 `UnicodeEncodeError`，需要 `PYTHONUTF8=1` + `PYTHONIOENCODING=utf-8`。
这两条后来都在容器 cron 的 env 里固定了。
### 对账顺手挖出来的：`ACDOCA` 只有两年数据

Doris 里 `ACDOCA` 3,115.9 万行，HANA（`RCLNT='800'`）1.191 亿行。查下来不是引擎漏数：

```
2021  12,808,308      2022  18,351,454   ← 两者相加 = 31,159,762，与 Doris 里一分不差
2023  20,048,011      2024  20,557,915      2025  21,209,901      2026  26,141,665
```

原因是一条历史遗留的窄口径任务 `job 102`：`RCLNT='800' AND GJAHR IN ('2021','2022')`，当初为了
绕开「1.19 亿行一次灌不完」拆出来的，之后只跑过这一条，**2023–2026 的 8,796 万行从没进过 Doris**。
三个 FICO 视图的历史部分因此一直是缺的（之前的对账只比 2025+ 同窗口，所以没暴露）。
补法：`tools/refresh_table.py ACDOCA --job 99`（完整 `RCLNT='800'` 口径，约 2.5 小时）。

## 同步历史：从「六列表格」改成「按批次分组的时间线」（2026-11-28）

第一版把表同步 / 视图同步 / 变更队列塞进同一张六列表格，问题是：每行重复日期、说明列几乎全是破折号、
筛选栏两个日期框各占一整行——一屏放不下十条记录。现在改成按批次分组的列表。

| 之前 | 现在 |
|---|---|
| 表头 `类型/名称/状态/开始/耗时/说明`，每行重复日期 | 无表头；按「日期 + 小时」分组，组头写「昨天 08:00 · 8 条」 |
| 视图刷新 17 条挤在同一分钟，看不出批次 | 视图按「日期 + 视图同步」单独成组 |
| 说明列大量 `—` | 表同步行写「1/1 表成功」、队列写「N 单 · 窗口」 |
| 状态英文 `SUCCESS` | 中文（成功 / 失败 / 运行中 / 已跳过） |
| 两个日期框各占一行 | 与快捷区间同排，`2026/11/22 → 2026/11/28` |
| 标签无计数 | 标签带数字：全部 300 / 表同步 79 / 视图同步 221 / 变更队列 0 |

配套的两处行为修正：

1. **同步历史跟着「有运行开始/结束」刷新**，不再固定每分钟重拉。以前浏览器开着页面不管，每分钟都打三次
   `/api/runs/all`（视图分支要查 Doris 的 `tasks('type'='mv')`，单次 5–11 秒），页面滚动位置还会被重置。
   现在只有 `rows` 的 id/状态真的变了才置脏标记，15 秒的定时器看到脏标记或 `RUNNING` 才重拉；页面切回来时补一次。
2. **恢复 17 张 MV 的刷新计划**。补数期间为提速 `pause materialized view job on <全部>` 过，补完忘了 resume——
   11-27 08:36 之后所有 MV 一次都没刷过，`CHECKSUM` 校验才发现。现在 `jobs('type'='mv')` 17 条全是 `RUNNING`
   （不是 PAUSED）。**教训：pause 是一种必须成对出现的操作，暂停时就应该在同一张待办里写下 resume。**

验证：`tools/check_runs_ui.py` 12 项全 PASS、`tools/style_audit.py` **58 PASS / 0 FAIL**（1600/1440/1366/1280
四档零横向溢出）、`tools/check_mv_ui.py` / `tools/check_views_ui.py` / `tools/check_jobs_ui.py` / `tools/check_dataapi_ui.py` 全 PASS。

## 运行监控页：17 张视图卡太占地方，合并成一处可筛的「同步历史」（2026-11-18）

原来 `/runs` 顶部铺 17 张物化视图小卡（两屏多点），把真正要看的东西挤到下面，
而且每张卡的数据来自一次 `count(*)`，正是上一节那个卡顿的源头。改成：

| 区域 | 内容 |
|---|---|
| 概览条（一行） | 今日表同步成功/失败、正在运行数、今日视图同步成功/失败、最近一次运行 |
| 同步历史 | 类型标签（全部 / 表同步 / 视图同步 / 变更队列）+ 快捷区间（今天 / 近 7 天 / 近 30 天）+ 两个日期框，表格固定六列 |
| 运行记录 | 原样保留（点开看每张表的明细与过程日志） |

- 新接口 `GET /api/runs/all?from=&to=&kind=all|table|view|chain&limit=&since=&latest=`
  - `kind=view` 读 Doris 的 `tasks('type'='mv')`，`latest=true` 时用 `QUALIFY ROW_NUMBER() OVER (PARTITION BY MvName ORDER BY CreateTime DESC) = 1` 每张 MV 只留最近一次；
  - `kind=chain` 读 `chain_run`，**只取真正搬了数的轮次**（`marked=1`）——空轮不再刷屏；
  - `since` 表示「只要这一天之后的」，给概览条算今日统计用。
- `tasks('type'='mv')` 一天累积 778 条、单次查询 5.5–11 秒，所以视图分支加 **8 秒超时**（`meta::mysql::query_rows_timeout`），超时返回「查询超过 N 秒未返回」，不再把页面拖死。

### 两个自己踩的坑（都要记）

1. **`SELECT * FROM (SELECT {inner})`**：`inner` 本身已经是完整 `SELECT …`，外面再套一层 `SELECT` 就变成两条 SELECT，Doris 直接报
   `extraneous input 'SELECT' expecting {'(', '[', …}`。正确写法是 `SELECT * FROM ({inner}) t …`。
2. **静默吞错**：那段代码原本是 `if let Ok(rows) = …`，出错就当没数据，页面上只显示
   「这个时间段里没有记录」——我因此多花了两轮 4 分钟的重建才找到真正原因。
   现在错误会进日志：`同步历史：读取视图同步失败 {e}`。**凡是「查不到就返回空」，必须同时留下日志。**

回归脚本：`tools/check_runs_ui.py`（12 项：概览条、`.mvcard` 已清零、四个标签、近 7 天有记录、按类型筛后类型一致、点「今天」两个日期一致、六列、1440 宽 0 溢出、运行记录仍在）。

## 推送通知：任务跑完推到企业微信（2026-11-18）

`/notify` 页面（侧栏「推送设置」）解决三件事：**发给谁、什么时候发、发成什么样**。

### 渠道（`notify_channel`）

| 类型 | 需要的字段 | 说明 |
|---|---|---|
| `wecom` 企业微信群机器人 | Webhook 地址 | 最简单：群里加个机器人，粘地址就行；支持 `@all` |
| `wecomapp` 企业微信自建应用 | corpID + Secret + AgentId（+ 接收人） | 走 `gettoken` → `message/send`，token 缓存 2 小时 |
| `wechat` 公众号模板消息 | AppID + Secret + 模板 ID + openid | 模板字段约定 first / keyword1 / keyword2 / remark |
| `webhook` 通用 | 任意 URL | 钉钉 / 飞书 / 自建都认 `{"msgtype":"text","text":{"content":…}}` |

- Secret 用平台的 AES 加密存库，**接口只回 `has_secret`，永不回明文**；编辑时留空表示不改。
- 「发测试」按钮直接打真实接口，返回体（含错误码）原样显示，不用去翻服务器日志。

### 三档场景开关（存 `setting` 表，改完立即生效、不用重启）

- 运行失败时推送 —— 默认**开**
- 成功后也推送 —— 默认**关**（成功后发消息最容易变噪声）
- 变更队列抓到单据时推送 —— 默认**关**；空轮（0 单）永远不推

任务详情里还能单独选「按全局开关 / 仅失败时推 / 成功也推 / 这个任务不推」，任务上的设置优先。

### 模板

标题和正文都是可编辑的模板串，占位符用大括号：`{任务名}` `{状态}` `{状态中文}` `{总表数}` `{成功表数}` `{失败表数}` `{写入行数}` `{耗时}` `{开始时间}` `{失败明细}` `{运行编号}` `{同步类型}`。
左边改、右边实时预览（拿一条假的运行数据渲染）。**不认识的占位符原样保留**——宁可让人看到 `{未知}` 去改模板，也不静默吞掉。

### 每次发送都留痕（`notify_log`，只留最近 2000 条）

渠道名、事件（run / change / test）、对应运行、成功与否、HTTP 状态、耗时、返回体。推送走独立 `tokio::spawn`，**失败只写日志，绝不影响同步本身**。

### 顺手修的一个时序问题

推送自检时发现「运行已经 SUCCEEDED，但同一秒再点一次会被拒『任务正在运行中，已跳过』」：
状态是写库那一刻改的，而引擎内存里的「在跑」标记晚一步才清。改法两条——
1. 引擎先 `native.done(run_id)` 再 `running.remove(job_id)`（顺序反过来就会露这个窗口）；
2. `POST /api/jobs/{id}/run` 撞上「正在运行中」时，等标记清干净（最多 60 秒）再重试一次。

自检脚本 `tools/check_notify.py`（本机起一个假企业微信做接收端，26 项）覆盖：建渠道 / 密钥不回传 / 非法类型被拒 / 测试发送的报文形状 / 模板保存与预览渲染 / 成功不推 + 打开「成功也推」后确实推 / 变更队列推送 / 发送记录 / 停用 / 删除后 404。

## 两张报表视图的底表为什么「不新」，以及怎么让它新（2026-11-24）

用户问：`ZTBI_FICO_BILLING_ALL_OPT` / `ZTBI_FICO_SALES_ALL_OPT` 的数据是不是新的？底表新的吗？

### 查到的三件事

1. **视图本身刷新是成功的**：两张都 `State=NORMAL / RefreshState=SUCCESS`，
   BILLING 刷新 46 s、SALES 52 s，最后一次都在 30 分钟内。所以「视图跑不动」不是问题。
2. **视图里没有新数据，因为底表没有**：BILLING 的 `max(FKDAT)` 停在 **20261112**（今天 11-24），
   SALES 的 `max(ERDAT)` 虽然到 20261124，但它是靠 SO 变更队列（每 15 分钟只搬改动的单号）在动。
3. **底表的同步任务是 11-12 建的，之后再没跑过**：`job 97`（53 张）`enabled=false`、
   `job 98`（12 张大表）最后一次是 **11-03 且 FAILED**。差得最狠的几张：

| 表 | Doris | HANA(800) | 差 |
|---|---|---|---|
| VBRP | 1,807,657 | 4,803,106 | −62% |
| VBAP | 1,844,328 | 4,989,012 | −63% |
| EKKO | 333,152 | 552,156 | −40% |
| EKPO | 747,406 | 1,324,390 | −44% |

### 现在的做法

**13 张底表全部建了「全量 + 清旧行」的同步任务**，挂在总任务 **#178「物化视图底表 · 同步」** 下，
按用户规则分两档：

| 目标行数 | 周期 | 表 |
|---|---|---|
| < 10 万 | 每 30 分钟全量 | `KNVV` 8.1 万、`ZTSD_BP_EXT` 2.2 万 |
| ≥ 10 万 | 每 60 分钟全量 | `VBAK` 68 万、`VBAP` 186 万、`VBKD` 102 万、`VBPA` 340 万、`VBRK` 92 万、`VBRP` 184 万、`EKKO` 34 万、`EKPO` 76 万、`EKET` 76 万、`MVKE` 86 万、`PRCD_ELEMENTS` 4,832 万 |

- 13 张按 cron 分钟错开排在 **:00 / :02 / :04 … :22**，`PRCD_ELEMENTS` 单独放 **:30**。
  资源闸门保证同一时刻只有一个同步在跑，撞了会被跳过并在运行记录里写明「正被 run #N 占用」。
- 全部 `delete_before=true` + `verify_rows=true`：先按 `where` 删掉目标侧旧行再灌，DUPLICATE 模型也不会叠行。
- `PRCD_ELEMENTS` 4,832 万行、一轮约 12 分钟（按 6.5 万行/秒估），一小时一次 = 20% 占空比；
  它同时被 SO 变更队列按键覆盖，这里是兜底。

### 为什么不是「整表全量」

`VBAK`/`VBAP`/`VBRK` 这类表如果整表全量，单表就是 186 万 ~ 499 万行，一轮要 2~5 分钟，
13 张加起来一小时跑不完一轮。所以每张表都带**窄口径过滤**（口径 = 2025-01-01 起 + 主表最近变更）：

| 表 | where |
|---|---|
| VBAK | `"AUDAT">='20250101' OR "ZUPDTIMESTAMP">=TO_TIMESTAMP('20261123000000','YYYYMMDDHH24MISS')` |
| VBAP / VBKD / VBPA | `VBELN IN (VBAK 上面那份口径)` |
| VBRK | `"FKDAT">='20250101' OR "ERDAT">='20250101'` |
| VBRP | `VBELN IN (VBRK 上面那份口径)` |
| EKKO | `"BEDAT">='20250101' OR "AEDAT">='20250101'` |
| EKPO / EKET | `EBELN IN (EKKO 上面那份口径)` |
| KNVV / MVKE / ZTSD_BP_EXT / PRCD_ELEMENTS | `MANDT='800'`（表本身就小于 100 万行） |

### 视图侧

`ZTBI_FICO_BILLING_ALL_OPT` / `ZTBI_FICO_SALES_ALL_OPT` 的刷新周期从 15 / 30 分钟统一改成
**每 30 分钟**（`tools/mv_plan.py` 的 `PLAN` 已改，Doris 不支持 ALTER 刷新计划，只能 DROP + CREATE）。
安静期实测 BILLING 46 s、SALES 52 s，两张合计 98 s / 1800 s ≈ **5.4% 占空比**。

### 实测（首轮）

| 表 | 触发 | 结果 | Doris 行数 = HANA |
|---|---|---|---|
| `ZTSD_BP_EXT` | run #1687 | SUCCEEDED / 11 s / 21,550 行 | 21,550 = 21,550 ✓ |
| `KNVV` | run #1688 | SUCCEEDED / 81,410 行 | 81,410 = 81,410 ✓ |
| `EKKO` | run #1689 | SUCCEEDED / 118 s / 341,761 行 / 303 MB | 341,761 vs 341,762（活库在灌数时新增 1 行） |

撞闸门时的表现（这是**设计如此**，不是故障）：

```
POST /api/jobs/188/run → {"error":"排队中：源库#6 → warehouses 正被 run #1687（12:26:06 起）占用，本次跳过"}
```

> 0.13.0 起这一行为已改为真正的队列：同样的 `POST /api/jobs/188/run` 会返回
> `{"ok":true,"run_id":N}`，运行先以 `PENDING` 留在队列里，等资源释放后由派发器
> 启动（04:00–05:00 维护窗口内普通任务要等窗口结束）；页面「同步记录」里显示「排队中」。

## 失败原因要看得见：那个只显示 `HTTP 400` 的弹窗（2026-11-24）

用户点「KNVP表同步」的「运行」，弹窗只有一行 `HTTP 400`。三层原因叠在一起，缺一层都还是看不明白。

### 后端一直在说人话，是前端没接住

| 层 | 当时的行为 | 后果 |
|---|---|---|
| 前端 `req()` | `data?.error \|\| HTTP ${status}`，后端给的是 `{error:…}` 本该出来 | 理论上没问题 |
| 前端 `api.jobs.run()` | `fetch(..., {method:'POST'})` **不带 body** | 见下一行 |
| 后端 `run_now` | 参数是 `Option<Json<RunBody>>`，空 body 被 axum 判成解析失败 | 回 `400 Failed to parse the request body as JSON: EOF while parsing a value at line 1 column 0`，**真正的原因（「没有可运行的表」「排队中…」）根本没机会说出口** |

证据：那段时间日志里真实的原因是

```
chain SO 变更队列（ZUPDTIMESTAMP）: 触发同步任务失败（第 1/1 批）:
排队中：源库#6 → warehouses 正被 run #1754（17:08:10 起）占用，本次跳过
```

### 三处修改

1. **后端 `crates/data2x-server/src/api/jobs.rs` 的 `run_now` 改收 `Bytes`**：空 body 当作「不带参数」（合法），非空才 `serde_json::from_slice`，坏 JSON 回
   `请求体不是合法 JSON：… （不带参数时可以不传 body）`。这样「没有可运行的表」「排队中」「正在运行中」这些原因才到得了用户眼前。
2. **前端 `web/src/api.ts` 的 `reasonOf()`**：`{"error":…}` 有文本就用文本；另外给高频拒绝配一句人话（`排队中` → 「有别的同步正在跑，这次先跳过」、404 → 「任务不存在，可能已经被删掉了」），**原文放括号里不丢**。`api.jobs.run()` 同时补上 `body: '{}'`。
3. **前端 `web/src/views/Jobs.vue` 换成失败详情弹层**：原来 `alert(e.message)` 只有一行，现在 `.failsheet` 里有标题（哪个任务）、`.failbox`（后端原文，等宽可选中复制）、`.failhint`（下一步怎么办），关掉后列表顶上还留一行。

### 验证（`tools/check_run_error_ui.py`，真浏览器 + CDP）

造一个 0 张表的任务点「运行」，逐项断言：弹层出现、标题带任务名、`.failbox` 是后端原文（`没有可运行的表`）而不是 `HTTP 400`、列表顶部留了一行、关闭后消失 —— **7 passed / 0 failed**。

后端四种入参实测：

| 请求 | 结果 |
|---|---|
| 空 body | `400 {"error":"排队中：源库#6 → warehouses 正被 run #1784（18:29:56 起）占用，本次跳过"}` |
| `{}` | 同上（**原因看得见了**） |
| 0 张表的任务 | `400 {"error":"没有可运行的表"}` |
| 坏 JSON `{abc` | `400 {"error":"请求体不是合法 JSON：key must be a string at line 1 column 2（不带参数时可以不传 body）"}` |

### 顺带修的：`tools/check_jobs_ui.py` 写死了数字

它断言「总任务卡片 = 3、子任务行 = 8」。11-24 把 13 个底表任务收进「物化视图底表 · 同步」之后实际是 **4 个总任务 / 22 个子任务**，于是它 FAIL —— 这是我的校验脚本把业务增长报成了回归。已改成**和后端 `/api/jobs` 逐个对齐**：卡片数、子任务合计、每个总任务卡上的子任务数都必须与后端一致。改完 PASS（4 卡 / 22 子任务 / 15 个单独任务 / 0px 溢出）。

## 用 Docker 跑（2026-11-30 实测）

结论：**可行，镜像里把功能都装齐了**——`data2x:latest` **772 MB**（linux/amd64），一条命令起来，平台上所有功能都能用。

```bash
cd data2x
docker compose up -d --build      # 首次构建约 25–45 分钟，之后改代码重建约 1–2 分钟
# 或者不用 compose：
docker buildx build --load -t data2x:latest .
docker run -d --name data2x -p 8787:8787 -v data2x-data:/data data2x:latest
```

### 镜像里装了什么

| 组件 | 说明 |
|---|---|
| `data2x` 主程序 | linux/amd64，容器内编译（仓库里只有 Windows 的 exe） |
| `web/dist` | 前端静态文件（宿主编好拷进去，镜像里不需要 Node） |
| dbt 建模台 | `python3` + `dbt-core 1.12.6` + `dbt-doris 1.0.0`，venv 在 `/app/venv` |
| `tools/` + `mysql-connector` | 对账、探针表换表、快照刷新等运维脚本 |
| `sql` 小工具 | `tools/refresh_table.py` 用它直接对 Doris 发 DDL（容器内编的 Linux 版） |
| cron + 2 条计划任务 | 每天 04:00 对账、每 10 分钟刷两张快照表（原 Windows 计划任务搬进来） |
| 时区 / 证书 | `Asia/Shanghai`（cron 不偏 8 小时）、`ca-certificates`（webhook https） |

### 运行参数

| 环境变量 | 默认（镜像里已设） | 说明 |
|---|---|---|
| `DATA2X_ADDR` | `0.0.0.0:8787` | 监听地址 |
| `DATA2X_DB` | `/data/data2x.db` | SQLite 库；日志写到它同目录的 `server.log` |
| `DATA2X_WORK` | `/data/runs` | 每次运行的过程日志 |
| `DATA2X_WEB` | `/app/web/dist` | 前端静态文件 |
| `DATA2X_DBT_DIR` | `/data/dbt` | dbt 工程（首次「初始化」自动生成） |
| `DATA2X_DBT_BIN` | `/app/venv/bin/dbt` | dbt 可执行文件 |
| `TZ` | `Asia/Shanghai` | **必须** |
| `DATA2X_MAX_RUNS` | `6` | 同时跑几个同步 |

### 想要「开箱就是现有那套连接和任务」

把备份目录挂到 `/seed`（里面放 `data2x.db` 和 `.d2xkey`），**首次**启动会自动灌进 `/data`；已有 `data2x.db` 时绝不覆盖。

```yaml
    volumes:
      - data2x-data:/data
      - ./data:/seed:ro    # 里面有 data2x.db + .d2xkey
```

### 三个坑

1. **`.d2xkey` 必须跟 `data2x.db` 一起搬**。连接密码用它加密，只拷库不拷密钥，起来后 HANA 连接全报 `Wrong usage: password is missing`（实测踩到）。
2. **dbt 建模台在镜像里，但项目目录在 `/data/dbt`**：容器重建不会丢，但如果换新 volume 就要重新点一次「初始化」（会重新生成 `profiles.yml/sources.yml`）。
3. **Windows 计划任务不要同时跑**。容器里已经有 cron 跑对账和快照；宿主机上的 `Data2X-VerifySync`、`Data2X-RefreshSnaps` 如果还开着，会和容器抢同一个源库 → 只留一边。

### 构建优化（2026-11-30 按 Docker Desktop Rust 构建模板调整）

`Dockerfile` 用了 cargo-chef + BuildKit cache mount：

- `cargo chef prepare/cook` 把「依赖清单」和「业务源码」分层：改业务代码不重编 362 个 crate。
- `--mount=type=cache,id=cargo-registry/cargo-git/rust-target-…` 持久化 registry 与 `target/`：改源码后只编变化的 crate。
- `CARGO_BUILD_JOBS` 默认 6，实测 8 也可（本机 16 核、VM 内存 22 GB）。
- `Cargo.toml` 的 release profile 改成 `lto=false` + `codegen-units=16` + `opt-level=2` + `strip="symbols"`：这个平台瓶颈在 HANA 吐数 / Doris 写入，不在 CPU，编译时间更值钱。

实测（本机 Docker Desktop）：

| 阶段 | 耗时 |
|---|---|
| 首次依赖编译（`cargo chef cook`） | **21m24s** |
| 改业务源码后的最终编译（target 缓存命中） | **12.8s** |
| 运行时层（apt + dbt venv） | 首次约 10 分钟，之后全 CACHED |
| 镜像导出（772 MB **新增层**，仅首次） | 约 15 分钟（daemon 写进 Docker 虚拟磁盘，约 0.87 MB/s） |
| 全缓存重建（源码一行没改） | **16.7 秒**（其中导出 0.6 秒） |
| 只改业务代码（target 缓存命中） | **约 3 分钟**（编译 2m54s；编译产物字节没变时导出 0.0 秒） |

之前以为「导出慢是因为源码在 Windows 挂载目录」——**这个判断是错的，已撤回**。
导出是 daemon 把镜像层写进 Docker 自己的虚拟磁盘，跟源码放在哪一侧没有关系。实测：全缓存重建 16.7 秒、
只改一行且编出来的二进制字节一致时导出 0.0 秒。只有真的新增那 772 MB 层（首次构建、换基础镜像、改 apt 或 dbt venv）
才会花十几分钟。所以日常改代码重打镜像是一分钟级的事，不需要为了「导出」搬家。

### 在 WSL 的 Linux 文件系统里构建：`tools/build_wsl.sh`

按「源码放到 Linux 文件系统、构建时不做 Windows 逐文件 I/O」的思路做了脚本，实测可用：

```bash
tools/build_wsl.sh                      # 构建 data2x:latest
tools/build_wsl.sh -t data2x:dev        # 指定 tag
tools/build_wsl.sh --sccache            # 开 sccache（cache 被 prune 之后才有意义）
DISTRO=Ubuntu tools/build_wsl.sh        # 换发行版（默认 Debian）
```

做法：先把 342 个文件（3.8 MB，只有 `crates/`、`web/dist`、`tools`、`docker`、`Cargo.*`、`Dockerfile`）
用 tar 同步到 WSL 的 `~/data2x`，再在 Linux 侧打 tar、通过 stdin 喂给 Windows 的 `docker buildx build`。
**不需要在 Docker Desktop 里勾选 WSL integration**（勾选要重启 Docker Desktop，会把正在跑的容器一起重启）。

实测（本机，Debian 发行版）：

| 项 | 结果 |
|---|---|
| 源码同步 | 342 文件 / 3.8 MB，约 10 秒 |
| tar 流构建（全缓存） | **60 秒**，产出 772 MB 镜像 |
| 与 Windows 侧构建对比 | 全缓存 16.7 秒 vs 60 秒 —— **Windows 侧反而更快**（多出来的是 WSL 启动 + tar 两次读写） |

所以这条路的实际价值不是「更快」，而是**在没有 WSL integration、或者源码需要留在 Linux 侧时，仍然能一条命令出镜像**。
两边的坑：

- **不要用管道直接接**：`wsl tar -cf - . | docker.exe buildx build -` 实测会被 wsl 的 stderr 警告和二进制流搅在一起，
  buildx 报 `failed to read dockerfile: unexpected EOF`。脚本里改成「tar 落成 WSL 侧临时文件 → 取回 Windows → `< file` 重定向」，稳。
- 本机 `Debian` 发行版已于 **2026-12-01 从 WSL1 转到 WSL2**：`wsl --terminate Debian` → `wsl --export`（0.61 GB 备份，
  46 秒）→ `wsl --set-version Debian 2`（58 秒）→ `wsl --set-default-version 2`（以后新装的也走 2）。
  转完实测 `uname -r` = `6.18.58.1-microsoft-standard-WSL2`、`/dev/vsock` 存在、`ext4.vhdx` 0.73 GB，`~/` 下原有内容全在。
  **判断版本要看 `wsl -l -v` + `uname -r`，别信注册表**——转之前注册表的 `Version` 写的是 `2`，实际跑的是
  `4.4.0-26100-Microsoft`（WSL1），`wsl -l -v` 也显示 1。
- 源码放 `~/data2x`（`/srv` 不可写，`mkdir /srv` 直接 Permission denied）。
- 全缓存构建实测：**WSL1 60 s → WSL2 36 s**（其中同步 342 文件约 10 秒）；Windows 侧直编 16.7 s，still 最快。
  所以 WSL 那条路的定位仍是「没开 WSL integration / 源码要留在 Linux 侧」时的备份方案。
- 注意：WSL2 的 `Debian` 和 `docker-desktop` **共享同一个 VM**（`.wslconfig` 的 `memory=8GB` 是两者合用的额度，
  实测两者合计约 0.6 GB）。所以在 Debian 里编译 Rust 会和容器抢内存，重编镜像那天先看 `free -m`。

### sccache：可选，只在 buildx cache 被清掉之后打开

默认**不装、不启用**（构建行为与之前完全一致）。需要时：

```bash
docker buildx build --build-arg USE_SCCACHE=1 -t data2x:latest .
```

实现：`docker/cargo-d2x.sh` 是 cargo 的包装器，只有 `USE_SCCACHE=1` 时才 `cargo install sccache` 并把
`RUSTC_WRAPPER` 指向它；sccache 的缓存目录也走 `--mount=type=cache,id=sccache`，跟 cargo 的 target 缓存一样是持久的。
什么时候值得开：`docker buildx prune`、换机器、换基础镜像，把 target 缓存清掉了，362 个 crate 要重编（实测 21 分钟）；
只要 `id=sccache` 那份缓存还在，重编大半能命中。日常改业务代码（target 缓存还在，只编一个 crate）开了反而多一层开销。

**未做完整基准**：`USE_SCCACHE=1` 这条路径只验证了「接线不影响默认构建」（默认构建 43 秒全缓存重建通过），
prune 之后到底能省多少没有实测数据，不做承诺。

### 给 Docker 分多少内存：8 GB 就够（2026-12-01 实测收回到 8 GB）

原来 `.wslconfig` 是 `memory=28GB`，那是为了「在 Docker 里编 Rust」（rustc 峰值 6–8 GB）。
编译回到宿主机之后这份额度就该收回：宿主机只有 48 GB，VM 占 28 GB 时自己编译只剩二十来 GB。

实测容器内存（`docker stats`）：

| 场景 | 容器内存 |
|---|---|
| 空闲 | 293 MiB |
| 大表同步 `VBRP`（187.5 万行 / 3,020.8 MB 数据流过） | **338 MiB 峰值** |
| dbt 建模构建 | 425 MiB |

**内存和数据量无关**：引擎是「8 MB 一块 + 有界队列」的流水线（`engine/native.rs` 的
`sync_channel::<Chunk>(uploaders * 2)`、`default_chunk_bytes()` = 8 MB、uploaders = 任务 parallelism 上限 8），
上界 ≈ `(2×uploaders+1)×8MB`，默认约 80 MB/任务；6 个任务并发也只要 ~0.5 GB。

所以 `.wslconfig` 定为 `memory=8GB` / `swap=2GB` / `processors=8`：
容器 ~0.5 GB + Docker 守护与 VM 内核 ~1.5 GB + 并发与 dbt 余量，约 3–4 倍冗余。
改完实测 VM `MemTotal 7.8 GiB`、宿主机可用内存回到 **30.9 GB / 48 GB**；容器回来 `Up (healthy)`、
118 个任务、17 张 MV 全在、没有中断的 run（`--restart unless-stopped` 自动拉起）。

两个会让内存爆掉的开关（不要乱改）：`DATA2X_UPLOADERS`（≤16）和 `DATA2X_CHUNK_MB`（≤256）。
16 路 × 256 MB × 2 就是 8 GB，直接把上限吃干净。默认 4 路 × 8 MB 是安全区。

只有「在容器里重编镜像」那天才需要临时把 `memory` 调到 16 GB（改完要 `wsl --shutdown` 再启 Docker Desktop，
`.wslconfig` 不支持热更新），或者构建时加 `--build-arg CARGO_BUILD_JOBS=4`。

### 验证记录（`data2x:latest`，2026-12-01 00:0x）

| 项 | 结果 |
|---|---|
| 入口脚本 | `初始库来自 /seed/data2x.db` + `cron 已启动`，无报错 |
| `/api/health` | ok |
| 任务数 | 118 个任务全部读出来（含 4 个连接） |
| cron | 容器内 `/usr/sbin/cron` 常驻 |
| dbt 建模台 | `dbt --version` → Core 1.12.6 / doris 1.0.0；初始化 + 生成骨架 + 构建 → **PASS=1，在 Doris 里真的建出 `d2x_dwd.dwd_vbak` 视图** |
| 真实同步 | `增量·BSEG` → **SUCCEEDED，56,611 行**写入 Doris |
| 时区 | 容器内 CST，cron 按本地时间触发 |

### 正式用容器跑（2026-12-01 起）

宿主那套 Windows 计划任务已经全部 `Disabled`，平台现在由容器提供：

```bash
# 1) 造一个空卷，把现有库和密钥灌进去（只需一次；以后数据都在卷里）
docker volume create data2x-data
docker run --rm -v data2x-data:/data -v "$PWD/data/_seed:/seed:ro" debian:bookworm-slim \
  sh -c 'cp /seed/data2x.db /data/ && cp /seed/.d2xkey /data/ && chmod 600 /data/.d2xkey'

# 2) 起服务
docker run -d --name data2x --restart unless-stopped -p 8787:8787 \
  -v data2x-data:/data -e TZ=Asia/Shanghai data2x:latest
```

停掉的计划任务：`Data2X-Server`、`Data2X-VerifySync`、`Data2X-RefreshSnaps`、`Data2X-FillAcDoca`、`Data2X-FinishAcDoca`。
其中后三个的职责已经进了镜像：`/etc/cron.d/data2x` 里两条（04:00 对账、每 10 分钟刷快照），引擎自己的调度器负责任务 cron。

切换验证（全部实测）：

| 项 | 结果 |
|---|---|
| 容器状态 | `Up (healthy)`，`127.0.0.1:8787->8787/tcp` |
| 入口脚本 | `初始库来自 /seed/data2x.db`、`cron 已启动：7 条计划任务` |
| 数据 | 118 个任务、17 张物化视图、4 个连接全部读出来 |
| HANA 探测 | `VBAK` client 800 = **1,870,225** 行（20 ms，说明 `.d2xkey` 解密正常） |
| Doris 探测 | `warehouses.VBAK` = **686,090** 行（758 ms） |
| 真实同步 | 变更队列 #7 触发 run 1881 → **SUCCEEDED**：VBAK 800 / VBAP 2,277 / VBKD 800 / VBPA 3,974 / PRCD_ELEMENTS 10,912 行 |
| 调度 | 手动触发撞上资源闸门：`排队中：源库#6 → warehouses 正被 run #1882 占用，本次跳过`（说明 cron 已在自动起任务） |

三个必须记住的坑：

- **切换前先 `docker ps`**。这次发现 8787 端口其实被一个「野容器」占了 14 小时（之前一次误执行的构建留下的），
  而宿主那个 `data2x.exe` 进程还活着、只是**监听失败后静默降级**——页面上看着像在跑，实际是新旧两份数据在打架。
- **`-p 127.0.0.1:8787:8787` 会让局域网访问不了**（2026-12-01 实际踩到）。宿主那套 exe 监听的是 `0.0.0.0:8787`，
  所以换容器后同事打不开；容器里 `DATA2X_ADDR` 默认还是 `0.0.0.0:8787`，问题只在**端口发布**这一侧：
  必须写 `-p 8787:8787`（等价 `-p 0.0.0.0:8787:8787`）。验证：`docker port data2x` 要显示 `0.0.0.0:8787`，
  再用 `curl http://<本机IP>:8787/api/health` 走一遍非回环地址。
  本机防火墙三个 profile 都是关的，所以不用额外放行；如果哪天开了防火墙，补一条 8787/TCP 入站即可。
- **切过来才发现平台空转了 4 天**：库里最后一个 run 是 11-27 08:24，118 个任务里只有 1 个 `enabled`。
  切容器后已重新启用 4 个总任务（175 BSEG / 176 ACDOCA / 177 ZTMM31 / 178 物化视图底表）与变更队列 #7。
  以后「平台看着正常」不够，得看「最近一次 run 是什么时候」。

`tools/refresh_table.py` 为了容器改了一处：`sql` 小工具的路径不再写死 `./target/release/examples/sql.exe`，改成「`D2X_SQL_BIN` 环境变量 → PATH 里的 `sql` → 仓库构建产物」依次找。

## UI 一致性整改：把散落的字面量收成一套设计系统（2026-12-01）

触发点是一句「这排版那么丑你好意思」之后的系统性问题：**不是某两个位置歪了，而是全站没有统一的基准。**
把前端当代码审一遍，问题分成三类，全部按「先改根因、再改页面」的顺序处理。

### 审出来的问题（改前实测，不是观感）

| 级别 | 问题 | 证据 |
|---|---|---|
| **P0** | `.view` 内边距不对称：`76px 4px 8px 0px`——左边 0、右边 4 | 所有 8 个页面；卡片贴右边框，标题比卡片多缩进 19px |
| **P0** | 标题与卡片左边缘不齐：`h1.x=299`，卡片左边缘有 `280` 和 `299` 两套 | 5/8 页面对不齐（`/`、`/jobs/new`、`/modeling`、`/dataapi`、`/notify`） |
| **P1** | 字号 12 档，含 10 / 10.5 / 11.5 / 12.5 / 13.5 / 15.5 半像素档 | 全站 298 处可见文字的字号直方图 |
| **P1** | 表格行高 13 种（43.9 / 44 / 48 / 49 / 52 / 53 / 58.7 / 61.3 / 62 / 63.7 / 63.8 / 72.1 / 89.2） | 各页表格实测 |
| **P1** | 表头高 3 种：23.6（推送）/ 38（多数）/ 55.1（数据接口） | 同上 |
| **P1** | 分段控件 4 个视图各写一套：按钮内边距 `5px 12px` / `6px 14px` / `6px 15px` 三种，字号 12/13 两种；设计器甚至把**容器**叫 `.seg`、其它三页把**按钮**叫 `.seg` | `Runs.vue` / `Notify.vue` / `DataApi.vue` / `JobDesigner.vue` |
| **P1** | 12 个弹层全是手写 `<div class="overlay" @click.self>`，**0 个**有 `role="dialog"` / `aria-modal` / ESC 关闭 / 焦点陷阱 | 逐个 grep |
| **P2** | 视图里 `font-size` 字面量 80 处、`border-radius` 字面量 26 处；另有 8 个**从未定义过的令牌**（`--r-capsule` 20 次、`--ink-3` 15 次、`--hair` 12 次、`--ink-1` 12 次…）一直靠 `var()` 的 fallback 生效 | 令牌定义集 vs 引用集求差 |
| **P2** | 分角圆角 hack（表格首末列 `14px 0 0` 一串）、`transition: all` 3 处 | `Notify.vue` / `JobDesigner.vue` |
| **P3** | 按钮尺寸两档混用：页面级 34px、表格行内 28px，但没有规则，数据接口页连「新建接口」「保存」都是 28 | 控件实测 |

### 改法（只动公共层 + 组件复用，没有 `!important`、没有负 margin）

1. **令牌补齐**（`web/src/styles/glass.css` 的 `:root`）
   - 字号 7 档：`--fs-xs:11 / --fs-sm:12 / --fs-md:13 / --fs-base:14 / --fs-lg:15 / --fs-xl:19 / --fs-2xl:30`
   - 间距：`--sp-1..8`（4/8/12/16/20/24/32/40）、`--pad-page:20px`、`--gap-page:16px`
   - 尺寸：`--ctl-h:34px`、`--ctl-h-sm:28px`、`--row-h:48px`、`--head-h:38px`
   - 圆角：`--r-xs:8 / --r-sm:11 / --r-md:14 / --r-lg:20 / --r-xl:28 / --capsule:999`
   - 并把历史遗留的四个「假令牌」补成真别名：`--r-sheet/--r-card/--r-panel/--r-input`，
     另加 `--r-capsule/--ink-1/--ink-3/--hair/--acc/--surface-1/--surface-3/--err-bg` 的兼容别名 → **未定义令牌从 8 个降到 0**
2. **布局基线**：`.view` 改 `76px var(--pad-page) var(--pad-page)`；`.topbar` 改 `0 calc(var(--pad-page) - 1px)`（顶栏有 1px 边框，少 1px 才能让标题与卡片精确对齐）。标题与卡片边缘 8/8 页对齐。
3. **组件统一**：`.btn/.btn-sm/.btn-icon/.input/.select/.textarea` 高度、字号、圆角全部走令牌；`.tbl` 统一 `th` 高 38、`td` 高 48（`height` 当 min-height，多行内容自然撑高，不再各自 padding）；新增 `.tbl th.num/td.num{text-align:right}`、`.center` 两条对齐规则。
4. **分段控件收敛成一套**（`glass.css` 新增 `.segmented` / `.seg` / `.seg-n`）：设计器的容器 `.seg` 改名 `.segmented`、按钮 `.seg-btn` 改名 `.seg`；四个视图里各 5–7 条重复规则删除（共 24 条），统一成 28px 高、13px 字、胶囊凹槽 + 浮起高光块。
5. **新组件：`v-sheet` 指令**（`web/src/lib/sheetDirective.ts`，`main.ts` 里注册）
   - 自动补 `role="dialog"`、`aria-modal="true"`、`aria-labelledby`（指向 `.sheet-head h2`）
   - 打开时记住触发元素、把焦点移进弹层第一个可聚焦控件；`Tab/Shift+Tab` 在弹层内循环；`ESC` 关闭（复用各页已有的 `@click.self` 逻辑）；关闭后焦点还给触发按钮
   - 12 个弹层一次挂上 `v-sheet`，页面里的模板结构一行没改
6. **字面量清零**：视图里 80 处 `font-size`、26 处 `border-radius` 全部换成令牌（`grep -rInE "font-size:\s*[0-9.]+px" web/src` 只剩 `:root` 定义）；删掉分角圆角 hack 与 3 处 `transition: all`（改成明确属性，避免动画带上布局属性）。
7. **顺带补的可访问名**：建模台 4 个仅靠 placeholder 的输入框、设计器 8 个无标签输入框都补了 `aria-label`（占位符不能当标签，读屏读不到）。

### 验证：真浏览器、同视口、改前/改后都跑一遍

新增三个工具（都要求 `C:/Python313/python.exe`，venv 里没有 websocket-client）：

```bash
cd data2x
python tools/ui_audit.py --shots before      # 8 个页面 × 1440×900，采样布局/字号/圆角/控件/表格
python tools/ui_compare.py                   # 对比两份清单，直接出下面这张表
python tools/a11y_audit.py                   # 行为级：可访问名/对比度/hover-active/弹层 ESC 与焦点
```

`ui_audit.py` 采的是 computed style + getBoundingClientRect，不是读 CSS 文件；`a11y_audit.py` 用 CDP
`CSS.forcePseudoState` 真的把按钮压成 hover/active 再看颜色变没变，用真实鼠标坐标点开弹层再看焦点与 ESC。

| 指标 | 改前 | 改后 |
|---|---|---|
| `.view` 左/右内边距 | `4px / 0px` | `20px / 20px` |
| 标题 x vs 卡片左边缘 | 299 vs {280, 299} | **300 vs 300，8/8 页对齐** |
| 全站字号阶梯 | **12 档**（含 11.5 / 12.5 / 13.5 / 15.5） | **7 档**，半像素档 0 |
| 表头高 | 23.6 / 38 / 55.1 | 全部 **38** |
| 表格行高 | 13 种 | 全部 **48**（内容换行的单元格自然更高） |
| 未定义令牌引用 | 8 个令牌 / 62 处 | **0** |
| 弹层 a11y | 0/12 有 role，0 个 ESC | **12/12**（role + aria-modal + aria-labelledby + ESC + 焦点陷阱/归还） |
| 横向溢出 | 0（1600/1440/1366/1280 四档） | 0 |

回归：`style_audit.py` **0 FAIL**（四档宽度）、`overlay_audit.py` **68 PASS**、`check_runs_ui` 12 / `check_jobs_ui` / `check_mv_ui` / `check_views_ui` 8 / `check_dataapi_ui` 全 PASS、`check_notify.py` **27 passed / 0 failed**、
`a11y_audit.py` **49 passed / 0 failed**、`vite build` 7.5–12 s 成功。

截图：改前 `data/ui-before/`、改后 `data/ui-after/`，各 8 张（概览、连接、任务、设计器、建模、运行、数据接口、推送）。
「改前」不是回忆出来的：从改动之前的镜像层里把旧 `dist` 取出来挂回容器再拍一遍，所以两套截图跑的是同一份数据库、同一个视口。

### 两个和容器化相关的坑（这次踩到）

- `check_notify.py` 里的假企业微信接收端原来写 `127.0.0.1:8899`。平台进了容器后，容器里的 `127.0.0.1` 是它自己，
  推送直接 `error sending request`。改成 `host.docker.internal`（脚本里可用 `D2X_HOOK_HOST` 覆盖），并把假服务绑 `0.0.0.0` —— 27 项立刻全绿。
  任何「从平台回调宿主机上东西」的场景（webhook、回调地址）都要注意这一点。
- 前端没有 `tsconfig.json`（Vite 用 esbuild 只转译不做类型检查），所以这次唯一的门禁是 `vite build` 通过 + 上面这些运行时断言。
  想加类型检查得先补 `tsconfig.json` 和 `vue-tsc`，属于遗留项。

### 第二轮：把「规则清单」剩下的 P0/P1 也补上（2026-12-01）

第一轮解决的是**视觉不一致**（布局基线、字号阶梯、组件尺寸、弹层语义）。这一轮补的是读那四份 skill 时列出来、
但第一轮没动的**行为层**问题——它们不改外观，但成熟产品都得有。

| 项 | 之前 | 现在 | 实现 |
|---|---|---|---|
| **日期/数字格式化** | `fmtNum` 写死 `toLocaleString('en-US')`、`fmtTime` 手工拼 `MM-DD HH:mm:ss` | 全部走 `Intl` | 新 `web/src/lib/format.ts`：`fmtInt`（`Intl.NumberFormat('zh-CN')`）、`fmtShort`、`fmtFull`、`fmtDay`、`fmtDur`；用 `formatToParts` 拼串保证输出形状不变，换语言/时区只改一处 |
| **异步结果播报** | 0 个 `aria-live`：点「运行」「保存」「筛一下」之后，读屏用户不知道发生了什么 | 有播报区 + 关键动作都播 | 新 `web/src/lib/live.ts` 的 `announce()`：惰性建 `<div id="d2x-live" class="sr-only" aria-live="polite" aria-atomic="true">`，先清空再 rAF 写入（否则连续相同文案不触发播报）。播报点：同步历史筛选结果（「同步历史：178 条，表同步」）、任务启停、接口保存、测试推送、模型构建完成/失败 |
| **筛选状态可深链** | `/runs` 的「全部/表同步/视图同步/变更队列」和日期只存在内存里，刷新回默认、链接发给同事看到的是别人的视图 | 写进 `?kind=&from=&to=` | `Runs.vue` 从 `route.query` 初始化（校验 kind 白名单 + 日期格式），每次查询后 `router.replace`（值没变就 return，避免重复导航）。验证：刷新后标签仍是「表同步」、URL 是 `?kind=table&from=2026-11-25&to=2026-12-01` |
| **两处请求瀑布** | `Modeling.vue`：`await loadJobs()` 之后才 `await refresh()`，但两者互不依赖；`JobDesigner.vue`：先 `await api.conns.list()` 再 `await loadJob()` | 并行 | 前者 `Promise.all([loadJobs(), refresh()])`；后者 `Promise.all([conns.list(), jobs.get(id)])`，并把 `loadJob` 拆成「取数 + `applyJob(j)` 套用」 |
| **表单控件字号异类** | 没写 class 的原生 `<input>` 被 Chrome UA 样式设成 **13.333px**，在 13px 正文里冒出一档 | 7 档阶梯 | `glass.css` 统一 `input:not([type=checkbox]):not([type=radio]):not([type=range]), select, textarea { font-family: inherit; font-size: var(--fs-md) }` |

同时修了**三个检查脚本自身的毛病**（都不是产品回归，但会让回归结果不可信）：

- `style_audit.py`：弹层开关耗时用「双 `requestAnimationFrame` 等首帧」量，headless 软件渲染下 /jobs 这种
  2.5k 节点的页面一次重排就 200–500ms，于是报「关闭 537ms < 150 失败」。改成量**点击 → DOM 变化**的响应时间，
  另加一条「关闭后遮罩确实从 DOM 移除」（防止只把 opacity 改 0 留在页面上吃掉点击）。
- `overlay_audit.py`：进页面等 4 秒就去找「建表语句」「对账」这类行内按钮；/jobs 先渲染组内子表、后渲染 95 行散任务表，
  会扑空报 `no-btn`。改成轮询到按钮真的出现（最多 15 秒）。
- `check_notify.py`：触发任务时撞上平台资源闸门（`400 排队中：源库#6 → warehouses 正被 run #N 占用`）直接判失败，
  后续断言还会崩在一个字符串上。改成等闸门空出来再触发（每 15 秒重试，最多 10 分钟）。

**最终验证（都是在最后这版构建上跑的）**

| 脚本 | 结果 |
|---|---|
| `tools/a11y_audit.py` | **55 passed / 0 failed**（可访问名、对比度、hover/active/focus-visible、弹层 role+ESC+焦点、aria-live、URL 深链） |
| `tools/style_audit.py` | **59 passed / 0 failed**（四档宽度无横向溢出、材质层级、同心圆角、弹层时延、焦点环） |
| `tools/overlay_audit.py` | **73 passed / 0 failed**（9 个弹层入口 × 2 视口） |
| `check_runs_ui` / `check_jobs_ui` / `check_mv_ui` / `check_views_ui` / `check_dataapi_ui` | 全 PASS |
| `check_notify.py` | **27 passed / 0 failed** |
| `tools/ui_audit.py` + `tools/ui_compare.py` | 全站字号 **7 档**（无 13.3 / 11.5 / 12.5 / 13.5 半像素档）、标题与卡片左边缘 8/8 页对齐、表头 38 / 行高 48 |

**还剩的（P2/P3，没有业务影响，按需再做）**：暗色主题（token 已收敛到 `:root`，缺第二套值）、
`.card/.field/.pill` 组件化、同步历史虚拟滚动、前端类型检查（缺 `tsconfig.json` + `vue-tsc`）。

### 第三轮：把清单里"还没做的"补掉（2026-12-01 晚）

用户拿着我之前给的四阶段清单逐条问"这些都改了吗"。逐条核对后还有 5 项没做或只做了一半，这一轮补齐：

| 项 | 状态 | 做法 |
|---|---|---|
| **弹层背景 `inert`** | 补上 | `v-sheet` 指令新增 `inertAround()`：自弹层向上走到 body，**每一层只冻住「当前节点以外的兄弟」**（不能直接冻 `#app`，弹层自己就在里面）；`#d2x-live` 播报区排除在外，否则播报也被冻住；关闭时按"原来有没有"精确还原 |
| **Playwright 接管断言** | 不做（有替代） | 离线环境装不了 Playwright（`web/node_modules` 里没有、npm 走不通）。已经把等价能力做进 CDP 脚本：`check_jobs_ui.py` 轮询 `.gcard` 出现、`overlay_audit.py` 轮询按钮出现、`check_notify.py` 等资源闸门，都替掉了固定 `sleep` |
| **基准截图 + 像素 diff 报警** | 新增 | `tools/ui_baseline.py`：`--save` 存 8 页 1440×900 基准到 `data/baseline/`；`--check` 逐像素比（通道差 >24 记不同），超阈值 exit 1 并存对照图到 `data/ui-diff/`；`--against data/ui-before` 用来验证灵敏度 |
| **`content-visibility: auto`** | 加了，收益有限（如实记录） | `.hgroup` 加 `content-visibility:auto; contain-intrinsic-size:auto 220px`。实测首屏最长 longtask 从 **1078ms → 266ms**，但总量被 `/api/runs/all` 的 1.2–2.1 s 掩盖（前后 12 秒内 longtask 之和 1537ms vs 1440ms，基本持平）→ 保留（屏幕外批次不再布局），但**别指望它解决卡顿** |
| **`.card/.field/.seg` 组件化** | 部分 | `.seg/.segmented/.seg-n` 已在第一轮收进 `glass.css`（4 个视图各写一套的 24 条规则删掉了）；`.card/.field` 仍是 class 而非 Vue 组件，留作 P2 |

**像素基准的噪声地板（重要，不然工具没法用）**：同一版构建连拍，`connections/jobs/jobs-new/dataapi/notify` 稳定 **0.000%**；
`dashboard` 1.96–2.0%、`runs` 0.79–0.80%、`modeling` 0.25–1.17% —— 因为这三页显示实时统计与时刻，内容本身在动。
所以脚本里给它们单独阈值（2.6 / 1.5 / 1.8）并标记 `SOFT`（只报不判门禁）。
灵敏度验证：拿基准去比改前那版截图，8 页差异 **3.6%–9.8%**，比噪声高一个数量级——能抓住真改动。

**按钮尺寸规则（P3 那条，写成规矩）**：主操作（新建/保存/运行全部）= `.btn` 34px；行内与次要操作（编辑/刷新/复制/删除）= `.btn-sm` 28px；纯图标 = `.btn-icon` 34×34。数据接口页的「新建接口」「保存」已从 28 改回 34。

### 配置改成弹框：新建任务 / 新建接口（2026-12-02）

原来「新建同步任务」是跳到一个整页表单（`/jobs/new`）——在一个 95 行的任务列表里点新建，页面整个换掉，填一半想对照列表得按两次浏览器后退。改成弹框后，列表上下文还在，关掉就回到原位。

### 做了哪两个

| 入口 | 之前 | 现在 |
|---|---|---|
| 新建 / 编辑同步任务 | 整页 `/jobs/new`、`/jobs/:id` | `web/src/components/JobDialog.vue` 弹框；列表页三处「新建」和子任务/散任务的「编辑」都改开弹框 |
| 新建 / 编辑数据接口 | 列表下方展开一张内联卡片 | `DataApi.vue` 里改成 `.overlay > .sheet.wide` 弹框 |
| 新增 / 编辑连接 | 已是弹框，但没有标题副文本、按钮是一行手写 `style` | 统一成 980px 宽 + `.sheet-head/.sheet-body/.sheet-foot`，加一句「保存后会立刻读一次 Schema」 |
| 新增 / 编辑推送渠道 | 弹框自带一份 scoped `.overlay/.sheet` 复制品 | 删掉复制品，改用 `glass.css` 的全局弹层；字段包进 `.sheet-body`，长表单不再顶到操作条 |
| 编辑模型 SQL | 卡片里左列表 + 右 textarea 上下拼 | 列表整宽；点模型名开 980px 弹框，SQL 用等宽字体铺满，底部「取消 / 保存 / 构建这个模型」 |

### 弹框里放什么（不是把整页表单搬进去）

- **任务弹框**：左栏「搬什么」（任务名、源/目标连接、主表、关联子表、过滤条件、同步模式、先删后写），右栏「什么时候跑」（调度 + cron 解释、涉及的数据量、失败怎么办）。关联子表按表名猜默认键（`VBAP/VBKD/VBPA/LIPS/VBRP → VBELN`、`PRCD_ELEMENTS → KNUMV`），猜错可改。
- **接口弹框**：左栏接口名/方法/SQL/自动识别出的入参，右栏输出列/限制/调用示例。**故意做成单列**：这个编辑器的占位符表、输出列胶囊、试跑结果天生是横向铺开的，硬分两栏会让「限制」四个字段挤成一行、curl 被切、底部按钮溢出 23px。单列后 body 需要纵向滚动（928 vs 639），这是有意的取舍——纵向滚动比横向滚动好。

### 三个只有真机上才暴露的问题

1. **全站缺 `.sheet-foot` 规则**：之前只有 `Notify.vue` 在自己的 `<style scoped>` 里写了，其它手写弹层的「取消/保存」是各自行内拼的，于是时左时右。现在收敛到 `glass.css`（`flex / justify-content:flex-end / gap:10px`）。
2. **浏览器原生复选框**在浅色玻璃上是一块突兀的蓝：全站改成 15px + `accent-color: var(--accent)`。
3. **编辑态主表显示空白**：表下拉只取前 300 条，编辑一个表名排在 300 名之后的旧任务时，主表为空、行数算成 0。修法是按表名单独查一次（`api.conns.tables(conn, schema, name, 5)`）并把「当前主表」补进下拉选项；行数拿不到时显示「未知 / 部分未知」，不再显示 0 行。

### 验收

| 检查 | 结果 |
|---|---|
| 真机新建任务（CDP 操作弹框） | `POST` 后 `id=275`、`tables=[VBAK→VBAK, all_columns, delete_before]`、`cron=*/15` —— 与表单一致，验证后已删 |
| 编辑预填 | 点「增量·BSEG」编辑，标题/任务名/主表均正确 |
| `check_dataapi_ui.py`（+6 条弹框断言） | PASS：`dialog=true`、圆角 28px、内容层 0 处 `backdrop-filter`、body 无横向溢出、底部有保存 |
| `check_jobs_ui` / `check_runs_ui` | PASS |
| `a11y_audit` / `style_audit` / `overlay_audit` | **55/0**、**59/0**、**73/0** |
| `ui_baseline --check` | 8/8 在阈值内 |
| 1280×800 | 两个弹框宽 980、无横向溢出、footer 内缩 23px |

效果图与实拍：`data/mock/api-dialog.png`、`data/mock/job-dialog.png`；可复跑的静态源 `data/mock/*.html` + `tools/mock_shot.py`（把 HTML 片段注入真实页面渲染，保证效果图和线上同源）。

### 一致性靠脚本守，不靠眼睛

`tools/check_dialogs_ui.py` 把 5 个配置弹框（连接 / 推送渠道 / 同步任务 / 数据接口 / 模型）挨个打开，断言：宽 980px、圆角 **28px**、内容层 **0 处 `backdrop-filter`**（禁止玻璃套玻璃）、body 与页面都 **0 横向溢出**、有副标题、底部至少两个操作按钮。建模台列表可能为空，脚本会先建一个 `d2x_dlg_probe` 临时模型再删。

另外两件这轮踩出来的事：

- 建模台在容器里可能显示「未就绪」：`GET /api/modeling/status` 里 `profiles:false` 是因为 `POST /api/modeling/init` **必须带 JSON body**，不带会返回 `Expected request with Content-Type: application/json`——而页面上的「重写 profiles」按钮走的是同一个接口，所以正常点一次就好。
- `/jobs/new` 现在是遗留路由（只用于点「列映射」进细粒度页面）。它的首屏会异步拉 schema/表清单，截图回归里天然抖动，已在 `ui_baseline.py` 里单独放宽并标成 SOFT，不再当硬门禁。

### 没搬进弹框的

「列映射 / 表清单」还在 `/jobs/:id` 整页——那是张表 + 每表 80 列的编辑矩阵，塞进弹框只会两头难受。弹框负责「这个任务搬什么、什么时候搬、失败怎么办」，细粒度列映射点「列映射」进原页面。

## 拆成多进程（2026-12-04）：一个镜像、五个服务

原来的形态是一个 `data2x` 进程干全部活。它的坏处不是「代码难读」，而是**故障会连坐**：
dbt 构建要起 Python 子进程、对外接口允许外部系统刷、推送要连外网——任何一个卡住，
「看任务列表、发一个运行」都跟着挂。所以拆，但**只拆该拆的**。

### 五个服务（同一个镜像，`DATA2X_SERVICE` 选起哪个）

| 服务 | 二进制 | 默认端口 | 职责 | 不做什么 |
|---|---|---|---|---|
| 控制面 | `data2x-control` | 8787 | 连接/任务/运行/队列/概览/对账/视图状态 + 前端静态资源 | 不搬数据、不发消息 |
| 执行器 | `data2x-executor` | 8791 | 只认 `job_id`，把数据搬过去（stream load） | 不对外暴露业务路由、不起定时器 |
| 通知 | `data2x-notify` | 8792 | 渠道/模板/发送记录 + 投递 | 不碰同步 |
| 对外接口 | `data2x-dataapi` | 8793 | `/open/*` + 接口定义/密钥/审计 | 不碰任务 |
| dbt 建模 | `data2x-modeling` | 8794 | `/api/modeling/*`、构建日志 | 不碰同步 |

**没拆的**：`data2x`（单体）二进制保留，用于单机/本地；140.59 已于 2026-12-24 迁到五服务 quadlet 拆分部署。
「控制中心」不是服务，是前端 SPA；Kafka 是基础设施；连接服务第一刀不拆
（`meta::` 被 17 个文件依赖，等库换 Postgres 时一起动）。

**按服务 feature 构建（2026-12-24）**：Cargo feature `svc_control / svc_executor /
svc_notify / svc_dataapi / svc_modeling` 各自圈定该服务需要的模块闭包（`api::*`、`engine::*`
分模块 `#[cfg(feature = ...)]`），`default = ["full"]` 是五者并集（单体/全量测试用）。
五个服务入口已拆成独立 Cargo package（`crates/data2x-control` 等），每个 crate 以
`default-features=false` 精确依赖 `data2x-server` 的 `svc_<role>`（业务实现仍在共享
`data2x-server` library，但入口/构建/发布单元已经分开）。拆分部署单独编译一个服务：

```bash
cargo build --release -p data2x-notify
```

五套 `cargo check -p data2x-<role>`（`cargo tree -e features` 可核对只启用自己的 svc feature）均已通过
（`cargo check --all-features --all-targets` 与默认 `cargo test --lib` 也通过）。
Dockerfile 的全量发布仍保留一次 `default=full` 构建：Docker 里把五个 feature 分别构建时
Cargo 会为每个 feature 集合各编一次共享库，实测 30m42s，比 all-features 一次构建慢得多，
所以没有改成默认逐个构建。需要只验证某个服务时用上面的单服务 cargo 命令即可；共享的
`api::health/auth/policy`、`state`、`db`、`meta`、`engine::{lease,doris,source,spool,...}`
仍会被多个服务编译——改到共享代码多个服务重编是正常依赖关系。只有被单一 feature
圈到的模块（例如 `api::modeling`）才只命中一个服务的编译单元；dataapi 的 key 校验已抽到
共享 `api::key_auth`，notify 调用已收口到 `notify_client`，control 不再因此编译两者实现。

**独立镜像发布流水线（2026-12-24）**：`Dockerfile` 新增 `BUILD_SERVICE` build arg（默认
`all` 全量不变）；传 `notify/executor/dataapi/modeling/control` 时只编该 feature 的 bin
（连带 sql 小工具），runtime 用目录 COPY 所以镜像里只有该服务二进制：

```bash
docker buildx build --load --build-arg BUILD_SERVICE=notify -t data2x:20261224-notify-crate .
# 本机已配置 140.59 凭据时，可一步构建并只更新 d2x-notify：
python docker/release_14059.py --skip-frontend --service notify --tag 20261224-notify-crate
```

`release_14059.py --service <role>` 只对指定服务 tag 构建（Dockerfile 内用 `-p data2x-<role>`，
sql example 用 `-p data2x-server --no-default-features`）；`deploy_14059.py --service <role>`
读取目标机现有 `d2x-<role>.container`，只改其中 `Image=` 并重启该 unit/等 healthy，
不改其它四个 unit、不重写 nginx。不要用 `--service` 去部署全量镜像，也不要用全量发布
去覆盖一个只含单服务二进制的 tag；两种 tag 要分开。`--service` 要求目标机已安装五服务
quadlet 拆分拓扑。跨服务通知已走 HTTP：executor 也需 `DATA2X_NOTIFY_URL=http://d2x-notify:8792`。

### 服务之间怎么调用

- 控制面 → 执行器：`POST /internal/sync/start`、`/internal/sync/group`，返回 `run_id` 就立刻回；
- 控制面 → 通知：`POST /internal/notify/run`、`/internal/notify/chain`；
- 全部内部端点要求 `x-d2x-token`（或 `Authorization: Bearer …`），**没有令牌一律 401**。
- 分工靠环境变量：`DATA2X_EXECUTOR_URL` 为空时 control 才本地执行；`DATA2X_NOTIFY_URL`
  为空时只有启用 `svc_notify` 的 full 单体会本地投递，拆分 control/executor 会记告警并
  跳过告警（部署中必须给它们配 URL）。同一份代码仍能单体跑或拆着跑。

| 变量 | 作用 | 默认 |
|---|---|---|
| `DATA2X_SERVICE` | 镜像里起哪个进程（all/control/executor/notify/dataapi/modeling） | `all` |
| `DATA2X_INTERNAL_TOKEN` | 服务间共享令牌，五个容器必须一致 | **无默认值**；必须显式提供 ≥32 字节高熵随机值（`openssl rand -hex 32`）；缺失/占位/过短/低熵拒绝启动 |
| `DATA2X_DEV_MODE` | 仅本机单进程 `all` 开发用：无令牌时生成一次性随机令牌（重启即换） | `0`；拆分部署不可用 |
| `DATA2X_EXECUTOR_URL` | 控制面把运行转给谁；空=本地执行 | 空 |
| `DATA2X_NOTIFY_URL` | 推送转给谁；空=仅 full 单体本地，拆分时需设置 | 空 |
| `DATA2X_ADDR` | 每个进程自己的监听地址 | 各 bin 内置 |
| `DATA2X_DEPS` | `/api/health/deps` 要探活的下游（`名字=地址` 逗号分隔） | 空（单体） |

### 怎么跑

```bash
# 单体：内部令牌必填（或仅本机开发显式 -e DATA2X_DEV_MODE=1）
docker run -d --name data2x -p 8787:8787 -v data2x-data:/data \
  -e DATA2X_INTERNAL_TOKEN="$(openssl rand -hex 32)" data2x:latest

# 拆分（一个镜像五个容器，只有 control 映射端口）；compose 要求先导出同一份令牌
export DATA2X_INTERNAL_TOKEN="$(openssl rand -hex 32)"
docker compose -f docker-compose.split.yml up -d
```

### 验收：`tools/e2e_services.py`

拆服务最容易出的问题不是编译不过，而是「每个进程都活着，但串起来跑不通」。
所以这个脚本不看探活，而是真的跑一遍闭环：**建连接 → 建任务 → 控制面发起运行（必须经执行器）
→ 数据落 Doris → 通知服务真的发到 webhook → 对外接口用 API Key 真的查到数**。

实跑结果（2026-12-04）：

```
① 路由隔离     每块功能只在它自己的进程里（control 的 /open 只是 SPA 兜底、executor 无业务路由）7/7
② 内部令牌     无令牌 401、带令牌 200、执行器拒绝不存在的任务                           3/3
③ 建连接/任务  走控制面                                                                 2/2
④ 发起运行     返回 run_id、发起是秒级（转给执行器不阻塞）、执行器真的执行并写表级记录    4/4
⑤ 通知         建渠道、内部投递 200、mock webhook 收到、消息里带任务名                    4/4
⑥ 对外接口     建接口、签 Key、无 Key 401、带 Key 查询                                    3/4（1 跳过）
⑦ 建模         无 dbt 环境时也能返回状态                                                 1/1
结果：29/32 通过，3 跳过，0 失败
```

跳过的 3 条全是同一原因：**Doris 的 BE 不在**（`show backends` 里 `Alive=false`，
扫表报 `No backend available as scan node`，8040/9060 端口都不通）。这属于环境故障，
不是拆分方案的问题，所以脚本会先探「表能不能真扫」，探不到就 SKIP 并打印这次运行的真实状态。
Doris 恢复后重跑同一条命令即可补齐。

### 踩过的坑

- **子进程 env 被整体替换**：`subprocess.Popen(env={...})` 会丢掉 `SystemRoot`，Windows 上
  子进程 Winsock 初始化失败，bind 报 `(os error 10106)`——看起来像端口问题，其实是环境问题。
  脚本改成 `{**os.environ, **env}`。
- **health 不能当令牌校验的靶子**：`/internal/health` 故意不设门（给探活用），
  验令牌要打真正有副作用的 `/internal/sync/start`。
- **SPA 兜底会吃掉 404**：控制面挂了静态兜底，任何未知路径都回 `index.html`（200/HTML），
  所以「这个接口在不在这里」不能只看状态码，得看返回体是不是 HTML。

### 登录、增量语义、语义层与质量门禁（2026-12-05，v0.8.0）

这一版补的是「平台该有、但一直没做」的四块：**谁能用**、**怎么选同步方式**、**指标从哪来**、
**数据对不对**。审计（谁在什么时候改了什么）按需求暂时不做。

### 1. 登录与用户（当前实现；2026-12-15 安全整改后已取代 v0.8 旧描述）

- 首次启动且用户表为空时创建管理员 `admin`：初始口令优先取 `DATA2X_ADMIN_PASSWORD`；**显式设置时先做
  强口令校验**（trim 后 12–256 字符、按新设口令规则校验；弱口令/占位值会直接拒绝启动且不建号）；
  未设置且认证开启时随机生成 20 位 hex **只在本次启动日志（WARN）打印一次**；只有 `DATA2X_AUTH=off`
  的本地兜底才是 `admin/admin`。拆分部署首次启动并发调用 `ensure_admin` 幂等（`ON CONFLICT DO NOTHING`，
  只保留一个 admin；未入库的随机口令不打印）。首次登录后请立刻改密，生产禁止保留默认口令。
- 口令存储：PBKDF2-HMAC-SHA256，10 万次迭代，格式 `pbkdf2-sha256$<迭代>$<盐 hex>$<摘要 hex>`。
  新设口令（新建用户、改密、管理员重置）必须 **12–256 个字符**，且不含常见弱口令片段、不是
  纯重复/周期重复、不含 4 位连续升/降序字母数字、不含账号名（≥3 字符）；口令明文不写日志、
  不进响应。策略只约束「新设」，老库里的 `admin/admin` 仍能登录以兼容升级，但改密必须满足新策略。
- 登录失败统一返回 **401** `{"error":"账号或口令不对"}`（不区分账号不存在/口令错，防枚举）；
  停用账号仅在口令正确时才返回 403 `账号已停用`。同一 TCP 对端 IP + 去空白小写账号名，
  **15 分钟内连续失败 5 次 → 锁定 15 分钟**，之后返回 **429** + `Retry-After`（成功登录清零；
  进程内内存计数，重启/多副本不共享；不采信 `X-Forwarded-For`/`X-Real-IP`）。
- 会话：登录后发 `d2x_session` Cookie（`HttpOnly; SameSite=Lax; Path=/`，默认 168 小时，
  `DATA2X_SESSION_HOURS` 与服务端 `expires_at` 共享 clamp **1–2160** 小时）+ 同值 token，
  也接受 `Authorization: Bearer <token>`（脚本/DataAPI 调用用）；会话存 SQLite，重启不掉线。
  `DATA2X_COOKIE_SECURE=on|1|true` 时登录/续期 Cookie 与登出清 Cookie 均带 `Secure`；裸二进制默认 `off`，
  仓库内生产 `docker-compose.yml` / `docker-compose.split.yml` 与 quadlet control 已默认 `on`，
  `docker-compose.dev.yml` 显式 `off`；不读取 `X-Forwarded-Proto`，自建 HTTPS 反代部署请显式开启
  （详见部署文档）。
- **集中授权（默认拒绝）**：`api::auth::guard` 用 `MatchedPath`（不是原始 URI）查
  `api::policy` 的 178 条 `(method, path)` 策略并校验角色；未登记的 `/api` 路由连 admin 也 **403**，
  未登录返回 401 且不泄露路由是否存在。非 `/api` 的 `/open/*`、`/mcp`、`/internal/*`、`/metrics`
  走各自机制。角色矩阵：`admin` 全部；`editor` 可读任务/运行/概览/链路等 14 条只读 GET
  （写操作仍 admin）；`viewer` 只能访问自助接口与 `/api/metrics` 三条（handler 内再按表级授权
  与列脱敏判定）；`admin` 独占用户/连接/密钥/DataAPI/通知/备份/模型等 141 条敏感接口。
  关键写接口 handler 内仍保留 `require_admin` 作为第二道闸（双闸）。
- 环境变量：`DATA2X_AUTH=off` **整体旁路认证与角色授权**（仅本机开发/迁移期，生产禁用），
  `DATA2X_SESSION_HOURS` 改有效期，`DATA2X_COOKIE_SECURE` 控 Secure。完整矩阵与威胁模型见
  `docs/security-rbac.md`、`docs/security-auth-hardening.md`。

> 2026-12-15 安全整改后：`/api/keys*`、`/api/dataapis*` 仅 admin（handler 内 `require_admin` +
> 集中策略双闸）；`/open`、`/open/openapi.json` 要 API Key 且 `_catalog` scope；`/open/{name}` 仍按
> Key 的 `apis` 精确匹配。详见上文「鉴权与安全边界」。

接口：`POST /api/auth/login|logout`、`GET /api/auth/me`、`POST /api/auth/password`、
`GET|POST /api/users`、`PUT|DELETE /api/users/{id}`。

> 说明：本节以下 2026-12-05/09 的「v0.8 / v0.9」文字是当时发布记录，其中「默认 admin/admin」
> 「角色只用于用户管理」等说法已被 2026-12-15 安全整改取代，仅作演进参考。

### 2. 增量语义：策略自动推荐 + 历史回填

「这张表该用哪种同步方式」以前靠人记，现在有确定性规则（`engine::incremental::suggest`）：

| 源表特征 | 推荐 | 条件模板 | 读并发 |
| --- | --- | --- | --- |
| 有日期列（BUDAT/ERDAT/AEDAT…） | `timestamp` 时间戳增量 | `"ERDAT" >= :since_date` | 大于 200 万行时 4，否则 2 |
| 无日期列、有年度列（GJAHR/RYEAR/POPER/MJAHR…） | `year_slice` 按年度切片整表 | 整表，按年度切片并行 | 4 |
| 都没有 | `full` 整表快照（靠主键幂等覆盖 + spool 续传） | 整表 | 大于 100 万行时 4 |

`GET /api/advice/strategy?conn_id=1&schema=SAPHANADB&table=VBAK` 直接返回
`{mode, date_column, slice_column, readers, where_condition, params, reasons}`，
前端可以拿它预填任务表单；`reasons` 是给人看的判断依据，不是装饰。

并发切片的实现也顺手通用了：以前只认 `GJAHR/RYEAR/POPER`，现在还会退到
「日期列的前 4 位」（SAP 的 DATS 是 `YYYYMMDD` 字符串，`SUBSTR(col,1,4)` 就是年），
字符列和真正的 DATE/TIMESTAMP 都支持。这样 MATDOC（BUDAT）、BKPF（BUDAT）这类
没有 GJAHR 的大表也能并行读。

**历史回填**（`engine::backfill`）：把「2019-01-01 到今天」按 `step_days` 切段，
逐段提交同一个任务，每段跑完把进度写 `backfill.cursor`。

- `POST /api/backfill {job_id, from_date, to_date, step_days}`、`GET /api/backfill`、
  `GET /api/backfill/{id}`、`DELETE /api/backfill/{id}`（只是打取消标记，驱动循环下一次轮询收手）。
- 段语义是**左闭右开**：参数 `:since`/`:since_date`/`:until`/`:until_date`，
  相邻两段既不重复也不漏；任务 WHERE 里用这几个占位符即可。
- 进程重启不会丢进度：`boot` 时 `resume_all` 把 `pending/running` 的单子接上。
- 遇到「任务正被定时调度占用」会等 20 秒重试，不会把整张回填单判失败；
  某一段运行失败则停在原地（修好后重新提交会从该日期继续）。

### 3. 数据质量门禁

`quality_check` 定义断言，`quality_result` 存每次结果；同步成功后
`runner` 自动调 `quality::run_for_job`（失败只往运行里追加提示，不改运行状态）。

支持 5 种断言：`row_count`（行数区间）、`not_null`、`unique`（多列分组重复数）、
`accepted_values`、`freshness`（`MAX(日期列)` 距今不超过 N 天）。
`severity=error` 且不通过时，运行消息里会追加「;质量门禁未通过」，事件流里也有一条 error。

接口：`/api/quality/checks`（CRUD）、`POST /api/quality/checks/{id}/run`、
`GET /api/quality/results`、`GET /api/quality/summary`。

### 4. 语义层：指标 + 血缘

- 指标 = 一张 Doris 表 + 聚合表达式 + 维度 + 时间列，例如
  `SUM(金额)` over `dwd_sales`，维度 `["VBELN"]`，时间列 `ERDAT`。
- `POST /api/metrics/{id}/query` 生成 SQL 并执行，返回 `{sql, columns, rows, ms}`；
  `GET /api/metrics/{id}/sql` 只生成不执行；`POST /api/metrics/preview` 给前端试算。
- SQL 里**标识符一律反引号**：Doris 把双引号当字符串字面量，`WHERE "MANDT"='800'`
  会静默返回 0 行（实测 656,328 行 → 0 行），这是踩过的坑。
- 血缘：读 dbt 的 `target/manifest.json`，把 `sources → models` 的 `depends_on`
  变成有向图，并把指标挂到对应模型上。没构建过 dbt 项目时返回 `hint` 而不是 500。

### 5. 告警补强：钉钉 / 飞书 / SLA

- 通知渠道白名单加了 `dingtalk`（`msgtype=text`，支持 `atMobiles`/`@all`）与
  `feishu`（`msg_type=text`）。SMTP 邮件没做——没有可用的发信凭据，等有了再加。
- 任务新增两个字段：`sla_minutes`（>0 才检查）、`alert_after_fails`（默认 3）。
  调度器每轮检查：RUNNING 超过 SLA 发一次告警（`run_event` 里有 `SLA 超时` 前缀去重）；
  最近 N 次全失败发一次「连续失败」告警。异常只 warn，不中断调度。

### 6. 环境变量（本次新增）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DATA2X_AUTH` | `on` | `off/0/false/no` 关闭登录校验 |
| `DATA2X_ADMIN_PASSWORD` | 空 | 首次启动建 admin 账号时的初始口令；显式设置必须通过强口令校验（不合规拒绝启动）；不设且认证开启则随机生成并只在日志打印一次 |
| `DATA2X_SESSION_HOURS` | `168` | 会话有效期（小时） |
| `DATA2X_READERS` | `4` | 整表同步的并发读线程数（1–8） |
| `DATA2X_SPOOL` | `on` | `0` 关闭落盘缓冲 |
| `DATA2X_SPOOL_DIR` | `<data>/spool` | 落盘目录 |
| `DATA2X_SPOOL_MAX_MB` | `4096` | 盘上分片高水位（背压） |

### 7. 上线注意

- 老库升级是自动的：`db::init` 建新表，`ensure_columns` 给 `job` 补两列，不用手工迁移。
- 首次建号：认证开启时若没设 `DATA2X_ADMIN_PASSWORD`，会自动生成随机口令并只在启动日志里打印一次
  （`data/logs/*.log`）；登录后请立刻改密：`POST /api/auth/password` 或界面右上角。
  若显式设置了弱 `DATA2X_ADMIN_PASSWORD`，首次启动会校验失败退出（先改成强口令再启动）。
- 老库已有账号时 `ensure_admin` 不会重置口令；升级前就存在 `admin/admin` 的库，仍需手工改密。
- 如果前端还没重新构建（`web/dist` 是旧的），页面上不会出现登录框，但后端已经在拦——
  这时所有 API 都会 401。先 `cd web && npm run build` 再打镜像。

## 离线构建镜像与 140.59 发布（2026-12-05，v0.8.0）

标准 `docker build`（`Dockerfile`）在正常网络下是首选：apt 装 git/tzdata、pip 装 dbt、cargo 编 6 个二进制，全程约 12 分钟。**2026-12-05 凌晨这次构建撞上了本机网络问题**，因此补了一条离线通道。

### 现象与根因（为什么换了做法）

| 现象 | 根因 |
| --- | --- |
| `cargo` 报 `failed to get aes-gcm … SSL connect error` | `index.crates.io` 的 IPv6 记录不可达；宿主机 `curl -4` 正常、默认（IPv6 优先级）超时，容器里同理 |
| `apt-get update` 报 `502 Bad Gateway [IP: 146.75.46.132 80]` | Docker Desktop 的代理（`HTTP Proxy: http.docker.internal:3128`，继承 Windows 系统代理 `127.0.0.1:7897`）对 `deb.debian.org` 返回 502；宿主机直连是 200 |
| `docker save` 出来的 `data2x-*.tar` 让构建上下文涨到 615 MB | 镜像包落在仓库根目录，`.dockerignore` 只排除了 `data/` |

### 处置

1. `.dockerignore` 加 `*.tar`；`docker/release_14059.py` 把镜像包改到 `data/` 下（那里已被忽略），清理旧包时路径也一起修正。
2. 构建脚本加 `--add-host`，把 `index.crates.io` / `deb.debian.org` / `security.debian.org` 钉到 IPv4（`data/build_080.ps1` 与 `release_14059.py` 都已加）。这只是缓解，代理 502 时 apt 阶段仍过不去。
3. **离线覆盖构建（本次实际用的路径）**：`docker/build_linux.sh` + `docker/Dockerfile.overlay`
   - 用本机已有的 `rust:1-bookworm`，挂载宿主 `~/.cargo/registry` 与 `~/.cargo/git`，`CARGO_NET_OFFLINE=true` 离线编出 6 个 Linux 二进制（362 个 crate，约 20 分钟）；
   - `Dockerfile.overlay` 以 `data2x:0.7.1` 为 base（复用 debian 运行时 + dbt venv + entrypoint），只 `COPY` 新二进制、`web/dist`、`tools`，**不碰 apt/pip**；
   - 产物仍是 `data2x:0.8.0`，大小 876 MB（与 0.7.1 相同）。
4. `release_14059.py` 新增 `--no-build`：`docker save` → SFTP → `podman load` → quadlet 重启 这条链路不变，但跳过 buildx。

```bash
# 标准路径（网络正常时）
C:/Python313/python.exe docker/release_14059.py --tag 0.9.0

# 离线路径（代理/镜像源不可用时）
bash docker/build_linux.sh                                  # 编二进制 + 叠加镜像
C:/Python313/python.exe docker/release_14059.py --tag 0.9.0 --no-build --skip-frontend
```

### v0.8.0 上线记录

- 部署：2026-12-05 05:47，容器 `data2x:0.8.0` healthy，`/data/data2x` 卷保留（151 任务 / 12 启用 / 17 个 Doris MV）。
- 验收：`/api/health` → `{"version":"0.8.0","db":"ok"}`；未登录 `/api/jobs` → 401；`admin/admin` 登录成功；`/api/health/deps` → `mode=all-in-one`；`/api/metrics`、`/api/quality/checks`、`/api/lineage`、`/api/backfill`、`/api/users` 均 200；重启后 run #2020–2024 全 SUCCEEDED；前端 `index-DJIkjNCl.js` 已含登录页。
- 上线后请立刻改 admin 口令（`POST /api/auth/password`）；临时关闭鉴权用 `DATA2X_AUTH=off`。
- 本机四门禁：`cargo fmt --check` 干净、`clippy -D warnings` 0、`cargo test -p data2x-server --lib` **77 passed**、`tools/smoke_v080.py` **13/13**。

## v0.9.0：登录、可观测、备份、DAG、权限、目录、网关（2026-12-05）

这一版补的是「能不能交给别人用」的差事，不是新同步能力。设计底稿和逐项验收口径在
[`docs/CHANGES_V090.md`](docs/CHANGES_V090.md)，这里只记结论和运维要知道的事。

| 能力 | 入口 | 要点 |
| --- | --- | --- |
| 登录 / RBAC | `/api/auth/*`、`/api/users*` | admin / editor / viewer 三角色；PBKDF2-SHA256 100,000 次，格式 `pbkdf2-sha256$iters$salt$dk`；会话 Cookie `d2x_session`（HttpOnly、SameSite=Lax、默认 7 天） |
| 轻量可观测 | `/api/stats/*`、`/metrics` | 每分钟采 10 个指标写 SQLite（`stat_sample`），每小时归档（`stat_hour`），内存里算 p95；`/metrics` 同时输出 Prometheus 文本格式，但**不部署 Prometheus** |
| 告警规则 | `/api/stats/rules` | 指标 + 比较符 + 阈值 + 持续时长 + 冷却，触发走已有通知渠道 |
| 备份 | `/api/system/backup*` | `VACUUM INTO` 在线快照（含 `.d2xkey`），`PRAGMA integrity_check` 校验；每日 02:30 自动，普通留 14 份、每月 1 号留 3 份 |
| 任务依赖 | `/api/jobs/{id}/deps`、`/api/job-graph` | 上游最近一次 SUCCEEDED 且未超回看窗口才跑；改依赖时全图查环并给出环路径 |
| 表级权限 / 列脱敏 | `/api/perms*` | viewer 默认拒绝、必须显式授权；脱敏 5 种模式（full / phone / id / amount / hash），全部按字符切、不按字节 |
| 资产目录 | `/api/catalog*` | 从 `job_table` 反推 ODS/DWD/DWS/ADS 分层，人工补负责人/敏感级/描述；刷新只补空值，不覆盖人工内容 |
| 服务网关 | `/api/keys*`、`/open/{name}` | 每把 Key 可设 QPS（令牌桶）与日配额，超限 429 + `Retry-After`，用量按天记 `api_quota` |

**为什么不用 Prometheus + Grafana**（这是本版最需要解释的取舍）：140.57 只有 4 核 / 16 GB，BE 已经要
10.75 GB、FE 4 GB，再起 Prometheus（常驻 200–400 MB + TSDB 磁盘）和 Grafana（100–200 MB）不划算，而且
「一天几百个采样点」这种量级用 SQLite 一张表就够。所以：**采集自己写、展示走已有前端、格式兼容 `/metrics`**。
哪天要接企业级监控，把 `/metrics` 挂到现成 Prometheus 上即可，代码不用改。

**做了什么、没做什么**（避免误判范围）：

- 做了：登录、会话、改口令、用户管理、审计之外的全部治理件、SLA 告警、连续失败告警、飞书/钉钉渠道。
- 没做：审计日志（用户明确不做）、CDC、多 BE、分布式限流、SMTP（没有凭据）、行列级权限（只到表级 + 列脱敏）。

关键约定：

1. **关认证**：`DATA2X_AUTH=off` 让守卫整体放行（本地调试、`tools/style_audit.py`、发布钩子用）。
   生产不要关，关掉等于所有接口裸奔。
2. **初始口令**：首次启动且用户表为空时建 `admin`，口令取 `DATA2X_ADMIN_PASSWORD`；未设置且认证开启时
   随机生成并只在启动日志打印一次；只有 `DATA2X_AUTH=off` 的本地兜底才是 `admin/admin`。
   **上线第一件事仍是改口令**。
3. **会话时长**：`DATA2X_SESSION_HOURS`，默认 168。
4. **备份目录**：与 `DATA2X_DB` 同级的 `backups/`；下载走 `/api/system/backup/{name}`，名字白名单校验，
   拒绝对 `..` 的穿越。
5. **脱敏是展示层**：只作用于「指标查询」这类走 API 的读取；直接连 Doris 的账号不受它约束。

冒烟脚本（只依赖标准库，可直接对线上跑）：

```bash
python tools/smoke_v090.py --base http://192.168.140.59:8787
# 39 条断言：未登录 401、health/metrics 免登录、登录、可观测、备份（含穿越拒绝）、DAG（含自依赖拒绝）、
#            权限、目录、Key 的 QPS/配额、viewer 被拦、原有能力不回归
```

## v0.10.0：数据健康（巡检 / 契约告警 / 变更影响，2026-12-05）

起因：12-05 我把 `VBAK` 换成 `GJAHR` 分区表（基表 schema change），引用它的分区 MV
`ZTBI_FICO_BILLING_ALL_OPT` 当场变 `SCHEMA_CHANGE` 且 Doris 不会自愈；它每 30 分钟失败一次、
持续 8 小时，平台一条告警都没发 —— 因为控制面只监控「自己发起的 run」，Doris 内部 17 个 MV 作业
完全在监控面之外。BSEG 少 4,670 万行也是手写脚本对账才发现。v0.10.0 补三件事。

### 1. 巡检（每 15 分钟一轮，`DATA2X_HEALTH_SECS` 可调）

| 对象 | 采集 | 判红 / 黄 |
| --- | --- | --- |
| Doris 物化视图（自动发现，无需配置） | `mv_infos()` 的 `State`/`RefreshState`、`tasks("type"="mv")` 聚合最近成功与近 1 小时失败数、`COUNT(*)` | `State != NORMAL` 必红；1 小时失败 ≥2 红、单次黄；最近成功超 3 小时红 |
| 同步目标表（契约驱动） | `COUNT(*)`、可选主键去重行数、`MAX(date_col)`，或「最近一次成功运行」代理 | 空表红（有任务在跑时黄）、滞后超限红、与源端差 >5% 红 / >1% 黄、行数环比暴跌黄 |

样本落 `data_health`（保留 90 天），列表取每对象最新一行；红/黄变化写 `health_alert` 并推送，
同对象 30 分钟冷却。接口：`/api/datahealth/{overview,objects,history,contracts,sample,seed}`。

### 2. 数据契约（`data_contract`）

给表定阈值：`max_lag_secs` 滞后上限、`row_delta_pct` 环比允许跌幅（全量重载期间自动跳过）、
`src_conn_id/src_tbl` 可选源端对账（超 1%/5% 判黄/红）、`key_cols` 可选主键去重行数。

`POST /api/datahealth/seed` 会按**启用中任务的写目标表**自动生成一批契约：
日期列按 `ERDAT/AEDAT/FKDAT/BUDAT/...` 优先级挑，挑不到就用「最近一次成功运行」当新鲜度代理。
默认滞后 36 小时、环比 30%，可在页面上改。

### 3. 变更影响（`GET /api/impact?schema=&table=`）

改表之前查「会打断谁」：返回 `{mvs, partitioned_mvs, jobs, risk, advice}`。
风险：命中**分区 MV** → `critical`（基表 schema change → MV 变 `SCHEMA_CHANGE`、不自愈），
普通 MV → `high`，只有任务写 → `medium`，无依赖 → `low`。
这是 12-05 事故唯一能提前拦住的地方 —— 当时改 `VBAK` 前没人问过「谁引用它」。

### 界面

侧栏新增「数据健康」：5 张 KPI（异常/注意/正常/巡检对象/最近巡检）、对象列表（状态、行数、新鲜度、
说明，点行展开 24h 行数走势）、「变更影响」查询卡、「数据契约」列表与编辑抽屉。

### 实测（2026-12-05 本机 + 140.59）

- 本机 8790（`data/_h1` 库）：`POST /api/datahealth/sample` → `sampled=18`（17 个 MV + 1 张表）；
  `overview` → `counts={green:17, red:1, tables:1}`，红的是 `ZTBI_SD_CUSTOMERBALANCE`（「近 1 小时失败 2 次」）。
- `/api/impact?schema=warehouses&table=VBAK` → 5 个 MV（`BILLING_ALL_OPT`/`SALES_ALL_OPT`/`POSTING_OPT`/
  `CUSTOMERBALANCE`/`SOPRICING`）+ 3 个任务（#97/#113/#179），`risk=high`。
- 页面 CDP 断言 20 项全过（`tools/check_health_ui.py`：KPI 5 卡、列表含 MV、状态 pill、
  变更影响返回风险与建议、立即巡检成功、无 console error）。
- 门禁：`cargo fmt` / `clippy -D warnings` / `cargo test -p data2x-server --lib` **121 passed**。

### 明确没做

- 列级质量断言的**定时**调度（v0.9.0 的 `/api/quality` 仍可手动或任务后跑，但没按表定时跑）
- 异常检测算法（季节性/突变点）——先用「阈值 + 环比」这种看得懂、好排障的规则
- 阈值自动学习（`seed` 只给保守默认值，要人调）
- 巡检不扫 HANA 源端全表行数（只在对账契约里配了才查，避免每 15 分钟打生产库）

## v0.11.0：断言定时调度与异常检测（2026-12-05）

v0.10.0 让平台「看得见」数据和 MV 的状态；v0.11.0 补上「**主动发现问题**」的两块。

### 1. 质量断言可以定时跑

`quality_check` 新增 `interval_mins`（0 = 只在任务跑完后执行；>=5 = 每隔多少分钟自动跑）
与 `last_run_ts`。调度器每 15 秒看一眼，到点就执行，**不依赖任务有没有更新数据**。

```bash
# 每 30 分钟检查一次 VBAK 行数
curl -X POST http://127.0.0.1:8787/api/quality/checks -H 'content-type: application/json' \
  -d '{"name":"VBAK 行数","kind":"row_count","table_name":"VBAK","params":{"min":1},"severity":"warn","enabled":true,"interval_mins":30}'
```

- 只在「由好变坏」时推送一次（对比 `quality_result` 上一条），持续失败不刷屏。
- 最小 5 分钟：断言要查 Doris，太密会把库打满。

### 2. 异常检测（停更 / 突刺 / 漂移）

对 `data_health` 里已经采到的序列（行数、新鲜度）做稳健统计，不引入 Prometheus 或时序库：

| 方法 | 抓什么 | 判据 |
| --- | --- | --- |
| `flatline` | 同步停了 / 表被清空没写回 | 连续 >=4 次巡检行数完全相同（非 0） |
| `mad` | 单点突刺 | `\|x-median\| / (1.4826*MAD) > 3.5`，>6 升 error |
| `cusum` | 慢性漂移 | 双侧累积和 > 5（k=0.5），抓「每天涨一点」 |

判据里有两个业务护栏（首轮上线踩出来的）：行数变化必须 **>=2%**（新鲜度 10%）才报，
否则大表涨 0.0002% 也会被判漂移；flatline 只对**同步表**生效且要求「历史上变过」或
「最近 36 小时同步过」——物化视图基表不变时行数不动是常态，不算停更。
单轮最多推送 5 条，其余只落库在页面看。

接口：`GET /api/anomalies`、`GET /api/anomalies/summary`、`POST /api/anomalies/scan`。
定时每小时扫一次（`DATA2X_ANOM_SECS` 可覆盖），窗口 `DATA2X_ANOM_HOURS` 默认 24h，
至少 8 个点才下结论，同一对象 2 小时内只记一条，只有 error 推送企业微信。

页面：「数据健康」→「异常检测」区（统计 chips + 异常列表 + 立即扫描）；
质量断言表单新增「定时执行（分钟）」字段。

### 3. 新增表与验证

- 新表：`data_anomaly`；`quality_check` 新增 `interval_mins` / `last_run_ts`。
- 门禁：`cargo fmt` 干净、clippy `-D warnings` 0 警告、`cargo test --lib` **130 passed**。
- 本机端到端：定时断言 10 秒内自动执行并写 `quality_result`（VBAK 699,826 行）；
  合成序列（尾部突刺 / 连续停更）`scan` 返回 `found=2`，判定 `mad/error` 与 `flatline/warn`。
- 细节见 `docs/CHANGES_V0110.md`。

## v0.12：物化视图回归 Doris 原生调度、并搬进界面（2026-12-08）

上一版为了让 MV「每小时一次」，用的是「主机 cron + 暂停 Doris 原生作业」：
调度跑到主机 crontab 上，DATA2X 里看不到任务、过程和日志，也没法管理；换机器或重装就丢。

根因是我把 Doris 语法用错了（漏了 `REFRESH`）：

```sql
-- ✗ 之前报 mismatched input 'ON'
ALTER MATERIALIZED VIEW `warehouses`.`X` ON SCHEDULE EVERY 1 HOUR;
-- ✓ 正确，且会把 PAUSED 的作业一起拉回 RUNNING（4.1.5 实测）
ALTER MATERIALIZED VIEW `warehouses`.`X` REFRESH AUTO ON SCHEDULE EVERY 1 HOUR;
```

现状：

- **17 个 MV 全部回到 Doris 原生调度**，`jobs('type'='mv')` = 17 × `RUNNING / EVERY 1 HOUR`；
- 主机 cron `/etc/cron.d/d2x-mv-hourly` 已停用（移到 `/root/d2x-mv-hourly.disabled`），脚本保留作应急；
- DATA2X 不跑 MV 调度，只做代理与展示——DATA2X 停机不影响 MV 刷新。

新增接口（`crates/data2x-server/src/api/mv.rs`）：

| 方法 | 路径 | 作用 |
|---|---|---|
| POST | `/api/mv/{name}/refresh?db=warehouses` | 立刻刷新，body `{"mode":"auto"}` 或 `complete` |
| POST | `/api/mv/{name}/pause` · `/resume` | 暂停 / 恢复自动刷新 |
| PUT | `/api/mv/{name}/schedule` | `{"every_minutes":60}` 或 `{"every":"2 HOUR"}`，5 分钟 ~ 7 天 |
| GET | `/api/mv/{name}/tasks?hours=168&limit=50` | 刷新历史（状态/模式/耗时/分区/错误/QueryId） |

新增页面「物化视图」（`web/src/views/Mv.vue`，路由 `/mv`）：5 张 KPI、每行可改调度间隔、
刷新、暂停/恢复、打开历史抽屉；30 秒轮询（后端有 20 秒快照缓存）。
`viewer` 角色对这些动作一律 403。

顺带修掉一个用户管理 bug：`DELETE /api/users/{id}` 原来无论删谁都会检查「至少保留一个管理员」，
而线上只有一个 admin → 任何用户都删不掉；现在只有删的对象是 admin 时才检查。

## v0.12.3：异常检测误报修复（2026-12-08）

企业微信曾每小时推一条「【数据异常】KNVP / freshness_secs / cusum / 过去 100 个点向下持续漂移」。
KNVP 当时每小时都同步成功、新鲜度 175 秒（3 分钟前刚写入），这是**变好**，属于误报。

### 根因

| # | 问题 | 说明 |
|---|------|------|
| 1 | 方向判反 | `freshness_secs` 越小越好；CUSUM 分支把「变大=变旧」屏蔽了，反而报「变小=变勤」 |
| 2 | 基线被阶跃污染 | 窗口 24h 跨过「12-05 给 KNVP 加 cron」这个阶跃，中位数还停在 162,361 秒（≈1.88 天），每小时重算出巨大负向累积和 |
| 3 | flatline 误判 | 全量覆盖型任务每小时重灌同一批行，行数不变是正常的 |

### 修复（`engine/anomaly.rs`）

1. **新鲜度不再做统计检测** —— 它是锯齿波（每小时在 0 和 3600+ 之间跳），基线中位数无意义；
   新鲜度过期交给数据健康模块的契约滞后 `max_lag_secs`（确定性判据）。统计检测只保留「行数」。
2. **flatline 只在数据确实不新时判**：`kind == "table" && fresh_stale`（freshness ≥ 36h 或未知）。
3. **基线重锚**：报过一次之后，只用「报警之后」的采样点做基线（`last_anomaly_at`），
   避免一次阶跃残留好几天、每小时重复报。
4. **CUSUM 方向以 `cur > med` 判定**，不再看两侧累积和谁大。

### 验证

- 新增两个单测（改善不报 / 变旧要报），全量 **135 passed**；fmt/clippy 干净。
- 清理历史误报 106 条（`freshness_secs` 22 + `flatline` 84）。
- 线上：`POST /api/anomalies/scan` → `{"found":0}`；`/api/datahealth/overview` → 21 绿 / 0 黄 / 0 红。

### 清理数据库的坑（记录在案）

清历史误报时，**带着旧的 `data2x.db-wal` / `-shm` 把库换回去**会让 SQLite 重启时拿旧 WAL
往新文件重放，报 `database disk image is malformed`。正确姿势：停机 → 删 wal/shm →
`VACUUM INTO` 重建（顺带修 freelist 和索引）→ 上传 → `chown 100000:100000` → 启动。
`tools/clean_anomalies.py` 已按这个顺序改写。

## 还没做的（第二阶段，等用户拍板）

- 库从 SQLite 换 Postgres（多执行器、多机才需要；现在是单写者 + `busy_timeout`）；
- `Gate`/`running` 从进程内改成跨进程（advisory lock）；
- Kafka/对象存储做「HANA 只读一次」的批级水位（`data/ARCH_KAFKA_MICROSERVICE_PLAN.md`）；
- 网关（nginx/静态托管 + 按前缀转发），现在控制面兼任入口。

## 健康检查与服务自愈（2026-12-04）

### `/api/health` 不再是「进程活着」

以前它是 `get(|| async { json!({"ok": true}) })`——进程活着就绿。但 SQLite 被写锁占死、
库文件所在盘写满、WAL 损坏时，进程照样活着、所有接口都在报错，编排层看到的却是健康，
于是既不重启也不告警。现在它做一次真查询：

```bash
curl -s http://127.0.0.1:8787/api/health
{"ok":true,"name":"data2x","version":"0.1.0","role":"all","db":"ok"}
```

- `SELECT 1` 外面套 **2 秒超时**：库被写锁占住时会一直等到 `busy_timeout`（10 秒），
  探活不能等那么久；超时判不健康。
- 不健康时返回 **503**（`SERVICE_UNAVAILABLE`），`db` 字段给原因
  （`error: 查询失败…` / `error: 查询超时（>2s，库可能被写锁占住）`）。

### `/api/health/deps`：控制面绿不代表系统可用

拆分部署后控制面自己不搬数据，它的可用性取决于四个下游。这个端点**并发**打每个下游的
`/api/health`（各自 1.5 秒超时），汇总成一个总状态：

```bash
curl -s http://127.0.0.1:8787/api/health/deps
{"ok":false,"role":"control","db":"ok",
 "deps":[{"name":"executor","url":"http://d2x-executor:8791","ok":true,"status":200},
         {"name":"dataapi","url":"http://d2x-dataapi:8793","ok":false,
          "error":"error sending request for url (http://d2x-dataapi:8793/api/health)"}]}
```

配置来源是 `DATA2X_DEPS`（`名字=地址` 逗号分隔，也接受裸 URL，名字取主机名）：

```bash
DATA2X_DEPS=executor=http://d2x-executor:8791,notify=http://d2x-notify:8792,\
dataapi=http://d2x-dataapi:8793,modeling=http://d2x-modeling:8794
```

`DATA2X_EXECUTOR_URL` / `DATA2X_NOTIFY_URL` 会自动并入（不用写两遍）。单体模式两个变量都为空，
`deps` 是空数组、`mode` 为 `all-in-one`——「没有外部依赖」本身就是一个合法状态。

### 一个服务崩了会自动重启吗

**会重启「进程退出」，但重启不了「进程假死」**——这是两件不同的事：

| 场景 | 单容器（140.59 现状） | 拆分（quadlet） |
|---|---|---|
| 进程 panic / OOM 退出 | `Restart=always` → systemd 数秒内重新 `podman run` | 同上，只重启崩掉的那个 |
| 进程卡死但仍占着端口 | 健康检查只会把它标成 `unhealthy`，**不会重启** | `HealthOnFailure=restart` → 连续 3 次探活失败后 Podman 主动重启 |
| 机器重启 | quadlet `WantedBy=multi-user.target` 开机自启 | 同左，`systemctl start d2x.target` 一组起 |
| 重启后遗留的 RUNNING | `boot.rs::reconcile_orphan_runs` 标成 `FAILED`（消息「服务进程在运行中被终止…」） | 同左 |

`HealthOnFailure=` 要 **Podman ≥ 4.5**（140.59 是 5.6，支持）。Docker Compose 没有等价开关：
`restart: unless-stopped` 只处理退出，假死得另挂 autoheal 容器。

拆分部署的生产单元在 `docker/quadlet/`：`d2x.target` + 五个 `.container` + 一个 `.network`，
安装步骤、验证命令、崩溃影响表见 `docker/quadlet/README.md`。

**拆分入口（140.59）**：控制面自己不反向代理 `dataapi` / `modeling` / `notify`，由 host nginx 在
8787 按路径转发（模板 `docker/quadlet/data2x.nginx.conf`，control 监听 `127.0.0.1:8788`），
公开 URL 仍是 `http://192.168.140.59:8787`。共享卷必须用 `:z`，`:Z` 会在多容器间互相覆盖 MCS 标签。
未前置网关时这三页需单独访问 `dataapi`/`modeling` 的回环端口；单体模式无此问题。

## 并发读 HANA + 落盘断点续灌（2026-12-04）

问题：单 reader 从 HANA 拉 6,500 万行的 BSEG 要两小时；而写入一直是从内存直接 `stream load`，
进程一崩、被人为停掉，这段就白读了，下次只能从头再拉一遍。

做法分三层：

1. **并发切片**：整表同步且源是 HANA 时，先 `SELECT DISTINCT` 年份列（`GJAHR` / `RYEAR` / `POPER`）
   切成 N 个切片，`DATA2X_READERS`（默认 4）个 reader 各持一条池化连接读自己的切片。
   SAP 大表在 HANA 上本就按 `GJAHR` 分区，每个 reader 只扫自己那部分分区，不会互相踩。
2. **先落盘再上传**：reader 不是直接推 Doris，而是每 8 MB 落一个分片
   `data/spool/<源schema_源表__目标库_目标表>/p000000000001.csv`（同名 `.json` 记 rows/bytes；
   写入顺序 `.tmp → .json → rename .csv`），上传线程按
   `label = d2x_<run_table_id>_<run_id>_p<seq>` 推 `stream load`，Doris 确认成功才 ack（删分片）。
   进程崩了，下一次运行先重放目录里没 ack 的分片，再只跑「没做完的切片」——已完成的年份不重读。
3. **连接池**：`meta/hana.rs` 池化连接（每个连接串最多 8 条、全局 32 条），复用前跑
   `SELECT 1 FROM DUMMY` 探活，坏连接丢弃重连；`DATA2X_POOL_PROBE=0` 可关探活。

实测（隔离库 + 生产 HANA 只读 + 生产 Doris，2026-12-04）：

| 场景 | 结果 |
|---|---|
| `ZTBI_PD_021` 77,455 行 / 5 个年份切片 | Doris 77,455 行，逐年一致，落盘目录清空 |
| `ZTMMINVOICE` 1,450,635 行 / 6 个切片 | Doris 1,450,635 行一致 |
| 跑 10 秒后 STOP → 重跑 | 停时 1,229,411 行 + `slices.done`；重跑跳过已完成切片，最终 1,450,635 行 |
| 跑到 9 秒硬杀进程 → 重启续灌 | 停时 967,841 行 + 1 个未 ack 分片；续灌后 1,450,635 行，分片清空 |

**实测揪出的真 bug（已修）**：`truncate_before`（全量覆盖）和断点续灌冲突。第一次中断续灌只得到
1,187,139 行（少 263,496 行）——重跑开头的 `TRUNCATE` 把「上一轮已经写进 Doris、盘上已 ack 删掉」
的那部分行清空了，而重放只重放没 ack 的分片。修法：开跑前检查落盘目录有没有残留（未 ack 分片或
`slices.done`），有就**跳过清空**并记一条 warn 事件「断点续灌：检测到上次未完成的分片，跳过清空目标表」。
要彻底重灌，删掉 `data/spool/<表目录>` 再跑。

环境变量：`DATA2X_READERS`（默认 4，1..8）、`DATA2X_SPOOL`（=0 关掉落盘、回内存通道）、
`DATA2X_SPOOL_DIR`（默认 `<DATA2X_DB 目录>/spool`）、`DATA2X_SPOOL_MAX_MB`（盘上高水位，默认 4096）、
`DATA2X_POOL_PROBE`、`DATA2X_CHUNK_MB`（默认 8）。

门禁：`cargo fmt --all --check` 干净、`cargo clippy -p data2x-server --all-targets -- -D warnings`
0 警告、`cargo test -p data2x-server --lib` 43 passed（新增 8 个：spool 5 + 切片 SQL 3）。

## 还没做的

- **P3 细节**：数据接口页三张表里的「列清单」单元格是等宽字体长文本，行高会比 48 高；可以加 `line-clamp` + `title` 完整展示。
- **暗色主题**：token 都收敛到 `:root` 了，但还没有 `prefers-color-scheme: dark` 的第二套值，目前只有浅色。
- **组件库化**：`.card / .field / .pill` 仍是全局 class，没有做成 Vue 组件；下一步若要加新页面，建议先把 `Card`、`Field`、`Sheet` 抽成组件再写。
- **虚拟化**：运行监控页「同步历史」一次渲染 300 行（实测 2.4k 节点、首屏 545ms），数据再涨需要虚拟滚动。

### 字体：为什么"看着不统一"，以及最后怎么收敛的（2026-12-01）

用户说"怎么感觉系统内字体不统一"，查下来不是错觉，是**同一行用了两个字体在画**。

| 现象 | 根因 | 修法 |
|---|---|---|
| 中文和数字/英文观感不同 | `body` 字体栈把自带 webfont **Inter Variable** 排最前，它只画拉丁字母和数字，中文落到系统字体 | 只保留一个 `--font-ui`：**Noto Sans SC** 排第一（观感最接近苹方），macOS 退 PingFang SC，再退微软雅黑；删掉 Inter 与那 352KB 字体文件 |
| 表格里的数字像另一种字体 | `.num` 写了 `font-family: var(--mono)` | 改 `inherit`，靠 `font-variant-numeric: tabular-nums` 保证列对齐 |
| 按钮里的英文/大括号是 Arial | Chrome UA 给 `<button>` 设了 `font: 400 13.33px Arial`，而 `font-family: inherit` 只覆盖了 input/select/textarea | 把 `button` 加进那条继承规则 |
| `profiles 缺`、错误信息、预览框掉宋体 | 中文塞在 `.mono` 里，等宽字体没有中文字形 → 回退 NSimSun | 含中文的元素一律不带 `.mono`；`.textarea` / `.preview` 改 `inherit` |
| 刷新按钮的 `⟳` 像数学符号 | `⟳`(U+27F3) 不在 Noto 里 → 回退 Cambria Math | 换成内联 SVG |

另外确认一件早该说清的事：**PingFang SC 是 macOS 专有字体，这台 Windows 机器上根本没装**
（装的是 Noto Sans SC 全系列 + 微软雅黑 + 等线 + 宋体/黑体）。所以以前写"统一成苹方"
在 Windows 上一直没生效——真正生效的必须是"这台机器上存在、且中文和拉丁都能画"的那个字体。

实测（`python tools/font_audit.py`，它用 CDP `CSS.getPlatformFontsForNode` 直接问"这些字是哪个字体画的"）：

| | 改前 | 改后 |
|---|---|---|
| 字体族 | 5 个：Noto Sans SC 50.0% / **Inter Variable 40.0%** / Cascadia 9.0% / NSimSun 0.5% / Arial 0.4% | **2 个**：Noto Sans SC 88–100% + Cascadia Code 2–12%（只剩 SQL/代码/ID） |
| 页面判定 | 8/8 FAIL | **8/8 PASS** |


## 还没做的

- 多用户 / 权限（当前单机单用户）
- 增量切片只按日期列回扫，不是日志级 CDC（SAP 表没有可靠的时间戳列）
- 单表内部并行切分（按主键区间切 N 段、N 条流写同一张表）。**已验证可行**（同一张目标表 2 路并发写 = 103,306 行/秒，翻倍），
  但还没实现。这是目前单张大表唯一能再快 3–4 倍的办法；顺带说明：之前写的“单 BE 收益不大”是错的，见「吞吐与并发实测」
- MySQL 源只用手头的 MySQL 协议服务（Doris 9030）验证过类型与转义，没有真实 MySQL 大表压测
- 断点续跑：整表重跑靠 Unique Key 覆盖，不做 checkpoint
