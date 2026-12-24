//! SQL 字符串字面量转义。
//!
//! MySQL/Doris 默认开启反斜杠转义，单引号翻倍并不是完整的安全转义：
//! 参数末尾的 `\` 会吃掉翻倍后的第一个引号。发往 MySQL/Doris 的值统一
//! 走 [`mysql_escape`] / [`mysql_literal`]；HANA 不把反斜杠当转义符，继续
//! 使用标准的单引号翻倍语义。

/// 转义 MySQL/Doris 单引号字符串字面量的内容（不含两侧引号）。
///
/// 与 MySQL `mysql_real_escape_string` 的核心规则一致：反斜杠、单引号、
/// NUL、换行、回车和 Ctrl-Z 都转义。调用方负责在外面加单引号。
pub fn mysql_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("''"),
            '\0' => out.push_str("\\0"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\x1a' => out.push_str("\\Z"),
            c => out.push(c),
        }
    }
    out
}

/// MySQL/Doris 单引号字符串字面量，包含两侧引号。
pub fn mysql_literal(s: &str) -> String {
    format!("'{}'", mysql_escape(s))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mysql_escape_neutralizes_backslash_and_quote() {
        assert_eq!(mysql_escape("x\\' OR 1=1 -- "), "x\\\\'' OR 1=1 -- ");
        assert_eq!(mysql_literal("O'Brien\\"), "'O''Brien\\\\'");
    }

    #[test]
    fn mysql_escape_handles_control_characters() {
        assert_eq!(mysql_escape("a\0b\nc\rd\x1ae"), "a\\0b\\nc\\rd\\Ze");
    }
}
