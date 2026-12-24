use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MappedColumn {
    pub src: String,
    pub dst: String,
    #[serde(default)]
    pub data_type: Option<String>,
}

/// 派生列：目标表里多出的一列，值由源端表达式算出来（不来自源表字段）。
///
/// 为什么要这个：Doris 的分区物化视图只能按「基表的分区列」分区，而 SAP 的
/// `VBAK` 没有 `GJAHR`（年份在 `VKORG`/`ERDAT` 里），`UNION ALL` 的每个分支又都
/// 必须提供同一个分区列。于是在同步时顺手算出来写到目标列上：
/// `{name: "GJAHR", expr: "SUBSTR(ERDAT,1,4)"}` → `..., SUBSTR(ERDAT,1,4) AS "GJAHR"`。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ExtraCol {
    /// 目标列名（Doris 侧）
    pub name: String,
    /// 源端 SQL 表达式（只允许列名/函数/字面量，`;` `--` `/*` 一律拒绝）
    pub expr: String,
}

#[derive(Debug, Clone)]
pub struct RenderInput {
    pub job_name: String,
    pub run_label: String,
    pub parallelism: i32,

    pub src_kind: String,
    pub src_host: String,
    pub src_port: u16,
    pub src_user: String,
    pub src_password: String,
    pub src_schema: String,
    pub src_table: String,

    pub dst_host: String,
    pub dst_port: u16,
    pub dst_http_port: u16,
    pub dst_user: String,
    pub dst_password: String,
    pub dst_db: String,
    pub dst_table: String,

    pub columns: Vec<MappedColumn>,
    pub where_condition: Option<String>,
    pub all_columns: bool,
    /// 目标表不存在时是否按源字段自动建表
    pub create_table: bool,

    pub slice_column: Option<String>,
    pub slice_days: i64,

    /// 派生列（同步时算出来写进目标表，见 [`ExtraCol`]）
    pub extra_cols: Vec<ExtraCol>,
}

fn is_hana(kind: &str) -> bool {
    matches!(kind.to_ascii_lowercase().as_str(), "hana" | "saphana")
}

fn q(kind: &str, ident: &str) -> String {
    if is_hana(kind) {
        format!("\"{}\"", ident)
    } else {
        format!("`{}`", ident)
    }
}

pub fn jdbc_source(inp: &RenderInput) -> (String, String) {
    if is_hana(&inp.src_kind) {
        (
            format!("jdbc:sap://{}:{}", inp.src_host, inp.src_port),
            "com.sap.db.jdbc.Driver".to_string(),
        )
    } else {
        (
            format!(
                "jdbc:mysql://{}:{}/{}",
                inp.src_host, inp.src_port, inp.src_schema
            ),
            "com.mysql.cj.jdbc.Driver".to_string(),
        )
    }
}

/// 增量“切片”条件：按日期列回看 N 天。
/// SAP 的 AEDAT/ERDAT 是 CHAR(8)，用 yyyyMMdd；真正的 DATE/DATETIME 用 yyyy-MM-dd。
fn slice_predicate_of(
    slice_column: Option<&str>,
    slice_days: i64,
    src_kind: &str,
    columns: &[MappedColumn],
) -> Option<String> {
    let col = slice_column?.trim().to_string();
    if col.is_empty() || slice_days <= 0 {
        return None;
    }
    let dt = chrono::Local::now().date_naive() - chrono::Duration::days(slice_days);
    let dtype = columns
        .iter()
        .find(|c| c.src == col)
        .and_then(|c| c.data_type.clone())
        .unwrap_or_default()
        .to_ascii_uppercase();
    let date_like = dtype.contains("DATE") || dtype.contains("TIME");
    let literal = if date_like {
        dt.format("%Y-%m-%d").to_string()
    } else {
        dt.format("%Y%m%d").to_string()
    };
    Some(format!("{} >= '{}'", q(src_kind, &col), literal))
}

/// 不依赖 RenderInput 的版本：对账时拿不到完整配置，但条件必须和运行当时一致。
pub fn where_parts(
    where_condition: Option<&str>,
    slice_column: Option<&str>,
    slice_days: i64,
    src_kind: &str,
    columns: &[MappedColumn],
) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    if let Some(w) = where_condition {
        let t = w.trim().trim_end_matches(';').trim();
        if !t.is_empty() {
            let t = t.to_string();
            let t = if t.to_ascii_uppercase().starts_with("WHERE ") {
                t[6..].trim().to_string()
            } else {
                t
            };
            // 用户 WHERE 可能含顶层 OR；后面还会用 AND 拼切片条件，必须先把
            // 这一整段括起来，否则会变成 A OR (B AND slice)，越过日期窗口多读行。
            parts.push(format!("({t})"));
        }
    }
    if let Some(p) = slice_predicate_of(slice_column, slice_days, src_kind, columns) {
        parts.push(p);
    }
    if parts.is_empty() {
        None
    } else {
        Some(format!(" WHERE {}", parts.join(" AND ")))
    }
}

