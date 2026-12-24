//! 推送通知：任务跑完把结果推给企业微信 / 群机器人 / 通用 webhook。
//!
//! 为什么单独一个模块：以前的告警是写死在 `engine::runner::alert` 里的
//! 「一个全局 webhook + 三种固定格式」，加一个渠道就得改引擎；而且没法在界面上
//! 改、没法测、没法看发出去的内容。这里把「渠道」「模板」「去重」「日志」
//! 拆开，引擎只在运行结束时喊一声「跑完了」。
//!
//! 支持的渠道：
//! - `wecom`   企业微信群机器人 `qyapi.weixin.qq.com/cgi-bin/webhook/send?key=`
//! - `wecomapp` 企业微信自建应用（corpid + secret → access_token → message/send）
//! - `wechat`  微信公众号模板消息（appid + secret + 用户 openid + 模板 id）
//! - `webhook` 通用（任意 JSON 接口）
//! - `dingtalk` 钉钉群机器人（msgtype=text，@ 走独立的 at 字段）
//! - `feishu`  飞书群机器人（msg_type=text）

use crate::error::{ApiError, ApiResult, ErrExt};
use crate::state::AppState;
use axum::extract::{Path, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{Row, SqlitePool};

/// 发送日志最多留多少条（超出按时间删最老的）
const LOG_KEEP: i64 = 2000;

// ---------------------------------------------------------------- 配置结构

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ChannelIn {
    pub name: String,
    /// wecom | wecomapp | wechat | webhook | dingtalk | feishu
    pub kind: String,
    #[serde(default)]
    pub webhook: String,
    #[serde(default)]
    pub secret: String,
    #[serde(default)]
    pub appid: String,
    /// 企业微信自建应用 AgentId
    #[serde(default)]
    pub agent: String,
    /// 企业微信：@所有人 / @手机号，逗号分隔；写 `@all` 表示所有人
    #[serde(default)]
    pub mention: String,
    /// 公众号模板消息的模板 id
    #[serde(default)]
    pub template: String,
    /// 公众号接收人的 openid
    #[serde(default)]
    pub openid: String,
    #[serde(default = "yes")]
    pub enabled: bool,
    #[serde(default)]
    pub remark: String,
}

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
pub struct ChannelOut {
    pub id: i64,
    pub name: String,
    pub kind: String,
    pub webhook: String,
    /// 密钥只回传「有没有配」，不回传明文
    pub has_secret: bool,
    pub appid: String,
    pub agent: String,
    pub mention: String,
    pub template: String,
    pub openid: String,
    pub enabled: bool,
    pub remark: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct TemplateOut {
    pub on_event: String,
    pub title: String,
    pub body: String,
    pub job_ids: Vec<i64>,
    /// 可用的占位符与其含义（界面上直接列出来，省得去翻文档）
    pub tokens: Vec<(String, String)>,
    /// 场景开关：失败 / 成功 / 变更队列。界面上三个勾选框直接用它们。
    pub on_fail: bool,
    pub on_all: bool,
    pub on_change: bool,
    /// 缺省模板，界面上「恢复默认」用
    pub defaults: Value,
}

pub fn tokens() -> Vec<(String, String)> {
    [
        ("{任务名}", "任务名称（总任务或子任务）"),
        ("{状态}", "SUCCEEDED / FAILED / STOPPED / PARTIAL"),
        ("{状态中文}", "成功 / 失败 / 已停止 / 部分成功"),
        ("{总表数}", "本次运行涉及的表数量"),
        ("{成功表数}", "成功的表数量"),
        ("{失败表数}", "失败的表数量"),
        ("{写入行数}", "本次累计写入行数（带千分位）"),
        ("{耗时}", "运行耗时，如 2m13s"),
        ("{开始时间}", "本地时间 YYYY-MM-DD HH:MM:SS"),
        ("{失败明细}", "最多 8 张失败表：表名: 原因"),
        ("{运行编号}", "运行 id，页面上可以直接搜"),
        ("{同步类型}", "表同步 / 视图同步 / 变更队列"),
    ]
    .iter()
    .map(|(a, b)| (a.to_string(), b.to_string()))
    .collect()
}

fn default_template(ev: &str) -> (String, String) {
    let title = match ev {
        "change" => "[Data2X] {任务名} 有变更".to_string(),
        _ => "[Data2X] {任务名} {状态中文}".to_string(),
    };
    let body = match ev {
        "fail" => "任务：{任务名}\n状态：{状态中文}（{状态}）\n表：成功 {成功表数} / 失败 {失败表数} / 共 {总表数}\n开始：{开始时间}  耗时：{耗时}\n运行编号：#{运行编号}\n{失败明细}"
            .to_string(),
        "change" => "任务：{任务名}\n窗口：{开始时间}\n抓取：{写入行数} 行\n运行编号：#{运行编号}"
            .to_string(),
        _ => "任务：{任务名}\n状态：{状态中文}（{状态}）\n表：成功 {成功表数} / 失败 {失败表数} / 共 {总表数}\n写入：{写入行数} 行\n开始：{开始时间}  耗时：{耗时}\n运行编号：#{运行编号}\n{失败明细}"
            .to_string(),
    };
    (title, body)
}

// ---------------------------------------------------------------- 小工具

/// 平台配置（键值对）。推送相关的几项存在这里，改完立即生效、不用重启。
pub async fn cfg_get(db: &SqlitePool, key: &str) -> Option<String> {
    sqlx::query_scalar::<_, String>("SELECT value FROM setting WHERE key = ?")
        .bind(key)
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
        .filter(|s| !s.is_empty())
}

pub async fn cfg_set(db: &SqlitePool, key: &str, value: &str) -> anyhow::Result<()> {
    sqlx::query(
        "INSERT INTO setting (key, value) VALUES (?, ?) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .bind(key)
    .bind(value)
    .execute(db)
    .await?;
    Ok(())
}

/// 场景开关：`notify_on_fail` / `notify_on_all` / `notify_on_change`。
/// 缺省 fail=on、all=off、change=off——成功后发消息最容易变成噪声。
pub async fn scene_on(db: &SqlitePool, scene: &str) -> bool {
    let key = format!("notify_on_{scene}");
    let v = cfg_get(db, &key).await.unwrap_or_else(|| {
        if scene == "fail" {
            "1".into()
        } else {
            "0".into()
        }
    });
    v == "1" || v.eq_ignore_ascii_case("true")
}

fn now() -> String {
    chrono::Local::now()
        .format("%Y-%m-%dT%H:%M:%S%.3f%:z")
        .to_string()
}

/// 渲染一个模板串里的占位符。未识别的占位符原样保留——
/// 宁可让用户看到 `{未知}` 去改模板，也不要静默吞掉。
pub fn render(tpl: &str, vars: &[(String, String)]) -> String {
    let mut out = tpl.to_string();
    for (k, v) in vars {
        out = out.replace(k.as_str(), v);
    }
    out
}

fn thousands(n: i64) -> String {
    let s = n.to_string();
    let neg = s.starts_with('-');
    let body = if neg { &s[1..] } else { &s[..] };
    let mut out = String::new();
    for (i, c) in body.chars().rev().enumerate() {
        if i > 0 && i % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    let mut r: String = out.chars().rev().collect();
    if neg {
        r.insert(0, '-');
    }
    r
}

fn human_ms(ms: i64) -> String {
    if ms < 1000 {
        return format!("{ms}ms");
    }
    let s = ms / 1000;
    if s < 60 {
        return format!("{s}s");
    }
    let m = s / 60;
    if m < 60 {
        return format!("{m}m{}s", s % 60);
    }
    format!("{}h{}m", m / 60, m % 60)
}

// ---------------------------------------------------------------- 渲染变量

/// 一次运行的事实。表同步和变更队列都能映射到它。
pub struct Facts {
    pub kind: String,
    pub job_name: String,
    pub run_id: i64,
    pub status: String,
    pub total: i64,
    pub ok: i64,
    pub failed: i64,
    pub rows: i64,
    pub started_at: String,
    pub elapsed_ms: i64,
    pub bad: Vec<String>,
}

fn status_cn(s: &str) -> &'static str {
    match s {
        "SUCCEEDED" => "成功",
        "FAILED" => "失败",
        "STOPPED" => "已停止",
        _ => "部分成功",
    }
}

impl Facts {
    fn vars(&self) -> Vec<(String, String)> {
        let mut bad = self.bad.clone();
        bad.truncate(8);
        let more = self.bad.len().saturating_sub(8);
        let mut bad_txt = bad.join("\n");
        if more > 0 {
            bad_txt.push_str(&format!("\n…另有 {more} 张失败"));
        }
        let started = self.started_at.replace('T', " ");
        let started = started.split(['.', '+']).next().unwrap_or("").to_string();
        vec![
            ("{任务名}".into(), self.job_name.clone()),
            ("{状态}".into(), self.status.clone()),
            ("{状态中文}".into(), status_cn(&self.status).to_string()),
            ("{总表数}".into(), self.total.to_string()),
            ("{成功表数}".into(), self.ok.to_string()),
            ("{失败表数}".into(), self.failed.to_string()),
            ("{写入行数}".into(), thousands(self.rows)),
            ("{耗时}".into(), human_ms(self.elapsed_ms)),
            ("{开始时间}".into(), started),
            ("{失败明细}".into(), bad_txt),
            ("{运行编号}".into(), self.run_id.to_string()),
            ("{同步类型}".into(), self.kind.clone()),
        ]
    }
}

/// 从 run 表拼出一次运行的事实。run_id = 0 表示没有对应运行（比如测试发送）。
pub async fn facts_of_run(db: &SqlitePool, run_id: i64) -> Option<Facts> {
    let r = sqlx::query(
        "SELECT r.id, r.job_id, COALESCE(j.name,'') AS job_name, r.status, r.total_tables, \
                r.ok_tables, r.failed_tables, r.started_at, r.finished_at \
         FROM run r LEFT JOIN job j ON j.id = r.job_id WHERE r.id = ?",
    )
    .bind(run_id)
    .fetch_optional(db)
    .await
    .ok()
    .flatten()?;
    let rows: i64 =
        sqlx::query_scalar("SELECT COALESCE(SUM(rows_written),0) FROM run_table WHERE run_id = ?")
            .bind(run_id)
            .fetch_one(db)
            .await
            .unwrap_or(0);
    let bad: Vec<String> = sqlx::query(
        "SELECT target_table || ': ' || COALESCE(NULLIF(message,''),'未记录原因') \
         FROM run_table WHERE run_id = ? AND status = 'FAILED' ORDER BY id LIMIT 20",
    )
    .bind(run_id)
    .fetch_all(db)
    .await
    .unwrap_or_default()
    .into_iter()
    .map(|r| r.get::<String, _>(0))
    .collect();
    let started_at: String = r.get("started_at");
    let finished_at: Option<String> = r.get("finished_at");
    let parse = |s: &str| chrono::DateTime::parse_from_rfc3339(s).ok();
    let elapsed = match (parse(&started_at), finished_at.as_deref().and_then(parse)) {
        (Some(a), Some(b)) => (b - a).num_milliseconds().max(0),
        _ => 0,
    };
    Some(Facts {
        kind: "表同步".into(),
        job_name: r.get("job_name"),
        run_id,
        status: r.get("status"),
        total: r.get::<i64, _>("total_tables"),
        ok: r.get::<i64, _>("ok_tables"),
        failed: r.get::<i64, _>("failed_tables"),
        rows,
        started_at,
        elapsed_ms: elapsed,
        bad,
    })
}

async fn facts_of_chain_run(db: &SqlitePool, chain_run_id: i64) -> Option<Facts> {
    let r = sqlx::query(
        "SELECT c.id, c.status, c.doc_cnt, c.since_ts, c.until_ts, c.ts, COALESCE(k.name,'') AS chain_name \
         FROM chain_run c LEFT JOIN chain k ON k.id = c.chain_id WHERE c.id = ?",
    )
    .bind(chain_run_id)
    .fetch_optional(db)
    .await
    .ok()
    .flatten()?;
    let docs: i64 = r.get::<Option<i64>, _>("doc_cnt").unwrap_or(0);
    let since: Option<String> = r.get("since_ts");
    let until: Option<String> = r.get("until_ts");
    let ts: String = r.get("ts");
    let st: String = r.get("status");
    // 变更队列的 status 是 SUCCEEDED / FAILED，但「抓到 0 单」不该报失败
    let status = if st == "SUCCEEDED" {
        "SUCCEEDED"
    } else {
        st.as_str()
    }
    .to_string();
    Some(Facts {
        kind: "变更队列".into(),
        job_name: r.get::<String, _>("chain_name"),
        run_id: chain_run_id,
        status,
        total: 1,
        ok: if docs > 0 { 1 } else { 0 },
        failed: 0,
        rows: docs,
        started_at: format!(
            "{} → {}",
            since.unwrap_or_default(),
            until.clone().unwrap_or_default()
        ),
        elapsed_ms: 0,
        bad: Vec::new(),
    })
    .map(|mut f| {
        // 开始时间这一列给模板 {开始时间} 用，队列这里放窗口；ts 留在后面拼
        f.started_at = ts;
        f
    })
}

// ---------------------------------------------------------------- 发送

#[derive(Debug, Clone, Serialize)]
pub struct SendResult {
    pub ok: bool,
    pub status: i64,
    pub response: String,
    pub ms: i64,
}

fn cli() -> reqwest::Client {
    static C: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent("data2x-notify/1.0")
            .build()
            .unwrap_or_default()
    })
    .clone()
}

#[derive(Debug, Clone)]
struct Row1 {
    name: String,
    kind: String,
    webhook: String,
    secret: String,
    appid: String,
    agent: String,
    mention: String,
    template: String,
    openid: String,
}

async fn load_row(db: &SqlitePool, id: i64) -> ApiResult<Row1> {
    let r = sqlx::query("SELECT * FROM notify_channel WHERE id = ?")
        .bind(id)
        .fetch_optional(db)
        .await
        .api_err()?
        .ok_or_else(|| ApiError::not_found(format!("推送渠道 {id} 不存在")))?;
    let stored: String = r.get("secret");
    Ok(Row1 {
        name: r.get("name"),
        kind: r.get("kind"),
        webhook: r.get("webhook"),
        secret: if stored.is_empty() {
            String::new()
        } else {
            crate::crypto::decrypt(&stored)
        },
        appid: r.get("appid"),
        agent: r.get("agent"),
        mention: r.get("mention"),
        template: r.get("template"),
        openid: r.get("openid"),
    })
}

async fn http_json(url: &str, body: &Value) -> ApiResult<SendResult> {
    let t0 = std::time::Instant::now();
    let res = cli()
        .post(url)
        .json(body)
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| ApiError::bad_request(format!("请求失败：{e:#}")))?;
    let status = res.status().as_u16() as i64;
    let text = res.text().await.unwrap_or_default();
    Ok(SendResult {
        ok: (200..300).contains(&status) && !text.contains("\"errcode\":400"),
        status,
        response: text.chars().take(600).collect(),
        ms: t0.elapsed().as_millis() as i64,
    })
}

