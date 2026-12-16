use std::collections::HashSet;

use crate::js_lexer::{tokenize_js, Token, TokenKind};
use crate::url_codec::{resolve_and_encode, ResourceCtx, RewriteConfig};

#[derive(Debug, Clone)]
enum SpanEdit {
    /// Inserted at `pos` BEFORE inner edits; larger `origin_end` comes first.
    PrefixInsert {
        pos: usize,
        origin_end: usize,
        text: String,
    },
    /// Inserted at `pos` AFTER inner edits; larger `origin_start` comes first.
    SuffixInsert {
        pos: usize,
        origin_start: usize,
        text: String,
    },
    /// Replaces exact leaf token span `[start..end]`.
    Replace {
        start: usize,
        end: usize,
        text: String,
    },
}

/// Rewrites JavaScript source code (classic scripts, ES modules, inline scripts, and dynamic evals).
pub fn rewrite_js(
    src: &str,
    page_url: &str,
    script_url: &str,
    is_module: bool,
    cfg: &RewriteConfig,
) -> String {
    if src.is_empty() {
        return String::new();
    }

    let tokens = tokenize_js(src);
    let sig_indices: Vec<usize> = tokens
        .iter()
        .enumerate()
        .filter(|(_, t)| !t.is_trivia())
        .map(|(idx, _)| idx)
        .collect();

    if sig_indices.is_empty() {
        return src.to_string();
    }

    // Build reverse map from token_idx -> position in `sig_indices` and matching_close table
    let mut tok_to_sig = vec![usize::MAX; tokens.len()];
    for (s_pos, &t_idx) in sig_indices.iter().enumerate() {
        tok_to_sig[t_idx] = s_pos;
    }

    let mut matching_close = vec![None; tokens.len()];
    for (close_idx, tok) in tokens.iter().enumerate() {
        if let Some(open_idx) = tok.matching_open {
            matching_close[open_idx] = Some(close_idx);
        }
    }

    // Precompute lexical scope declarations as compact u16 bitmasks so local variables named `location`, `top`, `parent`, etc. are never clobbered
    let declared_locals = collect_local_bindings_per_token(
        src,
        &tokens,
        &sig_indices,
        &tok_to_sig,
        &matching_close,
    );
    let mut skip_sig = vec![false; sig_indices.len()];

    let g = &cfg.runtime_global;
    let effective_script_url = if script_url.is_empty() {
        page_url
    } else {
        script_url
    };
    let script_url_json = serde_json::to_string(effective_script_url)
        .unwrap_or_else(|_| "\"\"".to_string());

    let mut edits: Vec<SpanEdit> = Vec::new();

    // Pass 1: Module `import` / `export ... from "specifier"` static specifier rewriting
    let mut s = 0;
    while s < sig_indices.len() {
        let t_idx = sig_indices[s];
        let tok = &tokens[t_idx];
        if tok.kind == TokenKind::Ident {
            let word = tok.slice(src);
            let prev_is_dot = s > 0 && is_dot(&tokens[sig_indices[s - 1]], src);

            if !prev_is_dot && (word == "import" || word == "export") {
                if word == "import" {
                    // Check `import "specifier"`
                    if s + 1 < sig_indices.len()
                        && tokens[sig_indices[s + 1]].kind == TokenKind::String
                    {
                        let str_tok = &tokens[sig_indices[s + 1]];
                        edits.push(rewrite_module_specifier_token(
                            src,
                            str_tok,
                            effective_script_url,
                            cfg,
                        ));
                        skip_sig[s + 1] = true;
                        s += 2;
                        continue;
                    }
                    // Check `import ... from "specifier"` (making sure it's not `import(` or `import.meta`)
                    if s + 1 < sig_indices.len() {
                        let next_text = tokens[sig_indices[s + 1]].slice(src);
                        if next_text != "(" && next_text != "." {
                            if let Some((from_s, spec_s)) =
                                find_import_export_from_specifier(src, &tokens, &sig_indices, s + 1)
                            {
                                // Mark imported binding identifiers between `import` and `from` as non-global declarations
                                for k in (s + 1)..from_s {
                                    skip_sig[k] = true;
                                }
                                let str_tok = &tokens[sig_indices[spec_s]];
                                edits.push(rewrite_module_specifier_token(
                                    src,
                                    str_tok,
                                    effective_script_url,
                                    cfg,
                                ));
                                skip_sig[spec_s] = true;
                                s = spec_s + 1;
                                continue;
                            }
                        }
                    }
                } else if word == "export" {
                    if let Some((_, spec_s)) =
                        find_import_export_from_specifier(src, &tokens, &sig_indices, s + 1)
                    {
                        let str_tok = &tokens[sig_indices[spec_s]];
                        edits.push(rewrite_module_specifier_token(
                            src,
                            str_tok,
                            effective_script_url,
                            cfg,
                        ));
                        skip_sig[spec_s] = true;
                    }
                }
            }
        }
        s += 1;
    }

    // Mark declaration identifier sites (`let location = ...`, `function top(parent) {}`, `const { location } = obj`) as skipped
    mark_declaration_pattern_sites(
        src,
        &tokens,
        &sig_indices,
        &tok_to_sig,
        &matching_close,
        &mut skip_sig,
    );

    // Avoid duplicate receiver wraps on the exact same `[recv_start..recv_end]`
    let mut wrapped_receivers: HashSet<(usize, usize)> = HashSet::new();
    let _ = is_module;

    // Pass 2: Expressions (`import.meta`, `import()`, `eval()`, member `.location`/`.top`/`.parent`, globals)
    s = 0;
    while s < sig_indices.len() {
        if skip_sig[s] {
            s += 1;
            continue;
        }
        let t_idx = sig_indices[s];
        let tok = &tokens[t_idx];
        let text = tok.slice(src);
        let prev_sig = if s > 0 { Some(sig_indices[s - 1]) } else { None };
        let next_sig = if s + 1 < sig_indices.len() {
            Some(sig_indices[s + 1])
        } else {
            None
        };
        let prev_is_dot = prev_sig.map(|p| is_dot(&tokens[p], src)).unwrap_or(false);

        // 1. `import.meta.url` / `import.meta` / `import(expr)`
        if tok.kind == TokenKind::Ident && text == "import" && !prev_is_dot {
            if let Some(n1) = next_sig {
                if tokens[n1].kind == TokenKind::Punct && tokens[n1].slice(src) == "." {
                    if s + 2 < sig_indices.len() {
                        let n2 = sig_indices[s + 2];
                        if tokens[n2].kind == TokenKind::Ident && tokens[n2].slice(src) == "meta" {
                            // Check `.url`
                            if s + 4 < sig_indices.len()
                                && tokens[sig_indices[s + 3]].slice(src) == "."
                                && tokens[sig_indices[s + 4]].slice(src) == "url"
                            {
                                let end_tok = &tokens[sig_indices[s + 4]];
                                edits.push(SpanEdit::Replace {
                                    start: tok.start,
                                    end: end_tok.end,
                                    text: format!("{}.metaUrl({})", g, script_url_json),
                                });
                                s += 5;
                                continue;
                            } else {
                                edits.push(SpanEdit::Replace {
                                    start: tok.start,
                                    end: tokens[n2].end,
                                    text: format!("{}.meta({})", g, script_url_json),
                                });
                                s += 3;
                                continue;
                            }
                        }
                    }
                } else if tokens[n1].kind == TokenKind::Punct && tokens[n1].slice(src) == "(" {
                    if let Some(close_idx) = matching_close[n1] {
                        // Rewrite `import(a, b)` -> `__silas$.dynamicImport("script_url", a, b)`
                        edits.push(SpanEdit::Replace {
                            start: tok.start,
                            end: tokens[n1].end,
                            text: format!("{}.dynamicImport({}, ", g, script_url_json),
                        });
                        let _ = close_idx;
                        s += 2;
                        continue;
                    }
                }
            }
        }

        // 2. Direct `eval(arg, ...)` -> `eval(__silas$.rewriteEval(arg, "script_url"))`
        // Preserves direct-eval lexical scope while rewriting dynamic code synchronously via WASM!
        if tok.kind == TokenKind::Ident
            && text == "eval"
            && !prev_is_dot
            && !is_object_property_key(src, &tokens, &sig_indices, &tok_to_sig, &matching_close, s)
            && (declared_locals[t_idx] & tracked_bit("eval")) == 0
        {
            if let Some(n1) = next_sig {
                if tokens[n1].kind == TokenKind::Punct && tokens[n1].slice(src) == "(" {
                    if let Some(close_idx) = matching_close[n1] {
                        let close_sig = tok_to_sig[close_idx];
                        if close_sig > s + 2 {
                            // Non-empty argument list inside `eval(...)`
                            let inner_start = tokens[n1].end;
                            let inner_end = tokens[close_idx].start;
                            edits.push(SpanEdit::PrefixInsert {
                                pos: inner_start,
                                origin_end: inner_end,
                                text: format!("{}.rewriteEval((", g),
                            });
                            edits.push(SpanEdit::SuffixInsert {
                                pos: inner_end,
                                origin_start: inner_start,
                                text: format!("), {})", script_url_json),
                            });
                            s += 2;
                            continue;
                        }
                    }
                }
            }
        }

        // 3. Member property access `.location`, `?.location`, `.top`, `.parent`, `.frames`, `.opener`, `.origin`, `.eval`
        if tok.kind == TokenKind::Ident
            && prev_is_dot
            && matches!(
                text,
                "location" | "top" | "parent" | "frames" | "opener" | "origin" | "eval"
            )
        {
            let dot_sig = s - 1;
            if dot_sig > 0 {
                if let Some((recv_start_sig, recv_end_sig)) =
                    find_receiver_span(src, &tokens, &sig_indices, &tok_to_sig, dot_sig - 1)
                {
                    let first_recv_tok = &tokens[sig_indices[recv_start_sig]];
                    let single_tok = recv_start_sig == recv_end_sig;
                    let first_text = first_recv_tok.slice(src);

                    // Skip `super.prop` and already-proxied unbound globals (`__silas$.win.location` already hits winProxy!)
                    let already_proxied_global = single_tok
                        && first_recv_tok.kind == TokenKind::Ident
                        && matches!(
                            first_text,
                            "window" | "self" | "globalThis" | "top" | "parent" | "frames"
                        )
                        && (declared_locals[sig_indices[recv_start_sig]] & tracked_bit(first_text)) == 0;

                    let is_super = single_tok
                        && first_recv_tok.kind == TokenKind::Ident
                        && first_text == "super";

                    if !is_super && !already_proxied_global {
                        let start_byte = first_recv_tok.start;
                        let end_byte = tokens[sig_indices[recv_end_sig]].end;
                        if wrapped_receivers.insert((start_byte, end_byte)) {
                            edits.push(SpanEdit::PrefixInsert {
                                pos: start_byte,
                                origin_end: end_byte,
                                text: format!("({}.w(", g),
                            });
                            edits.push(SpanEdit::SuffixInsert {
                                pos: end_byte,
                                origin_start: start_byte,
                                text: "))".to_string(),
                            });
                        }
                    }
                }
            }
            s += 1;
            continue;
        }

        // 4. Computed member access on `document[expr]` or `expr["location" | "top" | "parent" | "origin"]`
        if tok.kind == TokenKind::Punct && text == "[" && s > 0 {
            if let Some(close_idx) = matching_close[t_idx] {
                // Only if `[` is a member subscript (preceded by an expression, not an array literal `[1, 2]`)
                if is_subscript_open(src, &tokens, &sig_indices, s) {
                    if let Some((recv_start_sig, recv_end_sig)) =
                        find_receiver_span(src, &tokens, &sig_indices, &tok_to_sig, s - 1)
                    {
                        let first_tok = &tokens[sig_indices[recv_start_sig]];
                        let single_tok = recv_start_sig == recv_end_sig;
                        let first_text = first_tok.slice(src);

                        let is_doc_receiver = single_tok
                            && first_tok.kind == TokenKind::Ident
                            && first_text == "document"
                            && (declared_locals[sig_indices[recv_start_sig]] & tracked_bit("document")) == 0;

                        let close_sig = tok_to_sig[close_idx];
                        let is_sensitive_literal_key = close_sig == s + 2
                            && tokens[sig_indices[s + 1]].kind == TokenKind::String
                            && is_sensitive_quoted_prop(tokens[sig_indices[s + 1]].slice(src));

                        if is_doc_receiver || is_sensitive_literal_key {
                            let start_byte = first_tok.start;
                            let end_byte = tokens[sig_indices[recv_end_sig]].end;
                            if wrapped_receivers.insert((start_byte, end_byte)) {
                                edits.push(SpanEdit::PrefixInsert {
                                    pos: start_byte,
                                    origin_end: end_byte,
                                    text: format!("({}.w(", g),
                                });
                                edits.push(SpanEdit::SuffixInsert {
                                    pos: end_byte,
                                    origin_start: start_byte,
                                    text: "))".to_string(),
                                });
                            }
                        }
                    }
                }
            }
        }

        // 5. Unbound global identifiers: `window`, `globalThis`, `self`, `top`, `parent`, `frames`, `location`
        if tok.kind == TokenKind::Ident
            && !prev_is_dot
            && matches!(
                text,
                "window" | "globalThis" | "self" | "top" | "parent" | "frames" | "location"
            )
            && (declared_locals[t_idx] & tracked_bit(text)) == 0
        {
            if is_object_property_key(src, &tokens, &sig_indices, &tok_to_sig, &matching_close, s) {
                s += 1;
                continue;
            }

            let is_shorthand = is_shorthand_object_property(
                src,
                &tokens,
                &sig_indices,
                &tok_to_sig,
                &matching_close,
                s,
            );

            if text == "location" {
                // Check direct assignment `location = rhs` or `location += rhs`!
                // Using `(__silas$.win).location = rhs` handles `=`, `+=`, `&&=`, etc. cleanly with zero RHS parsing!
                let next_is_assign = next_sig
                    .map(|n| {
                        tokens[n].kind == TokenKind::Punct
                            && matches!(
                                tokens[n].slice(src),
                                "=" | "+=" | "||=" | "&&=" | "??="
                            )
                    })
                    .unwrap_or(false);

                let replacement = if next_is_assign {
                    format!("{}.win.location", g)
                } else if is_shorthand {
                    format!("location: {}.loc", g)
                } else {
                    format!("{}.loc", g)
                };

                edits.push(SpanEdit::Replace {
                    start: tok.start,
                    end: tok.end,
                    text: replacement,
                });
            } else {
                let mapped = match text {
                    "window" | "globalThis" => format!("{}.win", g),
                    "self" => format!("{}.self", g),
                    "top" => format!("{}.top", g),
                    "parent" => format!("{}.parent", g),
                    "frames" => format!("{}.frames", g),
                    _ => unreachable!(),
                };
                let replacement = if is_shorthand {
                    format!("{}: {}", text, mapped)
                } else {
                    mapped
                };
                edits.push(SpanEdit::Replace {
                    start: tok.start,
                    end: tok.end,
                    text: replacement,
                });
            }
        }

        s += 1;
    }

    if edits.is_empty() {
        return src.to_string();
    }

    apply_span_edits(src, edits)
}