pub fn where_clause(inp: &RenderInput) -> Option<String> {
    where_parts(
        inp.where_condition.as_deref(),
        inp.slice_column.as_deref(),
        inp.slice_days,
        &inp.src_kind,
        &inp.columns,
    )
}

/// 只选部分字段 / 改名字 / 有过滤条件时用 query；否则用 table_path（可动态切分）
pub fn source_body(inp: &RenderInput) -> Value {
    let rename = inp.columns.iter().any(|c| c.src != c.dst);
    let selective = !inp.all_columns && !inp.columns.is_empty();
    let filter = where_clause(inp);

    let mut m = Map::new();
    if !rename && !selective && filter.is_none() {
        m.insert(
            "table_path".into(),
            json!(format!("{}.{}", inp.src_schema, inp.src_table)),
        );
        return Value::Object(m);
    }

    let cols = if inp.columns.is_empty() {
        "*".to_string()
    } else {
        inp.columns
            .iter()
            .map(|c| {
                if c.src == c.dst {
                    q(&inp.src_kind, &c.src)
                } else {
                    format!(
                        "{} AS {}",
                        q(&inp.src_kind, &c.src),
                        q(&inp.src_kind, &c.dst)
                    )
                }
            })
            .collect::<Vec<_>>()
            .join(", ")
    };
    let mut sql = format!(
        "SELECT {} FROM {}.{}",
        cols,
        q(&inp.src_kind, &inp.src_schema),
        q(&inp.src_kind, &inp.src_table)
    );
    if let Some(f) = filter {
        sql.push_str(&f);
    }
    // query 模式下同时给 table_path，便于 ST 计算切分并行度
    m.insert("query".into(), json!(sql));
    m.insert(
        "table_path".into(),
        json!(format!("{}.{}", inp.src_schema, inp.src_table)),
    );
    Value::Object(m)
}

/// 读一个整数型环境变量，非法值回落到默认值
fn conf_num(key: &str, default: i64) -> i64 {
    std::env::var(key)
        .ok()
        .and_then(|v| v.trim().parse::<i64>().ok())
        .filter(|v| *v > 0)
        .unwrap_or(default)
}
pub fn label_prefix(table: &str, run_label: &str) -> String {
    let clean = |s: &str| {
        s.chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect::<String>()
    };
    let t = clean(&table.to_ascii_lowercase());
    let t = if t.is_empty() { "t".to_string() } else { t };
    format!("d2x_{}_{}", t, clean(run_label))
}

/// 生成 SeaTunnel REST /submit-job 需要的作业 DTO。
///
/// 注意：3.0.0 的 REST 接口吃的是引擎侧的 JobConfig（source/sink 是
/// `[{plugin_name, plugin_output, ...options}]` 形式的数组，env 在最外层），
/// 不是 config 文件里的 HOCON 结构——HOCON 只是给人看的。
pub fn build(inp: &RenderInput) -> Value {
    let (url, driver) = jdbc_source(inp);

    let mut src = Map::new();
    src.insert("plugin_name".into(), json!("Jdbc"));
    src.insert("plugin_output".into(), json!("src"));
    src.insert("url".into(), json!(url));
    src.insert("driver".into(), json!(driver));
    src.insert("user".into(), json!(inp.src_user));
    src.insert("password".into(), json!(inp.src_password));
    // 默认 fetch_size 只有几百行，百万级大表会变成几十万次往返
    src.insert("fetch_size".into(), json!("10000"));
    src.insert("connection_check_timeout_sec".into(), json!("60"));
    if let Value::Object(m) = source_body(inp) {
        for (k, v) in m {
            src.insert(k, v);
        }
    }
    // 全表路径下可以用数值/字符列做切分，让源端真正并行（切片/过滤走 query 时不加）
    if !src.contains_key("query") {
        if let Ok(col) = std::env::var("DATA2X_PARTITION_COLUMN") {
            if !col.trim().is_empty() {
                src.insert("partition_column".into(), json!(col.trim()));
                src.insert(
                    "partition_num".into(),
                    json!(conf_num("DATA2X_PARTITION_NUM", 4).to_string()),
                );
            }
        }
    }

    let mut sink = Map::new();
    sink.insert("plugin_name".into(), json!("Doris"));
    sink.insert("plugin_output".into(), json!("sink"));
    sink.insert(
        "fenodes".into(),
        json!(format!("{}:{}", inp.dst_host, inp.dst_http_port)),
    );
    sink.insert("query_port".into(), json!(inp.dst_port.to_string()));
    sink.insert("username".into(), json!(inp.dst_user));
    sink.insert("password".into(), json!(inp.dst_password));
    sink.insert("database".into(), json!(inp.dst_db));
    sink.insert("table".into(), json!(inp.dst_table));
    sink.insert(
        "sink.label-prefix".into(),
        json!(label_prefix(&inp.dst_table, &inp.run_label)),
    );
    sink.insert("sink.enable-2pc".into(), json!(false));
    // 这个版本 Doris sink 只认 sink.buffer-count / sink.buffer-size / sink.check-interval，
    // 默认 1024 行一刷，百万级表要发上千次 stream load
    sink.insert(
        "sink.buffer-count".into(),
        json!(conf_num("DATA2X_SINK_BUFFER_COUNT", 4).to_string()),
    );
    sink.insert(
        "sink.buffer-size".into(),
        json!(conf_num("DATA2X_SINK_BUFFER_SIZE", 33_554_432).to_string()),
    );
    sink.insert(
        "sink.check-interval".into(),
        json!(conf_num("DATA2X_SINK_CHECK_INTERVAL", 2_000).to_string()),
    );
    sink.insert("sink.max-retries".into(), json!("3"));
    sink.insert(
        "schema_save_mode".into(),
        json!("CREATE_SCHEMA_WHEN_NOT_EXIST"),
    );
    sink.insert("data_save_mode".into(), json!("APPEND_DATA"));
    // 这个版本的 Doris 连接器把 doris.config 当必填项，且缺 format 时会在
    // SeaTunnelRowSerializerFactory 里空指针（表现为 "Unable to create a sink"）
    let doris_format = std::env::var("DATA2X_DORIS_FORMAT").unwrap_or_else(|_| "json".into());
    sink.insert("doris.config".into(), json!({ "format": doris_format }));

    let mut env = Map::new();
    env.insert("parallelism".into(), json!(inp.parallelism.to_string()));
    env.insert("job.mode".into(), json!("BATCH"));

    json!({
        "env": Value::Object(env),
        "jobName": format!("{}_{}", inp.job_name, inp.run_label),
        "source": [ Value::Object(src) ],
        "sink": [ Value::Object(sink) ]
    })
}

