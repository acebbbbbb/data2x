use anyhow::{bail, Context};
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JobState {
    Running,
    Succeeded,
    Failed(String),
    Canceled,
    Unknown(String),
}

#[derive(Clone)]
pub struct StClient {
    base: String,
    http: reqwest::Client,
}

fn pick_id(v: &Value) -> Option<String> {
    v.get("jobId")
        .and_then(|x| x.as_str())
        .or_else(|| {
            v.get("data")
                .and_then(|d| d.get("jobId"))
                .and_then(|x| x.as_str())
        })
        .map(|s| s.to_string())
}

fn pick_status(v: &Value) -> Option<String> {
    v.get("jobStatus")
        .and_then(|x| x.as_str())
        .or_else(|| {
            v.get("data")
                .and_then(|d| d.get("jobStatus"))
                .and_then(|x| x.as_str())
        })
        .map(|s| s.to_ascii_uppercase())
}

pub struct JobInfo {
    pub state: JobState,
    pub rows: Option<i64>,
}

impl StClient {
    pub fn new(base: impl Into<String>) -> Self {
        Self {
            base: base.into().trim_end_matches('/').to_string(),
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(30))
                .build()
                .unwrap_or_default(),
        }
    }

    /// 提交作业，返回 SeaTunnel 的 jobId。
    /// 3.0.0 的 /submit-job 直接吃作业 DTO（env/jobName/source/sink 在最外层）
    pub async fn submit(&self, job_name: &str, config: &Value) -> anyhow::Result<String> {
        let mut body = config.clone();
        if let Some(m) = body.as_object_mut() {
            m.insert("jobName".into(), json!(job_name));
        }
        let res = self
            .http
            .post(format!("{}/submit-job", self.base))
            .json(&body)
            .send()
            .await
            .with_context(|| format!("连接 SeaTunnel 失败（{}）", self.base))?;
        let code = res.status();
        let text = res.text().await.unwrap_or_default();
        let v: Value = serde_json::from_str(&text).unwrap_or(json!({ "raw": text }));
        if !code.is_success() {
            let msg = v
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or(text.as_str())
                .to_string();
            bail!("SeaTunnel 拒绝作业：{msg}");
        }
        pick_id(&v).context("SeaTunnel 未返回 jobId")
    }

    pub async fn info(&self, job_id: &str) -> anyhow::Result<JobInfo> {
        let res = self
            .http
            .get(format!("{}/job-info/{job_id}", self.base))
            .send()
            .await?;
        let v: Value = res.json().await.unwrap_or(json!({}));
        let msg = v
            .get("errorMessage")
            .and_then(|m| m.as_str())
            .unwrap_or("")
            .to_string();
        let rows = v
            .get("metrics")
            .and_then(|m| {
                m.get("SinkWriteCount")
                    .or_else(|| m.get("SinkCommittedCount"))
            })
            .and_then(|x| match x {
                Value::String(s) => s.parse::<i64>().ok(),
                Value::Number(n) => n.as_i64(),
                _ => None,
            });
        let st = pick_status(&v).unwrap_or_else(|| "UNKNOWN".into());
        let state = match st.as_str() {
            "RUNNING" | "SCHEDULED" | "CREATED" | "PENDING" | "DOING_SAVEPOINT"
            | "READY_STARTING" => JobState::Running,
            "FINISHED" | "SUCCEEDED" => JobState::Succeeded,
            "FAILED" | "FAILING" => JobState::Failed(msg),
            "CANCELED" | "CANCELLED" | "STOPPED" | "SAVEPOINT_DONE" => JobState::Canceled,
            other => JobState::Unknown(other.to_string()),
        };
        Ok(JobInfo { state, rows })
    }

    pub async fn stop(&self, job_id: &str) -> anyhow::Result<()> {
        let res = self
            .http
            .post(format!("{}/stop-job", self.base))
            .json(&json!({ "jobId": job_id }))
            .send()
            .await?;
        if !res.status().is_success() {
            bail!("停止作业失败：HTTP {}", res.status());
        }
        Ok(())
    }

    pub async fn alive(&self) -> bool {
        matches!(
            self.http
                .get(format!("{}/running-jobs", self.base))
                .timeout(Duration::from_secs(5))
                .send()
                .await,
            Ok(r) if r.status().is_success()
        )
    }
}
