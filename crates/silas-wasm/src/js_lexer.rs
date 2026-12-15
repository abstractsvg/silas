#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenKind {
    Ident,
    PrivateIdent,
    Number,
    String,
    Regex,
    TemplateFull,
    TemplateHead,
    TemplateMiddle,
    TemplateTail,
    Punct,
    Whitespace,
    Newline,
    LineComment,
    BlockComment,
}

#[derive(Debug, Clone)]
pub struct Token {
    pub kind: TokenKind,
    pub start: usize,
    pub end: usize,
    /// For closing delimiters `)`, `]`, `}`, `TemplateMiddle`, `TemplateTail`, holds index of matching open token.
    pub matching_open: Option<usize>,
    /// For `{`, indicates whether this brace opens a block/statement/class/function body (true) vs an object expression/pattern (false).
    pub is_block_brace: bool,
    /// For `(`, indicates whether this paren belongs to `if (...)`, `while (...)`, `for (...)`, or `with (...)`.
    pub is_control_paren: bool,
}

impl Token {
    #[inline]
    pub fn slice<'a>(&self, src: &'a str) -> &'a str {
        &src[self.start..self.end]
    }

    #[inline]
    pub fn is_trivia(&self) -> bool {
        matches!(
            self.kind,
            TokenKind::Whitespace
                | TokenKind::Newline
                | TokenKind::LineComment
                | TokenKind::BlockComment
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OpenKind {
    Paren { token_idx: usize },
    Bracket { token_idx: usize },
    Brace { token_idx: usize },
    TemplateExpr { token_idx: usize },
}

pub fn tokenize_js(src: &str) -> Vec<Token> {
    let bytes = src.as_bytes();
    let len = bytes.len();
    let mut tokens: Vec<Token> = Vec::with_capacity(len / 3 + 8);
    let mut stack: Vec<OpenKind> = Vec::with_capacity(32);
    let mut last_sig_idx: Option<usize> = None;
    let mut i = 0;

    // Optional hashbang `#!...` at start of script
    if len >= 2 && bytes[0] == b'#' && bytes[1] == b'!' {
        let start = 0;
        i = 2;
        while i < len && bytes[i] != b'\n' && bytes[i] != b'\r' {
            i += 1;
        }
        tokens.push(Token {
            kind: TokenKind::LineComment,
            start,
            end: i,
            matching_open: None,
            is_block_brace: false,
            is_control_paren: false,
        });
    }

    while i < len {
        let b = bytes[i];

        // 1. Whitespace & newlines
        if b == b' ' || b == b'\t' || b == 0x0B || b == 0x0C {
            let start = i;
            i += 1;
            while i < len
                && (bytes[i] == b' ' || bytes[i] == b'\t' || bytes[i] == 0x0B || bytes[i] == 0x0C)
            {
                i += 1;
            }
            tokens.push(Token {
                kind: TokenKind::Whitespace,
                start,
                end: i,
                matching_open: None,
                is_block_brace: false,
                is_control_paren: false,
            });
            continue;
        }

        if b == b'\n' || b == b'\r' {
            let start = i;
            i += 1;
            while i < len && (bytes[i] == b'\n' || bytes[i] == b'\r') {
                i += 1;
            }
            tokens.push(Token {
                kind: TokenKind::Newline,
                start,
                end: i,
                matching_open: None,
                is_block_brace: false,
                is_control_paren: false,
            });
            continue;
        }

        // Unicode whitespace (e.g. NBSP \u{00A0}, BOM \u{FEFF}, LS \u{2028}, PS \u{2029})
        if b >= 0x80 {
            let ch = src[i..].chars().next().unwrap();
            if ch.is_whitespace() || ch == '\u{FEFF}' {
                let start = i;
                i += ch.len_utf8();
                let kind = if ch == '\u{2028}' || ch == '\u{2029}' {
                    TokenKind::Newline
                } else {
                    TokenKind::Whitespace
                };
                tokens.push(Token {
                    kind,
                    start,
                    end: i,
                    matching_open: None,
                    is_block_brace: false,
                    is_control_paren: false,
                });
                continue;
            }
        }

        // 2. Comments (`//`, `/* */`, `<!--`)
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'/' {
            let start = i;
            i += 2;
            while i < len && bytes[i] != b'\n' && bytes[i] != b'\r' {
                i += 1;
            }
            tokens.push(Token {
                kind: TokenKind::LineComment,
                start,
                end: i,
                matching_open: None,
                is_block_brace: false,
                is_control_paren: false,
            });
            continue;
        }

        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            let start = i;
            i += 2;
            let mut has_newline = false;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                if bytes[i] == b'\n' || bytes[i] == b'\r' {
                    has_newline = true;
                }
                i += 1;
            }
            i = if i + 1 < len { i + 2 } else { len };
            tokens.push(Token {
                kind: if has_newline {
                    TokenKind::Newline
                } else {
                    TokenKind::BlockComment
                },
                start,
                end: i,
                matching_open: None,
                is_block_brace: false,
                is_control_paren: false,
            });
            continue;
        }

        if b == b'<' && i + 3 < len && &bytes[i..i + 4] == b"<!--" {
            let start = i;
            i += 4;
            while i < len && bytes[i] != b'\n' && bytes[i] != b'\r' {
                i += 1;
            }
            tokens.push(Token {
                kind: TokenKind::LineComment,
                start,
                end: i,
                matching_open: None,
                is_block_brace: false,
                is_control_paren: false,
            });
            continue;
        }

        // 3. String literals (`'...'` and `"..."`)
        if b == b'\'' || b == b'"' {
            let quote = b;
            let start = i;
            i += 1;
            while i < len {
                if bytes[i] == b'\\' {
                    i += 1;
                    if i < len {
                        let ch = src[i..].chars().next().unwrap();
                        i += ch.len_utf8();
                    }
                } else if bytes[i] == quote {
                    i += 1;
                    break;
                } else {
                    let ch = src[i..].chars().next().unwrap();
                    i += ch.len_utf8();
                }
            }
            let idx = tokens.len();
            tokens.push(Token {
                kind: TokenKind::String,
                start,
                end: i,
                matching_open: None,
                is_block_brace: false,
                is_control_paren: false,
            });
            last_sig_idx = Some(idx);
            continue;
        }

        // 4. Template literal start `` `... ``
        if b == b'`' {
            let start = i;
            i += 1;
            let (end_idx, has_expr) = scan_template_chunk(src, i);
            i = end_idx;
            let idx = tokens.len();
            if has_expr {
                tokens.push(Token {
                    kind: TokenKind::TemplateHead,
                    start,
                    end: i,
                    matching_open: None,
                    is_block_brace: false,
                    is_control_paren: false,
                });
                stack.push(OpenKind::TemplateExpr { token_idx: idx });
            } else {
                tokens.push(Token {
                    kind: TokenKind::TemplateFull,
                    start,
                    end: i,
                    matching_open: None,
                    is_block_brace: false,
                    is_control_paren: false,
                });
            }
            last_sig_idx = Some(idx);
            continue;
        }

        // 5. Closing brace `}` — may close a `${ ... }` template expression OR a normal `{ ... }`
        if b == b'}' {
            if let Some(OpenKind::TemplateExpr { token_idx: open_idx }) = stack.last().copied() {
                stack.pop();
                let start = i;
                i += 1;
                let (end_idx, has_more_expr) = scan_template_chunk(src, i);
                i = end_idx;
                let idx = tokens.len();
                if has_more_expr {
                    tokens.push(Token {
                        kind: TokenKind::TemplateMiddle,
                        start,
                        end: i,
                        matching_open: Some(open_idx),
                        is_block_brace: false,
                        is_control_paren: false,
                    });
                    stack.push(OpenKind::TemplateExpr { token_idx: idx });
                } else {
                    tokens.push(Token {
                        kind: TokenKind::TemplateTail,
                        start,
                        end: i,
                        matching_open: Some(open_idx),
                        is_block_brace: false,
                        is_control_paren: false,
                    });
                }
                last_sig_idx = Some(idx);
                continue;
            }

            let mut matched = None;
            while let Some(top) = stack.last().copied() {
                match top {
                    OpenKind::Brace { token_idx } => {
                        stack.pop();
                        matched = Some(token_idx);
                        break;
                    }
                    OpenKind::Paren { .. } | OpenKind::Bracket { .. } => {
                        stack.pop();
                    }
                    OpenKind::TemplateExpr { .. } => break,
                }
            }
            let idx = tokens.len();
            tokens.push(Token {
                kind: TokenKind::Punct,
                start: i,
                end: i + 1,
                matching_open: matched,
                is_block_brace: false,
                is_control_paren: false,
            });
            last_sig_idx = Some(idx);
            i += 1;
            continue;
        }

        // 6. Regex literal `/pattern/flags` vs division `/` or `/=`
        if b == b'/' && regex_allowed(src, &tokens, last_sig_idx) {
            let start = i;
            i += 1;
            let mut in_class = false;
            let mut terminated = false;
            while i < len {
                let c = bytes[i];
                if c == b'\\' {
                    i += 1;
                    if i < len {
                        let ch = src[i..].chars().next().unwrap();
                        i += ch.len_utf8();
                    }
                } else if c == b'[' {
                    in_class = true;
                    i += 1;
                } else if c == b']' && in_class {
                    in_class = false;
                    i += 1;
                } else if c == b'/' && !in_class {
                    i += 1;
                    terminated = true;
                    break;
                } else if c == b'\n' || c == b'\r' {
                    break;
                } else {
                    let ch = src[i..].chars().next().unwrap();
                    i += ch.len_utf8();
                }
            }
            if terminated {
                while i < len && bytes[i].is_ascii_alphabetic() {
                    i += 1;
                }
                let idx = tokens.len();
                tokens.push(Token {
                    kind: TokenKind::Regex,
                    start,
                    end: i,
                    matching_open: None,
                    is_block_brace: false,
                    is_control_paren: false,
                });
                last_sig_idx = Some(idx);
                continue;
            } else {
                // Fallback to division operator if unterminated
                i = start;
            }
        }

        // 7. Numbers (`0x...`, `0b...`, `0o...`, `123.45e-6`, `.5`, BigInt `10n`)
        if b.is_ascii_digit() || (b == b'.' && i + 1 < len && bytes[i + 1].is_ascii_digit()) {
            let start = i;
            if b == b'0' && i + 1 < len && matches!(bytes[i + 1], b'x' | b'X' | b'b' | b'B' | b'o' | b'O') {
                i += 2;
                while i < len && (bytes[i].is_ascii_hexdigit() || bytes[i] == b'_') {
                    i += 1;
                }
            } else {
                while i < len && (bytes[i].is_ascii_digit() || bytes[i] == b'_') {
                    i += 1;
                }
                if i < len && bytes[i] == b'.' {
                    i += 1;
                    while i < len && (bytes[i].is_ascii_digit() || bytes[i] == b'_') {
                        i += 1;
                    }
                }
                if i < len && (bytes[i] == b'e' || bytes[i] == b'E') {
                    i += 1;
                    if i < len && (bytes[i] == b'+' || bytes[i] == b'-') {
                        i += 1;
                    }
                    while i < len && (bytes[i].is_ascii_digit() || bytes[i] == b'_') {
                        i += 1;
                    }
                }
            }
            if i < len && bytes[i] == b'n' {
                i += 1;
            }
            let idx = tokens.len();
            tokens.push(Token {
                kind: TokenKind::Number,
                start,
                end: i,
                matching_open: None,
                is_block_brace: false,
                is_control_paren: false,
            });
            last_sig_idx = Some(idx);
            continue;
        }

        // 8. Private identifiers `#field`
        if b == b'#' && i + 1 < len && is_js_ident_start_at(src, i + 1) {
            let start = i;
            i += 1;
            i = consume_js_ident(src, i);
            let idx = tokens.len();
            tokens.push(Token {
                kind: TokenKind::PrivateIdent,
                start,
                end: i,
                matching_open: None,
                is_block_brace: false,
                is_control_paren: false,
            });
            last_sig_idx = Some(idx);
            continue;
        }

        // 9. Identifiers & keywords
        if is_js_ident_start_at(src, i) {
            let start = i;
            i = consume_js_ident(src, i);
            let idx = tokens.len();
            tokens.push(Token {
                kind: TokenKind::Ident,
                start,
                end: i,
                matching_open: None,
                is_block_brace: false,
                is_control_paren: false,
            });
            last_sig_idx = Some(idx);
            continue;
        }

        // 10. Delimiters `(`, `)`, `[`, `]`, `{`
        if b == b'(' {
            let is_ctrl = last_sig_idx
                .map(|prev| {
                    tokens[prev].kind == TokenKind::Ident
                        && matches!(tokens[prev].slice(src), "if" | "while" | "for" | "with")
                })
                .unwrap_or(false);
            let idx = tokens.len();
            tokens.push(Token {
                kind: TokenKind::Punct,
                start: i,
                end: i + 1,
                matching_open: None,
                is_block_brace: false,
                is_control_paren: is_ctrl,
            });
            stack.push(OpenKind::Paren { token_idx: idx });
            last_sig_idx = Some(idx);
            i += 1;
            continue;
        }

        if b == b')' {
            let mut matched = None;
            while let Some(top) = stack.last().copied() {
                match top {
                    OpenKind::Paren { token_idx } => {
                        stack.pop();
                        matched = Some(token_idx);
                        break;
                    }
                    OpenKind::Bracket { .. } => {
                        stack.pop();
                    }
                    _ => break,
                }
            }
            let idx = tokens.len();
            tokens.push(Token {
                kind: TokenKind::Punct,
                start: i,
                end: i + 1,
                matching_open: matched,
                is_block_brace: false,
                is_control_paren: false,
            });
            last_sig_idx = Some(idx);
            i += 1;
            continue;
        }

        if b == b'[' {
            let idx = tokens.len();
            tokens.push(Token {
                kind: TokenKind::Punct,
                start: i,
                end: i + 1,
                matching_open: None,
                is_block_brace: false,
                is_control_paren: false,
            });
            stack.push(OpenKind::Bracket { token_idx: idx });
            last_sig_idx = Some(idx);
            i += 1;
            continue;
        }

        if b == b']' {
            let mut matched = None;
            if let Some(OpenKind::Bracket { token_idx }) = stack.last().copied() {
                stack.pop();
                matched = Some(token_idx);
            }
            let idx = tokens.len();
            tokens.push(Token {
                kind: TokenKind::Punct,
                start: i,
                end: i + 1,
                matching_open: matched,
                is_block_brace: false,
                is_control_paren: false,
            });
            last_sig_idx = Some(idx);
            i += 1;
            continue;
        }

        if b == b'{' {
            let is_block = classify_open_brace(src, &tokens, last_sig_idx);
            let idx = tokens.len();
            tokens.push(Token {
                kind: TokenKind::Punct,
                start: i,
                end: i + 1,
                matching_open: None,
                is_block_brace: is_block,
                is_control_paren: false,
            });
            stack.push(OpenKind::Brace { token_idx: idx });
            last_sig_idx = Some(idx);
            i += 1;
            continue;
        }

        // 11. Multi-character and single-character operators/punctuators
        let punct_len = match_js_punct(&bytes[i..]);
        let idx = tokens.len();
        tokens.push(Token {
            kind: TokenKind::Punct,
            start: i,
            end: i + punct_len,
            matching_open: None,
            is_block_brace: false,
            is_control_paren: false,
        });
        last_sig_idx = Some(idx);
        i += punct_len;
    }

    tokens
}

