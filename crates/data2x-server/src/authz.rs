//! 表级授权与列级脱敏。
//!
//! 语义（见 `docs/PLAN_V081_LIGHT.md` 第 4 章）：
//! - `admin`：全权，不受 `perm` / `column_mask` 约束；
//! - `editor`：默认全库可读，写操作必须显式授权；
//! - `viewer`：默认拒绝，只有 `perm` 里显式授权的表可读，且永远不能写。
//!
//! 为什么 viewer 默认拒绝、editor 默认放行：
//! viewer 是「外部/只读账号」，它能看到什么必须由管理员一张表一张表地指派，
//! 默认放行等于权限模型不存在；editor 是内部可信角色，如果读也要逐表授权，
//! 每加一张表就得改一次配置，最后一定会被运维用 `schema='*', tbl='*'` 一把梭，
//! 权限也就名存实亡。所以把默认值放在「可信侧」放行、把风险留给写操作和外部账号。
//!
//! 本模块只提供判定函数与打码函数，真正的强制点在调用方：
//! - 表级授权：`api/metrics.rs` 等业务接口在取数前调用 `can_read`，写操作调用 `can_write`；
//! - 诊断探针：`api/probe.rs` 的六个接口已收紧为仅 admin（`require_admin`），不依赖本模块；
//! - 新增查询入口必须二选一：接 `can_read`，或明确限定仅 admin。
//! 这样「谁能看什么」只有一处语义，不会在多个 handler 里各写一份、最后彼此不一致。

use crate::auth::User;
use crate::state::AppState;
use std::collections::HashMap;

/// 角色 + 动作的默认结论（不查库）：返回 true 表示无需 `perm` 记录直接放行。
///
/// 拆成纯函数是为了单测能覆盖完整角色矩阵，不必造 `AppState`/SQLite。
fn role_allows(role: &str, action: &str) -> bool {
    match (role, action) {
        ("admin", _) => true,
        // editor 只默认放行读；写必须显式授权
        ("editor", "read") => true,
        _ => false,
    }
}

/// 能否读这张表。
pub async fn can_read(
    state: &AppState,
    user: &User,
    conn_id: i64,
    schema: &str,
    tbl: &str,
) -> bool {
    can_act(state, user, conn_id, schema, tbl, "read").await
}

/// 能否写这张表。
///
/// 规则：admin true；editor 只有显式 `write` 授权才 true；viewer 永远 false。
pub async fn can_write(
    state: &AppState,
    user: &User,
    conn_id: i64,
    schema: &str,
    tbl: &str,
) -> bool {
    can_act(state, user, conn_id, schema, tbl, "write").await
}

async fn can_act(
    state: &AppState,
    user: &User,
    conn_id: i64,
    schema: &str,
    tbl: &str,
    action: &str,
) -> bool {
    if role_allows(&user.role, action) {
        return true;
    }
    match user.role.as_str() {
        // editor 的写、viewer 的读/写都要落到 perm 表上；未知角色一律拒绝
        "editor" | "viewer" => has_perm(state, user.id, conn_id, schema, tbl, action).await,
        _ => false,
    }
}

/// 查 `perm` 是否有命中。
///
/// 通配规则：`conn_id=0` 表示所有连接；`schema`/`tbl` 的 `*` 表示所有库/表。
/// 只看 COUNT，不关心命中几条。DB 出错按「没授权」处理（默认拒绝），
/// 不能因为查询失败就放行。
async fn has_perm(
    state: &AppState,
    user_id: i64,
    conn_id: i64,
    schema: &str,
    tbl: &str,
    action: &str,
) -> bool {
    let hit: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM perm \
         WHERE user_id = ? AND action = ? \
           AND (conn_id = 0 OR conn_id = ?) \
           AND (schema = '*' OR schema = ?) \
           AND (tbl = '*' OR tbl = ?)",
    )
    .bind(user_id)
    .bind(action)
    .bind(conn_id)
    .bind(schema)
    .bind(tbl)
    .fetch_one(&state.db)
    .await
    .unwrap_or_else(|e| {
        tracing::warn!(error = %e, "查询 perm 失败，按未授权处理");
        0
    });
    hit > 0
}

/// 返回该表要脱敏的列 → 脱敏方式（full/phone/id/amount/hash）。
///
/// `conn_id=0` 的配置对所有连接生效；具体连接（conn_id>0）的配置覆盖它——
/// 所以按 `conn_id` 升序取、后写覆盖。schema/tbl 精确匹配，不支持通配：
/// 脱敏是「这张表的这一列」，通配很容易把不该脱的列一起打掉。
pub async fn masks_for(
    state: &AppState,
    conn_id: i64,
    schema: &str,
    tbl: &str,
) -> HashMap<String, String> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT column, mask FROM column_mask \
         WHERE (conn_id = 0 OR conn_id = ?) AND schema = ? AND tbl = ? \
         ORDER BY conn_id",
    )
    .bind(conn_id)
    .bind(schema)
    .bind(tbl)
    .fetch_all(&state.db)
    .await
    .unwrap_or_else(|e| {
        // 查不到配置时返回空 = 不脱敏。这是调用方要承担的风险，所以留一条日志，
        // 让「本来该脱敏却裸奔」在日志里可查。
        tracing::warn!(error = %e, "查询 column_mask 失败，本表将不做脱敏");
        Vec::new()
    });
    let mut out: HashMap<String, String> = HashMap::new();
    for (col, mask) in rows {
        out.insert(col, mask);
    }
    out
}

