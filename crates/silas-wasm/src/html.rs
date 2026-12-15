use serde_json::Value;

use crate::css::rewrite_css;
use crate::js_rewriter::rewrite_js;
use crate::url_codec::{resolve_and_encode, ResourceCtx, RewriteConfig};

#[derive(Debug, Clone)]
struct ParsedAttr {
    name: String,
    value: Option<String>,
    quote: Option<char>,
}

/// Rewrites an HTML document (`is_document = true`) or HTML fragment (`is_document = false`, e.g. `innerHTML`).
pub fn rewrite_html(
    html: &str,
    page_url: &str,
    is_document: bool,
    cfg: &RewriteConfig,
) -> String {
    if html.is_empty() {
        if is_document && cfg.inject_bootstrap {
            return build_bootstrap_snippet(page_url, page_url, cfg);
        }
        return String::new();
    }

    let effective_base = detect_base_href(html, page_url);
    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len + 512);

    let mut bootstrap_injected = !(is_document && cfg.inject_bootstrap);
    let bootstrap_html = if !bootstrap_injected {
        build_bootstrap_snippet(page_url, &effective_base, cfg)
    } else {
        String::new()
    };

    // If document has no `<head` tag at all, inject right after `<!doctype ...>` or `<html ...>` or at top
    let has_head_tag = !bootstrap_injected && contains_ascii_case_insensitive(html, "<head");
    let has_html_tag = !bootstrap_injected && !has_head_tag && contains_ascii_case_insensitive(html, "<html");
    let has_doctype = !bootstrap_injected
        && !has_head_tag
        && !has_html_tag
        && contains_ascii_case_insensitive(html, "<!doctype");

    if !bootstrap_injected && !has_head_tag && !has_html_tag && !has_doctype {
        out.push_str(&bootstrap_html);
        bootstrap_injected = true;
    }

    let mut i = 0usize;
    while i < len {
        if bytes[i] != b'<' {
            let next_lt = html[i..].find('<').map(|off| i + off).unwrap_or(len);
            out.push_str(&html[i..next_lt]);
            i = next_lt;
            continue;
        }

        // 1. HTML comments `<!-- ... -->`
        if html[i..].starts_with("<!--") {
            let end = html[i + 4..]
                .find("-->")
                .map(|off| i + 4 + off + 3)
                .unwrap_or(len);
            out.push_str(&html[i..end]);
            i = end;
            continue;
        }

        // 2. Declarations / DOCTYPE / CDATA (`<!DOCTYPE ...>`, `<![CDATA[...]]>`)
        if html[i..].starts_with("<![CDATA[") {
            let end = html[i + 9..]
                .find("]]>")
                .map(|off| i + 9 + off + 3)
                .unwrap_or(len);
            out.push_str(&html[i..end]);
            i = end;
            continue;
        }

        if html[i..].starts_with("<!") || html[i..].starts_with("<?") {
            let end = html[i..].find('>').map(|off| i + off + 1).unwrap_or(len);
            out.push_str(&html[i..end]);
            if !bootstrap_injected && has_doctype && starts_with_ci(&html[i..end], "<!doctype") {
                out.push_str(&bootstrap_html);
                bootstrap_injected = true;
            }
            i = end;
            continue;
        }

        // 3. Closing tags `</tag>`
        if i + 2 < len && bytes[i + 1] == b'/' {
            let end = html[i..].find('>').map(|off| i + off + 1).unwrap_or(len);
            out.push_str(&html[i..end]);
            i = end;
            continue;
        }

        // 4. Opening tag `<tagName ...>`
        if i + 1 < len && bytes[i + 1].is_ascii_alphabetic() {
            if let Some((tag_name, attrs, self_closing, tag_end)) = parse_open_tag(html, i) {
                let tag_lower = tag_name.to_ascii_lowercase();
                let rewritten_tag =
                    render_rewritten_open_tag(&tag_name, &tag_lower, &attrs, self_closing, page_url, &effective_base, cfg);
                out.push_str(&rewritten_tag);
                i = tag_end;

                if !bootstrap_injected
                    && ((has_head_tag && tag_lower == "head")
                        || (has_html_tag && tag_lower == "html"))
                {
                    out.push_str(&bootstrap_html);
                    bootstrap_injected = true;
                }

                // Handle raw text bodies of `<script>` and `<style>` if not self-closing
                if !self_closing && (tag_lower == "script" || tag_lower == "style") {
                    let close_needle = if tag_lower == "script" {
                        "</script"
                    } else {
                        "</style"
                    };
                    let (body_end, close_tag_end) = find_raw_text_close(html, i, close_needle);
                    let raw_body = &html[i..body_end];

                    if tag_lower == "style" {
                        out.push_str(&rewrite_css(raw_body, &effective_base, cfg));
                    } else {
                        let script_type = get_attr_val(&attrs, "type")
                            .map(|s| s.trim().to_ascii_lowercase())
                            .unwrap_or_default();
                        let has_src = get_attr_val(&attrs, "src").is_some();

                        if !has_src && !raw_body.trim().is_empty() {
                            if script_type == "importmap" {
                                out.push_str(&rewrite_importmap_json(raw_body, &effective_base, cfg));
                            } else if is_js_mime(&script_type) {
                                let is_mod = script_type == "module";
                                out.push_str(&rewrite_js(
                                    raw_body,
                                    page_url,
                                    &effective_base,
                                    is_mod,
                                    cfg,
                                ));
                            } else {
                                out.push_str(raw_body);
                            }
                        } else {
                            out.push_str(raw_body);
                        }
                    }

                    out.push_str(&html[body_end..close_tag_end]);
                    i = close_tag_end;
                }

                continue;
            }
        }

        // Fallback: literal `<` (e.g. `a < b` in text)
        out.push('<');
        i += 1;
    }

    if !bootstrap_injected {
        // Fallback prepend if somehow not injected yet
        let mut combined = bootstrap_html;
        combined.push_str(&out);
        return combined;
    }

    out
}