fn scan_template_chunk(src: &str, mut i: usize) -> (usize, bool) {
    let bytes = src.as_bytes();
    let len = bytes.len();
    while i < len {
        if bytes[i] == b'\\' {
            i += 1;
            if i < len {
                let ch = src[i..].chars().next().unwrap();
                i += ch.len_utf8();
            }
        } else if bytes[i] == b'`' {
            return (i + 1, false);
        } else if bytes[i] == b'$' && i + 1 < len && bytes[i + 1] == b'{' {
            return (i + 2, true);
        } else {
            let ch = src[i..].chars().next().unwrap();
            i += ch.len_utf8();
        }
    }
    (len, false)
}

fn classify_open_brace(src: &str, tokens: &[Token], last_sig_idx: Option<usize>) -> bool {
    let Some(prev_idx) = last_sig_idx else {
        return true; // `{` at start of script is a block statement
    };
    let prev = &tokens[prev_idx];
    let text = prev.slice(src);
    match prev.kind {
        TokenKind::Punct => match text {
            ")" | "=>" | ";" | "}" => true,
            "{" => prev.is_block_brace, // block inside block vs nested object inside object/args
            _ => false,                 // `= {`, `: {`, `( {`, `[ {`, `, {`, `return {`, `? {` -> object/pattern
        },
        TokenKind::Ident => matches!(
            text,
            "else" | "do" | "try" | "finally" | "switch" | "class" | "static"
        ) || is_class_header(src, tokens, prev_idx),
        _ => false,
    }
}