/// 给一个值打码。
///
/// 全部按 **字符** 切（`chars()`），不能用字节下标：中文 3 字节、
/// emoji 4 字节，`&v[..2]` 会直接 panic（不是截错，是进程挂掉）。
/// 短串保留首尾会暴露整个值，所以长度不够时整体隐藏。
pub fn mask_value(mask: &str, v: &str) -> String {
    let n = v.chars().count();
    match mask {
        "full" => "***".into(),
        "phone" => {
            // 前 3 + 后 4：少于 8 个字符时首尾会重叠，保留等于泄露，整体打码
            if n <= 7 {
                return "****".into();
            }
            let head: String = v.chars().take(3).collect();
            let tail: String = v.chars().skip(n - 4).collect();
            format!("{head}****{tail}")
        }
        "id" => {
            if n <= 4 {
                return "**".into();
            }
            let head: String = v.chars().take(2).collect();
            let tail: String = v.chars().skip(n - 2).collect();
            format!("{head}**{tail}")
        }
        "amount" => "0".into(),
        "hash" => {
            // FNV-1a：只用来做稳定的伪匿名（同一个值总是同一个码），不是加密。
            // 真要抗破解得用带密钥的 HMAC，那要再引依赖，先不做。
            let mut h: u64 = 0xcbf2_9ce4_8422_2325;
            for b in v.as_bytes() {
                h ^= *b as u64;
                h = h.wrapping_mul(0x0100_0000_01b3);
            }
            format!("{h:016x}")
        }
        // 未知模式（含空串）按最严格处理：宁可多打码，不可放过
        _ => "***".into(),
    }
}

/// 按列名找 mask 并打码；没配置的列原样返回。
pub fn mask_cell(masks: &HashMap<String, String>, col: &str, v: &str) -> String {
    match masks.get(col) {
        Some(mask) => mask_value(mask, v),
        None => v.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 角色默认权限矩阵。admin 读写都放行；editor 只放行读；
    /// viewer 全部默认拒绝（必须查 perm）；未知角色也拒绝。
    #[test]
    fn role_matrix_defaults() {
        assert!(role_allows("admin", "read"));
        assert!(role_allows("admin", "write"));
        assert!(role_allows("editor", "read"));
        assert!(!role_allows("editor", "write"));
        assert!(!role_allows("viewer", "read"));
        assert!(!role_allows("viewer", "write"));
        // 角色是字符串，脏数据不能变成放行
        assert!(!role_allows("root", "read"));
        assert!(!role_allows("", "read"));
    }

    /// 各模式的输出契约。
    #[test]
    fn mask_value_modes() {
        assert_eq!(mask_value("full", "张伟"), "***");
        assert_eq!(mask_value("phone", "13812345678"), "138****5678");
        assert_eq!(mask_value("id", "1234567890"), "12**90");
        assert_eq!(mask_value("amount", "99.99"), "0");
        assert_eq!(mask_value("bogus", "x"), "***");
        assert_eq!(mask_value("", "x"), "***");
        // phone 恰好 8 位时首尾不重叠，可以保留
        assert_eq!(mask_value("phone", "12345678"), "123****5678");
    }

    /// 中文 / emoji / 短串：不能 panic，且不能因为短就泄露原文。
    #[test]
    fn mask_value_unicode_and_short() {
        // 5 个 emoji（每个 4 字节）：按字节切会 panic，这里必须正常
        assert_eq!(mask_value("id", "😀😀😀😀😀"), "😀😀**😀😀");
        assert_eq!(mask_value("id", "张三李四王"), "张三**四王");
        // 短串：保留首尾就等于保留全部，所以整体隐藏
        assert_eq!(mask_value("id", "1234"), "**");
        assert_eq!(mask_value("id", "😀😀"), "**");
        assert_eq!(mask_value("phone", "1234567"), "****");
        assert_eq!(mask_value("phone", "911"), "****");
        assert_eq!(mask_value("hash", "张三"), mask_value("hash", "张三"));
        let h = mask_value("hash", "13812345678");
        assert_eq!(h.len(), 16);
        assert!(h.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(h, "13812345678");
    }

    /// mask_cell：只打码配置过的列，其它列逐字返回。
    #[test]
    fn mask_cell_applies_only_configured_columns() {
        let mut masks = HashMap::new();
        masks.insert("KUNNR".to_string(), "id".to_string());
        masks.insert("TELF1".to_string(), "phone".to_string());

        assert_eq!(mask_cell(&masks, "KUNNR", "1234567890"), "12**90");
        assert_eq!(mask_cell(&masks, "TELF1", "13812345678"), "138****5678");
        // 未配置的列原样返回
        assert_eq!(mask_cell(&masks, "NAME1", "张三"), "张三");
        // 空 map 等价于不脱敏
        assert_eq!(mask_cell(&HashMap::new(), "KUNNR", "1234"), "1234");
    }
}