fn build_bootstrap_snippet(page_url: &str, base_url: &str, cfg: &RewriteConfig) -> String {
    let codec_str = match cfg.codec {
        crate::url_codec::CodecKind::Plain => "plain",
        crate::url_codec::CodecKind::Base64Url => "base64url",
        crate::url_codec::CodecKind::StreamXor => "streamxor",
    };
    let init_obj = serde_json::json!({
        "url": page_url,
        "base": base_url,
        "prefix": cfg.normalized_prefix(),
        "global": cfg.runtime_global,
        "wasm": cfg.wasm_url,
        "codec": codec_str,
        "cipherKey": cfg.cipher_key,
        "profile": cfg.profile_id,
        "viewport": cfg.viewport_id,
    });
    // Escape `<` so `</script>` inside a URL cannot prematurely close the inline script tag
    let safe_json = init_obj.to_string().replace('<', "\\u003c");
    let script_src = escape_html_attr(&cfg.runtime_script);
    format!(
        r#"<script data-silas-boot="1">self.__silas_init={};</script><script data-silas-boot="1" src="{}"></script>"#,
        safe_json, script_src
    )
}

fn detect_base_href(html: &str, page_url: &str) -> String {
    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    while i + 6 < len {
        if bytes[i] == b'<' && starts_with_ci(&html[i..], "<base") {
            let next_b = bytes[i + 5];
            if next_b.is_ascii_whitespace() || next_b == b'/' || next_b == b'>' {
                if let Some((_, attrs, _, _)) = parse_open_tag(html, i) {
                    if let Some(href) = get_attr_val(&attrs, "href") {
                        let trimmed = href.trim();
                        if !trimmed.is_empty() {
                            if let Ok(base) = url::Url::parse(page_url) {
                                if let Ok(joined) = base.join(trimmed) {
                                    return joined.to_string();
                                }
                            } else if let Ok(abs) = url::Url::parse(trimmed) {
                                return abs.to_string();
                            }
                        }
                    }
                }
            }
        }
        i += 1;
    }
    page_url.to_string()
}

