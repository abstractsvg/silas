pub mod css;
pub mod html;
pub mod js_lexer;
pub mod js_rewriter;
pub mod url_codec;

use std::alloc::{alloc, dealloc, Layout};
use std::cell::RefCell;

use css::rewrite_css;
use html::rewrite_html;
use js_rewriter::rewrite_js;
use url_codec::{decode_route, resolve_and_encode, ResourceCtx, RewriteConfig};

thread_local! {
    static ACTIVE_CONFIG: RefCell<RewriteConfig> = RefCell::new(RewriteConfig::default());
    static LAST_RESULT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

fn store_result(bytes: Vec<u8>) -> u32 {
    LAST_RESULT.with(|slot| {
        let mut buf = slot.borrow_mut();
        *buf = bytes;
        buf.as_ptr() as u32
    })
}

#[no_mangle]
pub extern "C" fn silas_result_len() -> usize {
    LAST_RESULT.with(|slot| slot.borrow().len())
}

#[no_mangle]
pub extern "C" fn silas_alloc(size: usize) -> *mut u8 {
    if size == 0 {
        return std::ptr::null_mut();
    }
    let Ok(layout) = Layout::from_size_align(size, 1) else {
        return std::ptr::null_mut();
    };
    // SAFETY: `size > 0` and alignment is 1.
    unsafe { alloc(layout) }
}

/// # Safety
/// `ptr` must have been allocated by `silas_alloc` with the exact `size`.
#[no_mangle]
pub unsafe extern "C" fn silas_free(ptr: *mut u8, size: usize) {
    if ptr.is_null() || size == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(size, 1) {
        unsafe { dealloc(ptr, layout) };
    }
}

/// # Safety
/// `ptr` must point to `len` valid UTF-8 bytes in WASM linear memory.
unsafe fn read_str<'a>(ptr: *const u8, len: usize) -> &'a str {
    if ptr.is_null() || len == 0 {
        return "";
    }
    let slice = unsafe { std::slice::from_raw_parts(ptr, len) };
    std::str::from_utf8(slice).unwrap_or("")
}

/// Configures the active `RewriteConfig` inside WASM linear memory from a JSON payload.
/// Returns `1` on success, `0` on parse error.
///
/// # Safety
/// `cfg_ptr` must point to `cfg_len` readable bytes.
#[no_mangle]
pub unsafe extern "C" fn silas_configure(cfg_ptr: *const u8, cfg_len: usize) -> u32 {
    let json_str = unsafe { read_str(cfg_ptr, cfg_len) };
    match serde_json::from_str::<RewriteConfig>(json_str) {
        Ok(parsed) => {
            ACTIVE_CONFIG.with(|c| {
                *c.borrow_mut() = parsed;
            });
            1
        }
        Err(_) => 0,
    }
}

/// Rewrites HTML (`is_document != 0` injects bootstrap runtime; `0` rewrites fragment).
/// Returns pointer to output UTF-8 buffer; read byte length via `silas_result_len()`.
///
/// # Safety
/// Input pointers and lengths must reference valid WASM linear memory slices.
#[no_mangle]
pub unsafe extern "C" fn silas_rewrite_html(
    html_ptr: *const u8,
    html_len: usize,
    url_ptr: *const u8,
    url_len: usize,
    is_document: u32,
) -> u32 {
    let html_src = unsafe { read_str(html_ptr, html_len) };
    let page_url = unsafe { read_str(url_ptr, url_len) };
    let out = ACTIVE_CONFIG.with(|c| {
        let cfg = c.borrow();
        rewrite_html(html_src, page_url, is_document != 0, &cfg)
    });
    store_result(out.into_bytes())
}

/// Rewrites CSS stylesheet or declaration block.
///
/// # Safety
/// Input pointers and lengths must reference valid WASM linear memory slices.
#[no_mangle]
pub unsafe extern "C" fn silas_rewrite_css(
    css_ptr: *const u8,
    css_len: usize,
    base_ptr: *const u8,
    base_len: usize,
) -> u32 {
    let css_src = unsafe { read_str(css_ptr, css_len) };
    let base_url = unsafe { read_str(base_ptr, base_len) };
    let out = ACTIVE_CONFIG.with(|c| {
        let cfg = c.borrow();
        rewrite_css(css_src, base_url, &cfg)
    });
    store_result(out.into_bytes())
}

/// Rewrites JavaScript source (`is_module != 0` enables ESM mode).
///
/// # Safety
/// Input pointers and lengths must reference valid WASM linear memory slices.
#[no_mangle]
pub unsafe extern "C" fn silas_rewrite_js(
    js_ptr: *const u8,
    js_len: usize,
    page_url_ptr: *const u8,
    page_url_len: usize,
    script_url_ptr: *const u8,
    script_url_len: usize,
    is_module: u32,
) -> u32 {
    let js_src = unsafe { read_str(js_ptr, js_len) };
    let page_url = unsafe { read_str(page_url_ptr, page_url_len) };
    let script_url = unsafe { read_str(script_url_ptr, script_url_len) };
    let out = ACTIVE_CONFIG.with(|c| {
        let cfg = c.borrow();
        rewrite_js(js_src, page_url, script_url, is_module != 0, &cfg)
    });
    store_result(out.into_bytes())
}

/// Resolves and encodes a URL against `base_url` for the given context tag (`"doc"`, `"js"`, `"mod"`, `"css"`, `"wk"`, `"raw"`).
///
/// # Safety
/// Input pointers and lengths must reference valid WASM linear memory slices.
#[no_mangle]
pub unsafe extern "C" fn silas_encode_url(
    raw_ptr: *const u8,
    raw_len: usize,
    base_ptr: *const u8,
    base_len: usize,
    ctx_ptr: *const u8,
    ctx_len: usize,
) -> u32 {
    let raw_url = unsafe { read_str(raw_ptr, raw_len) };
    let base_url = unsafe { read_str(base_ptr, base_len) };
    let ctx_str = unsafe { read_str(ctx_ptr, ctx_len) };
    let ctx = ResourceCtx::from_tag(ctx_str).unwrap_or(ResourceCtx::Raw);
    let out = ACTIVE_CONFIG.with(|c| {
        let cfg = c.borrow();
        resolve_and_encode(raw_url, base_url, ctx, &cfg)
    });
    store_result(out.into_bytes())
}

/// Decodes a proxied Silas route back into JSON `{"ctx":"...","profile":"...","url":"..."}` (or empty result if not a Silas route).
///
/// # Safety
/// Input pointer and length must reference a valid WASM linear memory slice.
#[no_mangle]
pub unsafe extern "C" fn silas_decode_route(route_ptr: *const u8, route_len: usize) -> u32 {
    let route_str = unsafe { read_str(route_ptr, route_len) };
    let out = ACTIVE_CONFIG.with(|c| {
        let cfg = c.borrow();
        match decode_route(route_str, &cfg) {
            Some(decoded) => serde_json::json!({
                "ctx": decoded.ctx.as_tag(),
                "profile": decoded.profile_id,
                "url": decoded.target_url,
            })
            .to_string()
            .into_bytes(),
            None => Vec::new(),
        }
    });
    store_result(out)
}