fn is_dot(tok: &Token, src: &str) -> bool {
    tok.kind == TokenKind::Punct && matches!(tok.slice(src), "." | "?.")
}

fn is_sensitive_quoted_prop(lit: &str) -> bool {
    if lit.len() < 2 {
        return false;
    }
    let inner = &lit[1..lit.len() - 1];
    matches!(
        inner,
        "location" | "top" | "parent" | "frames" | "opener" | "origin" | "eval"
    )
}

fn rewrite_module_specifier_token(
    src: &str,
    str_tok: &Token,
    script_url: &str,
    cfg: &RewriteConfig,
) -> SpanEdit {
    let raw_lit = str_tok.slice(src);
    let quote = raw_lit.chars().next().unwrap_or('"');
    let unquoted = unquote_js_string(raw_lit);
    // Bare specifiers (e.g. `import "react"` resolved by `<script type="importmap">`) stay bare
    // unless they are URLs or relative/root paths (`/`, `./`, `../`, `http:`, `https:`)
    let should_rewrite = unquoted.starts_with("./")
        || unquoted.starts_with("../")
        || unquoted.starts_with('/')
        || unquoted.starts_with("http://")
        || unquoted.starts_with("https://")
        || unquoted.starts_with("//");

    let final_spec = if should_rewrite {
        resolve_and_encode(&unquoted, script_url, ResourceCtx::Mod, cfg)
    } else {
        unquoted
    };

    SpanEdit::Replace {
        start: str_tok.start,
        end: str_tok.end,
        text: format!("{}{}{}", quote, escape_js_str(&final_spec, quote), quote),
    }
}