fn render_rewritten_open_tag(
    tag_name: &str,
    tag_lower: &str,
    attrs: &[ParsedAttr],
    self_closing: bool,
    page_url: &str,
    base_url: &str,
    cfg: &RewriteConfig,
) -> String {
    let mut out = String::with_capacity(tag_name.len() + attrs.len() * 24 + 4);
    out.push('<');
    out.push_str(tag_name);

    let script_is_mod = tag_lower == "script"
        && get_attr_val(attrs, "type")
            .map(|v| v.trim().eq_ignore_ascii_case("module"))
            .unwrap_or(false);

    let link_ctx = if tag_lower == "link" {
        classify_link_ctx(attrs)
    } else {
        ResourceCtx::Raw
    };

    let meta_http_equiv = if tag_lower == "meta" {
        get_attr_val(attrs, "http-equiv")
            .map(|v| v.trim().to_ascii_lowercase())
            .unwrap_or_default()
    } else {
        String::new()
    };

    for attr in attrs {
        let name_lower = attr.name.to_ascii_lowercase();
        let mut out_name = attr.name.clone();
        let mut out_val = attr.value.clone();

        // 1. Neutralize Subresource Integrity & CSP meta tags that would block rewritten assets
        if (tag_lower == "script" || tag_lower == "link") && name_lower == "integrity" {
            out_name = "data-silas-integrity".to_string();
        } else if (tag_lower == "script" || tag_lower == "style" || tag_lower == "link")
            && name_lower == "nonce"
        {
            out_name = "data-silas-nonce".to_string();
        } else if tag_lower == "meta"
            && name_lower == "http-equiv"
            && matches!(
                meta_http_equiv.as_str(),
                "content-security-policy" | "content-security-policy-report-only" | "x-frame-options"
            )
        {
            out_val = Some("data-silas-disabled-policy".to_string());
        } else if tag_lower == "meta" && name_lower == "content" && meta_http_equiv == "refresh" {
            if let Some(ref val) = out_val {
                out_val = Some(rewrite_meta_refresh(val, base_url, cfg));
            }
        } else if name_lower == "style" {
            if let Some(ref val) = out_val {
                out_val = Some(rewrite_css(val, base_url, cfg));
            }
        } else if name_lower.starts_with("on") && name_lower.len() > 2 && name_lower.chars().all(|c| c.is_ascii_alphabetic()) {
            if let Some(ref val) = out_val {
                out_val = Some(rewrite_js(val, page_url, base_url, false, cfg));
            }
        } else if tag_lower == "iframe" && name_lower == "srcdoc" {
            if let Some(ref val) = out_val {
                let unescaped = unescape_html_entities(val);
                let rewritten_doc = rewrite_html(&unescaped, base_url, true, cfg);
                out_val = Some(rewritten_doc);
            }
        } else if matches!(name_lower.as_str(), "srcset" | "imagesrcset") {
            if let Some(ref val) = out_val {
                out_val = Some(rewrite_srcset(val, base_url, cfg));
            }
        } else if let Some(url_ctx) =
            classify_url_attr(tag_lower, &name_lower, script_is_mod, link_ctx)
        {
            if let Some(ref val) = out_val {
                let trimmed = val.trim();
                if trimmed.to_ascii_lowercase().starts_with("javascript:") {
                    let js_code = &trimmed["javascript:".len()..];
                    let rewritten_js = rewrite_js(js_code, page_url, base_url, false, cfg);
                    out_val = Some(format!("javascript:{}", rewritten_js));
                } else {
                    out_val = Some(resolve_and_encode(trimmed, base_url, url_ctx, cfg));
                }
            }
        }

        out.push(' ');
        out.push_str(&out_name);
        if let Some(val) = out_val {
            out.push('=');
            let q = attr.quote.unwrap_or('"');
            out.push(q);
            if q == '"' {
                out.push_str(&escape_html_attr(&val));
            } else {
                out.push_str(&val.replace('&', "&amp;").replace('\'', "&#39;"));
            }
            out.push(q);
        }
    }

    if self_closing {
        out.push_str(" />");
    } else {
        out.push('>');
    }
    out
}