fn is_class_header(src: &str, tokens: &[Token], mut idx: usize) -> bool {
    // Check for `class Foo {` or `class Foo extends Bar {`
    let mut steps = 0;
    while steps < 8 {
        let tok = &tokens[idx];
        if tok.kind == TokenKind::Ident && tok.slice(src) == "class" {
            return true;
        }
        if tok.kind == TokenKind::Punct && matches!(tok.slice(src), ";" | "{" | "}") {
            return false;
        }
        if idx == 0 {
            break;
        }
        idx -= 1;
        while idx > 0 && tokens[idx].is_trivia() {
            idx -= 1;
        }
        steps += 1;
    }
    false
}

fn regex_allowed(src: &str, tokens: &[Token], last_sig_idx: Option<usize>) -> bool {
    let Some(prev_idx) = last_sig_idx else {
        return true;
    };
    let prev = &tokens[prev_idx];
    let text = prev.slice(src);
    match prev.kind {
        TokenKind::Ident => {
            // Check that this keyword wasn't a property access like `obj.return / 2`
            let mut k = prev_idx;
            while k > 0 {
                k -= 1;
                if !tokens[k].is_trivia() {
                    if tokens[k].kind == TokenKind::Punct
                        && matches!(tokens[k].slice(src), "." | "?.")
                    {
                        return false;
                    }
                    break;
                }
            }
            matches!(
                text,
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
            )
        }
        TokenKind::Punct => match text {
            ")" => prev
                .matching_open
                .map(|open_idx| tokens[open_idx].is_control_paren)
                .unwrap_or(false),
            "]" => false,
            "}" => prev
                .matching_open
                .map(|open_idx| tokens[open_idx].is_block_brace)
                .unwrap_or(true),
            "++" | "--" => false,
            _ => true,
        },
        _ => false,
    }
}