fn find_import_export_from_specifier(
    src: &str,
    tokens: &[Token],
    sig_indices: &[usize],
    mut pos: usize,
) -> Option<(usize, usize)> {
    let mut brace_depth = 0usize;
    let mut paren_depth = 0usize;
    while pos < sig_indices.len() {
        let tok = &tokens[sig_indices[pos]];
        let text = tok.slice(src);
        if tok.kind == TokenKind::Punct {
            match text {
                "{" => brace_depth += 1,
                "}" => {
                    brace_depth = brace_depth.saturating_sub(1);
                }
                "(" => paren_depth += 1,
                ")" => {
                    paren_depth = paren_depth.saturating_sub(1);
                }
                ";" if brace_depth == 0 && paren_depth == 0 => return None,
                _ => {}
            }
        } else if brace_depth == 0 && paren_depth == 0 && tok.kind == TokenKind::Ident {
            if text == "from"
                && pos + 1 < sig_indices.len()
                && tokens[sig_indices[pos + 1]].kind == TokenKind::String
            {
                return Some((pos, pos + 1));
            }
            // If we hit a declaration keyword in `export const x = ...`, there is no `from "..."` clause
            if matches!(
                text,
                "const" | "let" | "var" | "function" | "class" | "async"
            ) {
                return None;
            }
        }
        pos += 1;
    }
    None
}

fn is_object_property_key(
    src: &str,
    tokens: &[Token],
    sig_indices: &[usize],
    tok_to_sig: &[usize],
    matching_close: &[Option<usize>],
    s: usize,
) -> bool {
    // Checks `{ location: ... }`, `{ location() {} }`, `{ get location() {} }`, or class method `location() {}`
    let next_text = if s + 1 < sig_indices.len() {
        Some(tokens[sig_indices[s + 1]].slice(src))
    } else {
        None
    };

    if next_text == Some(":") {
        // Could be `{ key: val }` OR ternary `cond ? location : other`!
        // In `{ key: val }`, the token before `key` is `{` or `,` (inside an object brace, not ternary `?`).
        if s > 0 {
            let prev = &tokens[sig_indices[s - 1]];
            let p_txt = prev.slice(src);
            if prev.kind == TokenKind::Punct && (p_txt == "{" || p_txt == ",") {
                return true;
            }
        }
        return false;
    }

    // Method definition `{ location() {} }` or `class X { location() {} }` or `get location()` / `set location(v)`
    if next_text == Some("(") && s > 0 {
        let prev = &tokens[sig_indices[s - 1]];
        let p_txt = prev.slice(src);
        if (prev.kind == TokenKind::Punct && matches!(p_txt, "{" | "," | "}" | ";" | "*"))
            || (prev.kind == TokenKind::Ident && matches!(p_txt, "get" | "set" | "async" | "static"))
        {
            if let Some(close_paren) =
                find_matching_close_sig(matching_close, tok_to_sig, sig_indices, s + 1)
            {
                if close_paren + 1 < sig_indices.len()
                    && tokens[sig_indices[close_paren + 1]].slice(src) == "{"
                {
                    return true;
                }
            }
        }
    }

    // Class field `class X { location = 1; }`
    if next_text == Some("=") && s > 0 {
        // Check if directly inside a `class ... { ... }` body
        if is_directly_in_class_body(src, tokens, sig_indices, tok_to_sig, s) {
            return true;
        }
    }

    false
}

fn is_directly_in_class_body(
    src: &str,
    tokens: &[Token],
    sig_indices: &[usize],
    tok_to_sig: &[usize],
    s: usize,
) -> bool {
    let mut depth = 0i32;
    let mut k = s;
    while k > 0 {
        k -= 1;
        let tok = &tokens[sig_indices[k]];
        if tok.kind == TokenKind::Punct {
            match tok.slice(src) {
                "}" | ")" | "]" => {
                    if let Some(open_tok) = tok.matching_open {
                        let open_sig = tok_to_sig[open_tok];
                        if open_sig < k {
                            k = open_sig;
                            continue;
                        }
                    }
                    depth += 1;
                }
                "{" => {
                    if depth == 0 {
                        // Check if this `{` is preceded by `class` header
                        let mut h = k;
                        let mut steps = 0;
                        while h > 0 && steps < 8 {
                            h -= 1;
                            let htok = &tokens[sig_indices[h]];
                            if htok.kind == TokenKind::Ident && htok.slice(src) == "class" {
                                return true;
                            }
                            if htok.kind == TokenKind::Punct
                                && matches!(htok.slice(src), ";" | "{" | "}" | "(")
                            {
                                break;
                            }
                            steps += 1;
                        }
                        return false;
                    }
                    depth -= 1;
                }
                "(" | "[" => depth -= 1,
                _ => {}
            }
        }
    }
    false
}