async fn http_get(url: &str) -> ApiResult<Value> {
    let res = cli()
        .get(url)
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| ApiError::bad_request(format!("请求失败：{e:#}")))?;
    res.json::<Value>()
        .await
        .map_err(|e| ApiError::bad_request(format!("返回不是 JSON：{e:#}")))
}

/// 企业微信 access_token 缓存（有效期 7200 秒，提前 5 分钟续）
fn token_cache(
) -> &'static tokio::sync::Mutex<std::collections::HashMap<String, (String, std::time::Instant)>> {
    static C: std::sync::OnceLock<
        tokio::sync::Mutex<std::collections::HashMap<String, (String, std::time::Instant)>>,
    > = std::sync::OnceLock::new();
    C.get_or_init(|| tokio::sync::Mutex::new(std::collections::HashMap::new()))
}

async fn access_token(corpid: &str, secret: &str) -> ApiResult<String> {
    // 取字符前缀而不是字节切片：secret 可能含多字节字符，裸 `&s[..8]`
    // 会落在字符中间 panic。
    let prefix: String = secret.chars().take(8).collect();
    let key = format!("{corpid}:{prefix}");
    {
        let g = token_cache().lock().await;
        if let Some((t, at)) = g.get(&key) {
            if at.elapsed().as_secs() < 7200 - 300 {
                return Ok(t.clone());
            }
        }
    }
    let url =
        format!("https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid={corpid}&corpsecret={secret}");
    let v = http_get(&url).await?;
    if v["errcode"].as_i64().unwrap_or(0) != 0 {
        return Err(ApiError::bad_request(format!(
            "拿 access_token 失败：{} {}",
            v["errcode"], v["errmsg"]
        )));
    }
    let t = v["access_token"].as_str().unwrap_or_default().to_string();
    token_cache()
        .lock()
        .await
        .insert(key, (t.clone(), std::time::Instant::now()));
    Ok(t)
}