/// 给人看的 HOCON 版本（config 文件风格，可直接拿去 seatunnel.sh 跑）
fn display_value(inp: &RenderInput) -> Value {
    let (url, driver) = jdbc_source(inp);
    let mut src = Map::new();
    src.insert("url".into(), json!(url));
    src.insert("driver".into(), json!(driver));
    src.insert("user".into(), json!(inp.src_user));
    src.insert("password".into(), json!(inp.src_password));
    if let Value::Object(m) = source_body(inp) {
        for (k, v) in m {
            src.insert(k, v);
        }
    }
    src.insert("plugin_output".into(), json!("src"));

    json!({
        "env": {
            "parallelism": inp.parallelism,
            "job.mode": "BATCH",
            "job.name": format!("{}_{}", inp.job_name, inp.run_label)
        },
        "source": [ { "Jdbc": Value::Object(src) } ],
        "sink": [ { "Doris": {
            "fenodes": format!("{}:{}", inp.dst_host, inp.dst_http_port),
            "query_port": inp.dst_port.to_string(),
            "username": inp.dst_user,
            "password": inp.dst_password,
            "database": inp.dst_db,
            "table": inp.dst_table,
            "sink.label-prefix": label_prefix(&inp.dst_table, &inp.run_label),
            "sink.enable-2pc": false,
            "sink.buffer-count": conf_num("DATA2X_SINK_BUFFER_COUNT", 4).to_string(),
            "sink.buffer-size": conf_num("DATA2X_SINK_BUFFER_SIZE", 33_554_432).to_string(),
            "sink.check-interval": conf_num("DATA2X_SINK_CHECK_INTERVAL", 2_000).to_string(),
            "schema_save_mode": "CREATE_SCHEMA_WHEN_NOT_EXIST",
            "data_save_mode": "APPEND_DATA",
            "doris.config": { "format": std::env::var("DATA2X_DORIS_FORMAT").unwrap_or_else(|_| "json".into()) }
        } } ]
    })
}

fn key_str(k: &str) -> String {
    if k.chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        k.to_string()
    } else {
        format!("\"{k}\"")
    }
}

fn hocon(v: &Value, ind: usize, out: &mut String) {
    let pad = " ".repeat(ind);
    match v {
        Value::Object(m) => {
            out.push_str("{\n");
            for (k, val) in m {
                out.push_str(&format!("{pad}  {} = ", key_str(k)));
                hocon(val, ind + 2, out);
                out.push('\n');
            }
            out.push_str(&format!("{pad}}}"));
        }
        Value::Array(a) => {
            out.push_str("[\n");
            for item in a {
                out.push_str(&format!("{pad}  "));
                hocon(item, ind + 2, out);
                out.push_str(",\n");
            }
            out.push_str(&format!("{pad}]"));
        }
        other => out.push_str(&serde_json::to_string(other).unwrap_or_default()),
    }
}

/// 人读的 HOCON 文本（config 文件风格，可直接交给 seatunnel.sh）
pub fn render(inp: &RenderInput) -> String {
    let v = display_value(inp);
    let mut s = String::new();
    if let Some(m) = v.as_object() {
        for (k, val) in m {
            s.push_str(&format!("{} ", key_str(k)));
            hocon(val, 0, &mut s);
            s.push_str("\n\n");
        }
    }
    s
}
