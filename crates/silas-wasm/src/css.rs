use crate::url_codec::{resolve_and_encode, ResourceCtx, RewriteConfig};

/// Rewrites CSS stylesheets or inline `style="..."` declarations.
/// Transforms `url(...)`, `@import "..." / url(...)`, and `image-set(...)` while preserving
/// comments, strings, `data:` URIs, and local SVG `#fragment` references.
pub fn rewrite_css(css: &str, base_url: &str, cfg: &RewriteConfig) -> String {
    let bytes = css.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len + (len / 8));
    let mut i = 0;
    let mut in_import = false;

    while i < len {
        // 1. CSS block comments /* ... */
        if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            let start = i;
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = if i + 1 < len { i + 2 } else { len };
            out.push_str(&css[start..i]);
            continue;
        }

        // Track statement terminators for `@import`
        if bytes[i] == b';' || bytes[i] == b'{' || bytes[i] == b'}' {
            in_import = false;
            out.push(bytes[i] as char);
            i += 1;
            continue;
        }

        // 2. `@import` rule
        if bytes[i] == b'@' && starts_with_ignore_case(&css[i..], "@import") {
            let after = i + 7;
            if after >= len || !is_ident_char(bytes[after]) {
                in_import = true;
                out.push_str(&css[i..after]);
                i = after;
                // Skip whitespace/comments before possible string literal `@import "foo.css"`
                i = copy_ws_and_comments(css, i, &mut out);
                if i < len && (bytes[i] == b'"' || bytes[i] == b'\'') {
                    let quote = bytes[i] as char;
                    let (raw_val, next_idx) = parse_css_string(css, i);
                    let rewritten =
                        resolve_and_encode(&raw_val, base_url, ResourceCtx::Css, cfg);
                    out.push(quote);
                    out.push_str(&escape_css_string(&rewritten, quote));
                    out.push(quote);
                    i = next_idx;
                }
                continue;
            }
        }

        // 3. `url(...)` function
        if (bytes[i] == b'u' || bytes[i] == b'U')
            && starts_with_ignore_case(&css[i..], "url(")
            && (i == 0 || !is_ident_char(bytes[i - 1]))
        {
            out.push_str(&css[i..i + 4]);
            i += 4;
            i = copy_ws_and_comments(css, i, &mut out);

            let target_ctx = if in_import {
                ResourceCtx::Css
            } else {
                ResourceCtx::Raw
            };

            if i < len && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let quote = bytes[i] as char;
                let (raw_val, next_idx) = parse_css_string(css, i);
                let rewritten = resolve_and_encode(&raw_val, base_url, target_ctx, cfg);
                out.push(quote);
                out.push_str(&escape_css_string(&rewritten, quote));
                out.push(quote);
                i = next_idx;
            } else {
                // Unquoted url(...) up to whitespace or ')'
                let start = i;
                while i < len && bytes[i] != b')' && !bytes[i].is_ascii_whitespace() {
                    if bytes[i] == b'\\' && i + 1 < len {
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
                let raw_val = css[start..i].trim();
                if !raw_val.is_empty() {
                    let rewritten = resolve_and_encode(raw_val, base_url, target_ctx, cfg);
                    if rewritten == raw_val {
                        out.push_str(raw_val);
                    } else {
                        out.push('"');
                        out.push_str(&escape_css_string(&rewritten, '"'));
                        out.push('"');
                    }
                }
            }
            continue;
        }

        // 4. `image-set(...)` and `-webkit-image-set(...)`
        if let Some(prefix_len) = match_image_set(&css[i..], i > 0 && is_ident_char(bytes[i - 1])) {
            out.push_str(&css[i..i + prefix_len]);
            i += prefix_len;
            let mut depth = 1usize;
            while i < len && depth > 0 {
                i = copy_ws_and_comments(css, i, &mut out);
                if i >= len {
                    break;
                }
                if bytes[i] == b'(' {
                    depth += 1;
                    out.push('(');
                    i += 1;
                } else if bytes[i] == b')' {
                    depth -= 1;
                    out.push(')');
                    i += 1;
                } else if (bytes[i] == b'u' || bytes[i] == b'U')
                    && starts_with_ignore_case(&css[i..], "url(")
                {
                    // Handled by inner url( rewrite cleanly
                    out.push_str(&css[i..i + 4]);
                    i += 4;
                    depth += 1;
                    i = copy_ws_and_comments(css, i, &mut out);
                    if i < len && (bytes[i] == b'"' || bytes[i] == b'\'') {
                        let quote = bytes[i] as char;
                        let (raw_val, next_idx) = parse_css_string(css, i);
                        let rewritten =
                            resolve_and_encode(&raw_val, base_url, ResourceCtx::Raw, cfg);
                        out.push(quote);
                        out.push_str(&escape_css_string(&rewritten, quote));
                        out.push(quote);
                        i = next_idx;
                    }
                } else if bytes[i] == b'"' || bytes[i] == b'\'' {
                    let quote = bytes[i] as char;
                    let (raw_val, next_idx) = parse_css_string(css, i);
                    let rewritten = resolve_and_encode(&raw_val, base_url, ResourceCtx::Raw, cfg);
                    out.push(quote);
                    out.push_str(&escape_css_string(&rewritten, quote));
                    out.push(quote);
                    i = next_idx;
                } else {
                    let ch = css[i..].chars().next().unwrap();
                    out.push(ch);
                    i += ch.len_utf8();
                }
            }
            continue;
        }

        // 5. Regular strings outside url()/@import (e.g., `content: "url(/not-a-url)"`)
        if bytes[i] == b'"' || bytes[i] == b'\'' {
            let start = i;
            let (_, next_idx) = parse_css_string(css, i);
            out.push_str(&css[start..next_idx]);
            i = next_idx;
            continue;
        }

        let ch = css[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn match_image_set(slice: &str, preceded_by_ident: bool) -> Option<usize> {
    if preceded_by_ident {
        return None;
    }
    if starts_with_ignore_case(slice, "image-set(") {
        Some("image-set(".len())
    } else if starts_with_ignore_case(slice, "-webkit-image-set(") {
        Some("-webkit-image-set(".len())
    } else {
        None
    }
}

fn starts_with_ignore_case(haystack: &str, needle_lower: &str) -> bool {
    haystack
        .get(..needle_lower.len())
        .map(|s| s.eq_ignore_ascii_case(needle_lower))
        .unwrap_or(false)
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b >= 0x80
}

fn copy_ws_and_comments(css: &str, mut i: usize, out: &mut String) -> usize {
    let bytes = css.as_bytes();
    let len = bytes.len();
    while i < len {
        if bytes[i].is_ascii_whitespace() {
            out.push(bytes[i] as char);
            i += 1;
        } else if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            let start = i;
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = if i + 1 < len { i + 2 } else { len };
            out.push_str(&css[start..i]);
        } else {
            break;
        }
    }
    i
}

fn parse_css_string(css: &str, start_quote_idx: usize) -> (String, usize) {
    let bytes = css.as_bytes();
    let quote = bytes[start_quote_idx];
    let mut i = start_quote_idx + 1;
    let mut val = String::new();

    while i < bytes.len() {
        if bytes[i] == quote {
            return (val, i + 1);
        }
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            i += 1;
            let ch = css[i..].chars().next().unwrap();
            if ch != '\n' && ch != '\r' {
                val.push(ch);
            }
            i += ch.len_utf8();
        } else {
            let ch = css[i..].chars().next().unwrap();
            val.push(ch);
            i += ch.len_utf8();
        }
    }
    (val, i)
}