/// 企业微信自建应用的 markdown 消息。
fn wecomapp_body(content: &str, agent: &str, to_user: &str) -> Value {
    json!({
        "touser": if to_user.is_empty() { "@all" } else { to_user },
        "msgtype": "markdown",
        "agentid": agent.parse::<i64>().unwrap_or(0),
        "markdown": { "content": content },
        "safe": 0,
    })
}

/// 公众号模板消息。字段名按模板的编号决定（first/remark/keyword1…）——
/// 我们的模板约定：first=标题，keyword1=状态，keyword2=汇总，remark=正文。
fn wechat_body(
    openid: &str,
    template_id: &str,
    title: &str,
    status: &str,
    summary: &str,
    body: &str,
) -> Value {
    json!({
        "touser": openid,
        "template_id": template_id,
        "data": {
            "first":    { "value": title,    "color": "#173177" },
            "keyword1": { "value": status,   "color": "#173177" },
            "keyword2": { "value": summary,  "color": "#173177" },
            "remark":   { "value": body,     "color": "#888888" },
        }
    })
}

/// 解析 mention：`@all` 表示 @所有人，其余按中英文逗号/空格/分号拆成手机号。
///
/// 为什么钉钉要单独拆：企业微信是把 `<@userid>` 拼进正文，钉钉则要在正文之外
/// 额外给一个 `at` 对象，而 `atMobiles` 只认手机号——把 `@all` 塞进去整条消息会被拒。
fn split_mention(mention: &str) -> (Vec<String>, bool) {
    let mut mobiles = Vec::new();
    let mut at_all = false;
    for m in mention
        .split([',', '，', ' ', ';', '；'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if m == "@all" {
            at_all = true;
        } else {
            mobiles.push(m.to_string());
        }
    }
    (mobiles, at_all)
}

/// 发一次需要的全部字段。本来是一串 &str 参数，clippy 上到 10 个就报警了，
/// 而且调用点全是 `&c.kind, &c.webhook, …` 这种位置参数，多一个少一个看不出来。
pub struct Payload<'a> {
    pub kind: &'a str,
    pub webhook: &'a str,
    pub secret: &'a str,
    pub appid: &'a str,
    pub agent: &'a str,
    pub mention: &'a str,
    pub template: &'a str,
    pub openid: &'a str,
    pub title: &'a str,
    pub body: &'a str,
}

