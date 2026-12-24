//! 集中式路由授权策略（SEC-02）。
//!
//! 以前全局守卫 `api::auth::guard` 只判断「有没有登录」：任何登录用户都能调所有
//! `/api/*`（只读账号只在 probe 上被提前挡了一下），角色授权散落在少数 handler 里。
//! 这里把「哪条路由、哪个 HTTP 方法、最低需要什么角色」收成一张**显式**的表：
//!
//! - 键是路由匹配后的 `axum::extract::MatchedPath`（形如 `/api/jobs/{id}`），不是原始
//!   URI。原始 URI 可以做尾斜杠、`%2e`、重复斜杠等变体，拿它查表容易绕过；
//!   `MatchedPath` 是路由表里登记的那条 pattern，命中哪条路由就查哪一行。
//! - 未登记在表里的 `/api/*` 请求默认拒绝（fail-closed），不是默认放行。
//! - 非 `/api/*` 的 `/open/*`、`/mcp`、`/internal/*`、`/metrics` 与静态资源不经过
//!   session 守卫：它们各自用 API Key / 内部令牌 / 公开机制鉴权，在表里统一标为
//!   [`Access::Public`]，由完整性测试保证「所有非 /api 路由都是 Public」。
//! - `/api/auth/login`、`/api/health`、`/api/health/deps` 也不需要登录（登录前
//!   必须能打开登录页、探活必须能做），同样是 `Public`。
//!
//! ## 五个访问级别
//!
//! | 级别 | admin | editor | viewer | 说明 |
//! |------|-------|--------|--------|------|
//! | `Public`   | ✓ | ✓ | ✓ | 不要求会话（仍受各入口自己的机制约束） |
//! | `SelfOnly` | ✓ | ✓ | ✓ | 只要「有一个有效会话」，仅本人相关：me / logout / password / perms/me |
//! | `Editor`   | ✓ | ✓ | ✗ | 任务/运行/链路的只读元数据（editor 默认放行只读） |
//! | `Member`   | ✓ | ✓ | ✓ | 到达 handler 后按**表级**授权过滤：指标的定义列表 / 看 SQL / 查询 |
//! | `Admin`    | ✓ | ✗ | ✗ | 其余全部：写操作、凭据/连接/密钥、备份、探针、用户/权限管理…… |
//!
//! 未知角色（脏数据、拼错的字符串）对任何非 Public 级别都拒绝。
//!
//! `Member` 只有 3 条：`GET /api/metrics`、`GET /api/metrics/{id}/sql`、
//! `POST /api/metrics/{id}/query`。它们必须保留非 admin 的角色，是因为指标读取
//! 要按任务书 2.4 走表级授权 `can_read` + 列脱敏 `masks_for`；viewer 没有命中
//! `perm` 时由 `api/metrics.rs` 返回 403，editor 默认可读。**授权判定仍有两层**：
//! 这里决定「能不能进这个 handler」，handler 里决定「能看哪张表、哪些列」。
//!
//! 新增路由时必须同时在这张表里登记（`cargo test` 的源码扫描测试会失败并指出
//! 差集），否则线上默认 403。测试见本文件末尾 `mod tests`。

use axum::http::Method;

/// 一条路由的访问级别。见模块文档的矩阵。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    /// 不要求会话：登录、探活、`/open/*`、`/mcp`、`/internal/*`、`/metrics`、静态资源。
    Public,
    /// 任意有效会话（admin/editor/viewer）：仅本人相关接口。
    SelfOnly,
    /// admin + editor：任务/运行/链路只读元数据。
    Editor,
    /// admin + editor + viewer：handler 内还要做表级授权（`can_read` / 列脱敏）。
    Member,
    /// 仅 admin。
    Admin,
}

impl Access {
    pub const fn as_str(self) -> &'static str {
        match self {
            Access::Public => "Public",
            Access::SelfOnly => "SelfOnly",
            Access::Editor => "Editor",
            Access::Member => "Member",
            Access::Admin => "Admin",
        }
    }
}