fn escape_css_string(s: &str, quote: char) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        if ch == quote || ch == '\\' {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::url_codec::{CodecKind, RewriteConfig};

    #[test]
    fn rewrites_imports_urls_and_image_sets_safely() {
        let cfg = RewriteConfig {
            codec: CodecKind::Plain,
            ..Default::default()
        };
        let input = r#"
            /* url(/ignored-in-comment.png) */
            @import "./theme.css";
            @import url('https://cdn.example.com/fonts.css');
            .hero {
                background: url(/img/bg.webp) no-repeat;
                background-image: image-set("/img/1x.png" 1x, "/img/2x.png" 2x);
                clip-path: url(#svg-mask);
                content: "url(/not-a-real-url.png)";
            }
        "#;
        let out = rewrite_css(input, "https://example.com/styles/app.css", &cfg);
        assert!(out.contains("/* url(/ignored-in-comment.png) */"));
        assert!(out.contains("/_silas/css/https%3A%2F%2Fexample.com%2Fstyles%2Ftheme.css"));
        assert!(out.contains("/_silas/css/https%3A%2F%2Fcdn.example.com%2Ffonts.css"));
        assert!(out.contains("/_silas/raw/https%3A%2F%2Fexample.com%2Fimg%2Fbg.webp"));
        assert!(out.contains("/_silas/raw/https%3A%2F%2Fexample.com%2Fimg%2F1x.png"));
        assert!(out.contains("/_silas/raw/https%3A%2F%2Fexample.com%2Fimg%2F2x.png"));
        assert!(out.contains("clip-path: url(#svg-mask)"));
        assert!(out.contains(r#"content: "url(/not-a-real-url.png)""#));
    }
}