fn is_shorthand_object_property(
    src: &str,
    tokens: &[Token],
    sig_indices: &[usize],
    tok_to_sig: &[usize],
    matching_close: &[Option<usize>],
    s: usize,
) -> bool {
    if s == 0 || s + 1 >= sig_indices.len() {
        return false;
    }
    let prev = &tokens[sig_indices[s - 1]];
    let next = &tokens[sig_indices[s + 1]];
    if prev.kind != TokenKind::Punct || next.kind != TokenKind::Punct {
        return false;
    }
    let p_txt = prev.slice(src);
    let n_txt = next.slice(src);
    if !matches!(p_txt, "{" | ",") || !matches!(n_txt, "," | "}") {
        return false;
    }
    // Verify the enclosing `{` is an object literal (`!is_block_brace`) and NOT an LHS destructuring assignment `{ location } = obj`
    let mut depth = 0i32;
    let mut k = s;
    while k > 0 {
        k -= 1;
        let tok = &tokens[sig_indices[k]];
        if tok.kind == TokenKind::Punct {
            match tok.slice(src) {
                "}" | ")" | "]" => {
                    if let Some(open_tok) = tok.matching_open {
                        let open_sig = tok_to_sig[open_tok];
                        if open_sig < k {
                            k = open_sig;
                            continue;
                        }
                    }
                    depth += 1;
                }
                "{" => {
                    if depth == 0 {
                        if tok.is_block_brace {
                            return false;
                        }
                        // Check token after matching `}` to make sure it's not `= rhs` destructuring assignment
                        if let Some(close_sig) =
                            find_matching_close_sig(matching_close, tok_to_sig, sig_indices, k)
                        {
                            if close_sig + 1 < sig_indices.len() {
                                let after_close = tokens[sig_indices[close_sig + 1]].slice(src);
                                if matches!(after_close, "=" | "of" | "in") {
                                    return false;
                                }
                            }
                        }
                        return true;
                    }
                    depth -= 1;
                }
                "(" | "[" => {
                    if depth == 0 {
                        return false;
                    }
                    depth -= 1;
                }
                _ => {}
            }
        }
    }
    false
}

#[inline]
fn find_matching_close_sig(
    matching_close: &[Option<usize>],
    tok_to_sig: &[usize],
    sig_indices: &[usize],
    open_sig: usize,
) -> Option<usize> {
    let close_tok = matching_close[sig_indices[open_sig]]?;
    let cs = tok_to_sig[close_tok];
    (cs != usize::MAX).then_some(cs)
}

fn is_subscript_open(
    src: &str,
    tokens: &[Token],
    sig_indices: &[usize],
    bracket_sig: usize,
) -> bool {
    if bracket_sig == 0 {
        return false;
    }
    let prev = &tokens[sig_indices[bracket_sig - 1]];
    match prev.kind {
        TokenKind::Ident => !matches!(
            prev.slice(src),
            "return"
                | "throw"
                | "case"
                | "delete"
                | "void"
                | "typeof"
                | "instanceof"
                | "in"
                | "of"
                | "new"
                | "yield"
                | "await"
                | "else"
                | "do"
                | "const"
                | "let"
                | "var"
        ),
        TokenKind::PrivateIdent
        | TokenKind::String
        | TokenKind::Number
        | TokenKind::TemplateFull
        | TokenKind::TemplateTail => true,
        TokenKind::Punct => matches!(prev.slice(src), ")" | "]" | "}"),
        _ => false,
    }
}

/// Walks left from `end_sig` (the token immediately preceding `.` or `[`) to find the start of the Member/Call receiver expression.
fn find_receiver_span(
    src: &str,
    tokens: &[Token],
    sig_indices: &[usize],
    tok_to_sig: &[usize],
    end_sig: usize,
) -> Option<(usize, usize)> {
    let mut curr = end_sig;
    loop {
        let tok = &tokens[sig_indices[curr]];
        match tok.kind {
            TokenKind::Punct => {
                let txt = tok.slice(src);
                if matches!(txt, ")" | "]" | "}") {
                    let open_tok_idx = tok.matching_open?;
                    let open_sig = tok_to_sig[open_tok_idx];
                    if open_sig == usize::MAX {
                        return None;
                    }
                    if txt == "}" && tokens[open_tok_idx].is_block_brace {
                        return None;
                    }
                    curr = open_sig;
                    if txt == ")" || txt == "]" {
                        // Could be `fn(x)` or `arr[i]` or `new Foo(x)` if preceded by a chainable receiver!
                        if curr > 0 && is_subscript_open(src, tokens, sig_indices, curr) {
                            curr -= 1;
                            // Check `new Foo(x)`
                            if txt == ")" && curr > 0 {
                                // Continue loop to absorb `Foo` (and optional `new` if `()` belonged to `new`)
                            }
                            continue;
                        }
                    }
                    return Some((curr, end_sig));
                } else {
                    return None;
                }
            }
            TokenKind::TemplateTail => {
                // Walk back to matching `TemplateHead`
                let mut open_idx = tok.matching_open?;
                while tokens[open_idx].kind == TokenKind::TemplateMiddle {
                    open_idx = tokens[open_idx].matching_open?;
                }
                let head_sig = tok_to_sig[open_idx];
                if head_sig == usize::MAX {
                    return None;
                }
                curr = head_sig;
                if curr > 0 && is_subscript_open(src, tokens, sig_indices, curr) {
                    curr -= 1;
                    continue;
                }
                return Some((curr, end_sig));
            }
            TokenKind::Ident
            | TokenKind::PrivateIdent
            | TokenKind::String
            | TokenKind::Number
            | TokenKind::Regex
            | TokenKind::TemplateFull => {
                if tok.kind == TokenKind::Ident
                    && matches!(
                        tok.slice(src),
                        "return"
                            | "throw"
                            | "case"
                            | "delete"
                            | "void"
                            | "typeof"
                            | "instanceof"
                            | "in"
                            | "of"
                            | "new"
                            | "yield"
                            | "await"
                            | "const"
                            | "let"
                            | "var"
                    )
                    && !(curr > 0 && is_dot(&tokens[sig_indices[curr - 1]], src))
                {
                    return None;
                }
                // Check if preceded by `.` or `?.`
                if curr >= 2 && is_dot(&tokens[sig_indices[curr - 1]], src) {
                    curr -= 2;
                    continue;
                }
                // Check if this chain ended with `)` and is preceded by `new` (e.g. `new URL(u).origin`)
                if curr > 0
                    && tokens[sig_indices[end_sig]].slice(src) == ")"
                    && tokens[sig_indices[curr - 1]].kind == TokenKind::Ident
                    && tokens[sig_indices[curr - 1]].slice(src) == "new"
                {
                    curr -= 1;
                }
                return Some((curr, end_sig));
            }
            _ => return None,
        }
    }
}