/// 全量路由授权表：`(HTTP 方法, MatchedPath, 访问级别)`。
///
/// 由 `api::policy` 测试扫描源码里的路由注册（`.route` 调用）做双向核对：源码里有而表里没有
/// （漏登记 → 线上 403）、表里有而源码里没有（陈旧条目）都会让测试失败。
/// 顺序按 path 再按方法（GET/POST/PUT/DELETE），方便 diff 与审阅。
pub const ROUTES: &[(&str, &str, Access)] = &[
    ("GET", "/api/advice/strategy", Access::Admin),
    ("GET", "/api/anomalies", Access::Admin),
    ("POST", "/api/anomalies/scan", Access::Admin),
    ("GET", "/api/anomalies/summary", Access::Admin),
    ("POST", "/api/auth/login", Access::Public),
    ("POST", "/api/auth/logout", Access::SelfOnly),
    ("GET", "/api/auth/me", Access::SelfOnly),
    ("POST", "/api/auth/password", Access::SelfOnly),
    ("GET", "/api/backfill", Access::Admin),
    ("POST", "/api/backfill", Access::Admin),
    ("GET", "/api/backfill/{id}", Access::Admin),
    ("DELETE", "/api/backfill/{id}", Access::Admin),
    ("GET", "/api/catalog", Access::Admin),
    ("POST", "/api/catalog/refresh", Access::Admin),
    ("GET", "/api/catalog/tree", Access::Admin),
    (
        "GET",
        "/api/catalog/{conn_id}/{schema}/{tbl}",
        Access::Admin,
    ),
    (
        "PUT",
        "/api/catalog/{conn_id}/{schema}/{tbl}",
        Access::Admin,
    ),
    ("GET", "/api/chains", Access::Editor),
    ("POST", "/api/chains", Access::Admin),
    ("GET", "/api/chains/{id}", Access::Editor),
    ("PUT", "/api/chains/{id}", Access::Admin),
    ("DELETE", "/api/chains/{id}", Access::Admin),
    ("PUT", "/api/chains/{id}/enabled", Access::Admin),
    ("POST", "/api/chains/{id}/run", Access::Admin),
    ("GET", "/api/chains/{id}/runs", Access::Editor),
    ("POST", "/api/compare/job/{id}", Access::Admin),
    ("POST", "/api/compare/table", Access::Admin),
    ("GET", "/api/connections", Access::Admin),
    ("POST", "/api/connections", Access::Admin),
    ("GET", "/api/connections/{id}", Access::Admin),
    ("PUT", "/api/connections/{id}", Access::Admin),
    ("DELETE", "/api/connections/{id}", Access::Admin),
    ("GET", "/api/connections/{id}/objects", Access::Admin),
    ("GET", "/api/connections/{id}/objects/deps", Access::Admin),
    ("GET", "/api/connections/{id}/schemas", Access::Admin),
    (
        "GET",
        "/api/connections/{id}/schemas/{schema}/tables",
        Access::Admin,
    ),
    (
        "GET",
        "/api/connections/{id}/schemas/{schema}/tables/{table}/columns",
        Access::Admin,
    ),
    ("POST", "/api/connections/{id}/test", Access::Admin),
    ("GET", "/api/dataapis", Access::Admin),
    ("POST", "/api/dataapis", Access::Admin),
    ("GET", "/api/dataapis/calls", Access::Admin),
    ("POST", "/api/dataapis/test", Access::Admin),
    ("GET", "/api/dataapis/{id}", Access::Admin),
    ("PUT", "/api/dataapis/{id}", Access::Admin),
    ("DELETE", "/api/dataapis/{id}", Access::Admin),
    ("POST", "/api/dataapis/{id}/try", Access::Admin),
    ("GET", "/api/datahealth/contracts", Access::Admin),
    ("POST", "/api/datahealth/contracts", Access::Admin),
    ("PUT", "/api/datahealth/contracts/{id}", Access::Admin),
    ("DELETE", "/api/datahealth/contracts/{id}", Access::Admin),
    ("GET", "/api/datahealth/history", Access::Admin),
    ("GET", "/api/datahealth/objects", Access::Admin),
    ("GET", "/api/datahealth/overview", Access::Admin),
    ("POST", "/api/datahealth/sample", Access::Admin),
    ("POST", "/api/datahealth/seed", Access::Admin),
    ("GET", "/api/diag/jank", Access::Admin),
    ("POST", "/api/diag/jank", Access::Admin),
    ("GET", "/api/health", Access::Public),
    ("GET", "/api/health/deps", Access::Public),
    ("GET", "/api/impact", Access::Admin),
    ("GET", "/api/job-graph", Access::Editor),
    ("GET", "/api/jobs", Access::Editor),
    ("POST", "/api/jobs", Access::Admin),
    ("POST", "/api/jobs/column-map", Access::Admin),
    ("POST", "/api/jobs/ddl", Access::Admin),
    ("GET", "/api/jobs/groups", Access::Editor),
    ("POST", "/api/jobs/groups", Access::Admin),
    ("POST", "/api/jobs/preview", Access::Admin),
    ("GET", "/api/jobs/{id}", Access::Editor),
    ("PUT", "/api/jobs/{id}", Access::Admin),
    ("DELETE", "/api/jobs/{id}", Access::Admin),
    ("PUT", "/api/jobs/{id}/children", Access::Admin),
    ("GET", "/api/jobs/{id}/ddl", Access::Editor),
    ("GET", "/api/jobs/{id}/deps", Access::Editor),
    ("PUT", "/api/jobs/{id}/deps", Access::Admin),
    ("PUT", "/api/jobs/{id}/enabled", Access::Admin),
    ("GET", "/api/jobs/{id}/precheck", Access::Editor),
    ("POST", "/api/jobs/{id}/precheck", Access::Admin),
    ("GET", "/api/jobs/{id}/reconcile", Access::Admin),
    ("POST", "/api/jobs/{id}/reconcile", Access::Admin),
    ("PUT", "/api/jobs/{id}/reconcile", Access::Admin),
    ("POST", "/api/jobs/{id}/run", Access::Admin),
    ("POST", "/api/jobs/{id}/run-downstream", Access::Admin),
    ("GET", "/api/keys", Access::Admin),
    ("POST", "/api/keys", Access::Admin),
    ("GET", "/api/keys/audit", Access::Admin),
    ("PUT", "/api/keys/{id}", Access::Admin),
    ("DELETE", "/api/keys/{id}", Access::Admin),
    ("GET", "/api/keys/{id}/usage", Access::Admin),
    ("GET", "/api/lineage", Access::Admin),
    ("GET", "/api/metrics", Access::Member),
    ("POST", "/api/metrics", Access::Admin),
    ("POST", "/api/metrics/preview", Access::Admin),
    ("PUT", "/api/metrics/{id}", Access::Admin),
    ("DELETE", "/api/metrics/{id}", Access::Admin),
    ("POST", "/api/metrics/{id}/query", Access::Member),
    ("GET", "/api/metrics/{id}/sql", Access::Member),
    ("GET", "/api/modeling/builds", Access::Admin),
    ("POST", "/api/modeling/builds", Access::Admin),
    ("GET", "/api/modeling/builds/{id}", Access::Admin),
    ("POST", "/api/modeling/init", Access::Admin),
    ("GET", "/api/modeling/models", Access::Admin),
    ("POST", "/api/modeling/models", Access::Admin),
    ("GET", "/api/modeling/models/{name}", Access::Admin),
    ("PUT", "/api/modeling/models/{name}", Access::Admin),
    ("DELETE", "/api/modeling/models/{name}", Access::Admin),
    ("POST", "/api/modeling/scaffold", Access::Admin),
    ("GET", "/api/modeling/sources", Access::Admin),
    ("PUT", "/api/modeling/sources", Access::Admin),
    ("GET", "/api/modeling/status", Access::Admin),
    ("GET", "/api/mv", Access::Admin),
    ("GET", "/api/mv/base", Access::Admin),
    ("POST", "/api/mv/{name}/pause", Access::Admin),
    ("POST", "/api/mv/{name}/refresh", Access::Admin),
    ("POST", "/api/mv/{name}/resume", Access::Admin),
    ("PUT", "/api/mv/{name}/schedule", Access::Admin),
    ("PUT", "/api/mv/{name}/settings", Access::Admin),
    ("GET", "/api/mv/{name}/tasks", Access::Admin),
    ("GET", "/api/notify/channels", Access::Admin),
    ("POST", "/api/notify/channels", Access::Admin),
    ("GET", "/api/notify/channels/{id}", Access::Admin),
    ("PUT", "/api/notify/channels/{id}", Access::Admin),
    ("DELETE", "/api/notify/channels/{id}", Access::Admin),
    ("POST", "/api/notify/channels/{id}/test", Access::Admin),
    ("GET", "/api/notify/logs", Access::Admin),
    ("POST", "/api/notify/preview", Access::Admin),
    ("GET", "/api/notify/template", Access::Admin),
    ("POST", "/api/notify/template", Access::Admin),
    ("GET", "/api/overview", Access::Editor),
    ("GET", "/api/perms", Access::Admin),
    ("GET", "/api/perms/me", Access::SelfOnly),
    ("PUT", "/api/perms/{user_id}", Access::Admin),
    ("GET", "/api/probe/csv", Access::Admin),
    ("POST", "/api/probe/drop", Access::Admin),
    ("GET", "/api/probe/native", Access::Admin),
    ("GET", "/api/probe/native_run", Access::Admin),
    ("GET", "/api/probe/rows", Access::Admin),
    ("GET", "/api/probe/scalar", Access::Admin),
    ("GET", "/api/quality/checks", Access::Admin),
    ("POST", "/api/quality/checks", Access::Admin),
    ("PUT", "/api/quality/checks/{id}", Access::Admin),
    ("DELETE", "/api/quality/checks/{id}", Access::Admin),
    ("POST", "/api/quality/checks/{id}/run", Access::Admin),
    ("GET", "/api/quality/results", Access::Admin),
    ("GET", "/api/quality/summary", Access::Admin),
    ("GET", "/api/runs", Access::Editor),
    ("GET", "/api/runs/all", Access::Editor),
    ("GET", "/api/runs/all/{kind}/{id}", Access::Editor),
    ("POST", "/api/runs/tables/{rt_id}/retry", Access::Admin),
    ("GET", "/api/runs/{id}", Access::Editor),
    ("POST", "/api/runs/{id}/retry", Access::Admin),
    ("POST", "/api/runs/{id}/stop", Access::Admin),
    ("GET", "/api/stats/overview", Access::Admin),
    ("GET", "/api/stats/rules", Access::Admin),
    ("POST", "/api/stats/rules", Access::Admin),
    ("PUT", "/api/stats/rules/{id}", Access::Admin),
    ("DELETE", "/api/stats/rules/{id}", Access::Admin),
    ("GET", "/api/stats/series", Access::Admin),
    ("GET", "/api/stats/top", Access::Admin),
    ("POST", "/api/system/backup", Access::Admin),
    ("GET", "/api/system/backup/{name}", Access::Admin),
    ("DELETE", "/api/system/backup/{name}", Access::Admin),
    ("GET", "/api/system/backups", Access::Admin),
    ("GET", "/api/users", Access::Admin),
    ("POST", "/api/users", Access::Admin),
    ("PUT", "/api/users/{id}", Access::Admin),
    ("DELETE", "/api/users/{id}", Access::Admin),
    ("GET", "/internal/health", Access::Public),
    ("POST", "/internal/notify/alert", Access::Public),
    ("POST", "/internal/notify/chain", Access::Public),
    ("POST", "/internal/notify/run", Access::Public),
    ("POST", "/internal/notify/stat", Access::Public),
    ("POST", "/internal/sync/group", Access::Public),
    ("POST", "/internal/sync/start", Access::Public),
    ("GET", "/internal/sync/status", Access::Public),
    ("GET", "/mcp", Access::Public),
    ("POST", "/mcp", Access::Public),
    ("GET", "/metrics", Access::Public),
    ("GET", "/open", Access::Public),
    ("GET", "/open/openapi.json", Access::Public),
    ("GET", "/open/{name}", Access::Public),
    ("POST", "/open/{name}", Access::Public),
];

