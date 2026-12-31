//! 资源队列的优先级与维护窗口。
//!
//! 平台里同一个「源端实例 + 目标 Doris 库」只允许一个同步在跑（见 `resource.rs`）。
//! 以前抢不到就直接跳过；现在所有触发都先落成 `run(status='PENDING')` 进持久化队列，
//! 由 `runner::dispatch_pending` 在资源空闲时按优先级派发。
//!
//! 每天 04:00–05:00（与容器 crontab 里的对账/补数对齐）是维护窗口：
//! 只放行补数/刷新类的高优先级运行，普通定时任务留在队列里等窗口结束，
//! 这样 04:00 的对账补数不会在统计/建探针的间隙被每小时任务抢走资源。
//! 窗口可用 `DATA2X_CRON_QUIET=HH:MM-HH:MM,HH:MM-HH:MM` 覆盖；设成 `off` 关闭。

use chrono::{Local, NaiveTime};

/// 普通运行（定时、手动、变更队列、回填）。
pub const PRIO_NORMAL: i64 = 0;
/// 维护/补数运行（verify_sync → refresh_table）。维护窗口内也只放行这一类。
pub const PRIO_HIGH: i64 = 100;

/// 这条运行能否在维护窗口内启动：补数/刷新（priority>=100，或旧脚本建的
/// `刷新·*` 诊断任务）放行，其余普通任务等窗口结束。
pub fn allowed_during_reserved(priority: i64, job_name: &str) -> bool {
    priority >= PRIO_HIGH || job_name.starts_with("刷新·")
}

/// 解析 `HH:MM`（秒固定为 0）。非法值返回 None。
pub fn parse_hhmm(s: &str) -> Option<NaiveTime> {
    let (h, m) = s.trim().split_once(':')?;
    let h: u32 = h.trim().parse().ok()?;
    let m: u32 = m.trim().parse().ok()?;
    NaiveTime::from_hms_opt(h, m, 0)
}

/// 解析逗号分隔的每日窗口；空串/`off`/`0` 表示不设窗口。
pub fn parse_quiet_windows(raw: &str) -> Vec<(NaiveTime, NaiveTime)> {
    let raw = raw.trim();
    if raw.is_empty() || raw.eq_ignore_ascii_case("off") || raw == "0" {
        return Vec::new();
    }
    let mut out = Vec::new();
    for part in raw.split(',') {
        let Some((a, b)) = part.split_once('-') else {
            continue;
        };
        if let (Some(start), Some(end)) = (parse_hhmm(a), parse_hhmm(b)) {
            if start != end {
                out.push((start, end));
            }
        }
    }
    out
}

/// 当前时刻是否落在任一窗口内。支持跨午夜（如 `23:00-01:00`）。
pub fn in_quiet_window(now: NaiveTime, windows: &[(NaiveTime, NaiveTime)]) -> bool {
    windows.iter().any(|(start, end)| {
        if start <= end {
            *start <= now && now < *end
        } else {
            now >= *start || now < *end
        }
    })
}

/// 每天保留的维护窗口。默认 `04:00-05:00`。
pub fn quiet_windows() -> Vec<(NaiveTime, NaiveTime)> {
    let raw =
        std::env::var("DATA2X_CRON_QUIET").unwrap_or_else(|_| "04:00-05:00".to_string());
    parse_quiet_windows(&raw)
}

/// 派发器用：现在是否处于维护窗口。
pub fn reserved_window_active() -> bool {
    in_quiet_window(Local::now().time(), &quiet_windows())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(s: &str) -> NaiveTime {
        parse_hhmm(s).unwrap()
    }

    #[test]
    fn parses_windows_and_off_switch() {
        assert!(parse_quiet_windows("").is_empty());
        assert!(parse_quiet_windows("off").is_empty());
        assert!(parse_quiet_windows("OFF").is_empty());
        assert!(parse_quiet_windows("0").is_empty());
        let ws = parse_quiet_windows("04:00-05:00, 23:30-00:30");
        assert_eq!(ws.len(), 2);
        assert_eq!(ws[0], (t("04:00"), t("05:00")));
        // 非法片段被忽略，不影响其他窗口
        assert_eq!(parse_quiet_windows("bad,04:00-05:00").len(), 1);
        assert!(parse_quiet_windows("04:00-04:00").is_empty());
    }

    #[test]
    fn window_boundaries_are_half_open() {
        let ws = parse_quiet_windows("04:00-05:00");
        assert!(!in_quiet_window(t("03:59"), &ws));
        assert!(in_quiet_window(t("04:00"), &ws));
        assert!(in_quiet_window(t("04:59"), &ws));
        assert!(!in_quiet_window(t("05:00"), &ws));
    }

    #[test]
    fn window_can_cross_midnight() {
        let ws = parse_quiet_windows("23:00-01:00");
        assert!(in_quiet_window(t("23:30"), &ws));
        assert!(in_quiet_window(t("00:30"), &ws));
        assert!(!in_quiet_window(t("01:00"), &ws));
        assert!(!in_quiet_window(t("12:00"), &ws));
    }

    #[test]
    fn reserved_window_only_allows_maintenance_runs() {
        assert!(!allowed_during_reserved(PRIO_NORMAL, "底表·VBAP（近 3 个月，每 60 分钟）"));
        assert!(allowed_during_reserved(PRIO_HIGH, "底表·VBAP（近 3 个月，每 60 分钟）"));
        assert!(allowed_during_reserved(PRIO_NORMAL, "刷新·VBAP"));
        assert!(!allowed_during_reserved(PRIO_NORMAL, "底表·VBAK"));
    }
}
