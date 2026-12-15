//! CSV 编码（原生直连写入 Doris 用）。
//!
//! 约定：
//! - 列分隔符 `0x01`（SAP 文本里不可能出现），行分隔符 `\n`
//! - 字符串一律用 `"` 包起来；包起来之后逗号、换行都不需要特殊处理
//! - 引号有两种转义风格，靠 `QuoteStyle` 切换，实测哪种 Doris 认就用哪种：
//!   - `Double`：`"` → `""`（RFC 4180）
//!   - `Backslash`：`"` → `\"`，同时 `\` → `\\`
//! - NULL 写成裸的 `\N`（不能加引号，否则会被当成字符串）

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuoteStyle {
    Double,
    Backslash,
}

pub const SEP: u8 = 0x01;

pub fn push_sep(buf: &mut Vec<u8>) {
    buf.push(SEP);
}

pub fn push_null(buf: &mut Vec<u8>) {
    buf.extend_from_slice(b"\\N");
}

pub fn push_text(buf: &mut Vec<u8>, s: &str, style: QuoteStyle) {
    buf.push(b'"');
    match style {
        QuoteStyle::Double => {
            for b in s.bytes() {
                if b == b'"' {
                    buf.push(b'"');
                }
                buf.push(b);
            }
        }
        QuoteStyle::Backslash => {
            for b in s.bytes() {
                if b == b'"' || b == b'\\' {
                    buf.push(b'\\');
                }
                buf.push(b);
            }
        }
    }
    buf.push(b'"');
}

/// 数值不需要引号，直接写（Doris 会按目标列类型解析）。
pub fn push_number(buf: &mut Vec<u8>, s: &str) {
    buf.extend_from_slice(s.as_bytes());
}

pub fn end_row(buf: &mut Vec<u8>) {
    buf.push(b'\n');
}

#[cfg(test)]
mod tests {
    use super::*;

    fn enc(cells: &[Option<&str>], style: QuoteStyle) -> String {
        let mut b = Vec::new();
        for (i, c) in cells.iter().enumerate() {
            if i > 0 {
                push_sep(&mut b);
            }
            match c {
                None => push_null(&mut b),
                Some(s) => push_text(&mut b, s, style),
            }
        }
        end_row(&mut b);
        String::from_utf8(b).unwrap()
    }

    #[test]
    fn plain() {
        assert_eq!(
            enc(&[Some("abc"), Some("x")], QuoteStyle::Double),
            "\"abc\"\u{1}\"x\"\n"
        );
    }

    #[test]
    fn comma_and_newline_are_not_special() {
        let s = enc(&[Some("a,b"), Some("l1\nl2")], QuoteStyle::Double);
        assert!(s.contains("\"a,b\""));
        assert!(s.contains("\"l1\nl2\""));
    }

    #[test]
    fn doubling() {
        assert_eq!(
            enc(&[Some("say \"hi\"")], QuoteStyle::Double),
            "\"say \"\"hi\"\"\"\n"
        );
    }

    #[test]
    fn backslash_style() {
        assert_eq!(
            enc(
                &[Some("say \"hi\""), Some("C:\\tmp")],
                QuoteStyle::Backslash
            ),
            "\"say \\\"hi\\\"\"\u{1}\"C:\\\\tmp\"\n"
        );
    }

    #[test]
    fn null_is_bare() {
        assert_eq!(
            enc(&[None, Some("x")], QuoteStyle::Double),
            "\\N\u{1}\"x\"\n"
        );
    }
}
