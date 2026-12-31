use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::SqlitePool;

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS conn (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT    NOT NULL UNIQUE,
    kind        TEXT    NOT NULL,            -- hana | mysql | doris
    host        TEXT    NOT NULL,
    port        INTEGER NOT NULL,
    database    TEXT,
    username    TEXT    NOT NULL,
    password    TEXT    NOT NULL,
    options     TEXT,                        -- json
    remark      TEXT,
    -- SEC-04：Doris Stream Load 安全配置。旧库由 ensure_columns 追加；默认 HTTPS + 校验证书。
    doris_scheme      TEXT    NOT NULL DEFAULT 'https',
    doris_tls_verify  INTEGER NOT NULL DEFAULT 1,
    doris_be_hosts    TEXT,
    doris_ca_pem      TEXT,
    -- DATA-02：数据 API 只读边界。`data_readonly=1` 只是启用开关；真正访问源库时
    -- 必须使用下面的专属只读凭据（`data_ro_*`），绝不复用同步任务的主账号。
    -- 默认 0（fail-closed）：旧连接升级后必须由管理员在连接管理里重新确认。
    data_readonly     INTEGER NOT NULL DEFAULT 0,
    data_ro_username  TEXT,
    data_ro_password  TEXT,                   -- 加密存储，同 password
    created_at  TEXT    NOT NULL,
    updated_at  TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS job (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    name            TEXT    NOT NULL UNIQUE,
    source_conn_id  INTEGER NOT NULL REFERENCES conn(id),
    target_conn_id  INTEGER NOT NULL REFERENCES conn(id),
    target_db       TEXT    NOT NULL,
    cron            TEXT,
    enabled         INTEGER NOT NULL DEFAULT 0,
    parallelism     INTEGER NOT NULL DEFAULT 4,
    verify_rows     INTEGER NOT NULL DEFAULT 0,  -- 同步后比对源/目标行数
    truncate_before INTEGER NOT NULL DEFAULT 0,  -- 全量覆盖：先把目标表清空再写
    notify          TEXT,                        -- NULL=跟随全局, fail | all | none
    parent_id       INTEGER,                     -- 非空=这是某个「总任务」下的子任务
    created_at      TEXT    NOT NULL,
    updated_at      TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS job_table (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id          INTEGER NOT NULL REFERENCES job(id) ON DELETE CASCADE,
    source_schema   TEXT    NOT NULL,
    source_table    TEXT    NOT NULL,
    target_table    TEXT    NOT NULL,
    columns         TEXT,                    -- json [{src,dst,type}]
    all_columns     INTEGER NOT NULL DEFAULT 0,
    where_condition TEXT,
    load_mode       TEXT    NOT NULL DEFAULT 'full',   -- full | slice
    slice_column    TEXT,
    slice_days      INTEGER NOT NULL DEFAULT 2,
    delete_before   INTEGER NOT NULL DEFAULT 0,  -- 按单号同步：写入前先按同一个 WHERE 删掉旧行
    extra_cols      TEXT    NOT NULL DEFAULT '[]', -- json [{name,expr}] 派生列（同步时算出来写进目标）
    created_at      TEXT    NOT NULL,
    updated_at      TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS run (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id      INTEGER NOT NULL REFERENCES job(id) ON DELETE CASCADE,
    trigger     TEXT    NOT NULL,            -- manual | cron | chain | retry
    status      TEXT    NOT NULL,            -- PENDING RUNNING SUCCEEDED FAILED STOPPED SKIPPED
    total_tables INTEGER NOT NULL DEFAULT 0,
    ok_tables   INTEGER NOT NULL DEFAULT 0,
    failed_tables INTEGER NOT NULL DEFAULT 0,
    params      TEXT,                        -- 本次运行的参数（json），WHERE 里的 :docs 用它渲染
    started_at  TEXT    NOT NULL,
    queued_at   TEXT,                        -- 入队时间（PENDING 时写入；RUNNING 后 started_at 才是真实开始时间）
    finished_at TEXT,
    message     TEXT,
    priority    INTEGER NOT NULL DEFAULT 0,  -- 队列优先级：0 普通，100 维护/补数
    tables      TEXT                         -- 本次只跑哪几张 job_table（json 数组，NULL=全部）
);

CREATE TABLE IF NOT EXISTS run_table (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id          INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
    job_table_id    INTEGER NOT NULL,
    target_table    TEXT    NOT NULL,
    status          TEXT    NOT NULL,
    st_job_id       TEXT,
    rows_written    INTEGER,
    src_rows        INTEGER,
    dst_rows        INTEGER,
    started_at      TEXT,
    finished_at     TEXT,
    message         TEXT,
    src_where       TEXT                     -- 这次运行真正用的源端条件（切片按当天算，事后重算会漂）
);

-- 运行过程事件流（提交、状态变化、重试、校验…），运行详情页按时间展示
CREATE TABLE IF NOT EXISTS run_event (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id  INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
    ts      TEXT    NOT NULL,
    level   TEXT    NOT NULL DEFAULT 'info',   -- info | warn | error
    target  TEXT,
    message TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_run_job ON run(job_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_run_table_run ON run_table(run_id);
CREATE INDEX IF NOT EXISTS idx_run_event_run ON run_event(run_id, id);

-- 变更队列驱动：读 SAP（或任何库）的变更表 → 用单号触发下游同步任务 → 推进水位
CREATE TABLE IF NOT EXISTS chain (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT    NOT NULL UNIQUE,
    source_conn_id INTEGER NOT NULL REFERENCES conn(id),
    queue_sql     TEXT    NOT NULL,          -- 返回单号的查询，可用 :since / :limit 占位符
    target_job_id INTEGER NOT NULL REFERENCES job(id) ON DELETE CASCADE,
    param_name    TEXT    NOT NULL DEFAULT 'docs',
    max_docs      INTEGER NOT NULL DEFAULT 500,
    batch_size    INTEGER NOT NULL DEFAULT 800,    -- 单次提交多少单（Doris 的 IN 上限 1024）
    overlap_secs  INTEGER NOT NULL DEFAULT 300,    -- 窗口往前重叠，防边界漏单
    lookback_secs INTEGER NOT NULL DEFAULT 86400,  -- 首次运行回看多久
    last_watermark TEXT,                     -- 'YYYYMMDDHHMMSS'
    last_run_at   TEXT,
    last_status   TEXT,
    last_message  TEXT,
    enabled       INTEGER NOT NULL DEFAULT 0,
    interval_secs INTEGER NOT NULL DEFAULT 60,
    created_at    TEXT    NOT NULL,
    updated_at    TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS chain_run (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    chain_id  INTEGER NOT NULL REFERENCES chain(id) ON DELETE CASCADE,
    ts        TEXT    NOT NULL,
    since_ts  TEXT,
    until_ts  TEXT,
    doc_cnt   INTEGER NOT NULL DEFAULT 0,
    doc_sample TEXT,
    run_id    INTEGER,
    status    TEXT    NOT NULL,
    message   TEXT,
    -- 1 = 真正起了一次同步（有 run_id）；0 = 空轮（没单、超量、拿不到数据）
    marked    INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_chain_run ON chain_run(chain_id, id DESC);

-- 对外数据接口：把一条 SQL 变成一个带名字、带参数、带配额的只读接口
CREATE TABLE IF NOT EXISTS data_api (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT    NOT NULL UNIQUE,   -- 对外路径 /open/{name}，只允许字母数字下划线
    title         TEXT    NOT NULL DEFAULT '',
    sql           TEXT    NOT NULL,
    params        TEXT    NOT NULL DEFAULT '[]',  -- JSON [{name,type,required,default,desc}]
    method        TEXT    NOT NULL DEFAULT 'GET', -- GET = query string，POST = JSON body
    columns       TEXT    DEFAULT '[]',           -- JSON 输出列名（只有校验/展示用）
    conn_id       INTEGER NOT NULL DEFAULT 0,     -- 0 = 自动选第一个 Doris 连接
    max_rows      INTEGER NOT NULL DEFAULT 1000,
    timeout_secs  INTEGER NOT NULL DEFAULT 20,
    cache_secs    INTEGER NOT NULL DEFAULT 0,
    enabled       INTEGER NOT NULL DEFAULT 1,
    created_at    TEXT    NOT NULL,
    updated_at    TEXT    NOT NULL
);

-- 调用凭据。只存 sha256(key)，明文只在创建时返回一次
CREATE TABLE IF NOT EXISTS api_key (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    name         TEXT    NOT NULL,
    prefix       TEXT    NOT NULL,            -- key 前 8 位，用于查找与界面展示
    hash         TEXT    NOT NULL,            -- sha256(完整 key) 的十六进制
    apis         TEXT    NOT NULL DEFAULT '', -- 允许的接口名，逗号分隔；空 = 全部允许
    per_minute   INTEGER NOT NULL DEFAULT 60,
    expires_at   TEXT,
    enabled      INTEGER NOT NULL DEFAULT 1,
    created_at   TEXT    NOT NULL,
    last_used_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_api_key_prefix ON api_key(prefix);

-- API Key 生命周期审计（DATA-02）：签发 / 改权限或配额 / 启用 / 停用 / 删除。
-- 只记录元数据，绝不记录完整 Key、前缀或 hash。
CREATE TABLE IF NOT EXISTS api_key_audit (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    at          TEXT    NOT NULL,
    actor_id    INTEGER,
    actor       TEXT    NOT NULL,
    operation   TEXT    NOT NULL,             -- create | update | enable | disable | delete
    key_id      INTEGER NOT NULL,
    key_name    TEXT,
    old_scope   TEXT,
    new_scope   TEXT,
    old_enabled INTEGER,
    new_enabled INTEGER,
    -- 第二轮复审补充：完整元数据快照（JSON：name/apis/per_minute/qps/quota_per_day/expires_at/enabled），
    -- 覆盖配额、限速、过期时间等所有可改字段；同样不含密钥材料。
    old_meta    TEXT,
    new_meta    TEXT
);

CREATE INDEX IF NOT EXISTS idx_api_key_audit_at ON api_key_audit(at DESC);
CREATE INDEX IF NOT EXISTS idx_api_key_audit_key ON api_key_audit(key_id);

-- 每次对外调用都留痕：谁、调了哪个接口、多久、几行、什么结果
CREATE TABLE IF NOT EXISTS api_call (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    at       TEXT    NOT NULL,
    api      TEXT    NOT NULL,
    key_name TEXT    NOT NULL DEFAULT '',
    ip       TEXT    NOT NULL DEFAULT '',
    status   INTEGER NOT NULL,
    ms       INTEGER NOT NULL DEFAULT 0,
    rows     INTEGER NOT NULL DEFAULT 0,
    error    TEXT
);

CREATE INDEX IF NOT EXISTS idx_api_call_at ON api_call(at DESC);

-- MCP 调用留痕：AI 客户端每次 tools/call 落一行，写操作 write=1
CREATE TABLE IF NOT EXISTS mcp_audit (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    at       TEXT    NOT NULL,
    key_id   INTEGER NOT NULL DEFAULT 0,
    key_name TEXT    NOT NULL DEFAULT '',
    tool     TEXT    NOT NULL,
    write    INTEGER NOT NULL DEFAULT 0,
    ok       INTEGER NOT NULL DEFAULT 1,
    ms       INTEGER NOT NULL DEFAULT 0,
    args     TEXT    NOT NULL DEFAULT '',
    error    TEXT
);

CREATE INDEX IF NOT EXISTS idx_mcp_audit_at ON mcp_audit(at DESC);

-- 平台级键值配置：推送开关、模板、各种全局开关都放这里，改完立即生效、不用重启
CREATE TABLE IF NOT EXISTS setting (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

-- 推送渠道：企业微信群机器人 / 企业微信应用 / 公众号 / 任意 webhook
CREATE TABLE IF NOT EXISTS notify_channel (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT    NOT NULL,
    kind       TEXT    NOT NULL,                  -- wecom | wecomapp | wechat | webhook
    webhook    TEXT    NOT NULL DEFAULT '',
    secret     TEXT    NOT NULL DEFAULT '',       -- 加密存储
    appid      TEXT    NOT NULL DEFAULT '',
    agent      TEXT    NOT NULL DEFAULT '',       -- 企业微信应用 AgentId
    mention    TEXT    NOT NULL DEFAULT '',       -- @all 或手机号，逗号分隔
    template   TEXT    NOT NULL DEFAULT '',       -- 公众号模板 id
    openid     TEXT    NOT NULL DEFAULT '',       -- 公众号接收人
    enabled    INTEGER NOT NULL DEFAULT 1,
    remark     TEXT    NOT NULL DEFAULT '',
    created_at TEXT    NOT NULL,
    updated_at TEXT    NOT NULL
);

-- 每次推送都留痕：渠道、事件、对应运行、成功与否、耗时、返回体
CREATE TABLE IF NOT EXISTS notify_log (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    at      TEXT    NOT NULL,
    channel TEXT    NOT NULL DEFAULT '',
    event   TEXT    NOT NULL DEFAULT '',          -- run | change | test
    run_id  INTEGER NOT NULL DEFAULT 0,
    ok      INTEGER NOT NULL DEFAULT 0,
    status  INTEGER NOT NULL DEFAULT 0,
    ms      INTEGER NOT NULL DEFAULT 0,
    body    TEXT    NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_notify_log_at ON notify_log(at DESC);

-- 登录账号。password_hash = pbkdf2-hmac-sha256$<iter>$<salt_hex>$<hash_hex>
CREATE TABLE IF NOT EXISTS app_user (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT    NOT NULL UNIQUE,
    password_hash TEXT    NOT NULL,
    role          TEXT    NOT NULL DEFAULT 'admin',   -- admin | editor | viewer
    enabled       INTEGER NOT NULL DEFAULT 1,
    created_at    TEXT    NOT NULL,
    updated_at    TEXT    NOT NULL,
    last_login_at TEXT
);

-- 会话。token 是随机 32 字节的 hex，Cookie 里只放它。
CREATE TABLE IF NOT EXISTS app_session (
    token      TEXT    PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
    created_at TEXT    NOT NULL,
    expires_at TEXT    NOT NULL,
    ua         TEXT    NOT NULL DEFAULT '',
    ip         TEXT    NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_app_session_expires ON app_session(expires_at);

-- 语义层指标：一个指标 = 一张表/模型上的一段聚合表达式 + 可用维度
CREATE TABLE IF NOT EXISTS metric (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT    NOT NULL UNIQUE,   -- 英文标识，接口/URL 用
    title      TEXT    NOT NULL DEFAULT '',
    model      TEXT    NOT NULL,          -- 物理表名（warehouses.xxx）或 dbt 模型名
    expr       TEXT    NOT NULL,          -- SUM(NETWR) / COUNT(*) ...
    filters    TEXT    NOT NULL DEFAULT '', -- 固定过滤，如 MANDT='800'
    dims       TEXT    NOT NULL DEFAULT '[]', -- 允许的维度列 JSON 数组
    date_col   TEXT    NOT NULL DEFAULT '',   -- 时间过滤列（YYYYMMDD 字符串列）
    format     TEXT    NOT NULL DEFAULT '',   -- 展示格式：int | money | pct
    remark     TEXT    NOT NULL DEFAULT '',
    enabled    INTEGER NOT NULL DEFAULT 1,
    created_at TEXT    NOT NULL,
    updated_at TEXT    NOT NULL
);

-- 数据质量门禁：同步成功后按表执行断言
CREATE TABLE IF NOT EXISTS quality_check (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT    NOT NULL,
    kind       TEXT    NOT NULL,          -- row_count | not_null | unique | accepted_values | freshness
    table_name TEXT    NOT NULL,          -- 目标表（Doris）
    column_name TEXT   NOT NULL DEFAULT '',
    params     TEXT    NOT NULL DEFAULT '{}',
    severity   TEXT    NOT NULL DEFAULT 'warn',  -- warn | error
    enabled    INTEGER NOT NULL DEFAULT 1,
    created_at TEXT    NOT NULL,
    updated_at TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS quality_result (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    check_id INTEGER NOT NULL REFERENCES quality_check(id) ON DELETE CASCADE,
    job_id   INTEGER NOT NULL DEFAULT 0,
    run_id   INTEGER NOT NULL DEFAULT 0,
    at       TEXT    NOT NULL,
    ok       INTEGER NOT NULL DEFAULT 0,
    value    TEXT    NOT NULL DEFAULT '',
    expect   TEXT    NOT NULL DEFAULT '',
    message  TEXT    NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_quality_result_at ON quality_result(at DESC);

-- 异常检测：对 data_health 的指标序列做稳健统计，只存「被判为异常」的点。
-- 存明细不存状态：一条异常被发现就写一条，去重与冷却在写入时做（同对象同方法 2 小时内合并）。
CREATE TABLE IF NOT EXISTS data_anomaly (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    at       INTEGER NOT NULL,
    kind     TEXT    NOT NULL,            -- mv | table
    conn_id  INTEGER NOT NULL DEFAULT 0,
    schema   TEXT    NOT NULL DEFAULT '',
    tbl      TEXT    NOT NULL DEFAULT '',
    metric   TEXT    NOT NULL,            -- rows | freshness_secs
    value    REAL    NOT NULL,
    baseline REAL    NOT NULL,
    score    REAL    NOT NULL,
    method   TEXT    NOT NULL,            -- flatline | mad | cusum
    level    TEXT    NOT NULL,            -- warn | error
    detail   TEXT    NOT NULL DEFAULT '',
    notified INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_data_anomaly_at ON data_anomaly(at DESC);
CREATE INDEX IF NOT EXISTS idx_data_anomaly_obj ON data_anomaly(kind, conn_id, schema, tbl, metric, at DESC);

-- 回填：把一个日期区间切成多段，由调度器一段一段跑
CREATE TABLE IF NOT EXISTS backfill (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id     INTEGER NOT NULL REFERENCES job(id) ON DELETE CASCADE,
    from_date  TEXT    NOT NULL,          -- YYYYMMDD
    to_date    TEXT    NOT NULL,
    step_days  INTEGER NOT NULL DEFAULT 1,
    status     TEXT    NOT NULL DEFAULT 'pending', -- pending | running | done | failed | canceled
    cursor     TEXT,                       -- 下一段的起始日期
    total      INTEGER NOT NULL DEFAULT 0,
    done       INTEGER NOT NULL DEFAULT 0,
    created_at TEXT    NOT NULL,
    updated_at TEXT    NOT NULL,
    message    TEXT
);

-- ── 轻量可观测：分钟级采样（7 天）+ 小时级归档（180 天）+ 告警规则 ──────────
-- 为什么不用 Prometheus：单实例装一整套 TSDB 是纯成本；每分钟十来个数，
-- SQLite 一张窄表就够，查询直接给前端画折线。
CREATE TABLE IF NOT EXISTS stat_sample (
    ts    INTEGER NOT NULL,                 -- unix 秒，对齐到分钟
    name  TEXT    NOT NULL,                 -- proc.rss_mb / host.load1 / sync.rows_total ...
    label TEXT    NOT NULL DEFAULT '',      -- 维度：job:166 / table:BSEG
    value REAL    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stat_name_ts ON stat_sample(name, ts);
CREATE INDEX IF NOT EXISTS idx_stat_ts ON stat_sample(ts);

CREATE TABLE IF NOT EXISTS stat_hour (
    ts    INTEGER NOT NULL,
    name  TEXT    NOT NULL,
    label TEXT    NOT NULL DEFAULT '',
    avg   REAL    NOT NULL DEFAULT 0,
    max   REAL    NOT NULL DEFAULT 0,
    min   REAL    NOT NULL DEFAULT 0,
    n     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (ts, name, label)
);

-- 阈值告警：metric 持续 for_secs 满足 op/threshold 就推一次，冷却 cooldown 秒
CREATE TABLE IF NOT EXISTS stat_rule (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT    NOT NULL,
    metric     TEXT    NOT NULL,
    label      TEXT    NOT NULL DEFAULT '',
    op         TEXT    NOT NULL DEFAULT 'gt',    -- gt | lt
    threshold  REAL    NOT NULL,
    for_secs   INTEGER NOT NULL DEFAULT 300,
    cooldown   INTEGER NOT NULL DEFAULT 3600,
    channels   TEXT    NOT NULL DEFAULT '',      -- 通知渠道 id，逗号分隔；空=默认
    message    TEXT    NOT NULL DEFAULT '',
    enabled    INTEGER NOT NULL DEFAULT 1,
    last_fired INTEGER NOT NULL DEFAULT 0,
    created_at TEXT    NOT NULL,
    updated_at TEXT    NOT NULL
);

-- 备份记录：每日 02:30 自动备份 + 手动立即备份
CREATE TABLE IF NOT EXISTS backup_log (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    at        TEXT    NOT NULL,
    file      TEXT    NOT NULL,
    bytes     INTEGER NOT NULL DEFAULT 0,
    integrity TEXT    NOT NULL DEFAULT '',      -- ok | fail:...
    trigger   TEXT    NOT NULL DEFAULT 'auto',  -- auto | manual | deploy
    message   TEXT    NOT NULL DEFAULT ''
);

-- 任务依赖：depends_on 成功过才允许 job_id 触发（解决「上游没跑完下游抢跑」）
CREATE TABLE IF NOT EXISTS job_dep (
    job_id     INTEGER NOT NULL REFERENCES job(id) ON DELETE CASCADE,
    depends_on INTEGER NOT NULL REFERENCES job(id) ON DELETE CASCADE,
    lookback   INTEGER NOT NULL DEFAULT 86400,  -- 上游多久内成功过算数
    PRIMARY KEY (job_id, depends_on)
);

-- 表级授权：viewer 默认全拒，只有显式授权的表可读
CREATE TABLE IF NOT EXISTS perm (
    user_id INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
    conn_id INTEGER NOT NULL DEFAULT 0,          -- 0 = 所有连接
    schema  TEXT    NOT NULL DEFAULT '*',
    tbl     TEXT    NOT NULL DEFAULT '*',
    action  TEXT    NOT NULL DEFAULT 'read',     -- read | write
    PRIMARY KEY (user_id, conn_id, schema, tbl, action)
);

-- 列级脱敏：命中就用 mask 打码（full | phone | id | amount | hash）
CREATE TABLE IF NOT EXISTS column_mask (
    conn_id INTEGER NOT NULL DEFAULT 0,
    schema  TEXT    NOT NULL,
    tbl     TEXT    NOT NULL,
    column  TEXT    NOT NULL,
    mask    TEXT    NOT NULL DEFAULT 'full',
    PRIMARY KEY (conn_id, schema, tbl, column)
);

-- 资产目录：表的分层/负责人/敏感级/描述/标签，靠人工补，元数据自动发现
CREATE TABLE IF NOT EXISTS catalog (
    conn_id     INTEGER NOT NULL DEFAULT 0,
    schema      TEXT    NOT NULL DEFAULT '',
    tbl         TEXT    NOT NULL,
    layer       TEXT    NOT NULL DEFAULT '',    -- ods | dwd | dws | ads
    owner       TEXT    NOT NULL DEFAULT '',
    sensitivity TEXT    NOT NULL DEFAULT '',    -- public | internal | confidential
    description TEXT    NOT NULL DEFAULT '',
    tags        TEXT    NOT NULL DEFAULT '',
    updated_at  TEXT    NOT NULL DEFAULT '',
    PRIMARY KEY (conn_id, schema, tbl)
);

-- 对外接口配额：按天累计调用量，超过 quota_per_day 直接 429
CREATE TABLE IF NOT EXISTS api_quota (
    key_id INTEGER NOT NULL,
    day    TEXT    NOT NULL,                    -- YYYY-MM-DD
    used   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (key_id, day)
);

-- ── 数据健康：资产巡检 + 数据契约 + 告警去重 ─────────────────────────────
-- 为什么要单独一套表，而不是复用 run 状态：run 只回答「任务成功没有」，
-- 回答不了「表里的数据是不是新的、数量对不对、下游 MV 有没有卡住」。
-- 2026-12-05 的事故就是最直接的证据：BILLING 的 MV 连续 17 次刷新全失败、
-- 数据停更 8 小时，而同一时间所有 run 都是 SUCCESS——没有任何地方能看出问题。
CREATE TABLE IF NOT EXISTS data_health (
    ts             INTEGER NOT NULL,               -- unix 秒
    kind           TEXT    NOT NULL,               -- table | mv
    conn_id        INTEGER NOT NULL DEFAULT 0,
    schema         TEXT    NOT NULL DEFAULT '',
    tbl            TEXT    NOT NULL DEFAULT '',
    rows           INTEGER NOT NULL DEFAULT -1,    -- -1 = 没采到
    key_rows       INTEGER NOT NULL DEFAULT -1,    -- COUNT(DISTINCT 主键)
    freshness_secs INTEGER NOT NULL DEFAULT -1,    -- 数据时间距现在多少秒
    state          TEXT    NOT NULL DEFAULT '',    -- MV 的 State（表为空）
    last_ok_ts     INTEGER NOT NULL DEFAULT 0,     -- MV 最近一次刷新成功
    fails_1h       INTEGER NOT NULL DEFAULT 0,     -- MV 近 1 小时失败次数
    src_rows       INTEGER NOT NULL DEFAULT -1,    -- 源端行数（对账用）
    status         TEXT    NOT NULL DEFAULT 'green', -- green | yellow | red
    detail         TEXT    NOT NULL DEFAULT '',
    PRIMARY KEY (ts, kind, conn_id, schema, tbl)
);
CREATE INDEX IF NOT EXISTS idx_data_health_obj ON data_health(kind, conn_id, schema, tbl, ts);
CREATE INDEX IF NOT EXISTS idx_data_health_ts ON data_health(ts);

-- 数据契约：每张受管表声明「多新算正常、数量掉多少算异常、和谁对账」
CREATE TABLE IF NOT EXISTS data_contract (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    kind          TEXT    NOT NULL DEFAULT 'table', -- table | mv
    conn_id       INTEGER NOT NULL DEFAULT 0,
    schema        TEXT    NOT NULL DEFAULT '',
    tbl           TEXT    NOT NULL DEFAULT '',
    date_col      TEXT    NOT NULL DEFAULT '',      -- 新鲜度列，空 = 不查新鲜度
    key_cols      TEXT    NOT NULL DEFAULT '',      -- 逗号分隔主键，空 = 不查重复
    max_lag_secs  INTEGER NOT NULL DEFAULT 0,       -- 0 = 不告警
    row_delta_pct REAL    NOT NULL DEFAULT 0,       -- 0 = 不告警；本次 vs 上一次
    src_conn_id   INTEGER NOT NULL DEFAULT 0,       -- 0 = 不对账
    src_schema    TEXT    NOT NULL DEFAULT '',
    src_tbl       TEXT    NOT NULL DEFAULT '',
    enabled       INTEGER NOT NULL DEFAULT 1,
    note          TEXT    NOT NULL DEFAULT '',
    created_at    INTEGER NOT NULL DEFAULT 0,
    updated_at    INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_data_contract_obj
    ON data_contract(kind, conn_id, schema, tbl);

-- 告警去重：同一个对象同一个问题在冷却期内只发一次
CREATE TABLE IF NOT EXISTS health_alert (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    object   TEXT    NOT NULL,
    kind     TEXT    NOT NULL,
    status   TEXT    NOT NULL DEFAULT '',
    message  TEXT    NOT NULL DEFAULT '',
    fired_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_health_alert_obj ON health_alert(object, kind, fired_at);

-- 预检测（P1）：每次体检留一条，启动闸门看最后一条（TTL 内复用）
CREATE TABLE IF NOT EXISTS precheck_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id     INTEGER NOT NULL REFERENCES job(id) ON DELETE CASCADE,
    ts         INTEGER NOT NULL DEFAULT 0,
    checked_at TEXT    NOT NULL DEFAULT '',
    tables     INTEGER NOT NULL DEFAULT 0,
    errors     INTEGER NOT NULL DEFAULT 0,
    warns      INTEGER NOT NULL DEFAULT 0,
    ok         INTEGER NOT NULL DEFAULT 1,
    detail     TEXT    NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_precheck_job ON precheck_log(job_id, ts);

-- 删除对账（P0/P2）：一轮一表一行，记清差多少、删了多少、补数用了哪个 run
CREATE TABLE IF NOT EXISTS reconcile_log (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id       INTEGER NOT NULL REFERENCES job(id) ON DELETE CASCADE,
    job_table_id INTEGER NOT NULL DEFAULT 0,
    target_table TEXT    NOT NULL DEFAULT '',
    ts           INTEGER NOT NULL DEFAULT 0,
    checked_at   TEXT    NOT NULL DEFAULT '',
    src_rows     INTEGER NOT NULL DEFAULT -1,
    dst_rows     INTEGER NOT NULL DEFAULT -1,
    missing      INTEGER NOT NULL DEFAULT 0,
    extra        INTEGER NOT NULL DEFAULT 0,
    deleted      INTEGER NOT NULL DEFAULT 0,
    resync_run   INTEGER NOT NULL DEFAULT 0,
    status       TEXT    NOT NULL DEFAULT '',
    note         TEXT    NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_reconcile_job ON reconcile_log(job_id, ts);
"#;

/// 当前程序认识的 schema 版本。历史版本按 `schema_migration` 逐级升级；
/// 只允许前进，不允许静默跳过或降级。
///
/// DB-03 兼容约定：只有需要旧程序无法理解的**结构性**变更才提升本版本号；
/// 纯加法可空列/索引（如 `run.queued_at`）在 [`run_migrations`] 末尾无条件幂等
/// 补齐，不提升版本，从而让仍跑 `SCHEMA_VERSION=5` 的 0.13.0 服务在滚动
/// 升级/回滚时不会被版本门禁拒绝启动。回滚到 0.12.9（`SCHEMA_VERSION=4`）
/// 仍会被门禁拦截，受控步骤见 `docs/CHANGES_V0130.md`。
pub const SCHEMA_VERSION: i64 = 5;

/// 补列失败必须带表名/列名向上报错（SQLite 没有 ADD COLUMN IF NOT EXISTS）。
/// 用宏而不是 `async fn(&mut SqliteConnection)` 辅助函数：后者会让父 future 被 sqlx 的
/// 生命周期泛型判成非 Send，进而无法在 tokio::spawn 里调用 `db::open`。
macro_rules! add_col {
    ($conn:expr, $table:expr, $col:expr, $ddl:expr) => {{
        let table: &str = $table;
        let col: &str = $col;
        let exists: i64 = sqlx::query_scalar(&format!(
            "SELECT COUNT(*) FROM pragma_table_info('{table}') WHERE name = ?"
        ))
        .bind(col)
        .fetch_one(&mut *$conn)
        .await
        .map_err(|e| anyhow::anyhow!("读取 {table} 表结构失败（列 {col}）: {e}"))?;
        if exists == 0 {
            sqlx::raw_sql(&format!("ALTER TABLE {table} ADD COLUMN {col} {}", $ddl))
                .execute(&mut *$conn)
                .await
                .map_err(|e| anyhow::anyhow!("为 {table} 补列 {col} 失败: {e}"))?;
        }
    }};
}

/// 幂等地把数据库切到 WAL。SQLite 的 `PRAGMA journal_mode = WAL` 在别的连接正在
/// 首次建库/切模式时可能立刻返回 SQLITE_BUSY（不总是吃 busy_timeout），所以这里
/// 先读当前模式、已是 WAL 就直接跳过；需要切换时按短退避重试，直到成功或确认非
/// 锁冲突错误。多进程同时首次启动（P1-01/DB 并发回归）靠它避免 `database is locked`。
async fn ensure_wal_mode(conn: &mut sqlx::sqlite::SqliteConnection) -> anyhow::Result<()> {
    let mut last = String::from("(无)");
    for attempt in 0..40u64 {
        match sqlx::query_scalar::<_, String>("PRAGMA journal_mode")
            .fetch_one(&mut *conn)
            .await
        {
            Ok(mode) if mode.eq_ignore_ascii_case("wal") => return Ok(()),
            Ok(_) => {}
            // 读取失败时无需保留这次错误：紧接着的写 PRAGMA 会给出决定性的结果。
            Err(_) => {}
        }
        match sqlx::query_scalar::<_, String>("PRAGMA journal_mode = WAL")
            .fetch_one(&mut *conn)
            .await
        {
            Ok(mode) if mode.eq_ignore_ascii_case("wal") => return Ok(()),
            // 内存库（单测 `sqlite::memory:`）不支持 WAL，返回 "memory" 属正常。
            Ok(mode) if mode.eq_ignore_ascii_case("memory") => return Ok(()),
            Ok(mode) => last = format!("PRAGMA journal_mode 返回 {mode}"),
            Err(e) => {
                let msg = e.to_string().to_ascii_lowercase();
                last = e.to_string();
                if !(msg.contains("locked") || msg.contains("busy")) {
                    break;
                }
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(
            50 + (attempt * 25).min(450),
        ))
        .await;
    }
    Err(anyhow::anyhow!("设置 WAL 模式失败: {last}"))
}

/// 取得 SQLite 写锁并跑迁移；多进程同时首次启动时，其余进程在 `BEGIN IMMEDIATE`
/// 上按 busy_timeout 排队，等前一个 commit 后看到最新版本，不会重复/交叉 ALTER。
async fn run_migrations(pool: &SqlitePool) -> anyhow::Result<()> {
    let mut conn = pool
        .acquire()
        .await
        .map_err(|e| anyhow::anyhow!("获取数据库连接失败: {e}"))?;
    // journal_mode 不能在事务里切换；WAL 是库级持久设置。
    ensure_wal_mode(&mut conn).await?;
    sqlx::query("PRAGMA foreign_keys = ON")
        .execute(&mut *conn)
        .await
        .map_err(|e| anyhow::anyhow!("开启外键约束失败: {e}"))?;
    sqlx::query("BEGIN IMMEDIATE")
        .execute(&mut *conn)
        .await
        .map_err(|e| {
            anyhow::anyhow!("无法取得数据库迁移写锁（可能另一进程正在迁移或数据库被占用）: {e}")
        })?;

    let migrated: anyhow::Result<()> = async {
        sqlx::raw_sql(
            "CREATE TABLE IF NOT EXISTS schema_migration (
                version    INTEGER PRIMARY KEY,
                name       TEXT    NOT NULL,
                applied_at TEXT    NOT NULL
            )",
        )
        .execute(&mut *conn)
        .await
        .map_err(|e| anyhow::anyhow!("创建 schema_migration 失败: {e}"))?;

        let current: i64 =
            sqlx::query_scalar("SELECT COALESCE(MAX(version), 0) FROM schema_migration")
                .fetch_one(&mut *conn)
                .await
                .map_err(|e| anyhow::anyhow!("读取 schema 版本失败: {e}"))?;
        if current > SCHEMA_VERSION {
            anyhow::bail!(
                "数据库 schema 版本 {current} 高于本程序支持的 {SCHEMA_VERSION}；请升级程序，拒绝降级启动"
            );
        }

        // ---- v1：基线 schema + 历史 ADD COLUMN 兼容 ----
        if current < 1 {
            let v1: anyhow::Result<()> = async {
                sqlx::raw_sql(SCHEMA)
                    .execute(&mut *conn)
                    .await
                    .map_err(|e| anyhow::anyhow!("执行基线 schema 失败: {e}"))?;
                let adds: [(&str, &str, &str); 33] = [
                    ("job", "verify_rows", "INTEGER NOT NULL DEFAULT 0"),
                    ("job", "notify", "TEXT"),
                    ("job", "truncate_before", "INTEGER NOT NULL DEFAULT 0"),
                    ("run_table", "dst_rows", "INTEGER"),
                    ("run_table", "src_where", "TEXT"),
                    ("run", "params", "TEXT"),
                    ("job_table", "delete_before", "INTEGER NOT NULL DEFAULT 0"),
                    ("chain", "batch_size", "INTEGER NOT NULL DEFAULT 800"),
                    ("job", "parent_id", "INTEGER"),
                    ("job_table", "link_table", "TEXT"),
                    ("job_table", "link_col", "TEXT"),
                    ("job_table", "link_self", "TEXT"),
                    ("chain_run", "marked", "INTEGER NOT NULL DEFAULT 1"),
                    ("data_api", "method", "TEXT NOT NULL DEFAULT 'GET'"),
                    ("data_api", "columns", "TEXT DEFAULT '[]'"),
                    ("job", "sla_minutes", "INTEGER NOT NULL DEFAULT 0"),
                    ("job", "alert_after_fails", "INTEGER NOT NULL DEFAULT 3"),
                    ("job_table", "extra_cols", "TEXT NOT NULL DEFAULT '[]'"),
                    ("api_key", "qps", "REAL NOT NULL DEFAULT 0"),
                    ("api_key", "quota_per_day", "INTEGER NOT NULL DEFAULT 0"),
                    ("quality_check", "interval_mins", "INTEGER NOT NULL DEFAULT 0"),
                    ("quality_check", "last_run_ts", "INTEGER NOT NULL DEFAULT 0"),
                    ("job", "reconcile_after", "INTEGER NOT NULL DEFAULT 0"),
                    ("job_table", "create_table", "INTEGER NOT NULL DEFAULT 1"),
                    ("conn", "doris_scheme", "TEXT NOT NULL DEFAULT 'https'"),
                    ("conn", "doris_tls_verify", "INTEGER NOT NULL DEFAULT 1"),
                    ("conn", "doris_be_hosts", "TEXT"),
                    ("conn", "doris_ca_pem", "TEXT"),
                    ("conn", "data_readonly", "INTEGER NOT NULL DEFAULT 0"),
                    ("conn", "data_ro_username", "TEXT"),
                    ("conn", "data_ro_password", "TEXT"),
                    ("api_key_audit", "old_meta", "TEXT"),
                    ("api_key_audit", "new_meta", "TEXT"),
                ];
                for (table, col, ddl) in adds {
                    add_col!(conn, table, col, ddl);
                }
                // src_rows 是更早的列，单独兜底
                add_col!(conn, "run_table", "src_rows", "INTEGER");
                sqlx::query(
                    "INSERT INTO schema_migration(version, name, applied_at) VALUES (1, 'baseline', ?)",
                )
                .bind(now())
                .execute(&mut *conn)
                .await
                .map_err(|e| anyhow::anyhow!("记录 schema 版本 1 失败: {e}"))?;
                Ok(())
            }
            .await;
            v1.map_err(|e| anyhow::anyhow!("schema 迁移版本 1（基线）失败: {e:#}"))?;
        }

        // ---- v2（P1-01/P1-07）：run 租约列 + 跨进程 resource_lease ----
        if current < 2 {
            let v2: anyhow::Result<()> = async {
                add_col!(conn, "run", "owner", "TEXT");
                add_col!(conn, "run", "heartbeat_at", "INTEGER");
                add_col!(conn, "run", "lease_until", "INTEGER");
                sqlx::raw_sql(
                    "CREATE TABLE IF NOT EXISTS resource_lease (
                        res_key     TEXT    PRIMARY KEY,
                        run_id      INTEGER NOT NULL,
                        owner       TEXT    NOT NULL,
                        lease_until INTEGER NOT NULL,
                        acquired_at INTEGER NOT NULL
                    );
                    CREATE INDEX IF NOT EXISTS idx_resource_lease_run ON resource_lease(run_id);
                    CREATE INDEX IF NOT EXISTS idx_resource_lease_owner ON resource_lease(owner, lease_until);
                    CREATE INDEX IF NOT EXISTS idx_run_active_lease ON run(status, lease_until);",
                )
                .execute(&mut *conn)
                .await
                .map_err(|e| anyhow::anyhow!("创建 run 租约/资源租约结构失败: {e}"))?;
                sqlx::query(
                    "INSERT INTO schema_migration(version, name, applied_at) VALUES (2, 'run-and-resource-lease', ?)",
                )
                .bind(now())
                .execute(&mut *conn)
                .await
                .map_err(|e| anyhow::anyhow!("记录 schema 版本 2 失败: {e}"))?;
                Ok(())
            }
            .await;
            v2.map_err(|e| anyhow::anyhow!("schema 迁移版本 2（运行租约/资源租约）失败: {e:#}"))?;
        }

        // ---- v3（PAGE-01/02/03）：列表 cursor 分页所需索引 ----
        // 仅新增索引，不改任何业务过滤语义（chain_run 的 COALESCE(marked,1)=1 保持原样）。
        // 名称/列顺序按真实 EXPLAIN QUERY PLAN 选定，证据见
        // docs/audit/DATA2X_PAGINATION_IMPLEMENTATION.md。
        if current < 3 {
            let v3: anyhow::Result<()> = async {
                sqlx::raw_sql(
                    "CREATE INDEX IF NOT EXISTS idx_job_updated_id ON job(updated_at DESC, id DESC);
                     CREATE INDEX IF NOT EXISTS idx_job_created_id ON job(created_at DESC, id DESC);
                     CREATE INDEX IF NOT EXISTS idx_job_source_updated_id ON job(source_conn_id, updated_at DESC, id DESC);
                     CREATE INDEX IF NOT EXISTS idx_job_enabled_updated_id ON job(enabled, updated_at DESC, id DESC);
                     CREATE INDEX IF NOT EXISTS idx_job_name_nocase_id ON job(name COLLATE NOCASE, id);
                     CREATE INDEX IF NOT EXISTS idx_job_table_job_id_id ON job_table(job_id, id);
                     CREATE INDEX IF NOT EXISTS idx_job_table_job_mode ON job_table(job_id, load_mode);
                     CREATE INDEX IF NOT EXISTS idx_run_job_id_id ON run(job_id, id DESC);
                     CREATE INDEX IF NOT EXISTS idx_run_started_id ON run(started_at DESC, id DESC);
                     CREATE INDEX IF NOT EXISTS idx_run_status_started_id ON run(status, started_at DESC, id DESC);
                     CREATE INDEX IF NOT EXISTS idx_run_status_id ON run(status, id DESC);
                     CREATE INDEX IF NOT EXISTS idx_chain_run_ts_id ON chain_run(ts DESC, id DESC);
                     CREATE INDEX IF NOT EXISTS idx_chain_run_status_ts_id ON chain_run(status, ts DESC, id DESC);",
                )
                .execute(&mut *conn)
                .await
                .map_err(|e| anyhow::anyhow!("创建列表分页索引（v3）失败: {e}"))?;
                sqlx::query(
                    "INSERT INTO schema_migration(version, name, applied_at) VALUES (3, 'list-pagination-indexes', ?)",
                )
                .bind(now())
                .execute(&mut *conn)
                .await
                .map_err(|e| anyhow::anyhow!("记录 schema 版本 3 失败: {e}"))?;
                Ok(())
            }
            .await;
            v3.map_err(|e| anyhow::anyhow!("schema 迁移版本 3（列表分页索引）失败: {e:#}"))?;
        }

        // ---- v4（R4-JOBS-BACKEND）：任务组级分页需要 job(parent_id) 索引 ----
        // 没有该索引时组/loose 的 `(NOT) EXISTS (SELECT 1 FROM job k WHERE k.parent_id=?)`
        // 会退化为 job×job 扫描：5000 jobs 实测 count_groups 33.9s / entries 页 53.9s；
        // 加索引后同数据 count 0.002s / 页 0.006s。仅新增索引，不改任何业务过滤语义。
        if current < 4 {
            let v4: anyhow::Result<()> = async {
                sqlx::raw_sql(
                    "CREATE INDEX IF NOT EXISTS idx_job_parent_id_id ON job(parent_id, id DESC);",
                )
                .execute(&mut *conn)
                .await
                .map_err(|e| anyhow::anyhow!("创建任务组父级索引（v4）失败: {e}"))?;
                sqlx::query(
                    "INSERT INTO schema_migration(version, name, applied_at) VALUES (4, 'jobs-groups-parent-index', ?)",
                )
                .bind(now())
                .execute(&mut *conn)
                .await
                .map_err(|e| anyhow::anyhow!("记录 schema 版本 4 失败: {e}"))?;
                Ok(())
            }
            .await;
            v4.map_err(|e| anyhow::anyhow!("schema 迁移版本 4（任务组父级索引）失败: {e:#}"))?;
        }

        // ---- v5：持久化资源队列（PENDING + 优先级 + 本次表清单）----
        // 以前源库被占时手动/补数触发会直接 400「排队中…本次跳过」，定时任务靠
        // 调度器内存里的 pending 重试。现在所有触发先落 PENDING，由 runner 的派发器
        // 按 priority DESC, id ASC 在资源空闲时原子抢锁后执行；重启不丢队列。
        if current < 5 {
            let v5: anyhow::Result<()> = async {
                add_col!(conn, "run", "priority", "INTEGER NOT NULL DEFAULT 0");
                add_col!(conn, "run", "tables", "TEXT");
                sqlx::raw_sql(
                    "CREATE INDEX IF NOT EXISTS idx_run_queue ON run(status, priority DESC, id);",
                )
                .execute(&mut *conn)
                .await
                .map_err(|e| anyhow::anyhow!("创建运行队列索引（v5）失败: {e}"))?;
                sqlx::query(
                    "INSERT INTO schema_migration(version, name, applied_at) VALUES (5, 'run-resource-queue', ?)",
                )
                .bind(now())
                .execute(&mut *conn)
                .await
                .map_err(|e| anyhow::anyhow!("记录 schema 版本 5 失败: {e}"))?;
                Ok(())
            }
            .await;
            v5.map_err(|e| anyhow::anyhow!("schema 迁移版本 5（资源队列）失败: {e:#}"))?;
        }

        // ---- 0.13.x 兼容扩展（BE-10）：run.queued_at ----------------
        // 纯加法可空列，**不提升 SCHEMA_VERSION**：已部署的 0.13.0 五服务
        // （SCHEMA_VERSION=5）在滚动升级/回滚后仍能打开同一个库，不会被
        // “数据库 schema 版本高于程序支持”门禁拦住（DB-03 的兼容窗口）。
        // 新代码：入队写 queued_at，PENDING→RUNNING 时 started_at 覆盖为真实开始时间；
        // 旧代码不认识该列也不受影响。已有记录把 queued_at 回填为 started_at（近似值）。
        add_col!(conn, "run", "queued_at", "TEXT");
        sqlx::query("UPDATE run SET queued_at = started_at WHERE queued_at IS NULL")
            .execute(&mut *conn)
            .await
            .map_err(|e| anyhow::anyhow!("回填 run.queued_at 失败: {e}"))?;
        Ok(())
    }
    .await;

    match migrated {
        Ok(()) => {
            sqlx::query("COMMIT")
                .execute(&mut *conn)
                .await
                .map_err(|e| anyhow::anyhow!("提交 schema 迁移失败: {e}"))?;
            Ok(())
        }
        Err(e) => {
            let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
            Err(e)
        }
    }
}
pub async fn open(path: &str) -> anyhow::Result<SqlitePool> {
    open_with_busy_timeout(path, std::time::Duration::from_secs(10)).await
}

/// 测试/启动用：可指定 busy_timeout。迁移失败时关闭连接池并返回错误，
/// 调用方（boot::init）必须让进程启动失败，不能带病对外提供健康。
pub async fn open_with_busy_timeout(
    path: &str,
    busy_timeout: std::time::Duration,
) -> anyhow::Result<SqlitePool> {
    if let Some(dir) = std::path::Path::new(path).parent() {
        std::fs::create_dir_all(dir).ok();
    }
    // 用 filename() 直接传路径：Windows 盘符/空格路径（如 `E:\SW Upload\...`）拼进
    // `sqlite://` URL 会被 URL 解析器拒绝（"unable to open database file"）。
    let opts = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(true)
        .foreign_keys(true)
        .busy_timeout(busy_timeout);
    let pool = SqlitePoolOptions::new()
        .max_connections(8)
        .connect_with(opts)
        .await?;
    if let Err(e) = run_migrations(&pool).await {
        pool.close().await;
        return Err(e);
    }
    Ok(pool)
}

/// 记一条运行事件（失败不影响主流程）
pub async fn event(pool: &SqlitePool, run_id: i64, level: &str, target: Option<&str>, msg: &str) {
    let _ = sqlx::query(
        "INSERT INTO run_event (run_id, ts, level, target, message) VALUES (?,?,?,?,?)",
    )
    .bind(run_id)
    .bind(now())
    .bind(level)
    .bind(target)
    .bind(msg)
    .execute(pool)
    .await;
}

/// 统一用「本地时区 + 秒精度」的 RFC3339，SQLite 的 date() 与浏览器都能直接解析
pub fn now() -> String {
    chrono::Local::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::str::FromStr;

    /// 建库脚本必须一次执行通过，并且带上新增的对账/预检表与列。
    /// SCHEMA 是一段字符串拼出来的 DDL，写错一个逗号要到真正启动时才炸。
    #[tokio::test]
    async fn schema_applies_and_carries_reconcile_bits() {
        let opts = SqliteConnectOptions::from_str("sqlite::memory:")
            .unwrap()
            .foreign_keys(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await
            .unwrap();
        run_migrations(&pool).await.unwrap();
        for t in ["precheck_log", "reconcile_log"] {
            let n: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?",
            )
            .bind(t)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(n, 1, "表 {t} 没建出来");
        }
        let n: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM pragma_table_info('job') WHERE name = 'reconcile_after'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(n, 1, "job.reconcile_after 没补上");
        let insert = "INSERT INTO reconcile_log (job_id, job_table_id, target_table, ts, \
                      checked_at, src_rows, dst_rows, missing, extra, deleted, resync_run, \
                      status, note) \
                      VALUES (1, 1, 't', 1, 'now', 1, 2, 3, 4, 5, 0, 'OK', '')";
        // 外键是真的生效的：没有父任务的孤儿记录必须被拒绝
        assert!(
            sqlx::raw_sql(insert).execute(&pool).await.is_err(),
            "reconcile_log 不该接受没有父任务的记录"
        );
        // 再关掉外键真写一条读回来：列名或顺序对不上会在这里炸，
        // 而不是等到线上对账跑完、写日志时才发现列少了。
        sqlx::raw_sql("PRAGMA foreign_keys = OFF")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::raw_sql(insert).execute(&pool).await.unwrap();
        let note: String = sqlx::query_scalar("SELECT note FROM reconcile_log WHERE job_id = 1")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(note, "");
        // v2：run 租约列与资源租约表必须就位，版本表只记账不重复。
        let ver: i64 = sqlx::query_scalar("SELECT COALESCE(MAX(version),0) FROM schema_migration")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(ver, SCHEMA_VERSION);
        for col in ["owner", "heartbeat_at", "lease_until", "priority", "tables"] {
            let n: i64 = sqlx::query_scalar(&format!(
                "SELECT COUNT(*) FROM pragma_table_info('run') WHERE name = '{col}'"
            ))
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(n, 1, "run.{col} 没补上");
        }
        let n: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='resource_lease'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(n, 1);
        // 再跑一次迁移是幂等的，不产生重复版本行。
        run_migrations(&pool).await.unwrap();
        let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM schema_migration")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(rows, SCHEMA_VERSION);
    }

    fn temp_db(tag: &str) -> String {
        // 用工作区内的临时目录，避免受限环境中 TEMP 短路径导致 SQLite 打不开文件。
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../data/_testtmp/data2x-db-test");
        std::fs::create_dir_all(&dir).unwrap();
        // 线程名就是测试名（含 `::`），Windows 文件名不允许冒号；统一替换成下划线。
        let thread = std::thread::current()
            .name()
            .unwrap_or("t")
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect::<String>();
        let uniq = format!(
            "{}-{}-{}.db",
            tag,
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0),
            thread
        );
        dir.join(uniq).to_string_lossy().to_string()
    }

    /// 历史库（无 schema_migration、run 缺租约列、job 缺后来加的列）经 open 升级：
    /// 全部列补齐、版本记到 SCHEMA_VERSION，旧数据保留。
    #[tokio::test]
    async fn old_schema_upgrades_to_latest_and_keeps_data() {
        let path = temp_db("legacy");
        let opts = SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await
            .unwrap();
        sqlx::raw_sql(
            "CREATE TABLE run (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id INTEGER NOT NULL, \
             trigger TEXT NOT NULL, status TEXT NOT NULL, total_tables INTEGER NOT NULL DEFAULT 0, \
             ok_tables INTEGER NOT NULL DEFAULT 0, failed_tables INTEGER NOT NULL DEFAULT 0, \
             started_at TEXT NOT NULL, finished_at TEXT, message TEXT); \
             CREATE TABLE job (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, \
             source_conn_id INTEGER NOT NULL, target_conn_id INTEGER NOT NULL, target_db TEXT NOT NULL, \
             cron TEXT, enabled INTEGER NOT NULL DEFAULT 0, parallelism INTEGER NOT NULL DEFAULT 4, \
             created_at TEXT NOT NULL, updated_at TEXT NOT NULL); \
             INSERT INTO run(job_id,trigger,status,started_at) VALUES (1,'manual','RUNNING','x');",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool.close().await;
        let pool = open(&path).await.unwrap();
        for col in [
            "params",
            "owner",
            "heartbeat_at",
            "lease_until",
            "priority",
            "tables",
        ] {
            let n: i64 = sqlx::query_scalar(&format!(
                "SELECT COUNT(*) FROM pragma_table_info('run') WHERE name = '{col}'"
            ))
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(n, 1, "旧库 run.{col} 没补上");
        }
        let n: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM pragma_table_info('job') WHERE name = 'reconcile_after'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(n, 1);
        let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM run")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(rows, 1, "旧数据不能丢");
        let ver: i64 = sqlx::query_scalar("SELECT MAX(version) FROM schema_migration")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(ver, SCHEMA_VERSION);
        pool.close().await;
        let _ = std::fs::remove_file(&path);
    }

    /// 五个进程同时首次启动：只能有一个执行迁移，其他进程等锁后看到最新版本；
    /// 全部成功、版本行不重复、新列/表都在。
    #[tokio::test]
    async fn concurrent_first_starts_all_succeed_once() {
        let path = temp_db("concurrent");
        // 同一任务里 join 五个 open future：与多任务/多进程一样会在 BEGIN IMMEDIATE 上竞争，
        // 但不需要 open 的 future 是 Send（`#[tokio::main]` / boot::init 本身也不要求）。
        // 真正跨进程的验收在 docs/ci 的 E2E 脚本中由多个进程并发启动覆盖。
        let (a, b, c, d, e) = tokio::join!(
            open(&path),
            open(&path),
            open(&path),
            open(&path),
            open(&path)
        );
        let pools = vec![
            a.expect("并发首次启动的 open 必须成功"),
            b.expect("并发首次启动的 open 必须成功"),
            c.expect("并发首次启动的 open 必须成功"),
            d.expect("并发首次启动的 open 必须成功"),
            e.expect("并发首次启动的 open 必须成功"),
        ];
        let pool = &pools[0];
        let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM schema_migration")
            .fetch_one(pool)
            .await
            .unwrap();
        assert_eq!(rows, SCHEMA_VERSION, "版本记录不能重复/缺漏");
        let cols: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM pragma_table_info('run') WHERE name IN ('owner','heartbeat_at','lease_until')",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        assert_eq!(cols, 3);
        for p in pools {
            p.close().await;
        }
        let _ = std::fs::remove_file(&path);
    }

    /// 迁移本身失败（这里用同名 view 挡住 resource_lease 建表）时 open 必须返回 Err，
    /// 让 boot::init 启动失败，而不是吞掉 ALTER/建表错误继续对外健康。
    #[tokio::test]
    async fn migration_failure_blocks_startup() {
        let path = temp_db("broken");
        let opts = SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await
            .unwrap();
        sqlx::raw_sql("CREATE VIEW resource_lease AS SELECT 1 AS res_key")
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;
        let err = open(&path).await.expect_err("迁移失败必须阻止启动");
        let msg = format!("{err:#}");
        assert!(
            msg.contains("版本 2") || msg.contains("resource_lease"),
            "错误应指向失败迁移/对象，实际：{msg}"
        );
        let _ = std::fs::remove_file(&path);
    }

    /// DB 被写锁占用且超过 busy_timeout 时，open 必须失败并给出可读原因（而不是带病启动）。
    #[tokio::test]
    async fn busy_database_blocks_startup() {
        let path = temp_db("busy");
        let pool = open(&path).await.unwrap();
        pool.close().await;
        let opts = SqliteConnectOptions::new().filename(&path);
        let locker = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await
            .unwrap();
        sqlx::query("BEGIN IMMEDIATE")
            .execute(&locker)
            .await
            .unwrap();
        let err = open_with_busy_timeout(&path, std::time::Duration::from_millis(200))
            .await
            .expect_err("写锁被占时 open 必须失败");
        let _ = sqlx::query("ROLLBACK").execute(&locker).await;
        locker.close().await;
        let msg = format!("{err:#}");
        assert!(
            msg.contains("写锁")
                || msg.to_lowercase().contains("locked")
                || msg.to_lowercase().contains("busy"),
            "错误应说明锁冲突，实际：{msg}"
        );
        let _ = std::fs::remove_file(&path);
    }

    /// BE-10 + DB-03：run.queued_at 是“不提升 SCHEMA_VERSION 的纯加法列”。
    /// 已升到 v5 但还没有 queued_at 的 0.13.0 库，被新程序打开后自动补列并回填，
    /// 版本仍停在 5（仍跑 v0.13.0 的其他服务/回滚实例不会被版本门禁拒绝启动）。
    #[tokio::test]
    async fn v5_additive_queued_at_keeps_schema_version_stable_for_rolling_upgrade() {
        let path = temp_db("queued-at");
        // 1) 先按新程序建库并插入一条旧式 run（started_at 有值、queued_at 为 NULL）。
        let pool = open(&path).await.unwrap();
        sqlx::raw_sql(
            "INSERT INTO conn (id, name, kind, host, port, database, username, password, created_at, updated_at) \
             VALUES (1, 's', 'hana', 'h', 1, 'T', 'u', '', 'x', 'x'), \
                    (2, 'd', 'doris', 'h', 1, 'ODS', 'u', '', 'x', 'x'); \
             INSERT INTO job (id, name, source_conn_id, target_conn_id, target_db, created_at, updated_at) \
             VALUES (1, 'j-q', 1, 2, 'ODS', 'x', 'x');",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO run (job_id, trigger, status, total_tables, started_at, queued_at) \
             VALUES (1, 'manual', 'RUNNING', 1, '2026-01-01T00:00:00+08:00', '2026-01-01T00:00:00+08:00')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let ver: i64 = sqlx::query_scalar("SELECT MAX(version) FROM schema_migration")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(ver, SCHEMA_VERSION, "纯加法列不应提升 schema 版本");
        pool.close().await;

        // 2) 模拟 0.13.0 旧库：没有 queued_at 列、schema_migration 最高 v5。
        let raw = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(SqliteConnectOptions::new().filename(&path))
            .await
            .unwrap();
        sqlx::raw_sql("ALTER TABLE run DROP COLUMN queued_at")
            .execute(&raw)
            .await
            .expect("SQLite 需支持 DROP COLUMN 以模拟旧库");
        raw.close().await;

        // 3) 新程序打开旧库：补列成功、版本仍为 5、旧数据保留并回填 queued_at。
        let pool = open(&path)
            .await
            .expect("纯加法扩展必须允许 0.13.0 v5 库直接打开");
        let col: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM pragma_table_info('run') WHERE name = 'queued_at'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(col, 1, "旧库应补上 run.queued_at");
        let ver: i64 = sqlx::query_scalar("SELECT MAX(version) FROM schema_migration")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(ver, SCHEMA_VERSION, "补列后版本仍应是 5");
        let (started, queued): (String, Option<String>) =
            sqlx::query_as("SELECT started_at, queued_at FROM run WHERE id = 1")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(started, "2026-01-01T00:00:00+08:00");
        assert_eq!(
            queued.as_deref(),
            Some("2026-01-01T00:00:00+08:00"),
            "旧 run 的 queued_at 应回填为 started_at"
        );
        pool.close().await;
        let _ = std::fs::remove_file(&path);
    }
}
