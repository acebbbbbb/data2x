//! 跨服务共享的目录布局契约。
//!
//! dbt 项目目录是文件系统边界，不属于 modeling 业务模块：control 的备份和血缘
//! 也需要定位它。这里只保留路径规则，避免 control 为了一个目录函数又编译 modeling。

use std::path::{Path, PathBuf};

/// dbt 项目目录。
///
/// `DATA2X_DBT_DIR` 优先；否则 `<work_dir 的父目录>/dbt`（work_dir 默认 data/runs）。
pub fn dbt_dir(work_dir: &str) -> PathBuf {
    if let Ok(p) = std::env::var("DATA2X_DBT_DIR") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    let w = Path::new(work_dir);
    match w.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.join("dbt"),
        _ => PathBuf::from("data/dbt"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dbt_dir_follows_work_dir_parent_and_default() {
        assert_eq!(
            dbt_dir("data/runs").file_name().and_then(|s| s.to_str()),
            Some("dbt")
        );
        assert_eq!(dbt_dir("runs"), PathBuf::from("data/dbt"));
    }
}
