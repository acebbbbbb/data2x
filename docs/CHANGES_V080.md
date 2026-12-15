# v0.8.0 改动契约（多人并行开发用）

> 目标：①登录（默认 admin/admin）+ SLA 告警 + 飞书/钉钉渠道；②增量语义（主键分块全量、策略推荐、回填 API）；③语义层（指标 YAML/表 → SQL/API）+ 血缘 + 质量门禁。
> **文件所有权**：每个 agent 只改自己名下的文件，改别人的文件会冲突。`db.rs` / `state.rs` / `api/mod.rs` / `boot.rs` / `runner.rs` 由 lead 独占。

## 一、数据库（lead 已加进 `db.rs`，其他 agent 只用不建）

```sql
CREATE TABLE app_user (id, username UNIQUE, password_hash, role TEXT DEFAULT 'admin',
                       enabled INT DEFAULT 1, created_at, updated_at, last_login_at);
CREATE TABLE app_session (token PRIMARY KEY, user_id, created_at, expires_at, ua, ip);
CREATE TABLE metric (id, name UNIQUE, title, model, expr, filters, dims, format, remark,
                     enabled INT DEFAULT 1, created_at, updated_at);
CREATE TABLE quality_check (id, name, kind, table_name, column_name, params, severity,
                            enabled INT DEFAULT 1, created_at, updated_at);
CREATE TABLE quality_result (id, check_id, job_id, run_id, at, ok INT, value, expect, message);
CREATE TABLE backfill (id, job_id, from_date, to_date, step_days, status, cursor, total, done,
                       created_at, updated_at, message);
-- job 新增列
ALTER TABLE job ADD COLUMN sla_minutes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE job ADD COLUMN alert_after_fails INTEGER NOT NULL DEFAULT 3;
```

## 二、HTTP 契约

### 认证（lead 实现）
- `POST /api/auth/login` `{username,password}` → `{ok:true, token, user:{id,username,role}}`，同时 `Set-Cookie: d2x_session=<token>; Path=/; HttpOnly; SameSite=Lax`
- `POST /api/auth/logout`、`GET /api/auth/me` → `{user}`（未登录 401）
- `POST /api/auth/password` `{old_password,new_password}`
- `GET /api/users`、`POST /api/users`、`PUT /api/users/{id}`、`DELETE /api/users/{id}`（仅 admin）
- 白名单免登录：`/api/auth/login`、`/api/health*`、`/api/internal/*`、`/open/*`、静态资源。
- 其余 `/api/*` 需要 cookie 或 `Authorization: Bearer <token>`，否则 401 `{"error":"未登录或会话已过期"}`。

### 指标 / 语义层（agent: metrics）
- `GET /api/metrics` → `[{id,name,title,model,expr,dims,enabled,...}]`
- `POST /api/metrics`、`PUT /api/metrics/{id}`、`DELETE /api/metrics/{id}`
- `POST /api/metrics/{id}/query` `{dims:["..."], from:"YYYYMMDD", to:"YYYYMMDD", filters:{"col":"v"}}`
  → `{sql, columns:[...], rows:[[...]], ms}`
- `GET /api/metrics/{id}/sql?...` → `{sql}`（预览不执行）
- 指标 expr 里允许引用维度列名；生成 SQL 形如
  `SELECT <dims>, <expr> AS value FROM <model> WHERE <filters> AND <date_col> BETWEEN ... GROUP BY <dims>`

### 血缘（agent: lineage，可并入 metrics agent）
- `GET /api/lineage` → `{nodes:[{id,name,kind:"source|model|mv|metric"}], edges:[{from,to}]}`
- 数据来源：`<DATA2X_DBT_DIR>/target/manifest.json`（`nodes[*].depends_on.nodes`、`sources`），
  加 `metric.model` → 对应节点；文件不存在时返回空图 + `hint` 字段，不报 500。

### 质量门禁（agent: quality）
- `GET /api/quality/checks`、`POST /api/quality/checks`、`PUT /api/quality/checks/{id}`、`DELETE /api/quality/checks/{id}`
- `POST /api/quality/checks/{id}/run` → 立刻跑一次，写 `quality_result`
- `GET /api/quality/results?limit=100`、`GET /api/quality/summary` → 每个 check 最近一次结果
- 对外函数（lead 在 runner 成功后调用）：
  `pub async fn run_for_job(state: &AppState, job_id: i64, run_id: i64) -> anyhow::Result<usize>`
  返回执行了几条检查；severity=error 且失败时，往 `run_event` 写一条 error，并把 run 的 message 追加「质量门禁未通过」
- check.kind ∈ `row_count|not_null|unique|accepted_values|freshness`；params 是 JSON：
  - row_count: `{"min":0,"max":null}`
  - not_null: `{"column":"VBELN"}`
  - unique: `{"columns":["VBELN","POSNR"]}`
  - accepted_values: `{"column":"MANDT","values":["800"]}`
  - freshness: `{"column":"ERDAT","max_lag_days":2}`（ERDAT 是 varchar yyyymmdd）

### 通知渠道 + SLA（agent: notify）
- `notify.rs` 的 `valid_kind` 增加 `dingtalk`、`feishu`；payload：
  - dingtalk: `{"msgtype":"text","text":{"content":...}}`
  - feishu: `{"msg_type":"text","content":{"text":...}}`
- SLA：`engine/scheduler.rs` 每轮检查
  - 运行超过 `job.sla_minutes`（>0 才检查）仍 RUNNING → 发一次告警（用 `notify` 现有 send 通路，事件名 `sla`）
  - 某 job 连续失败次数 ≥ `job.alert_after_fails`（默认 3）→ 告警一次（事件名 `failstreak`）
  - 去重：同一 run 只告警一次（表 `run_event` 里查 `message LIKE 'SLA 超时%'` 或内存集合），失败告警按 (job_id, streak) 维度去重

## 三、前端（agent: web）
- `web/src/views/Login.vue` + 路由守卫（未登录跳 `/login`）
- `web/src/lib/auth.ts`：`login()/logout()/me()`，axios/fetch 统一带 cookie，401 时跳登录
- 新增页面：`Metrics.vue`（指标列表 + 试算）、`Lineage.vue`（简易 DAG 用 SVG/绝对定位）、`Quality.vue`（检查列表 + 最近结果）
- 导航加三项；`Jobs.vue`/`JobDesigner.vue` 表单加「SLA 分钟数」「连续失败告警次数」两个字段
- 样式必须复用 `web/src/styles/glass.css` 的两套物料（chrome 玻璃 / surface 不透明），不许新造玻璃卡片

## 四、并行规则
- 只改自己名下的文件；需要动公共文件时，在任务描述里写清「lead 待改」，不要直接改。
- 每个 agent 完成前必须跑：`cargo fmt --all`、`cargo check -p data2x-server`；测试用 `TMP=data/_testtmp`（沙箱会拦工作区外的临时目录）。
- 编译可能互相抢 target 锁，失败了等 30 秒重试，不要 `cargo clean`。