fn is_js_ident_start_at(src: &str, idx: usize) -> bool {
    let bytes = src.as_bytes();
    let b = bytes[idx];
    if b.is_ascii_alphabetic() || b == b'_' || b == b'$' {
        return true;
    }
    if b == b'\\' && idx + 1 < bytes.len() && bytes[idx + 1] == b'u' {
        return true;
    }
    if b >= 0x80 {
        let ch = src[idx..].chars().next().unwrap();
        return ch.is_alphabetic() || ch == '_' || ch == '$';
    }
    false
}

fn consume_js_ident(src: &str, mut i: usize) -> usize {
    let bytes = src.as_bytes();
    let len = bytes.len();
    while i < len {
        let b = bytes[i];
        if b.is_ascii_alphanumeric() || b == b'_' || b == b'$' {
            i += 1;
        } else if b == b'\\' && i + 1 < len && bytes[i + 1] == b'u' {
            i += 2;
            if i < len && bytes[i] == b'{' {
                i += 1;
                while i < len && bytes[i] != b'}' {
                    i += 1;
                }
                if i < len {
                    i += 1;
                }
            } else {
                let end = (i + 4).min(len);
                i = end;
            }
        } else if b >= 0x80 {
            let ch = src[i..].chars().next().unwrap();
            if ch.is_alphanumeric() || ch == '_' || ch == '$' || ch == '\u{200C}' || ch == '\u{200D}' {
                i += ch.len_utf8();
            } else {
                break;
            }
        } else {
            break;
        }
    }
    i
}

fn match_js_punct(bytes: &[u8]) -> usize {
    if bytes.len() >= 4 && &bytes[..4] == b">>>=" {
        return 4;
    }
    if bytes.len() >= 3 {
        match &bytes[..3] {
            b"===" | b"!==" | b">>>" | b"<<=" | b">>=" | b"**=" | b"&&=" | b"||=" | b"??="
            | b"..." => return 3,
            _ => {}
        }
    }
    if bytes.len() >= 2 {
        match &bytes[..2] {
            b"==" | b"!=" | b"<=" | b">=" | b"=>" | b"++" | b"--" | b"<<" | b">>" | b"**"
            | b"&&" | b"||" | b"??" | b"?." | b"+=" | b"-=" | b"*=" | b"/=" | b"%=" | b"&="
            | b"|=" | b"^=" => return 2,
            _ => {}
        }
    }
    let ch_len = std::str::from_utf8(bytes)
        .ok()
        .and_then(|s| s.chars().next())
        .map(|c| c.len_utf8())
        .unwrap_or(1);
    ch_len
}