/// 真正发出去。`title`/`body` 已渲染好。
pub async fn send_one(p: Payload<'_>) -> ApiResult<SendResult> {
    let Payload {
        kind,
        webhook,
        secret,
        appid,
        agent,
        mention,
        template,
        openid,
        title,
        body,
    } = p;
    let text = format!("{title}\n{body}");
    match kind {
        "wecom" => {
            if webhook.is_empty() {
                return Err(ApiError::bad_request("企业微信机器人没有填 Webhook 地址"));
            }
            // 机器人的 @ 是靠 content 里的 <@userid> 与 mentioned 字段
            let mut mentioned: Vec<String> = Vec::new();
            let mut content = text.clone();
            for m in mention.split([',', '，', ' ']).filter(|s| !s.is_empty()) {
                if m == "@all" {
                    mentioned.push("@all".into());
                    content.push_str("\n<@all>");
                } else {
                    mentioned.push(m.to_string());
                    content.push_str(&format!("\n<@{m}>"));
                }
            }
            let body = if mentioned.is_empty() {
                json!({ "msgtype": "text", "text": { "content": content } })
            } else {
                json!({ "msgtype": "text", "text": { "content": content, "mentioned_list": mentioned } })
            };
            http_json(webhook, &body).await
        }
        "wecomapp" => {
            let t = access_token(appid, secret).await?;
            let url = format!("https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token={t}");
            http_json(
                &url,
                &wecomapp_body(&format!("**{title}**\n{body}"), agent, openid),
            )
            .await
        }
        "wechat" => {
            let t = access_token(appid, secret).await?;
            let url =
                format!("https://api.weixin.qq.com/cgi-bin/message/template/send?access_token={t}");
            let summary = body
                .lines()
                .next()
                .unwrap_or("")
                .chars()
                .take(20)
                .collect::<String>();
            http_json(
                &url,
                &wechat_body(openid, template, title, "任务通知", &summary, body),
            )
            .await
        }
        "dingtalk" => {
            if webhook.is_empty() {
                return Err(ApiError::bad_request("钉钉渠道没有填 Webhook 地址"));
            }
            let (mobiles, at_all) = split_mention(mention);
            let mut payload = json!({
                "msgtype": "text",
                "text": { "content": text },
            });
            // mention 为空时干脆不带 at：给机器人塞一个空 atMobiles 数组没意义，
            // 反而会让钉钉多校验一次。只要有手机号或 @all 才补整个 at 对象。
            if !mention.trim().is_empty() {
                payload["at"] = json!({ "atMobiles": mobiles, "isAtAll": at_all });
            }
            http_json(webhook, &payload).await
        }
        "feishu" => {
            if webhook.is_empty() {
                return Err(ApiError::bad_request("飞书渠道没有填 Webhook 地址"));
            }
            // 飞书的 text 消息不单独处理 @：需要 @ 时在正文里写 <at user_id="…">，
            // 但那是另一个渠道的语义，这里保持 payload 与契约一致。
            let payload = json!({
                "msg_type": "text",
                "content": { "text": text },
            });
            http_json(webhook, &payload).await
        }
        _ => {
            // 通用：任意接口。URL 里可以放 `{title}` `{text}` 占位，
            // 也可以什么都不放（那就默认 POST {"msgtype":"text","text":{"content":…}}，
            // 钉钉、飞书、Slack、自定义服务端都认这个形状）。
            let url = webhook
                .replace("{title}", &urlencode(title))
                .replace("{text}", &urlencode(&text));
            let payload = json!({
                "msgtype": "text", "msg_type": "text",
                "text": { "content": text }
            });
            http_json(&url, &payload).await
        }
    }
}