fn classify_link_ctx(attrs: &[ParsedAttr]) -> ResourceCtx {
    let rel = get_attr_val(attrs, "rel")
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let rel_tokens: Vec<&str> = rel.split_ascii_whitespace().collect();

    if rel_tokens.contains(&"stylesheet") {
        return ResourceCtx::Css;
    }
    if rel_tokens.contains(&"modulepreload") {
        return ResourceCtx::Mod;
    }
    if rel_tokens.contains(&"preload") || rel_tokens.contains(&"prefetch") {
        let as_attr = get_attr_val(attrs, "as")
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default();
        return match as_attr.as_str() {
            "style" => ResourceCtx::Css,
            "script" => ResourceCtx::Js,
            "worker" => ResourceCtx::Worker,
            "document" => ResourceCtx::Doc,
            _ => ResourceCtx::Raw,
        };
    }
    ResourceCtx::Raw
}

fn classify_url_attr(
    tag_lower: &str,
    attr_lower: &str,
    script_is_mod: bool,
    link_ctx: ResourceCtx,
) -> Option<ResourceCtx> {
    match (tag_lower, attr_lower) {
        ("script", "src") => Some(if script_is_mod {
            ResourceCtx::Mod
        } else {
            ResourceCtx::Js
        }),
        ("link", "href") => Some(link_ctx),
        ("a" | "area" | "base", "href") => Some(ResourceCtx::Doc),
        ("iframe" | "frame", "src") => Some(ResourceCtx::Doc),
        ("form", "action") => Some(ResourceCtx::Doc),
        ("button" | "input", "formaction") => Some(ResourceCtx::Doc),
        ("img" | "source" | "video" | "audio" | "track" | "embed" | "input", "src") => {
            Some(ResourceCtx::Raw)
        }
        ("video", "poster") => Some(ResourceCtx::Raw),
        ("object", "data") => Some(ResourceCtx::Raw),
        (_, "background") => Some(ResourceCtx::Raw),
        (_, "xlink:href") => Some(ResourceCtx::Raw),
        ("image" | "use" | "feimage", "href") => Some(ResourceCtx::Raw),
        _ => None,
    }
}

fn rewrite_srcset(srcset: &str, base_url: &str, cfg: &RewriteConfig) -> String {
    // Handle commas inside URLs carefully: in srcset, each candidate is `<url> [<descriptor>]`, separated by `, ` or `,` after whitespace/descriptor
    let mut out_parts = Vec::new();
    for raw_candidate in srcset.split(',') {
        let trimmed = raw_candidate.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut ws_split = trimmed.splitn(2, char::is_whitespace);
        let url_part = ws_split.next().unwrap_or("");
        let desc_part = ws_split.next().map(|s| s.trim()).unwrap_or("");

        // Note: data: URLs with commas are skipped or kept if not valid URL
        let rewritten_url = resolve_and_encode(url_part, base_url, ResourceCtx::Raw, cfg);
        if desc_part.is_empty() {
            out_parts.push(rewritten_url);
        } else {
            out_parts.push(format!("{} {}", rewritten_url, desc_part));
        }
    }
    out_parts.join(", ")
}

fn rewrite_meta_refresh(content: &str, base_url: &str, cfg: &RewriteConfig) -> String {
    // Example: `0; url=https://example.com/login`
    let lower = content.to_ascii_lowercase();
    if let Some(url_pos) = lower.find("url=") {
        let prefix_part = &content[..url_pos + 4];
        let mut target = content[url_pos + 4..].trim();
        if (target.starts_with('\'') && target.ends_with('\''))
            || (target.starts_with('"') && target.ends_with('"'))
        {
            target = &target[1..target.len() - 1];
        }
        let rewritten = resolve_and_encode(target, base_url, ResourceCtx::Doc, cfg);
        format!("{}{}", prefix_part, rewritten)
    } else {
        content.to_string()
    }
}