/// 按 `MatchedPath` + HTTP 方法查策略。未登记返回 `None`（调用方必须拒绝）。
///
/// 线性扫描 179 条：字符串相等比较在每次请求里是纳秒级，没必要为此引入哈希表或
/// 运行时初始化；保持 `const` 表还能让完整性测试直接与源码对账。
pub fn classify(method: &Method, matched_path: &str) -> Option<Access> {
    let method = method.as_str();
    ROUTES
        .iter()
        .find(|(m, p, _)| *m == method && *p == matched_path)
        .map(|(_, _, access)| *access)
}

/// 给定访问级别与角色，是否放行。`role` 是会话里读出来的原始字符串。
///
/// - `Public`：不需要角色（调用方在查会话之前就放行）；
/// - `Admin`：只认 `admin`；
/// - `Editor`：`admin` / `editor`；
/// - `Member`：`admin` / `editor` / `viewer`（viewer 由 handler 再按表鉴权）；
/// - `SelfOnly`：`admin` / `editor` / `viewer`；
/// - 其他任何角色字符串：一律拒绝（包括 `admin `、`Admin`、`root`、空串）。
pub fn allows(access: Access, role: &str) -> bool {
    match access {
        Access::Public => true,
        Access::Admin => role == "admin",
        Access::Editor => matches!(role, "admin" | "editor"),
        Access::Member | Access::SelfOnly => matches!(role, "admin" | "editor" | "viewer"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;
    use std::fs;
    use std::path::{Path, PathBuf};

    fn rows_with(access: Access) -> BTreeSet<(String, String)> {
        ROUTES
            .iter()
            .filter(|(_, _, a)| *a == access)
            .map(|(m, p, _)| (m.to_string(), p.to_string()))
            .collect()
    }

    fn pair(m: &str, p: &str) -> (String, String) {
        (m.to_string(), p.to_string())
    }

    /// 角色 × 访问级别完整矩阵（包含未知角色与大小写变体）。
    #[test]
    fn role_matrix_is_closed() {
        let roles = ["admin", "editor", "viewer", "root", "Admin", "admin ", ""];
        for role in roles {
            for access in [
                Access::Public,
                Access::SelfOnly,
                Access::Editor,
                Access::Member,
                Access::Admin,
            ] {
                let got = allows(access, role);
                let want = match access {
                    Access::Public => true,
                    Access::Admin => role == "admin",
                    Access::Editor => matches!(role, "admin" | "editor"),
                    Access::Member | Access::SelfOnly => {
                        matches!(role, "admin" | "editor" | "viewer")
                    }
                };
                assert_eq!(got, want, "allows({:?}, {:?}) mismatch", access, role);
            }
        }
        // 关键边界：未知角色不能因为落在某个 match 的空分支里而被放行。
        for access in [
            Access::SelfOnly,
            Access::Editor,
            Access::Member,
            Access::Admin,
        ] {
            assert!(!allows(access, "root"));
            assert!(!allows(access, "Admin"));
            assert!(!allows(access, ""));
        }
    }

    /// 表本身的结构：无重复键、方法合法、按 path 排序、非 /api 路由全部 Public。
    #[test]
    fn table_shape_and_uniqueness() {
        let mut seen = BTreeSet::new();
        let mut prev: Option<(&str, &str)> = None;
        let method_rank = |m: &str| match m {
            "GET" => 0,
            "POST" => 1,
            "PUT" => 2,
            "PATCH" => 3,
            "DELETE" => 4,
            "HEAD" => 5,
            "OPTIONS" => 6,
            _ => 99,
        };
        for (m, p, _) in ROUTES {
            assert!(
                matches!(*m, "GET" | "POST" | "PUT" | "PATCH" | "DELETE"),
                "unexpected method {m} for {p}"
            );
            assert!(p.starts_with('/'), "route must start with /: {p}");
            assert!(seen.insert((*m, *p)), "duplicate policy entry: {m} {p}");
            if let Some((pm, pp)) = prev {
                let ordered = pp < *p || (pp == *p && method_rank(pm) < method_rank(m));
                assert!(
                    ordered,
                    "ROUTES must be sorted by path/method: {pm} {pp} before {m} {p}"
                );
            }
            prev = Some((m, p));
        }
        assert_eq!(ROUTES.len(), 182, "policy table row count");
        // 旧守卫对非 /api 路径一律放行；进入策略表的非 /api 路由只能是 Public。
        for (m, p, a) in ROUTES {
            if !p.starts_with("/api/") {
                assert_eq!(
                    *a,
                    Access::Public,
                    "{m} {p} 不经过 session 守卫，必须标为 Public"
                );
            }
        }
    }

    /// editor / viewer 的白名单是精确列举的，防止以后误加宽。
    #[test]
    fn editor_and_member_whitelists_are_exact() {
        let editor: BTreeSet<(String, String)> = [
            pair("GET", "/api/jobs"),
            pair("GET", "/api/jobs/groups"),
            pair("GET", "/api/jobs/{id}"),
            pair("GET", "/api/runs"),
            pair("GET", "/api/runs/all"),
            pair("GET", "/api/runs/all/{kind}/{id}"),
            pair("GET", "/api/runs/{id}"),
            pair("GET", "/api/jobs/{id}/deps"),
            pair("GET", "/api/jobs/{id}/ddl"),
            pair("GET", "/api/jobs/{id}/precheck"),
            pair("GET", "/api/job-graph"),
            pair("GET", "/api/overview"),
            pair("GET", "/api/chains"),
            pair("GET", "/api/chains/{id}"),
            pair("GET", "/api/chains/{id}/runs"),
        ]
        .into_iter()
        .collect();
        assert_eq!(rows_with(Access::Editor), editor);
        assert_eq!(editor.len(), 15);
        // editor 只读：白名单里不能出现任何写方法。
        for (m, p) in &editor {
            assert_eq!(m, "GET", "editor whitelist must stay read-only: {m} {p}");
        }

        let member: BTreeSet<(String, String)> = [
            pair("GET", "/api/metrics"),
            pair("GET", "/api/metrics/{id}/sql"),
            pair("POST", "/api/metrics/{id}/query"),
        ]
        .into_iter()
        .collect();
        assert_eq!(rows_with(Access::Member), member);

        let self_only: BTreeSet<(String, String)> = [
            pair("POST", "/api/auth/login"),
            pair("POST", "/api/auth/logout"),
            pair("GET", "/api/auth/me"),
            pair("POST", "/api/auth/password"),
            pair("GET", "/api/perms/me"),
        ]
        .into_iter()
        .collect();
        // login 是 Public，其余 4 条 SelfOnly。
        let mut expected_self = self_only;
        expected_self.remove(&pair("POST", "/api/auth/login"));
        assert_eq!(rows_with(Access::SelfOnly), expected_self);
    }

    /// 安全敏感路由逐条断言必须是 Admin（防止「归错类」的回归）。
    #[test]
    fn sensitive_routes_stay_admin_only() {
        let must_admin: &[(&str, &str)] = &[
            // 账号 / 权限 / 备份
            ("GET", "/api/users"),
            ("POST", "/api/users"),
            ("PUT", "/api/users/{id}"),
            ("DELETE", "/api/users/{id}"),
            ("GET", "/api/perms"),
            ("PUT", "/api/perms/{user_id}"),
            ("POST", "/api/system/backup"),
            ("GET", "/api/system/backups"),
            ("GET", "/api/system/backup/{name}"),
            ("DELETE", "/api/system/backup/{name}"),
            // 连接（凭据）与元数据探查
            ("GET", "/api/connections"),
            ("POST", "/api/connections"),
            ("GET", "/api/connections/{id}"),
            ("PUT", "/api/connections/{id}"),
            ("DELETE", "/api/connections/{id}"),
            ("POST", "/api/connections/{id}/test"),
            ("GET", "/api/connections/{id}/objects"),
            ("GET", "/api/connections/{id}/objects/deps"),
            ("GET", "/api/connections/{id}/schemas"),
            ("GET", "/api/connections/{id}/schemas/{schema}/tables"),
            (
                "GET",
                "/api/connections/{id}/schemas/{schema}/tables/{table}/columns",
            ),
            // 诊断探针 / 对比 / 对账 / 质量 / 增量
            ("GET", "/api/probe/native"),
            ("GET", "/api/probe/native_run"),
            ("GET", "/api/probe/csv"),
            ("GET", "/api/probe/scalar"),
            ("GET", "/api/probe/rows"),
            ("POST", "/api/probe/drop"),
            ("POST", "/api/compare/job/{id}"),
            ("POST", "/api/compare/table"),
            ("POST", "/api/jobs/{id}/reconcile"),
            ("PUT", "/api/jobs/{id}/reconcile"),
            ("POST", "/api/jobs/{id}/run"),
            ("POST", "/api/jobs/{id}/run-downstream"),
            ("POST", "/api/jobs/preview"),
            ("POST", "/api/jobs/ddl"),
            ("POST", "/api/jobs/column-map"),
            ("POST", "/api/chains/{id}/run"),
            ("POST", "/api/backfill"),
            ("DELETE", "/api/backfill/{id}"),
            ("POST", "/api/quality/checks/{id}/run"),
            ("POST", "/api/datahealth/sample"),
            ("POST", "/api/datahealth/seed"),
            // 物化视图变更
            ("POST", "/api/mv/{name}/refresh"),
            ("POST", "/api/mv/{name}/pause"),
            ("POST", "/api/mv/{name}/resume"),
            ("PUT", "/api/mv/{name}/schedule"),
            ("PUT", "/api/mv/{name}/settings"),
            // 指标写 / 试算（任意 SQL 试算，不能给 viewer）
            ("POST", "/api/metrics"),
            ("PUT", "/api/metrics/{id}"),
            ("DELETE", "/api/metrics/{id}"),
            ("POST", "/api/metrics/preview"),
            // 任务 / 运行写
            ("POST", "/api/jobs"),
            ("PUT", "/api/jobs/{id}"),
            ("DELETE", "/api/jobs/{id}"),
            ("PUT", "/api/jobs/{id}/enabled"),
            ("PUT", "/api/jobs/{id}/deps"),
            ("PUT", "/api/jobs/{id}/children"),
            ("POST", "/api/jobs/{id}/precheck"),
            ("POST", "/api/runs/{id}/stop"),
            ("POST", "/api/runs/{id}/retry"),
            ("POST", "/api/runs/tables/{rt_id}/retry"),
            // 对外接口 / API Key / 通知渠道（含密钥）
            ("GET", "/api/keys"),
            ("POST", "/api/keys"),
            ("GET", "/api/keys/audit"),
            ("PUT", "/api/keys/{id}"),
            ("DELETE", "/api/keys/{id}"),
            ("GET", "/api/keys/{id}/usage"),
            ("GET", "/api/dataapis"),
            ("POST", "/api/dataapis"),
            ("GET", "/api/dataapis/{id}"),
            ("PUT", "/api/dataapis/{id}"),
            ("DELETE", "/api/dataapis/{id}"),
            ("POST", "/api/dataapis/{id}/try"),
            ("POST", "/api/dataapis/test"),
            ("GET", "/api/dataapis/calls"),
            ("GET", "/api/notify/channels"),
            ("POST", "/api/notify/channels"),
            ("GET", "/api/notify/channels/{id}"),
            ("PUT", "/api/notify/channels/{id}"),
            ("DELETE", "/api/notify/channels/{id}"),
            ("POST", "/api/notify/channels/{id}/test"),
            ("GET", "/api/notify/logs"),
            ("GET", "/api/notify/template"),
            ("POST", "/api/notify/template"),
            ("POST", "/api/notify/preview"),
            // 建模 / 统计 / etc
            ("POST", "/api/modeling/builds"),
            ("PUT", "/api/modeling/sources"),
            ("POST", "/api/stats/rules"),
            ("GET", "/api/catalog"),
            ("PUT", "/api/catalog/{conn_id}/{schema}/{tbl}"),
            ("GET", "/api/lineage"),
            ("POST", "/api/diag/jank"),
            ("GET", "/api/diag/jank"),
            ("GET", "/api/advice/strategy"),
            ("GET", "/api/impact"),
        ];
        for (m, p) in must_admin {
            let got = ROUTES
                .iter()
                .find(|(mm, pp, _)| mm == m && pp == p)
                .unwrap_or_else(|| panic!("sensitive route missing from policy table: {m} {p}"));
            assert_eq!(
                got.2,
                Access::Admin,
                "sensitive route must be Admin-only: {m} {p} (got {})",
                got.2.as_str()
            );
        }
        // 方法也必须逐条被登记：同 path 的其它方法不应借「同路径存在」而放行。
        assert_eq!(classify(&Method::DELETE, "/api/jobs"), None);
        assert_eq!(classify(&Method::POST, "/api/overview"), None);
        assert_eq!(classify(&Method::GET, "/api/users/{id}"), None);
        // 未登记路径必须查不到策略（fail-closed）。
        assert_eq!(classify(&Method::GET, "/api/does-not-exist"), None);
        assert_eq!(classify(&Method::GET, "/api/jobs/{id}/unknown"), None);
        // 编码/尾斜杠变体不是表里的 pattern，查不到 → 由守卫拒绝。
        assert_eq!(classify(&Method::GET, "/api/jobs/"), None);
        assert_eq!(classify(&Method::GET, "/api/../api/jobs"), None);
    }

    fn collect_rs(dir: &Path, out: &mut Vec<PathBuf>) {
        for entry in fs::read_dir(dir).unwrap() {
            let p = entry.unwrap().path();
            if p.is_dir() {
                collect_rs(&p, out);
            } else if p.extension().and_then(|s| s.to_str()) == Some("rs") {
                out.push(p);
            }
        }
    }

    /// 从一个源文件里抽出 `.route("<path>", get(h).post(h2) ...)` 的 (方法, path)，
    /// 同时返回 `.route(` 调用次数（防漏扫描）。测试模块（`#[cfg(test)]` 之后）跳过：
    /// 别的模块在单测里自建 Router 不算生产路由。
    fn scan_route_calls(text: &str) -> (Vec<(String, String)>, usize) {
        let code = text.split("#[cfg(test)]").next().unwrap_or("");
        let bytes = code.as_bytes();
        let mut pairs = Vec::new();
        let mut calls = 0usize;
        let mut from = 0usize;
        while let Some(rel) = code[from..].find(".route(") {
            let body_start = from + rel + ".route(".len();
            calls += 1;
            let mut i = body_start;
            let mut depth = 1i32;
            let mut in_str = false;
            let mut escaped = false;
            while i < bytes.len() && depth > 0 {
                let c = bytes[i] as char;
                if in_str {
                    if escaped {
                        escaped = false;
                    } else if c == '\\' {
                        escaped = true;
                    } else if c == '"' {
                        in_str = false;
                    }
                } else {
                    match c {
                        '"' => in_str = true,
                        '(' => depth += 1,
                        ')' => depth -= 1,
                        _ => {}
                    }
                }
                i += 1;
            }
            assert_eq!(depth, 0, "unterminated .route( call");
            let body = &code[body_start..i - 1];
            let open = body.find('"').expect("route without path literal");
            let close = body[open + 1..]
                .find('"')
                .expect("unterminated route path literal")
                + open
                + 1;
            let path = body[open + 1..close].to_string();
            let rest = &body[close + 1..];
            let rb = rest.as_bytes();
            let mut methods = Vec::new();
            let mut k = 0usize;
            let mut d = 0i32;
            let mut in_s = false;
            while k < rb.len() {
                let ch = rb[k] as char;
                if in_s {
                    if ch == '"' {
                        in_s = false;
                    }
                    k += 1;
                    continue;
                }
                match ch {
                    '"' => {
                        in_s = true;
                        k += 1;
                    }
                    '(' => {
                        d += 1;
                        k += 1;
                    }
                    ')' => {
                        d -= 1;
                        k += 1;
                    }
                    c if d == 0 && c.is_ascii_alphabetic() => {
                        let st = k;
                        while k < rb.len() && (rb[k] as char).is_ascii_alphanumeric() {
                            k += 1;
                        }
                        let ident = &rest[st..k];
                        let mut m = k;
                        while m < rb.len() && (rb[m] as char).is_whitespace() {
                            m += 1;
                        }
                        if m < rb.len() && (rb[m] as char) == '(' {
                            if let Some(method) = match ident {
                                "get" => Some("GET"),
                                "post" => Some("POST"),
                                "put" => Some("PUT"),
                                "patch" => Some("PATCH"),
                                "delete" => Some("DELETE"),
                                "head" => Some("HEAD"),
                                "options" => Some("OPTIONS"),
                                _ => None,
                            } {
                                methods.push(method.to_string());
                            }
                        }
                    }
                    _ => k += 1,
                }
            }
            for m in methods {
                pairs.push((m, path.clone()));
            }
            from = i;
        }
        (pairs, calls)
    }

    /// 源码 `.route(...)` 与策略表双向对账：漏登记（→ 线上 403）与陈旧条目都失败。
    #[test]
    fn source_routes_match_policy_table() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        collect_rs(&src, &mut files);
        assert!(
            files.len() >= 70,
            "expected to scan whole server src, got {} files",
            files.len()
        );

        let mut from_src: Vec<(String, String)> = Vec::new();
        let mut calls = 0usize;
        for f in &files {
            let text = fs::read_to_string(f).unwrap();
            let (pairs, n) = scan_route_calls(&text);
            calls += n;
            from_src.extend(pairs);
        }
        from_src.sort();
        let before = from_src.len();
        from_src.dedup();
        assert_eq!(
            before,
            from_src.len(),
            "duplicate (method, path) registered by two .route calls"
        );

        let mut table: Vec<(String, String)> = ROUTES
            .iter()
            .map(|(m, p, _)| (m.to_string(), p.to_string()))
            .collect();
        table.sort();

        let src_set: BTreeSet<_> = from_src.iter().cloned().collect();
        let table_set: BTreeSet<_> = table.iter().cloned().collect();
        let missing_in_policy: Vec<_> = src_set.difference(&table_set).collect();
        let stale_in_policy: Vec<_> = table_set.difference(&src_set).collect();
        assert!(
            missing_in_policy.is_empty(),
            "源码中登记但策略表缺失（线上会 403，请补进 ROUTES）：{missing_in_policy:?}"
        );
        assert!(
            stale_in_policy.is_empty(),
            "策略表有但源码已无此路由（陈旧条目，请删除）：{stale_in_policy:?}"
        );
        assert_eq!(
            calls, 137,
            "`.route(` call sites changed: update policy review"
        );
        assert_eq!(from_src.len(), 182, "(method, path) pair count");
        assert_eq!(ROUTES.len(), from_src.len());

        // 访问级别分布（任何变动都应在评审里可见）。
        let count = |a: Access| ROUTES.iter().filter(|(_, _, x)| *x == a).count();
        assert_eq!(count(Access::Public), 18);
        assert_eq!(count(Access::SelfOnly), 4);
        assert_eq!(count(Access::Editor), 15);
        assert_eq!(count(Access::Member), 3);
        assert_eq!(count(Access::Admin), 142);
    }
}