const TRACKED_GLOBALS: &[&str] = &[
    "window",
    "globalThis",
    "self",
    "top",
    "parent",
    "frames",
    "location",
    "document",
    "eval",
];

#[inline]
fn tracked_bit(name: &str) -> u16 {
    match name {
        "window" => 1 << 0,
        "globalThis" => 1 << 1,
        "self" => 1 << 2,
        "top" => 1 << 3,
        "parent" => 1 << 4,
        "frames" => 1 << 5,
        "location" => 1 << 6,
        "document" => 1 << 7,
        "eval" => 1 << 8,
        _ => 0,
    }
}

#[inline]
fn is_tracked_name(name: &str) -> bool {
    tracked_bit(name) != 0
}

/// Marks declaration pattern tokens in `skip_sig` so declared binding names (`let location = ...`, `const { top } = ...`, `function f(parent) {}`) are never rewritten as global reads.
fn mark_declaration_pattern_sites(
    src: &str,
    tokens: &[Token],
    sig_indices: &[usize],
    tok_to_sig: &[usize],
    matching_close: &[Option<usize>],
    skip_sig: &mut [bool],
) {
    let mut s = 0;
    while s < sig_indices.len() {
        let tok = &tokens[sig_indices[s]];
        let txt = tok.slice(src);
        let prev_is_dot = s > 0 && is_dot(&tokens[sig_indices[s - 1]], src);

        if tok.kind == TokenKind::Ident && !prev_is_dot {
            match txt {
                "var" | "let" | "const" => {
                    let _ = scan_var_decl_list(
                        src,
                        tokens,
                        sig_indices,
                        tok_to_sig,
                        matching_close,
                        s + 1,
                        skip_sig,
                        &mut None,
                    );
                }
                "function" => {
                    let mut p = s + 1;
                    if p < sig_indices.len() && tokens[sig_indices[p]].slice(src) == "*" {
                        p += 1;
                    }
                    if p < sig_indices.len() && tokens[sig_indices[p]].kind == TokenKind::Ident {
                        skip_sig[p] = true;
                        p += 1;
                    }
                    if p < sig_indices.len() && tokens[sig_indices[p]].slice(src) == "(" {
                        if let Some(close_idx) = matching_close[sig_indices[p]] {
                            mark_param_bindings(src, tokens, sig_indices, p + 1, close_idx, skip_sig, &mut None);
                        }
                    }
                }
                "class" => {
                    if s + 1 < sig_indices.len()
                        && tokens[sig_indices[s + 1]].kind == TokenKind::Ident
                        && tokens[sig_indices[s + 1]].slice(src) != "extends"
                    {
                        skip_sig[s + 1] = true;
                    }
                }
                "catch" => {
                    if s + 1 < sig_indices.len() && tokens[sig_indices[s + 1]].slice(src) == "(" {
                        if let Some(close_idx) = matching_close[sig_indices[s + 1]] {
                            mark_param_bindings(src, tokens, sig_indices, s + 2, close_idx, skip_sig, &mut None);
                        }
                    }
                }
                _ => {
                    // Single-ident arrow param `location => ...`
                    if s + 1 < sig_indices.len() && tokens[sig_indices[s + 1]].slice(src) == "=>" {
                        skip_sig[s] = true;
                    }
                }
            }
        } else if tok.kind == TokenKind::Punct && txt == "(" {
            // Check arrow parameter list `(location, { top }) => ...`
            if let Some(close_idx) = matching_close[sig_indices[s]] {
                if let Some(close_sig) =
                    find_matching_close_sig(matching_close, tok_to_sig, sig_indices, s)
                {
                    if close_sig + 1 < sig_indices.len()
                        && tokens[sig_indices[close_sig + 1]].slice(src) == "=>"
                    {
                        mark_param_bindings(src, tokens, sig_indices, s + 1, close_idx, skip_sig, &mut None);
                    }
                }
            }
        }
        s += 1;
    }
}