fn rewrite_importmap_json(raw_json: &str, base_url: &str, cfg: &RewriteConfig) -> String {
    let Ok(mut parsed) = serde_json::from_str::<Value>(raw_json) else {
        return raw_json.to_string();
    };
    if let Some(obj) = parsed.as_object_mut() {
        if let Some(Value::Object(imports)) = obj.get_mut("imports") {
            for (_, target) in imports.iter_mut() {
                if let Value::String(s) = target {
                    *s = resolve_and_encode(s, base_url, ResourceCtx::Mod, cfg);
                }
            }
        }
        if let Some(Value::Object(scopes)) = obj.get_mut("scopes") {
            let old_scopes = std::mem::take(scopes);
            let mut new_scopes = serde_json::Map::new();
            for (scope_prefix, mapping) in old_scopes {
                let rewritten_scope =
                    resolve_and_encode(&scope_prefix, base_url, ResourceCtx::Mod, cfg);
                let mut new_mapping = mapping;
                if let Value::Object(ref mut m) = new_mapping {
                    for (_, target) in m.iter_mut() {
                        if let Value::String(s) = target {
                            *s = resolve_and_encode(s, base_url, ResourceCtx::Mod, cfg);
                        }
                    }
                }
                new_scopes.insert(rewritten_scope, new_mapping);
            }
            *scopes = new_scopes;
        }
    }
    serde_json::to_string(&parsed).unwrap_or_else(|_| raw_json.to_string())
}

fn is_js_mime(mime: &str) -> bool {
    matches!(
        mime,
        ""
            | "module"
            | "text/javascript"
            | "application/javascript"
            | "application/x-javascript"
            | "text/ecmascript"
            | "application/ecmascript"
    )
}

fn get_attr_val<'a>(attrs: &'a [ParsedAttr], name_ci: &str) -> Option<&'a str> {
    attrs
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case(name_ci))
        .and_then(|a| a.value.as_deref())
}

fn parse_open_tag(html: &str, start_lt: usize) -> Option<(String, Vec<ParsedAttr>, bool, usize)> {
    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut i = start_lt + 1;

    let name_start = i;
    while i < len
        && (bytes[i].is_ascii_alphanumeric()
            || bytes[i] == b'-'
            || bytes[i] == b':'
            || bytes[i] == b'_')
    {
        i += 1;
    }
    if i == name_start {
        return None;
    }
    let tag_name = html[name_start..i].to_string();
    let mut attrs = Vec::new();
    let mut self_closing = false;

    while i < len {
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= len {
            return None;
        }
        if bytes[i] == b'>' {
            return Some((tag_name, attrs, self_closing, i + 1));
        }
        if bytes[i] == b'/' && i + 1 < len && bytes[i + 1] == b'>' {
            self_closing = true;
            return Some((tag_name, attrs, self_closing, i + 2));
        }
        if bytes[i] == b'/' {
            i += 1;
            continue;
        }

        // Parse attribute name
        let attr_start = i;
        while i < len
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'>'
            && !(bytes[i] == b'/' && i + 1 < len && bytes[i + 1] == b'>')
        {
            let ch = html[i..].chars().next().unwrap();
            i += ch.len_utf8();
        }
        if i == attr_start {
            i += 1;
            continue;
        }
        let attr_name = html[attr_start..i].to_string();

        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }

        if i < len && bytes[i] == b'=' {
            i += 1;
            while i < len && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < len && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let q = bytes[i] as char;
                let q_byte = bytes[i];
                i += 1;
                let val_start = i;
                while i < len && bytes[i] != q_byte {
                    i += 1;
                }
                let raw_val = unescape_html_entities(&html[val_start..i]);
                if i < len && bytes[i] == q_byte {
                    i += 1;
                }
                attrs.push(ParsedAttr {
                    name: attr_name,
                    value: Some(raw_val),
                    quote: Some(q),
                });
            } else {
                let val_start = i;
                while i < len && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                    i += 1;
                }
                let raw_val = unescape_html_entities(&html[val_start..i]);
                attrs.push(ParsedAttr {
                    name: attr_name,
                    value: Some(raw_val),
                    quote: Some('"'),
                });
            }
        } else {
            attrs.push(ParsedAttr {
                name: attr_name,
                value: None,
                quote: None,
            });
        }
    }

    None
}

