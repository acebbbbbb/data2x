//! 跨服务共享的目录布局契约。
//!
//! dbt 项目目录是文件系统边界，不属于 modeling 业务模块：control 的备份和血缘
//! 也需要定位它。这里只保留路径规则，避免 control 为了一个目录函数又编译 modeling。

use std::ffi::OsStr;
use std::path::{Path, PathBuf};

/// 进程级环境变量测试锁（PT-10）。
///
/// `DATA2X_DBT_DIR` / `DATA2X_DB` / 下载限制等 env 都是进程级全局状态；各测试模块
/// 必须使用同一把锁，才能保证并行执行时不互相污染（此前 `api::system::tests` 用
/// 模块私有锁、`paths::tests` 不持锁，导致 `dbt_dir` 读到别的用例设置的临时目录）。
/// 纯 `#[test]` 用 `blocking_lock()`，异步测试用 `.lock().await`。
#[cfg(test)]
pub(crate) static TEST_ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 纯逻辑：根据 `DATA2X_DBT_DIR` 的环境值（`None` 表示未设置）与 work_dir 计算 dbt 目录。
///
/// 不读取进程环境，便于 `paths::tests` 直接测纯逻辑，不受并行测试污染。
pub fn dbt_dir_from(env_val: Option<&OsStr>, work_dir: &str) -> PathBuf {
    if let Some(p) = env_val {
        let p = p.to_string_lossy();
        if !p.trim().is_empty() {
            return PathBuf::from(p.as_ref());
        }
    }
    let w = Path::new(work_dir);
    match w.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.join("dbt"),
        _ => PathBuf::from("data/dbt"),
    }
}

/// dbt 项目目录。
///
/// `DATA2X_DBT_DIR` 优先；否则 `<work_dir 的父目录>/dbt`（work_dir 默认 data/runs）。
pub fn dbt_dir(work_dir: &str) -> PathBuf {
    let env_val = std::env::var_os("DATA2X_DBT_DIR");
    dbt_dir_from(env_val.as_deref(), work_dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 在共享锁保护下临时设置/移除进程 env，退出时恢复原值。
    struct EnvRestore {
        key: &'static str,
        saved: Option<std::ffi::OsString>,
    }

    impl EnvRestore {
        fn set(key: &'static str, val: Option<&OsStr>) -> Self {
            let saved = std::env::var_os(key);
            match val {
                Some(v) => std::env::set_var(key, v),
                None => std::env::remove_var(key),
            }
            Self { key, saved }
        }
    }

    impl Drop for EnvRestore {
        fn drop(&mut self) {
            match &self.saved {
                Some(v) => std::env::set_var(self.key, v),
                None => std::env::remove_var(self.key),
            }
        }
    }

    #[test]
    fn dbt_dir_from_prefers_non_empty_env() {
        assert_eq!(
            dbt_dir_from(Some(OsStr::new("/custom/dbt")), "data/runs"),
            PathBuf::from("/custom/dbt")
        );
        // 前后空白不裁剪路径本身，但「全空白」视为未设置。
        assert_eq!(
            dbt_dir_from(Some(OsStr::new(" /custom/dbt ")), "data/runs"),
            PathBuf::from(" /custom/dbt ")
        );
    }

    #[test]
    fn dbt_dir_from_falls_back_to_work_dir_parent_or_data_dbt() {
        for env in [None, Some(OsStr::new("")), Some(OsStr::new("   "))] {
            assert_eq!(dbt_dir_from(env, "data/runs"), PathBuf::from("data/dbt"));
            assert_eq!(dbt_dir_from(env, "runs"), PathBuf::from("data/dbt"));
            assert_eq!(
                dbt_dir_from(env, "/srv/data/runs"),
                PathBuf::from("/srv/data/dbt")
            );
            assert_eq!(
                dbt_dir_from(env, "relative/nested/runs"),
                PathBuf::from("relative/nested/dbt")
            );
        }
    }

    /// PT-10：`DATA2X_DBT_DIR` 优先；整个用例持有 crate 级共享锁，不会被
    /// `api::system::tests` 的临时目录夹具污染。
    #[test]
    fn dbt_dir_uses_process_env_under_shared_lock() {
        let _guard = TEST_ENV_LOCK.blocking_lock();
        let _env = EnvRestore::set(
            "DATA2X_DBT_DIR",
            Some(OsStr::new("/tmp/data2x-paths-test-dbt")),
        );
        assert_eq!(
            dbt_dir("data/runs"),
            PathBuf::from("/tmp/data2x-paths-test-dbt")
        );
    }

    /// PT-10：未设置/空白 `DATA2X_DBT_DIR` 时按 work_dir 父目录推导，默认 data/dbt。
    /// 必须与其它 env 测试共用同一把锁，并显式清空 env，消除对执行顺序的依赖。
    #[test]
    fn dbt_dir_follows_work_dir_parent_and_default() {
        let _guard = TEST_ENV_LOCK.blocking_lock();
        for env in [None, Some(OsStr::new("   "))] {
            let _env = EnvRestore::set("DATA2X_DBT_DIR", env);
            assert_eq!(
                dbt_dir("data/runs").file_name().and_then(|s| s.to_str()),
                Some("dbt")
            );
            assert_eq!(dbt_dir("data/runs"), PathBuf::from("data/dbt"));
            assert_eq!(dbt_dir("runs"), PathBuf::from("data/dbt"));
            assert_eq!(dbt_dir("/srv/data/runs"), PathBuf::from("/srv/data/dbt"));
        }
    }
}
