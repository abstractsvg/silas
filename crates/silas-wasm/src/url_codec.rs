use serde::{Deserialize, Serialize};
use url::Url;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CodecKind {
    Plain,
    Base64Url,
    StreamXor,
}

impl CodecKind {
    pub fn from_u8(v: u8) -> Self {
        match v {
            1 => CodecKind::Base64Url,
            2 => CodecKind::StreamXor,
            _ => CodecKind::Plain,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResourceCtx {
    Doc,
    Js,
    Mod,
    Css,
    Worker,
    Raw,
}

impl ResourceCtx {
    pub fn as_tag(&self) -> &'static str {
        match self {
            ResourceCtx::Doc => "doc",
            ResourceCtx::Js => "js",
            ResourceCtx::Mod => "mod",
            ResourceCtx::Css => "css",
            ResourceCtx::Worker => "wk",
            ResourceCtx::Raw => "raw",
        }
    }

    pub fn from_tag(tag: &str) -> Option<Self> {
        match tag {
            "doc" => Some(ResourceCtx::Doc),
            "js" => Some(ResourceCtx::Js),
            "mod" => Some(ResourceCtx::Mod),
            "css" => Some(ResourceCtx::Css),
            "wk" => Some(ResourceCtx::Worker),
            "raw" => Some(ResourceCtx::Raw),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct RewriteConfig {
    pub prefix: String,
    pub runtime_global: String,
    pub runtime_script: String,
    pub wasm_url: String,
    pub codec: CodecKind,
    pub cipher_key: String,
    pub profile_id: String,
    pub viewport_id: String,
    pub inject_bootstrap: bool,
}

impl Default for RewriteConfig {
    fn default() -> Self {
        Self {
            prefix: "/_silas/".to_string(),
            runtime_global: "__silas$".to_string(),
            runtime_script: "/_silas/assets/silas.runtime.js".to_string(),
            wasm_url: "/_silas/assets/silas.wasm".to_string(),
            codec: CodecKind::Base64Url,
            cipher_key: "silas-v1-stream".to_string(),
            profile_id: "default".to_string(),
            viewport_id: String::new(),
            inject_bootstrap: true,
        }
    }
}

impl RewriteConfig {
    pub fn normalized_prefix(&self) -> String {
        let mut p = if self.prefix.is_empty() {
            "/_silas/".to_string()
        } else {
            self.prefix.clone()
        };
        if !p.starts_with('/') {
            p.insert(0, '/');
        }
        if !p.ends_with('/') {
            p.push('/');
        }
        p
    }

    pub fn ctx_segment(&self, ctx: ResourceCtx) -> String {
        let tag = ctx.as_tag();
        if self.profile_id.is_empty() || self.profile_id == "default" {
            tag.to_string()
        } else {
            let safe_profile: String = self
                .profile_id
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                .collect();
            if safe_profile.is_empty() || safe_profile == "default" {
                tag.to_string()
            } else {
                format!("{}~{}", tag, safe_profile)
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedRoute {
    pub ctx: ResourceCtx,
    pub profile_id: String,
    pub target_url: String,
}

const B64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

pub fn base64url_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity((input.len() * 4).div_ceil(3));
    let mut i = 0;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | (input[i + 2] as u32);
        out.push(B64_ALPHABET[((n >> 18) & 63) as usize] as char);
        out.push(B64_ALPHABET[((n >> 12) & 63) as usize] as char);
        out.push(B64_ALPHABET[((n >> 6) & 63) as usize] as char);
        out.push(B64_ALPHABET[(n & 63) as usize] as char);
        i += 3;
    }
    let rem = input.len() - i;
    if rem == 1 {
        let n = (input[i] as u32) << 16;
        out.push(B64_ALPHABET[((n >> 18) & 63) as usize] as char);
        out.push(B64_ALPHABET[((n >> 12) & 63) as usize] as char);
    } else if rem == 2 {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
        out.push(B64_ALPHABET[((n >> 18) & 63) as usize] as char);
        out.push(B64_ALPHABET[((n >> 12) & 63) as usize] as char);
        out.push(B64_ALPHABET[((n >> 6) & 63) as usize] as char);
    }
    out
}

fn b64_val(b: u8) -> Option<u32> {
    match b {
        b'A'..=b'Z' => Some((b - b'A') as u32),
        b'a'..=b'z' => Some((b - b'a' + 26) as u32),
        b'0'..=b'9' => Some((b - b'0' + 52) as u32),
        b'-' | b'+' => Some(62),
        b'_' | b'/' => Some(63),
        _ => None,
    }
}

pub fn base64url_decode(input: &str) -> Option<Vec<u8>> {
    let trimmed = input.trim_end_matches('=');
    let bytes = trimmed.as_bytes();
    let mut out = Vec::with_capacity((bytes.len() * 3) / 4);
    let mut i = 0;
    while i + 4 <= bytes.len() {
        let a = b64_val(bytes[i])?;
        let b = b64_val(bytes[i + 1])?;
        let c = b64_val(bytes[i + 2])?;
        let d = b64_val(bytes[i + 3])?;
        let n = (a << 18) | (b << 12) | (c << 6) | d;
        out.push(((n >> 16) & 0xFF) as u8);
        out.push(((n >> 8) & 0xFF) as u8);
        out.push((n & 0xFF) as u8);
        i += 4;
    }
    let rem = bytes.len() - i;
    if rem == 1 {
        return None;
    } else if rem == 2 {
        let a = b64_val(bytes[i])?;
        let b = b64_val(bytes[i + 1])?;
        let n = (a << 18) | (b << 12);
        out.push(((n >> 16) & 0xFF) as u8);
    } else if rem == 3 {
        let a = b64_val(bytes[i])?;
        let b = b64_val(bytes[i + 1])?;
        let c = b64_val(bytes[i + 2])?;
        let n = (a << 18) | (b << 12) | (c << 6);
        out.push(((n >> 16) & 0xFF) as u8);
        out.push(((n >> 8) & 0xFF) as u8);
    }
    Some(out)
}

fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 16);
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => {
                out.push('%');
                out.push(char::from_digit((b >> 4) as u32, 16).unwrap().to_ascii_uppercase());
                out.push(char::from_digit((b & 0xF) as u32, 16).unwrap().to_ascii_uppercase());
            }
        }
    }
    out
}

fn percent_decode_component(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn xor_transform(data: &[u8], key: &[u8]) -> Vec<u8> {
    let k = if key.is_empty() {
        b"silas-v1-stream" as &[u8]
    } else {
        key
    };
    data.iter()
        .enumerate()
        .map(|(idx, byte)| byte ^ k[idx % k.len()] ^ ((idx as u8).wrapping_mul(17)))
        .collect()
}

pub fn encode_payload(url_str: &str, cfg: &RewriteConfig) -> String {
    match cfg.codec {
        CodecKind::Plain => percent_encode_component(url_str),
        CodecKind::Base64Url => base64url_encode(url_str.as_bytes()),
        CodecKind::StreamXor => {
            let xored = xor_transform(url_str.as_bytes(), cfg.cipher_key.as_bytes());
            base64url_encode(&xored)
        }
    }
}

pub fn decode_payload(encoded: &str, cfg: &RewriteConfig) -> Option<String> {
    match cfg.codec {
        CodecKind::Plain => percent_decode_component(encoded),
        CodecKind::Base64Url => {
            let bytes = base64url_decode(encoded)?;
            String::from_utf8(bytes).ok()
        }
        CodecKind::StreamXor => {
            let bytes = base64url_decode(encoded)?;
            let plain = xor_transform(&bytes, cfg.cipher_key.as_bytes());
            String::from_utf8(plain).ok()
        }
    }
}

pub fn is_passthrough_scheme(trimmed: &str) -> bool {
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    lower.starts_with("data:")
        || lower.starts_with("mailto:")
        || lower.starts_with("tel:")
        || lower.starts_with("sms:")
        || lower.starts_with("about:")
        || lower.starts_with("blob:")
        || lower.starts_with("urn:")
}

/// Resolves `raw_url` against `base_url` and encodes it into a Silas route.
/// Preserves URL fragments (`#section`) on the outer proxied URL so browser anchor scrolling works natively.
pub fn resolve_and_encode(
    raw_url: &str,
    base_url: &str,
    ctx: ResourceCtx,
    cfg: &RewriteConfig,
) -> String {
    let trimmed = raw_url.trim();
    if is_passthrough_scheme(trimmed) {
        return raw_url.to_string();
    }
    if trimmed.to_ascii_lowercase().starts_with("javascript:") {
        return raw_url.to_string();
    }

    let prefix = cfg.normalized_prefix();
    if trimmed.starts_with(&prefix) {
        return trimmed.to_string();
    }

    // Check if it's an absolute URL pointing to our own `/_silas/` prefix already
    if let Ok(parsed_raw) = Url::parse(trimmed) {
        if parsed_raw.path().starts_with(&prefix) {
            return trimmed.to_string();
        }
    }

    let resolved = if let Ok(base) = Url::parse(base_url) {
        match base.join(trimmed) {
            Ok(u) => u,
            Err(_) => return raw_url.to_string(),
        }
    } else {
        match Url::parse(trimmed) {
            Ok(u) => u,
            Err(_) => return raw_url.to_string(),
        }
    };

    match resolved.scheme() {
        "http" | "https" | "ws" | "wss" => {}
        _ => return raw_url.to_string(),
    }

    let fragment = resolved.fragment().map(|f| f.to_string());
    let mut clean_target = resolved;
    clean_target.set_fragment(None);

    let encoded = encode_payload(clean_target.as_str(), cfg);
    let seg = cfg.ctx_segment(ctx);
    match fragment {
        Some(frag) => format!("{}{}/{}#{}", prefix, seg, encoded, frag),
        None => format!("{}{}/{}", prefix, seg, encoded),
    }
}

pub fn decode_route(route_or_url: &str, cfg: &RewriteConfig) -> Option<DecodedRoute> {
    let prefix = cfg.normalized_prefix();
    let mut path_part = route_or_url.trim();

    // Extract fragment if present
    let mut outer_fragment: Option<&str> = None;
    if let Some(hash_idx) = path_part.find('#') {
        outer_fragment = Some(&path_part[hash_idx + 1..]);
        path_part = &path_part[..hash_idx];
    }

    // Strip origin if a full URL was supplied
    let rel_after_prefix = if let Some(rest) = path_part.strip_prefix(&prefix) {
        rest
    } else if let Ok(parsed) = Url::parse(path_part) {
        // Note: if query existed on outer URL (e.g. form GET submission `?_silas...` or `?q=foo` appended to action)
        let full_path = match parsed.query() {
            Some(q) => format!("{}?{}", parsed.path(), q),
            None => parsed.path().to_string(),
        };
        if let Some(rest) = full_path.strip_prefix(&prefix) {
            return decode_after_prefix(rest, outer_fragment, cfg);
        } else {
            return None;
        }
    } else {
        return None;
    };

    decode_after_prefix(rel_after_prefix, outer_fragment, cfg)
}

fn decode_after_prefix(
    rest: &str,
    outer_fragment: Option<&str>,
    cfg: &RewriteConfig,
) -> Option<DecodedRoute> {
    if rest.starts_with("assets/") || rest.starts_with("relay") {
        return None;
    }
    let slash_idx = rest.find('/')?;
    let seg = &rest[..slash_idx];
    let remainder = &rest[slash_idx + 1..];

    let (ctx_tag, profile_id) = match seg.split_once('~') {
        Some((t, p)) => (t, p.to_string()),
        None => (seg, "default".to_string()),
    };
    let ctx = ResourceCtx::from_tag(ctx_tag)?;

    // Handle query string appended dynamically to a proxied route (e.g. HTML <form method="GET" action="/_silas/doc/...">)
    let (encoded_part, extra_query) = match remainder.split_once('?') {
        Some((enc, q)) => (enc, Some(q)),
        None => (remainder, None),
    };

    let mut decoded = decode_payload(encoded_part, cfg)?;

    if let Some(q) = extra_query {
        if !q.is_empty() {
            if let Ok(mut u) = Url::parse(&decoded) {
                u.set_query(Some(q));
                decoded = u.to_string();
            }
        }
    }

    if let Some(frag) = outer_fragment {
        if !decoded.contains('#') {
            decoded.push('#');
            decoded.push_str(frag);
        }
    }

    Some(DecodedRoute {
        ctx,
        profile_id,
        target_url: decoded,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_codecs_and_profiles() {
        for codec in [CodecKind::Plain, CodecKind::Base64Url, CodecKind::StreamXor] {
            let cfg = RewriteConfig {
                codec,
                profile_id: "acct_2".to_string(),
                ..Default::default()
            };
            let encoded = resolve_and_encode(
                "/play/online?mode=blitz#board",
                "https://www.chess.com/home",
                ResourceCtx::Doc,
                &cfg,
            );
            assert!(encoded.starts_with("/_silas/doc~acct_2/"));
            assert!(encoded.ends_with("#board"));

            let decoded = decode_route(&encoded, &cfg).expect("should decode");
            assert_eq!(decoded.ctx, ResourceCtx::Doc);
            assert_eq!(decoded.profile_id, "acct_2");
            assert_eq!(
                decoded.target_url,
                "https://www.chess.com/play/online?mode=blitz#board"
            );
        }
    }

    #[test]
    fn form_get_appended_query_merges_cleanly() {
        let cfg = RewriteConfig::default();
        let action = resolve_and_encode("/search", "https://www.google.com/", ResourceCtx::Doc, &cfg);
        let submitted = format!("{}?q=webassembly+rust&hl=en", action);
        let decoded = decode_route(&submitted, &cfg).expect("should decode form GET");
        assert_eq!(
            decoded.target_url,
            "https://www.google.com/search?q=webassembly+rust&hl=en"
        );
    }

    #[test]
    fn passthrough_and_idempotence() {
        let cfg = RewriteConfig::default();
        assert_eq!(
            resolve_and_encode("data:image/png;base64,AAAA", "https://x.com", ResourceCtx::Raw, &cfg),
            "data:image/png;base64,AAAA"
        );
        assert_eq!(
            resolve_and_encode("#section-2", "https://x.com/page", ResourceCtx::Doc, &cfg),
            "#section-2"
        );
        let once = resolve_and_encode("https://discord.com/app", "https://discord.com", ResourceCtx::Doc, &cfg);
        let twice = resolve_and_encode(&once, "https://discord.com", ResourceCtx::Doc, &cfg);
        assert_eq!(once, twice);
    }
}