fn urlencode(s: &str) -> String {
    let mut out = String::new();
    for b in s.as_bytes() {
        match *b {
            b if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') => {
                out.push(b as char)
            }
            b' ' => out.push_str("%20"),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn log(
    db: SqlitePool,
    channel: String,
    event: String,
    run_id: i64,
    res: Option<SendResult>,
    err: Option<String>,
) {
    tokio::spawn(async move {
        let (ok, status, ms, body) = match (res, err) {
            (Some(r), _) => (r.ok, r.status, r.ms, r.response),
            (None, e) => (false, 0, 0, e.unwrap_or_default()),
        };
        let _ = sqlx::query(
            "INSERT INTO notify_log (at, channel, event, run_id, ok, status, ms, body) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(now())
        .bind(&channel)
        .bind(&event)
        .bind(run_id)
        .bind(ok as i64)
        .bind(status)
        .bind(ms)
        .bind(&body)
        .execute(&db)
        .await;
        // 只留最近 LOG_KEEP 条
        let _ =
            sqlx::query("DELETE FROM notify_log WHERE id <= (SELECT MAX(id) FROM notify_log) - ?")
                .bind(LOG_KEEP)
                .execute(&db)
                .await;
    });
}

// ---------------------------------------------------------------- 触发

/// 同步投递：给内部接口用。调用方需要知道「到底发没发出去」，所以这里不 spawn。
pub async fn deliver_run(state: &AppState, run_id: i64) -> anyhow::Result<()> {
    notify_run(state, run_id).await
}

pub async fn deliver_chain(state: &AppState, chain_run_id: i64, docs: i64) -> anyhow::Result<()> {
    if docs <= 0 {
        return Ok(());
    }
    notify_chain(state, chain_run_id).await
}

async fn matches(db: &SqlitePool, channels: &[Row1], f: &Facts) -> Vec<Row1> {
    // 场景开关
    let scene = match f.status.as_str() {
        "FAILED" | "PARTIAL" | "STOPPED" => "fail",
        _ => "all",
    };
    if !scene_on(db, scene).await {
        return Vec::new();
    }
    let mut want: Vec<Row1> = Vec::new();
    for c in channels {
        // 模板只决定「发不发」：同一套模板管所有渠道
        let tpl = c.template.clone();
        let on_event: String = cfg_get(
            db,
            &format!(
                "notify_tpl_{}_event",
                if tpl.is_empty() { "default" } else { &tpl }
            ),
        )
        .await
        .unwrap_or_else(|| {
            if scene == "all" {
                "all".into()
            } else {
                "fail".into()
            }
        });
        if !on_event.split(',').any(|s| s.trim() == scene) {
            continue;
        }
        want.push(c.clone());
    }
    want
}

async fn render_for(db: &SqlitePool, f: &Facts) -> (String, String) {
    let scene = match f.status.as_str() {
        "FAILED" | "PARTIAL" | "STOPPED" => "fail",
        _ => "all",
    };
    let title_tpl = cfg_get(db, &format!("notify_title_{scene}"))
        .await
        .unwrap_or_else(|| default_template(scene).0);
    let body_tpl = cfg_get(db, &format!("notify_body_{scene}"))
        .await
        .unwrap_or_else(|| default_template(scene).1);
    let vars = f.vars();
    (render(&title_tpl, &vars), render(&body_tpl, &vars))
}

async fn active_channels(db: &SqlitePool) -> Vec<Row1> {
    let Ok(rows) = sqlx::query("SELECT id FROM notify_channel WHERE enabled = 1 ORDER BY id")
        .fetch_all(db)
        .await
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for r in rows {
        let id: i64 = r.get("id");
        if let Ok(c) = load_row(db, id).await {
            out.push(c);
        }
    }
    out
}

async fn deliver(
    state: &AppState,
    f: Facts,
    event: &str,
    apply_run_policy: bool,
) -> anyhow::Result<()> {
    let db = &state.db;
    // 任务级策略：none 不发；fail 只发失败；all 都发（=上面已筛过）。
    // 变更队列的 run id 来自 chain_run，不是 run；拿它去 run 表可能偶然撞到
    // 一条无关普通运行，套用其 notify 策略会静默吞掉通知。只有普通运行才查。
    if apply_run_policy {
        let policy: String = sqlx::query_scalar(
            "SELECT COALESCE(j.notify,'') FROM run r LEFT JOIN job j ON j.id = r.job_id WHERE r.id = ?",
        )
        .bind(f.run_id)
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
        .unwrap_or_default();
        let policy = policy.trim().to_ascii_lowercase();
        if policy == "none" {
            return Ok(());
        }
        if policy == "fail" && !matches!(f.status.as_str(), "FAILED" | "PARTIAL" | "STOPPED") {
            return Ok(());
        }
    }
    let chans = active_channels(db).await;
    if chans.is_empty() {
        return Ok(());
    }
    let want = matches(db, &chans, &f).await;
    if want.is_empty() {
        return Ok(());
    }
    let (title, body) = render_for(db, &f).await;
    for c in want {
        let r = send_one(Payload {
            kind: &c.kind,
            webhook: &c.webhook,
            secret: &c.secret,
            appid: &c.appid,
            agent: &c.agent,
            mention: &c.mention,
            template: &c.template,
            openid: &c.openid,
            title: &title,
            body: &body,
        })
        .await;
        match r {
            Ok(res) => {
                tracing::info!(
                    "推送已发送：渠道 {} / run {} / {}ms",
                    c.name,
                    f.run_id,
                    res.ms
                );
                log(
                    db.clone(),
                    c.name.clone(),
                    event.to_string(),
                    f.run_id,
                    Some(res),
                    None,
                );
            }
            Err(e) => {
                let msg = format!("{e:?}");
                tracing::warn!("推送失败：渠道 {} / {msg}", c.name);
                log(
                    db.clone(),
                    c.name.clone(),
                    event.to_string(),
                    f.run_id,
                    None,
                    Some(msg),
                );
            }
        }
    }
    Ok(())
}

/// 任务运行结束后推送。
pub async fn notify_run(state: &AppState, run_id: i64) -> anyhow::Result<()> {
    let Some(f) = facts_of_run(&state.db, run_id).await else {
        return Ok(());
    };
    deliver(state, f, "run", true).await
}

/// 变更队列捕捉到单据后推送。
pub async fn notify_chain(state: &AppState, chain_run_id: i64) -> anyhow::Result<()> {
    if !scene_on(&state.db, "change").await {
        return Ok(());
    }
    let Some(f) = facts_of_chain_run(&state.db, chain_run_id).await else {
        return Ok(());
    };
    deliver(state, f, "change", false).await
}

// ---------------------------------------------------------------- 引擎侧告警

/// SLA 超时 / 连续失败这类「引擎侧」告警：直接挑启用中的渠道逐个发，结果写 `notify_log`。
///
/// 为什么不复用 `deliver`：`deliver` 是「一次运行结束」的被动推送，要按 run 的状态挑
/// 场景模板，还会被「只在失败时通知」的开关筛掉；SLA 告警发生在运行还没结束的时候，
/// 没有 Facts 可渲染，也不该被结束事件的场景过滤。这里只借用发送和日志两条通路。
///
/// 任务显式写了 `notify=none` 就不打扰；其余策略都该收到告警——SLA 是「还在跑但慢了」，
/// 不属于任何一次结束事件，按失败/成功去筛都会漏。
///
/// 返回发送成功的渠道数，0 表示没有可用渠道（调用方只记日志，不重试）。
pub async fn send_alert(
    state: &AppState,
    event: &str,
    title: &str,
    body: &str,
    run_id: i64,
) -> usize {
    let db = &state.db;
    let policy: String = sqlx::query_scalar(
        "SELECT COALESCE(j.notify,'') FROM run r LEFT JOIN job j ON j.id = r.job_id WHERE r.id = ?",
    )
    .bind(run_id)
    .fetch_optional(db)
    .await
    .ok()
    .flatten()
    .unwrap_or_default();
    if policy.trim().eq_ignore_ascii_case("none") {
        return 0;
    }
    let mut sent = 0usize;
    for c in active_channels(db).await {
        let r = send_one(Payload {
            kind: &c.kind,
            webhook: &c.webhook,
            secret: &c.secret,
            appid: &c.appid,
            agent: &c.agent,
            mention: &c.mention,
            template: &c.template,
            openid: &c.openid,
            title,
            body,
        })
        .await;
        match r {
            Ok(res) => {
                if res.ok {
                    sent += 1;
                }
                tracing::info!("告警已发送：渠道 {} / {event} / {}ms", c.name, res.ms);
                log(
                    db.clone(),
                    c.name.clone(),
                    event.to_string(),
                    run_id,
                    Some(res),
                    None,
                );
            }
            Err(e) => {
                let msg = format!("{e:?}");
                tracing::warn!("告警发送失败：渠道 {} / {event} / {msg}", c.name);
                log(
                    db.clone(),
                    c.name.clone(),
                    event.to_string(),
                    run_id,
                    None,
                    Some(msg),
                );
            }
        }
    }
    sent
}

/// 按规则配置的渠道发送，返回发送成功的渠道数。
///
/// `channels` 为空 = 用默认（所有启用中的渠道）；非空 = 只发逗号分隔的渠道 id，
/// 且只发仍启用的（规则里配了但人已经把渠道停用，说明不想再收到）。
/// 每发一次写一行 `notify_log`，事件名用 `stat`，和现有 `run` / `change` / `test` 并列。
pub async fn send_stat_alert(
    state: &AppState,
    channels: &str,
    rule_name: &str,
    title: &str,
    body: &str,
) -> usize {
    let ids: Vec<i64> = channels
        .split(',')
        .filter_map(|s| s.trim().parse::<i64>().ok())
        .collect();
    let mut rows: Vec<sqlx::sqlite::SqliteRow> = Vec::new();
    if ids.is_empty() {
        match sqlx::query("SELECT * FROM notify_channel WHERE enabled = 1 ORDER BY id")
            .fetch_all(&state.db)
            .await
        {
            Ok(v) => rows = v,
            Err(e) => {
                tracing::warn!("读取通知渠道失败：{e:#}");
                return 0;
            }
        }
    } else {
        for id in ids {
            match sqlx::query("SELECT * FROM notify_channel WHERE id = ? AND enabled = 1")
                .bind(id)
                .fetch_optional(&state.db)
                .await
            {
                Ok(Some(r)) => rows.push(r),
                Ok(None) => {
                    tracing::warn!("指标规则「{}」指定的渠道 {id} 不存在或已停用", rule_name)
                }
                Err(e) => tracing::warn!("读取通知渠道 {id} 失败：{e:#}"),
            }
        }
    }

    let mut sent = 0usize;
    for r in &rows {
        let name: String = r.get("name");
        let kind: String = r.get("kind");
        let webhook: String = r.get("webhook");
        let stored: String = r.get("secret");
        // secret 和 notify.rs 里的 load_row 一样是加密存的，发送前解密；
        // 不要直接 bind 密文，否则渠道那边只会返回 400。
        let secret = if stored.is_empty() {
            String::new()
        } else {
            crate::crypto::decrypt(&stored)
        };
        let appid: String = r.get("appid");
        let agent: String = r.get("agent");
        let mention: String = r.get("mention");
        let template: String = r.get("template");
        let openid: String = r.get("openid");

        let res = send_one(Payload {
            kind: &kind,
            webhook: &webhook,
            secret: &secret,
            appid: &appid,
            agent: &agent,
            mention: &mention,
            template: &template,
            openid: &openid,
            title,
            body,
        })
        .await;
        let (ok, status, ms, response) = match res {
            Ok(x) => (x.ok, x.status, x.ms, x.response),
            Err(e) => (false, 0, 0, format!("{e:?}")),
        };
        let body_tail: String = response.chars().take(600).collect();
        if let Err(e) = sqlx::query(
            "INSERT INTO notify_log (at, channel, event, run_id, ok, status, ms, body) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(crate::db::now())
        .bind(&name)
        .bind("stat")
        .bind(0i64)
        .bind(ok as i64)
        .bind(status)
        .bind(ms)
        .bind(&body_tail)
        .execute(&state.db)
        .await
        {
            tracing::warn!("写 notify_log 失败：{e:#}");
        }
        if ok {
            sent += 1;
        } else {
            tracing::warn!("指标告警发送失败：渠道 {name} / {response}");
        }
    }
    sent
}

// ---------------------------------------------------------------- HTTP API

fn row_out(r: &sqlx::sqlite::SqliteRow) -> ChannelOut {
    let stored: String = r.get("secret");
    ChannelOut {
        id: r.get("id"),
        name: r.get("name"),
        kind: r.get("kind"),
        webhook: r.get("webhook"),
        has_secret: !stored.is_empty(),
        appid: r.get("appid"),
        agent: r.get("agent"),
        mention: r.get("mention"),
        template: r.get("template"),
        openid: r.get("openid"),
        enabled: r.get::<i64, _>("enabled") != 0,
        remark: r.get("remark"),
        created_at: r.get("created_at"),
        updated_at: r.get("updated_at"),
    }
}

pub async fn list(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let rows = sqlx::query("SELECT * FROM notify_channel ORDER BY id")
        .fetch_all(&st.db)
        .await
        .api_err()?;
    Ok(Json(
        json!({ "items": rows.iter().map(row_out).collect::<Vec<_>>() }),
    ))
}

fn valid_kind(k: &str) -> bool {
    matches!(
        k,
        "wecom" | "wecomapp" | "wechat" | "webhook" | "dingtalk" | "feishu"
    )
}

fn validate_channel_fields(kind: &str, webhook: &str) -> Result<(), String> {
    if matches!(kind, "wecom" | "webhook" | "dingtalk" | "feishu") && webhook.trim().is_empty() {
        return Err("Webhook 地址不能为空".to_string());
    }
    Ok(())
}

pub async fn create(
    State(st): State<AppState>,
    Json(inp): Json<ChannelIn>,
) -> ApiResult<Json<ChannelOut>> {
    if inp.name.trim().is_empty() {
        return Err(ApiError::bad_request("渠道名称不能为空"));
    }
    if !valid_kind(&inp.kind) {
        return Err(ApiError::bad_request(
            "渠道类型不对，只支持 wecom / wecomapp / wechat / webhook / dingtalk / feishu",
        ));
    }
    validate_channel_fields(&inp.kind, &inp.webhook).map_err(ApiError::bad_request)?;
    let secret = if inp.secret.is_empty() {
        String::new()
    } else {
        crate::crypto::encrypt(&inp.secret).map_err(ApiError::internal)?
    };
    let ts = now();
    let id = sqlx::query(
        "INSERT INTO notify_channel (name, kind, webhook, secret, appid, agent, mention, template, \
         openid, enabled, remark, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(inp.name.trim())
    .bind(&inp.kind)
    .bind(&inp.webhook)
    .bind(&secret)
    .bind(&inp.appid)
    .bind(&inp.agent)
    .bind(&inp.mention)
    .bind(&inp.template)
    .bind(&inp.openid)
    .bind(inp.enabled as i64)
    .bind(&inp.remark)
    .bind(&ts)
    .bind(&ts)
    .execute(&st.db)
    .await
    .api_err()?
    .last_insert_rowid();
    one(State(st), Path(id)).await
}

pub async fn one(State(st): State<AppState>, Path(id): Path<i64>) -> ApiResult<Json<ChannelOut>> {
    let r = sqlx::query("SELECT * FROM notify_channel WHERE id = ?")
        .bind(id)
        .fetch_optional(&st.db)
        .await
        .api_err()?
        .ok_or_else(|| ApiError::not_found(format!("推送渠道 {id} 不存在")))?;
    Ok(Json(row_out(&r)))
}

pub async fn update(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(inp): Json<ChannelIn>,
) -> ApiResult<Json<ChannelOut>> {
    if !valid_kind(&inp.kind) {
        return Err(ApiError::bad_request("渠道类型不对"));
    }
    validate_channel_fields(&inp.kind, &inp.webhook).map_err(ApiError::bad_request)?;
    // secret 空串 = 不改（界面上看不到原值，不能因为没重新输入就被清掉）
    let cur = load_row(&st.db, id).await?;
    let secret = if inp.secret.is_empty() {
        crate::crypto::encrypt(&cur.secret).map_err(ApiError::internal)?
    } else {
        crate::crypto::encrypt(&inp.secret).map_err(ApiError::internal)?
    };
    let n = sqlx::query(
        "UPDATE notify_channel SET name=?, kind=?, webhook=?, secret=?, appid=?, agent=?, \
         mention=?, template=?, openid=?, enabled=?, remark=?, updated_at=? WHERE id=?",
    )
    .bind(inp.name.trim())
    .bind(&inp.kind)
    .bind(&inp.webhook)
    .bind(&secret)
    .bind(&inp.appid)
    .bind(&inp.agent)
    .bind(&inp.mention)
    .bind(&inp.template)
    .bind(&inp.openid)
    .bind(inp.enabled as i64)
    .bind(&inp.remark)
    .bind(now())
    .bind(id)
    .execute(&st.db)
    .await
    .api_err()?
    .rows_affected();
    if n == 0 {
        return Err(ApiError::not_found(format!("推送渠道 {id} 不存在")));
    }
    // 密钥换了就把缓存的 access_token 丢掉
    if !inp.secret.is_empty() {
        token_cache().lock().await.clear();
    }
    one(State(st), Path(id)).await
}

pub async fn remove(State(st): State<AppState>, Path(id): Path<i64>) -> ApiResult<Json<Value>> {
    let n = sqlx::query("DELETE FROM notify_channel WHERE id = ?")
        .bind(id)
        .execute(&st.db)
        .await
        .api_err()?
        .rows_affected();
    if n == 0 {
        return Err(ApiError::not_found(format!("推送渠道 {id} 不存在")));
    }
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct TestIn {
    /// 可选：测运行时用的假数据（默认造一次「成功」）
    #[serde(default)]
    pub status: Option<String>,
}

pub async fn test(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(inp): Json<TestIn>,
) -> ApiResult<Json<Value>> {
    let c = load_row(&st.db, id).await?;
    let status = inp.status.unwrap_or_else(|| "SUCCEEDED".into());
    let f = Facts {
        kind: "测试推送".into(),
        job_name: "测试任务".into(),
        run_id: 0,
        status,
        total: 5,
        ok: 5,
        failed: 0,
        rows: 12345,
        started_at: chrono::Local::now()
            .format("%Y-%m-%dT%H:%M:%S%.3f%:z")
            .to_string(),
        elapsed_ms: 133_000,
        bad: Vec::new(),
    };
    let (title, body) = render_for(&st.db, &f).await;
    let r = send_one(Payload {
        kind: &c.kind,
        webhook: &c.webhook,
        secret: &c.secret,
        appid: &c.appid,
        agent: &c.agent,
        mention: &c.mention,
        template: &c.template,
        openid: &c.openid,
        title: &title,
        body: &body,
    })
    .await?;
    let out = json!({
        "ok": r.ok, "status": r.status, "ms": r.ms,
        "response": r.response, "title": title, "body": body,
    });
    log(
        st.db.clone(),
        c.name.clone(),
        "test".into(),
        0,
        Some(r),
        None,
    );
    Ok(Json(out))
}

pub async fn logs(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let rows = sqlx::query("SELECT * FROM notify_log ORDER BY id DESC LIMIT 100")
        .fetch_all(&st.db)
        .await
        .api_err()?;
    let items: Vec<Value> = rows
        .iter()
        .map(|r| {
            json!({
                "id": r.get::<i64, _>("id"),
                "at": r.get::<String, _>("at"),
                "channel": r.get::<String, _>("channel"),
                "event": r.get::<String, _>("event"),
                "run_id": r.get::<i64, _>("run_id"),
                "ok": r.get::<i64, _>("ok") != 0,
                "status": r.get::<i64, _>("status"),
                "ms": r.get::<i64, _>("ms"),
                "body": r.get::<String, _>("body"),
            })
        })
        .collect();
    Ok(Json(json!({ "items": items })))
}

pub async fn get_tpl(State(st): State<AppState>) -> ApiResult<Json<TemplateOut>> {
    async fn get(st: &AppState, k: &str, d: String) -> String {
        cfg_get(&st.db, k).await.unwrap_or(d)
    }
    async fn flag(st: &AppState, scene: &str) -> bool {
        let key = format!("notify_on_{scene}");
        let d = if scene == "fail" { "1" } else { "0" };
        cfg_get(&st.db, &key).await.unwrap_or_else(|| d.into()) == "1"
    }
    let (on_fail, on_all, on_change) = (
        flag(&st, "fail").await,
        flag(&st, "all").await,
        flag(&st, "change").await,
    );
    let on_event = get(&st, "notify_tpl_default_event", "fail,all".into()).await;
    let (dt, db_) = default_template("fail");
    let (_at, ab) = default_template("all");
    Ok(Json(TemplateOut {
        on_event: on_event.clone(),
        title: get(&st, "notify_title_fail", dt.clone()).await,
        body: get(&st, "notify_body_fail", db_.clone()).await,
        job_ids: Vec::new(),
        tokens: tokens(),
        on_fail,
        on_all,
        on_change,
        defaults: json!({
            "title_fail": dt, "body_fail": db_,
            "title_all": default_template("all").0, "body_all": ab,
        }),
    }))
}

/// 模板与时序设置。整块写进去，改完下一轮就用上，不用重启。
pub async fn put_tpl(State(st): State<AppState>, Json(t): Json<Value>) -> ApiResult<Json<Value>> {
    for scene in ["fail", "all", "change"] {
        if let Some(v) = t.get(format!("title_{scene}")).and_then(|v| v.as_str()) {
            if !v.trim().is_empty() {
                cfg_set(&st.db, &format!("notify_title_{scene}"), v)
                    .await
                    .api_err()?;
            }
        }
        if let Some(v) = t.get(format!("body_{scene}")).and_then(|v| v.as_str()) {
            if !v.trim().is_empty() {
                cfg_set(&st.db, &format!("notify_body_{scene}"), v)
                    .await
                    .api_err()?;
            }
        }
        if let Some(v) = t.get(format!("on_{scene}")).and_then(|v| v.as_bool()) {
            cfg_set(
                &st.db,
                &format!("notify_on_{scene}"),
                if v { "1" } else { "0" },
            )
            .await
            .api_err()?;
        }
    }
    if let Some(v) = t.get("on_event").and_then(|v| v.as_str()) {
        cfg_set(&st.db, "notify_tpl_default_event", v)
            .await
            .api_err()?;
    }
    get_tpl(State(st))
        .await
        .map(|Json(t)| Json(serde_json::to_value(t).unwrap_or_default()))
}

/// 预览：不发出去，只回渲染结果。界面上边改模板边看效果。
#[derive(Deserialize)]
pub struct PreviewIn {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub status: Option<String>,
}

pub async fn preview(Json(p): Json<PreviewIn>) -> ApiResult<Json<Value>> {
    let f = Facts {
        kind: "表同步".into(),
        job_name: "示例任务·华东区销售单".into(),
        run_id: 999,
        status: p.status.unwrap_or_else(|| "FAILED".into()),
        total: 5,
        ok: 4,
        failed: 1,
        rows: 1_234_567,
        started_at: chrono::Local::now()
            .format("%Y-%m-%dT%H:%M:%S%.3f%:z")
            .to_string(),
        elapsed_ms: 451_000,
        bad: vec!["VBAP: 源端连接超时".into(), "VBKD: 写 Doris 失败".into()],
    };
    let vars = f.vars();
    Ok(Json(json!({
        "title": render(&p.title, &vars),
        "body": render(&p.body, &vars),
        "rendered": format!("{}\n{}", render(&p.title, &vars), render(&p.body, &vars)),
    })))
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notify/channels", get(list).post(create))
        .route(
            "/api/notify/channels/{id}",
            get(one).put(update).delete(remove),
        )
        .route("/api/notify/channels/{id}/test", post(test))
        .route("/api/notify/logs", get(logs))
        .route("/api/notify/template", get(get_tpl).post(put_tpl))
        .route("/api/notify/preview", post(preview))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn placeholders_are_replaced() {
        let vars = vec![
            ("{任务名}".to_string(), "SO".to_string()),
            ("{状态中文}".to_string(), "失败".to_string()),
        ];
        assert_eq!(render("{任务名} {状态中文}", &vars), "SO 失败");
        // 不认识的占位符原样保留，方便用户看出模板写错了
        assert_eq!(render("{任务名} {未知}", &vars), "SO {未知}");
    }

    #[test]
    fn numbers_get_thousands_sep() {
        assert_eq!(thousands(0), "0");
        assert_eq!(thousands(999), "999");
        assert_eq!(thousands(1000), "1,000");
        assert_eq!(thousands(1234567), "1,234,567");
        assert_eq!(thousands(-1234), "-1,234");
    }

    #[test]
    fn durations_read_like_a_person_wrote_them() {
        assert_eq!(human_ms(800), "800ms");
        assert_eq!(human_ms(2000), "2s");
        assert_eq!(human_ms(133_000), "2m13s");
        assert_eq!(human_ms(3_900_000), "1h5m");
    }

    #[test]
    fn channel_kinds_are_whitelisted() {
        assert!(valid_kind("wecom"));
        assert!(valid_kind("webhook"));
        assert!(valid_kind("dingtalk"));
        assert!(valid_kind("feishu"));
        assert!(!valid_kind("sms"));
    }

    #[test]
    fn dingtalk_mention_splits_all_and_phones() {
        let (mobiles, at_all) = split_mention("@all,13800000000");
        assert!(at_all);
        assert_eq!(mobiles, vec!["13800000000".to_string()]);
        let (mobiles, at_all) = split_mention("13800000000，13900000000");
        assert!(!at_all);
        assert_eq!(mobiles.len(), 2);
        let (mobiles, at_all) = split_mention("");
        assert!(!at_all);
        assert!(mobiles.is_empty());
    }
}
