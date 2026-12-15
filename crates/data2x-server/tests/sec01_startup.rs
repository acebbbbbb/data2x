//! SEC-01 启动级回归：直接启动真实单体二进制，验证内部令牌校验
//! 在日志、建库、迁移等任何副作用之前 fail-closed。
//!
//! 纯函数级规则见 `internal_auth::tests`；这里补「真实进程退出码 + stderr +
//! 未创建数据库文件」的证据。

use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicU32, Ordering};

static SEQ: AtomicU32 = AtomicU32::new(0);

fn temp_db_path() -> (PathBuf, PathBuf) {
    let n = SEQ.fetch_add(1, Ordering::SeqCst);
    let dir =
        std::env::temp_dir().join(format!("data2x-sec01-startup-{}-{}", std::process::id(), n));
    let db = dir.join("data2x.db");
    (dir, db)
}

/// 启动真实二进制；清掉外部可能存在的 DATA2X_* 开关，保证测试独立。
fn run_binary(cleanup_dir: &Path, db: &Path, envs: &[(&str, &str)]) -> Output {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_data2x"));
    for key in [
        "DATA2X_INTERNAL_TOKEN",
        "DATA2X_DEV_MODE",
        "DATA2X_ROLE",
        "DATA2X_EXECUTOR_URL",
        "DATA2X_NOTIFY_URL",
        "DATA2X_DEPS",
        "DATA2X_DB",
        "DATA2X_ADDR",
    ] {
        cmd.env_remove(key);
    }
    cmd.env("DATA2X_DB", db);
    // 万一将来校验被绕过去，也别占 8787 端口。
    cmd.env("DATA2X_ADDR", "127.0.0.1:0");
    for (k, v) in envs {
        cmd.env(k, v);
    }
    let out = cmd.output().expect("spawn data2x binary");
    // 校验失败路径不应创建数据库目录/文件。
    assert!(
        !cleanup_dir.exists(),
        "启动配置校验失败前不应产生任何数据目录副作用: {}",
        cleanup_dir.display()
    );
    out
}

fn stderr(out: &Output) -> String {
    String::from_utf8_lossy(&out.stderr).to_string()
}

#[test]
fn production_without_token_exits_before_creating_db() {
    let (dir, db) = temp_db_path();
    let out = run_binary(&dir, &db, &[]);
    assert!(
        !out.status.success(),
        "missing internal token must fail startup"
    );
    let err = stderr(&out);
    assert!(
        err.contains("DATA2X_INTERNAL_TOKEN 未配置或为空白"),
        "stderr should explain missing token, got: {err}"
    );
    assert!(
        err.contains("DATA2X_DEV_MODE=1"),
        "stderr should mention the explicit local-dev opt-in, got: {err}"
    );
    assert!(!db.exists());
}

#[test]
fn placeholder_short_and_low_entropy_tokens_are_rejected() {
    let cases: [(&str, &str); 4] = [
        ("d2x-dev-token", "占位值或弱口令"),
        ("change-me-in-production", "占位值或弱口令"),
        ("short-token-123", "过短"),
        (
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "重复模式",
        ),
    ];
    for (token, expected) in cases {
        let (dir, db) = temp_db_path();
        let out = run_binary(&dir, &db, &[("DATA2X_INTERNAL_TOKEN", token)]);
        assert!(
            !out.status.success(),
            "weak token must be rejected: {token}"
        );
        let err = stderr(&out);
        assert!(err.contains(expected), "token case {expected}: got {err}");
        assert!(
            !err.contains(token),
            "startup error must never echo the token value: {err}"
        );
        assert!(!db.exists());
    }
}

#[test]
fn split_role_and_downstream_cannot_use_dev_ephemeral_token() {
    // 拆分角色：即使显式开了 DEV_MODE 且是 all，也不能各自随机生成。
    for envs in [
        vec![("DATA2X_ROLE", "executor"), ("DATA2X_DEV_MODE", "1")],
        vec![("DATA2X_ROLE", "control"), ("DATA2X_DEV_MODE", "1")],
        vec![
            ("DATA2X_DEV_MODE", "1"),
            ("DATA2X_EXECUTOR_URL", "http://127.0.0.1:8788"),
        ],
        vec![
            ("DATA2X_DEV_MODE", "1"),
            ("DATA2X_NOTIFY_URL", "http://127.0.0.1:8789"),
        ],
    ] {
        let (dir, db) = temp_db_path();
        let out = run_binary(&dir, &db, &envs);
        assert!(
            !out.status.success(),
            "split deployment must not start without token: {envs:?}"
        );
        let err = stderr(&out);
        assert!(
            err.contains("拆分部署"),
            "stderr should explain split deployment requires a shared token: {err}"
        );
        assert!(!db.exists());
    }
}

#[test]
fn invalid_dev_mode_value_is_rejected_instead_of_silently_disabled() {
    let (dir, db) = temp_db_path();
    let token = "9f2c4b7e1a6d8035c4e9f1a7b3d60258e7c1a4f9b2d6083e5a1c7f4b9d2e6035";
    let out = run_binary(
        &dir,
        &db,
        &[
            ("DATA2X_INTERNAL_TOKEN", token),
            ("DATA2X_DEV_MODE", "maybe"),
        ],
    );
    assert!(!out.status.success());
    let err = stderr(&out);
    assert!(err.contains("DATA2X_DEV_MODE 取值无效"), "got: {err}");
    assert!(!db.exists());
}