/// Computes active local bindings of `TRACKED_GLOBALS` as a compact `u16` bitmask per token index.
fn collect_local_bindings_per_token(
    src: &str,
    tokens: &[Token],
    sig_indices: &[usize],
    tok_to_sig: &[usize],
    matching_close: &[Option<usize>],
) -> Vec<u16> {
    let mut active_at = vec![0u16; tokens.len()];
    let mut scope_ranges: Vec<(usize, usize, u16)> = Vec::new();

    // Helper: find enclosing block/function `{ ... }` end token index in O(depth) using O(1) sibling jumps
    let enclosing_brace_range = |at_tok_idx: usize, hoist_to_fn: bool| -> (usize, usize) {
        let mut k = at_tok_idx;
        let mut depth = 0i32;
        while k > 0 {
            k -= 1;
            let t = &tokens[k];
            if t.kind == TokenKind::Punct {
                match t.slice(src) {
                    "}" => {
                        if let Some(open_k) = t.matching_open {
                            if open_k < k {
                                k = open_k;
                                continue;
                            }
                        }
                        depth += 1;
                    }
                    "{" => {
                        if depth == 0 {
                            if !hoist_to_fn || is_function_body_brace(src, tokens, k) {
                                let end = matching_close[k].unwrap_or(tokens.len());
                                return (k, end);
                            }
                        } else {
                            depth -= 1;
                        }
                    }
                    _ => {}
                }
            }
        }
        (0, tokens.len())
    };

    let mut dummy_skip = vec![false; sig_indices.len()];
    let mut s = 0;
    while s < sig_indices.len() {
        let t_idx = sig_indices[s];
        let tok = &tokens[t_idx];
        let txt = tok.slice(src);
        let prev_is_dot = s > 0 && is_dot(&tokens[sig_indices[s - 1]], src);

        if tok.kind == TokenKind::Ident && !prev_is_dot {
            match txt {
                "var" | "let" | "const" => {
                    let is_var = txt == "var";
                    let mut names: Option<Vec<&'static str>> = Some(Vec::new());
                    let next_s = scan_var_decl_list(
                        src,
                        tokens,
                        sig_indices,
                        tok_to_sig,
                        matching_close,
                        s + 1,
                        &mut dummy_skip,
                        &mut names,
                    );
                    if let Some(found) = names {
                        if !found.is_empty() {
                            let (r_start, r_end) = enclosing_brace_range(t_idx, is_var);
                            let eff_start = if is_var {
                                r_start
                            } else if next_s < sig_indices.len() {
                                // Start binding AFTER the declarator initializer so `const location = window.location` still rewrites RHS!
                                sig_indices[next_s]
                            } else {
                                tokens.len()
                            };
                            let mut mask = 0u16;
                            for name in found {
                                mask |= tracked_bit(name);
                            }
                            if mask != 0 {
                                scope_ranges.push((eff_start, r_end, mask));
                            }
                        }
                    }
                }
                "function" => {
                    let mut p = s + 1;
                    if p < sig_indices.len() && tokens[sig_indices[p]].slice(src) == "*" {
                        p += 1;
                    }
                    if p < sig_indices.len() && tokens[sig_indices[p]].kind == TokenKind::Ident {
                        let bit = tracked_bit(tokens[sig_indices[p]].slice(src));
                        if bit != 0 {
                            let (r_start, r_end) = enclosing_brace_range(t_idx, true);
                            scope_ranges.push((r_start, r_end, bit));
                        }
                        p += 1;
                    }
                    if p < sig_indices.len() && tokens[sig_indices[p]].slice(src) == "(" {
                        if let Some(close_idx) = matching_close[sig_indices[p]] {
                            let mut names: Option<Vec<&'static str>> = Some(Vec::new());
                            mark_param_bindings(
                                src,
                                tokens,
                                sig_indices,
                                p + 1,
                                close_idx,
                                &mut dummy_skip,
                                &mut names,
                            );
                            if let Some(found) = names {
                                if !found.is_empty() {
                                    if let Some(close_sig) = find_matching_close_sig(
                                        matching_close,
                                        tok_to_sig,
                                        sig_indices,
                                        p,
                                    ) {
                                        if close_sig + 1 < sig_indices.len()
                                            && tokens[sig_indices[close_sig + 1]].slice(src) == "{"
                                        {
                                            let body_open = sig_indices[close_sig + 1];
                                            let body_end =
                                                matching_close[body_open].unwrap_or(tokens.len());
                                            let mut mask = 0u16;
                                            for name in found {
                                                mask |= tracked_bit(name);
                                            }
                                            scope_ranges.push((sig_indices[p], body_end, mask));
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                "catch" => {
                    if s + 1 < sig_indices.len() && tokens[sig_indices[s + 1]].slice(src) == "(" {
                        if let Some(close_idx) = matching_close[sig_indices[s + 1]] {
                            let mut names: Option<Vec<&'static str>> = Some(Vec::new());
                            mark_param_bindings(
                                src,
                                tokens,
                                sig_indices,
                                s + 2,
                                close_idx,
                                &mut dummy_skip,
                                &mut names,
                            );
                            if let Some(found) = names {
                                if !found.is_empty() {
                                    if let Some(close_sig) = find_matching_close_sig(
                                        matching_close,
                                        tok_to_sig,
                                        sig_indices,
                                        s + 1,
                                    ) {
                                        if close_sig + 1 < sig_indices.len()
                                            && tokens[sig_indices[close_sig + 1]].slice(src) == "{"
                                        {
                                            let body_open = sig_indices[close_sig + 1];
                                            let body_end =
                                                matching_close[body_open].unwrap_or(tokens.len());
                                            let mut mask = 0u16;
                                            for name in found {
                                                mask |= tracked_bit(name);
                                            }
                                            scope_ranges.push((sig_indices[s + 1], body_end, mask));
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                "import" => {
                    if let Some((from_s, _)) =
                        find_import_export_from_specifier(src, tokens, sig_indices, s + 1)
                    {
                        let mut mask = 0u16;
                        for k in (s + 1)..from_s {
                            let itok = &tokens[sig_indices[k]];
                            if itok.kind == TokenKind::Ident {
                                // Ignore `as` or `key` before `as` (`import { location as loc }`)
                                let next_is_as = k + 1 < from_s
                                    && tokens[sig_indices[k + 1]].slice(src) == "as";
                                if !next_is_as && itok.slice(src) != "as" {
                                    mask |= tracked_bit(itok.slice(src));
                                }
                            }
                        }
                        if mask != 0 {
                            scope_ranges.push((0, tokens.len(), mask));
                        }
                    }
                }
                _ => {
                    // Single-param arrow `location => expr_or_block`
                    if s + 1 < sig_indices.len() && tokens[sig_indices[s + 1]].slice(src) == "=>" {
                        let bit = tracked_bit(txt);
                        if bit != 0 {
                            let body_end = find_arrow_body_end(
                                src,
                                tokens,
                                sig_indices,
                                tok_to_sig,
                                matching_close,
                                s + 2,
                            );
                            scope_ranges.push((t_idx, body_end, bit));
                        }
                    }
                }
            }
        } else if tok.kind == TokenKind::Punct && txt == "(" {
            // Arrow function `(location, { top }) => ...` or class/object method `foo(location) { ... }`
            if let Some(close_idx) = matching_close[t_idx] {
                if let Some(close_sig) =
                    find_matching_close_sig(matching_close, tok_to_sig, sig_indices, s)
                {
                    if close_sig + 1 < sig_indices.len() {
                        let after = tokens[sig_indices[close_sig + 1]].slice(src);
                        if after == "=>" {
                            let mut names: Option<Vec<&'static str>> = Some(Vec::new());
                            mark_param_bindings(
                                src,
                                tokens,
                                sig_indices,
                                s + 1,
                                close_idx,
                                &mut dummy_skip,
                                &mut names,
                            );
                            if let Some(found) = names {
                                if !found.is_empty() {
                                    let body_end = find_arrow_body_end(
                                        src,
                                        tokens,
                                        sig_indices,
                                        tok_to_sig,
                                        matching_close,
                                        close_sig + 2,
                                    );
                                    let mut mask = 0u16;
                                    for name in found {
                                        mask |= tracked_bit(name);
                                    }
                                    scope_ranges.push((t_idx, body_end, mask));
                                }
                            }
                        } else if after == "{" && s > 0 {
                            // Object/class method `methodName(location) { ... }` (when token before `(` is NOT `if`/`while`/`for`/`switch`/`catch`/`with`/`function`)
                            let before = tokens[sig_indices[s - 1]].slice(src);
                            if tokens[sig_indices[s - 1]].kind == TokenKind::Ident
                                && !matches!(
                                    before,
                                    "if" | "while" | "for" | "switch" | "catch" | "with" | "function"
                                )
                            {
                                let mut names: Option<Vec<&'static str>> = Some(Vec::new());
                                mark_param_bindings(
                                    src,
                                    tokens,
                                    sig_indices,
                                    s + 1,
                                    close_idx,
                                    &mut dummy_skip,
                                    &mut names,
                                );
                                if let Some(found) = names {
                                    if !found.is_empty() {
                                        let body_open = sig_indices[close_sig + 1];
                                        let body_end =
                                            matching_close[body_open].unwrap_or(tokens.len());
                                        let mut mask = 0u16;
                                        for name in found {
                                            mask |= tracked_bit(name);
                                        }
                                        scope_ranges.push((t_idx, body_end, mask));
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        s += 1;
    }

    for (start_idx, end_idx, mask) in scope_ranges {
        let clamped_end = end_idx.min(tokens.len());
        if start_idx < clamped_end {
            for slot in &mut active_at[start_idx..clamped_end] {
                *slot |= mask;
            }
        }
    }

    active_at
}

fn intern_tracked(name: &str) -> Option<&'static str> {
    for &g in TRACKED_GLOBALS {
        if g == name {
            return Some(g);
        }
    }
    None
}

fn is_function_body_brace(src: &str, tokens: &[Token], brace_idx: usize) -> bool {
    let mut k = brace_idx;
    while k > 0 {
        k -= 1;
        if !tokens[k].is_trivia() {
            break;
        }
    }
    let prev = &tokens[k];
    if prev.slice(src) == "=>" {
        return true;
    }
    if prev.slice(src) == ")" {
        if let Some(open_paren) = prev.matching_open {
            let mut p = open_paren;
            while p > 0 {
                p -= 1;
                if !tokens[p].is_trivia() {
                    let w = tokens[p].slice(src);
                    return !matches!(w, "if" | "while" | "for" | "switch" | "catch" | "with");
                }
            }
        }
    }
    false
}

fn find_arrow_body_end(
    src: &str,
    tokens: &[Token],
    sig_indices: &[usize],
    tok_to_sig: &[usize],
    matching_close: &[Option<usize>],
    body_start_sig: usize,
) -> usize {
    if body_start_sig >= sig_indices.len() {
        return tokens.len();
    }
    let first_idx = sig_indices[body_start_sig];
    if tokens[first_idx].slice(src) == "{" {
        return matching_close[first_idx].unwrap_or(tokens.len());
    }
    let mut p = body_start_sig;
    while p < sig_indices.len() {
        let t = &tokens[sig_indices[p]];
        if t.kind == TokenKind::Punct {
            match t.slice(src) {
                "(" | "[" | "{" => {
                    if let Some(close_sig) =
                        find_matching_close_sig(matching_close, tok_to_sig, sig_indices, p)
                    {
                        p = close_sig + 1;
                        continue;
                    }
                }
                ")" | "]" | "}" | "," | ";" => return sig_indices[p],
                _ => {}
            }
        }
        p += 1;
    }
    tokens.len()
}

fn scan_var_decl_list(
    src: &str,
    tokens: &[Token],
    sig_indices: &[usize],
    tok_to_sig: &[usize],
    matching_close: &[Option<usize>],
    mut p: usize,
    skip_sig: &mut [bool],
    mut out_names: &mut Option<Vec<&'static str>>,
) -> usize {
    while p < sig_indices.len() {
        // 1. Scan LHS pattern (`ident`, `{ a, b: c }`, `[a, b]`)
        p = scan_binding_pattern(
            src,
            tokens,
            sig_indices,
            tok_to_sig,
            matching_close,
            p,
            skip_sig,
            &mut out_names,
        );
        if p >= sig_indices.len() {
            break;
        }
        let txt = tokens[sig_indices[p]].slice(src);
        if txt == "=" {
            // Skip initializer expression up to top-level `,` or `;` or ASI newline using O(1) bracket jumps
            p += 1;
            while p < sig_indices.len() {
                let mut t_idx = sig_indices[p];
                let mut t = &tokens[t_idx];
                if t.kind == TokenKind::Punct {
                    match t.slice(src) {
                        "(" | "[" | "{" => {
                            if let Some(close_sig) =
                                find_matching_close_sig(matching_close, tok_to_sig, sig_indices, p)
                            {
                                p = close_sig;
                                t_idx = sig_indices[p];
                                t = &tokens[t_idx];
                            }
                        }
                        ")" | "]" | "}" => {
                            return p;
                        }
                        "," => {
                            p += 1;
                            break;
                        }
                        ";" => {
                            return p + 1;
                        }
                        _ => {}
                    }
                }
                // Check ASI newline ending initializer when next token starts a new statement
                if p + 1 < sig_indices.len() && has_newline_between(tokens, t_idx, sig_indices[p + 1]) {
                    let cur_txt = t.slice(src);
                    let nxt = &tokens[sig_indices[p + 1]];
                    let nxt_txt = nxt.slice(src);
                    let continues_expr = matches!(
                        cur_txt,
                        "=" | "+" | "-" | "*" | "/" | "&&" | "||" | "??" | "?" | ":" | "." | "?."
                    ) || matches!(
                        nxt_txt,
                        "." | "?." | "(" | "[" | "+" | "-" | "*" | "/" | "&&" | "||" | "??" | "?" | ":" | ","
                    );
                    if !continues_expr {
                        return p + 1;
                    }
                }
                p += 1;
            }
        } else if txt == "," {
            p += 1;
        } else if matches!(txt, "of" | "in") {
            return p + 1;
        } else {
            break;
        }
    }
    p
}

fn has_newline_between(tokens: &[Token], a_idx: usize, b_idx: usize) -> bool {
    tokens[a_idx + 1..b_idx]
        .iter()
        .any(|t| t.kind == TokenKind::Newline)
}

fn scan_binding_pattern(
    src: &str,
    tokens: &[Token],
    sig_indices: &[usize],
    tok_to_sig: &[usize],
    matching_close: &[Option<usize>],
    p: usize,
    skip_sig: &mut [bool],
    out_names: &mut Option<Vec<&'static str>>,
) -> usize {
    if p >= sig_indices.len() {
        return p;
    }
    let t_idx = sig_indices[p];
    let tok = &tokens[t_idx];
    let txt = tok.slice(src);

    if tok.kind == TokenKind::Ident {
        skip_sig[p] = true;
        if let Some(ref mut vec) = out_names {
            if let Some(tracked) = intern_tracked(txt) {
                if !vec.contains(&tracked) {
                    vec.push(tracked);
                }
            }
        }
        return p + 1;
    }

    if tok.kind == TokenKind::Punct && (txt == "{" || txt == "[") {
        if let Some(close_idx) = matching_close[t_idx] {
            mark_param_bindings(src, tokens, sig_indices, p + 1, close_idx, skip_sig, out_names);
            if let Some(close_sig) =
                find_matching_close_sig(matching_close, tok_to_sig, sig_indices, p)
            {
                return close_sig + 1;
            }
        }
    }

    p + 1
}

fn mark_param_bindings(
    src: &str,
    tokens: &[Token],
    sig_indices: &[usize],
    mut s: usize,
    close_tok_idx: usize,
    skip_sig: &mut [bool],
    out_names: &mut Option<Vec<&'static str>>,
) {
    let mut default_expr_depth: Option<i32> = None;
    let mut nesting = 0i32;

    while s < sig_indices.len() && sig_indices[s] < close_tok_idx {
        let tok = &tokens[sig_indices[s]];
        let txt = tok.slice(src);

        if let Some(base_depth) = default_expr_depth {
            if tok.kind == TokenKind::Punct {
                match txt {
                    "(" | "[" | "{" => nesting += 1,
                    ")" | "]" | "}" => {
                        if nesting == base_depth {
                            default_expr_depth = None;
                        }
                        nesting -= 1;
                    }
                    "," if nesting == base_depth => {
                        default_expr_depth = None;
                    }
                    _ => {}
                }
            }
            s += 1;
            continue;
        }

        if tok.kind == TokenKind::Punct {
            match txt {
                "{" | "[" | "(" => nesting += 1,
                "}" | "]" | ")" => nesting -= 1,
                "=" => {
                    // Default value expression (`function f(a = window.location)` -> DO rewrite `window.location`!)
                    default_expr_depth = Some(nesting);
                }
                _ => {}
            }
        } else if tok.kind == TokenKind::Ident {
            // In `{ location: myLoc }`, `location` is property key (still skip!), `myLoc` is the bound local variable!
            let next_is_colon = s + 1 < sig_indices.len()
                && sig_indices[s + 1] < close_tok_idx
                && tokens[sig_indices[s + 1]].slice(src) == ":";
            skip_sig[s] = true;
            if !next_is_colon && is_tracked_name(txt) {
                if let Some(ref mut vec) = out_names {
                    if let Some(tracked) = intern_tracked(txt) {
                        if !vec.contains(&tracked) {
                            vec.push(tracked);
                        }
                    }
                }
            }
        }
        s += 1;
    }
}

fn unquote_js_string(lit: &str) -> String {
    if lit.len() < 2 {
        return String::new();
    }
    let inner = &lit[1..lit.len() - 1];
    let mut out = String::with_capacity(inner.len());
    let mut chars = inner.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            if let Some(esc) = chars.next() {
                match esc {
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    '\\' | '\'' | '"' | '/' => out.push(esc),
                    _ => out.push(esc),
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn escape_js_str(s: &str, quote: char) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if c == quote || c == '\\' {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

fn apply_span_edits(src: &str, mut edits: Vec<SpanEdit>) -> String {
    edits.sort_by(|a, b| {
        let pos_a = edit_pos(a);
        let pos_b = edit_pos(b);
        pos_a
            .cmp(&pos_b)
            .then_with(|| edit_kind_order(a).cmp(&edit_kind_order(b)))
            .then_with(|| match (a, b) {
                (
                    SpanEdit::SuffixInsert {
                        origin_start: sa, ..
                    },
                    SpanEdit::SuffixInsert {
                        origin_start: sb, ..
                    },
                ) => sb.cmp(sa), // inner suffix closes before outer suffix
                (
                    SpanEdit::PrefixInsert { origin_end: ea, .. },
                    SpanEdit::PrefixInsert { origin_end: eb, .. },
                ) => eb.cmp(ea), // outer prefix opens before inner prefix
                _ => std::cmp::Ordering::Equal,
            })
    });

    let mut out = String::with_capacity(src.len() + edits.len() * 18);
    let mut cursor = 0usize;

    for edit in edits {
        match edit {
            SpanEdit::SuffixInsert { pos, text, .. } | SpanEdit::PrefixInsert { pos, text, .. } => {
                if pos >= cursor {
                    out.push_str(&src[cursor..pos]);
                    cursor = pos;
                    out.push_str(&text);
                }
            }
            SpanEdit::Replace { start, end, text } => {
                if start >= cursor && end >= start {
                    out.push_str(&src[cursor..start]);
                    out.push_str(&text);
                    cursor = end;
                }
            }
        }
    }

    if cursor < src.len() {
        out.push_str(&src[cursor..]);
    }
    out
}

fn edit_pos(e: &SpanEdit) -> usize {
    match e {
        SpanEdit::SuffixInsert { pos, .. } => *pos,
        SpanEdit::PrefixInsert { pos, .. } => *pos,
        SpanEdit::Replace { start, .. } => *start,
    }
}

fn edit_kind_order(e: &SpanEdit) -> u8 {
    match e {
        SpanEdit::SuffixInsert { .. } => 0,
        SpanEdit::PrefixInsert { .. } => 1,
        SpanEdit::Replace { .. } => 2,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::url_codec::{CodecKind, RewriteConfig};

    fn test_cfg() -> RewriteConfig {
        RewriteConfig {
            codec: CodecKind::Plain,
            ..Default::default()
        }
    }

    #[test]
    fn rewrites_globals_and_member_chains() {
        let cfg = test_cfg();
        let js = r#"
            if (window.top !== window.self) {
                window.top.location = "https://chess.com/play";
            }
            document.location.replace("/home");
            location = "/login";
        "#;
        let out = rewrite_js(js, "https://chess.com/", "https://chess.com/app.js", false, &cfg);
        assert!(out.contains("__silas$.win.top !== __silas$.win.self"));
        assert!(out.contains("(__silas$.w(__silas$.win.top)).location = \"https://chess.com/play\""));
        assert!(out.contains("(__silas$.w(document)).location.replace(\"/home\")"));
        assert!(out.contains("__silas$.win.location = \"/login\""));
    }

    #[test]
    fn respects_local_variable_shadowing_and_object_keys() {
        let cfg = test_cfg();
        let js = r#"
            function navigate(location, top) {
                const obj = { location: "/ok", top() { return 1; } };
                return location + top + obj.location;
            }
            const { location } = window;
            const rect = el.getBoundingClientRect();
            const y = rect.top + 10;
        "#;
        let out = rewrite_js(js, "https://discord.com/", "https://discord.com/app.js", false, &cfg);
        // Function params & body should keep `location` and `top` untouched!
        assert!(out.contains("function navigate(location, top)"));
        assert!(out.contains("return location + top + (__silas$.w(obj)).location;"));
        // Destructuring RHS `window` rewritten, LHS `{ location }` untouched!
        assert!(out.contains("const { location } = __silas$.win;"));
        // `rect.top` wrapped cleanly via `(__silas$.w(rect)).top`
        assert!(out.contains("(__silas$.w(rect)).top + 10"));
    }

    #[test]
    fn rewrites_esm_imports_dynamic_import_meta_and_eval() {
        let cfg = test_cfg();
        let js = r#"
            import App, { init } from "./core/app.mjs";
            import "https://cdn.tiktok.com/sdk.mjs";
            export { helper } from "../shared/util.mjs";
            const u = import.meta.url;
            const mod = await import("./lazy.mjs");
            const val = eval("window.location.href");
        "#;
        let out = rewrite_js(
            js,
            "https://www.tiktok.com/",
            "https://www.tiktok.com/static/main.mjs",
            true,
            &cfg,
        );
        assert!(out.contains("/_silas/mod/https%3A%2F%2Fwww.tiktok.com%2Fstatic%2Fcore%2Fapp.mjs"));
        assert!(out.contains("/_silas/mod/https%3A%2F%2Fcdn.tiktok.com%2Fsdk.mjs"));
        assert!(out.contains("/_silas/mod/https%3A%2F%2Fwww.tiktok.com%2Fshared%2Futil.mjs"));
        assert!(out.contains(r#"__silas$.metaUrl("https://www.tiktok.com/static/main.mjs")"#));
        assert!(out.contains(r#"__silas$.dynamicImport("https://www.tiktok.com/static/main.mjs", "./lazy.mjs")"#));
        assert!(out.contains(r#"eval(__silas$.rewriteEval(("window.location.href"), "https://www.tiktok.com/static/main.mjs"))"#));
    }

    #[test]
    fn handles_regex_after_control_flow_and_templates() {
        let cfg = test_cfg();
        let js = r#"if(a)/https:\/\/example\.com\/location/.test(location.href);const s=`url=${window.location}`;"#;
        let out = rewrite_js(js, "https://google.com/", "https://google.com/s.js", false, &cfg);
        // Regex literal must stay untouched, while `location.href` and `${window.location}` are rewritten!
        assert!(out.contains(r#"/https:\/\/example\.com\/location/.test(__silas$.loc.href)"#));
        assert!(out.contains("`url=${__silas$.win.location}`"));
    }
}