fn find_raw_text_close(html: &str, start: usize, close_prefix_lower: &str) -> (usize, usize) {
    let bytes = html.as_bytes();
    let len = bytes.len();
    let p_len = close_prefix_lower.len();
    let mut i = start;
    while i + p_len < len {
        if bytes[i] == b'<' && starts_with_ci(&html[i..], close_prefix_lower) {
            let after = bytes[i + p_len];
            if after == b'>' || after.is_ascii_whitespace() || after == b'/' {
                let close_end = html[i + p_len..]
                    .find('>')
                    .map(|off| i + p_len + off + 1)
                    .unwrap_or(len);
                return (i, close_end);
            }
        }
        i += 1;
    }
    (len, len)
}

fn starts_with_ci(haystack: &str, needle_lower: &str) -> bool {
    haystack
        .get(..needle_lower.len())
        .map(|s| s.eq_ignore_ascii_case(needle_lower))
        .unwrap_or(false)
}

fn contains_ascii_case_insensitive(haystack: &str, needle_lower: &str) -> bool {
    let h_bytes = haystack.as_bytes();
    let n_len = needle_lower.len();
    if h_bytes.len() < n_len {
        return false;
    }
    for i in 0..=(h_bytes.len() - n_len) {
        if h_bytes[i] == needle_lower.as_bytes()[0] && starts_with_ci(&haystack[i..], needle_lower) {
            return true;
        }
    }
    false
}

fn escape_html_attr(val: &str) -> String {
    let mut out = String::with_capacity(val.len());
    for ch in val.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(ch),
        }
    }
    out
}

fn unescape_html_entities(val: &str) -> String {
    if !val.contains('&') {
        return val.to_string();
    }
    val.replace("&quot;", "\"")
        .replace("&#34;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::url_codec::{CodecKind, RewriteConfig};

    #[test]
    fn rewrites_full_document_with_bootstrap_importmap_srcset_and_csp() {
        let cfg = RewriteConfig {
            codec: CodecKind::Plain,
            ..Default::default()
        };
        let doc = r#"<!DOCTYPE html>
<html>
<head>
  <meta http-equiv="Content-Security-Policy" content="default-src 'self'">
  <link rel="stylesheet" href="/assets/main.css" integrity="sha384-abc">
  <script type="importmap">{"imports":{"app":"./modules/app.mjs"}}</script>
  <script type="module" src="/js/entry.mjs" integrity="sha256-xyz"></script>
</head>
<body>
  <img src="/logo.png" srcset="/logo-1x.png 1x, /logo-2x.png 2x">
  <a href="/play" onclick="window.location = '/arena'">Play</a>
  <script>const host = window.location.host;</script>
</body>
</html>"#;

        let out = rewrite_html(doc, "https://www.chess.com/home", true, &cfg);
        assert!(out.contains(r#"data-silas-boot="1" src="/_silas/assets/silas.runtime.js""#));
        assert!(out.contains("data-silas-disabled-policy"));
        assert!(out.contains("data-silas-integrity=\"sha384-abc\""));
        assert!(!out.contains(" integrity="));
        assert!(out.contains("/_silas/css/https%3A%2F%2Fwww.chess.com%2Fassets%2Fmain.css"));
        assert!(out.contains("/_silas/mod/https%3A%2F%2Fwww.chess.com%2Fmodules%2Fapp.mjs"));
        assert!(out.contains("/_silas/mod/https%3A%2F%2Fwww.chess.com%2Fjs%2Fentry.mjs"));
        assert!(out.contains("/_silas/raw/https%3A%2F%2Fwww.chess.com%2Flogo-2x.png 2x"));
        assert!(out.contains("/_silas/doc/https%3A%2F%2Fwww.chess.com%2Fplay"));
        assert!(out.contains("__silas$.win.location.host"));
    }
}
