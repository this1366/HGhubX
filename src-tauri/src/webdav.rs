//! 轻量 WebDAV 客户端：连通性测试、MKCOL、PUT、GET、PROPFIND。
//!
//! 设计取向：
//! - 仅做传输，业务打包/合并放在 `source::commands` 与前端，避免把敏感 Cookie 原值泄漏给 WebView。
//! - 复用既有 `reqwest`(rustls) + `base64`，不引入任何新依赖；Basic Auth 手动加头。
//! - 走 Rust 网络栈而非 WebView fetch：WebDAV 服务器普遍不返回 CORS 头，前端 fetch 不可行。
//! - 该模块跨平台可编译，但仅在 Android 端被 UI 调用（前端 `isAndroid` 门控），不影响 iOS/桌面既有逻辑。

use base64::Engine as _;
use reqwest::{Client, Method};
use serde::{Deserialize, Serialize};
use std::time::Duration;

/// WebDAV 连接配置。`password` 由调用方（前端从 Android Keystore 读出）按次传入，
/// Rust 侧绝不持久化，也不写日志。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavConfig {
    pub base_url: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    /// 远端备份目录（相对 base，可空表示根）。
    #[serde(default)]
    pub remote_dir: String,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    /// 自签证书场景放宽校验（默认 false）。
    #[serde(default)]
    pub allow_invalid_certs: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavTestResult {
    pub ok: bool,
    pub status: u16,
    /// 稳定短码或服务器返回的简短信息（不含凭据）。
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteEntry {
    pub href: String,
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: String,
    pub etag: String,
}

const DEFAULT_TIMEOUT_MS: u64 = 20_000;

fn join_url(base: &str, path: &str) -> String {
    let base = base.trim_end_matches('/');
    if path.is_empty() || path == "/" {
        return format!("{base}/");
    }
    let path = path.trim_start_matches('/');
    format!("{base}/{path}")
}

/// 规范化 base：确保是带 scheme 的 URL，并补齐远端子目录。
fn resolve_root(cfg: &WebDavConfig) -> Result<String, String> {
    let base = cfg.base_url.trim();
    if base.is_empty() {
        return Err("webdav:empty_base".to_string());
    }
    if !base.starts_with("http://") && !base.starts_with("https://") {
        return Err("webdav:bad_scheme".to_string());
    }
    let dir = cfg.remote_dir.trim();
    if dir.is_empty() || dir == "/" {
        return Ok(join_url(base, ""));
    }
    let encoded: String = dir
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|seg| urlencode_path_segment(seg))
        .collect::<Vec<_>>()
        .join("/");
    Ok(join_url(base, &encoded))
}

/// 极简 percent 编码（路径段），保留 unreserved 字符，其余转义，避免空格/中文目录报错。
fn urlencode_path_segment(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.as_bytes() {
        let c = *b as char;
        if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '~') {
            out.push(c);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn build_client(cfg: &WebDavConfig) -> Result<Client, String> {
    let timeout = Duration::from_millis(cfg.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS));
    let mut builder = Client::builder()
        .timeout(timeout)
        .connect_timeout(timeout)
        .user_agent("HGhubX-WebDAV/1.0")
        .redirect(reqwest::redirect::Policy::limited(10));
    if cfg.allow_invalid_certs.unwrap_or(false) {
        builder = builder.danger_accept_invalid_certs(true);
    }
    builder
        .build()
        .map_err(|e| format!("webdav:client_error:{e}"))
}

fn apply_auth(req: reqwest::RequestBuilder, cfg: &WebDavConfig) -> reqwest::RequestBuilder {
    if cfg.username.is_empty() && cfg.password.is_empty() {
        return req;
    }
    let token = base64::engine::general_purpose::STANDARD
        .encode(format!("{}:{}", cfg.username, cfg.password));
    req.header(reqwest::header::AUTHORIZATION, format!("Basic {token}"))
}

/// 内容 SHA-256（hex）：复用已在依赖中的 ring（不新增 crate），供分项上传内容去重判定。
pub fn sha256_hex(bytes: &[u8]) -> String {
    let d = ring::digest::digest(&ring::digest::SHA256, bytes);
    d.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

fn status_message(status: reqwest::StatusCode) -> String {
    if status.is_success() {
        return "ok".to_string();
    }
    match status.as_u16() {
        401 => "auth_required".to_string(),
        403 => "forbidden".to_string(),
        404 => "not_found".to_string(),
        405 => "method_not_allowed".to_string(),
        409 => "conflict".to_string(),
        412 => "precondition_failed".to_string(),
        code if code >= 500 => format!("server_{code}"),
        code => format!("http_{code}"),
    }
}

// ---- 底层原语（无锁，供高层命令或独立测试调用）----

/// OPTIONS 连通性测试，失败时回退 GET 根目录。
pub async fn test(cfg: &WebDavConfig) -> Result<WebDavTestResult, String> {
    let client = build_client(cfg)?;
    let root = resolve_root(cfg)?;
    let opt = apply_auth(
        client.request(Method::from_bytes(b"OPTIONS").unwrap(), &root),
        cfg,
    )
    .send()
    .await;
    if let Ok(resp) = opt {
        let status = resp.status();
        if status.is_success() {
            return Ok(WebDavTestResult { ok: true, status: status.as_u16(), message: "ok".into() });
        }
        // 某些服务器不支持 OPTIONS（405）→ 用 GET 兜底探测可达性。
        if matches!(status.as_u16(), 405 | 400 | 404) {
            let get = apply_auth(client.get(&root), cfg).send().await;
            if let Ok(g) = get {
                let gs = g.status();
                let ok = gs.as_u16() < 500 && gs.as_u16() != 401 && gs.as_u16() != 403;
                return Ok(WebDavTestResult {
                    ok,
                    status: gs.as_u16(),
                    message: status_message(gs),
                });
            }
        }
        return Ok(WebDavTestResult { ok: false, status: status.as_u16(), message: status_message(status) });
    }
    Ok(WebDavTestResult { ok: false, status: 0, message: "network_error".into() })
}

/// 逐级创建远端子目录（根 → 目录），已存在安全跳过。
/// MKCOL 成功判定：200/201/204（<400）与 405/301（已存在）均视为成功；
/// 遇到 401/403 立即返回带状态码的错误（凭据/权限问题，便于上层透出）。
pub async fn ensure_dir(cfg: &WebDavConfig) -> Result<(), String> {
    let client = build_client(cfg)?;
    let base = cfg.base_url.trim().trim_end_matches('/');
    let dir = cfg.remote_dir.trim().trim_matches('/');
    if dir.is_empty() {
        return Ok(());
    }
    let mut acc = String::new();
    for seg in dir.split('/').filter(|s| !s.is_empty()) {
        acc.push('/');
        acc.push_str(&urlencode_path_segment(seg));
        let url = format!("{base}{acc}/");
        match mkdir_status(&client, cfg, &url).await {
            // 200/201/204/405/301 等视为可用；其余（401/403/409/5xx）记为失败但继续尝试下一段，
            // 由后续 PUT 暴露最终错误；仅 401/403 提前返回（权限类无法靠重试解决）。
            Ok(s) if s == 401 || s == 403 => return Err(format!("webdav:mkdir_{s}")),
            Ok(_) => {}
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

/// 单层 MKCOL，返回 HTTP 状态码（网络错误转 Err）。
async fn mkdir_status(client: &Client, cfg: &WebDavConfig, url: &str) -> Result<u16, String> {
    let res = apply_auth(client.request(Method::from_bytes(b"MKCOL").unwrap(), url), cfg)
        .send()
        .await
        .map_err(|e| format!("webdav:mkdir_error:{e}"))?;
    Ok(res.status().as_u16())
}

/// 分项备份文件类型 → 规范文件名（均置于 remote_dir 下，由 resolve_root 拼接）。
pub fn category_file_name(category: &str) -> String {
    format!("{WEBDAV_BACKUP_PREFIX}{category}.json")
}

/// 备份文件名公共前缀（与 combined `HGhubX-Android-` 命名风格一致）。
const WEBDAV_BACKUP_PREFIX: &str = "HGhubX-Android-";

/// PUT 一段 UTF-8 文本到远端文件。
/// 坚果云等服务器拒绝用 PUT 覆盖已存在资源（返回 403）：首次 403 时先 DELETE 目标再重试一次，
/// 以消除固定名分项文件反复上传时的 put_403；仅在 403 触发，不产生常规额外请求。
pub async fn put(cfg: &WebDavConfig, path: &str, body: String) -> Result<u16, String> {
    let client = build_client(cfg)?;
    let root = resolve_root(cfg)?;
    let url = join_url(&root, path);
    let resp = apply_auth(client.put(&url), cfg)
        .header(reqwest::header::CONTENT_TYPE, "application/json; charset=utf-8")
        .body(body.clone())
        .send()
        .await
        .map_err(|e| format!("webdav:put_error:{e}"))?;
    let status = resp.status().as_u16();
    if status < 400 {
        return Ok(status);
    }
    if status == 403 {
        // 先删除同名旧资源再覆盖写；DELETE 失败也继续重试（部分服务器 DELETE 受限但覆盖已解锁）。
        let _ = apply_auth(client.delete(&url), cfg).send().await;
        let resp2 = apply_auth(client.put(&url), cfg)
            .header(reqwest::header::CONTENT_TYPE, "application/json; charset=utf-8")
            .body(body)
            .send()
            .await
            .map_err(|e| format!("webdav:put_error:{e}"))?;
        let s2 = resp2.status().as_u16();
        if s2 < 400 {
            return Ok(s2);
        }
        return Err(format!("webdav:put_{s2}"));
    }
    Err(format!("webdav:put_{status}"))
}

/// MOVE 重命名/覆盖：先 `PUT` 到新临时名、再 MOVE 到权威名（Overwrite: T），
/// 避免对权威 `latest` 直接做 DELETE→PUT 时「删了又写失败」的丢数据窗口。
pub async fn move_overwrite(cfg: &WebDavConfig, from_path: &str, to_path: &str) -> Result<u16, String> {
    let client = build_client(cfg)?;
    let root = resolve_root(cfg)?;
    let from = join_url(&root, from_path);
    let to = join_url(&root, to_path);
    let res = apply_auth(client.request(Method::from_bytes(b"MOVE").unwrap(), &from), cfg)
        .header("Destination", &to)
        .header("Overwrite", "T")
        .send()
        .await
        .map_err(|e| format!("webdav:move_error:{e}"))?;
    let status = res.status().as_u16();
    if status < 400 {
        Ok(status)
    } else {
        Err(format!("webdav:move_{status}"))
    }
}

/// GET 远端文件文本。
pub async fn get(cfg: &WebDavConfig, path: &str) -> Result<String, String> {
    let client = build_client(cfg)?;
    let root = resolve_root(cfg)?;
    let url = join_url(&root, path);
    let resp = apply_auth(client.get(&url), cfg)
        .send()
        .await
        .map_err(|e| format!("webdav:get_error:{e}"))?;
    let status = resp.status().as_u16();
    if status == 404 {
        return Err("webdav:not_found".to_string());
    }
    if status >= 400 {
        return Err(format!("webdav:get_{status}"));
    }
    resp.text()
        .await
        .map_err(|e| format!("webdav:read_error:{e}"))
}

/// PROPFIND Depth:1 列出目录条目（极简 XML 解析，不引入 xml crate）。
pub async fn propfind(cfg: &WebDavConfig, path: &str) -> Result<Vec<RemoteEntry>, String> {
    let client = build_client(cfg)?;
    let root = resolve_root(cfg)?;
    let url = join_url(&root, path);
    let body = concat!(
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>",
        "<propfind xmlns=\"DAV:\"><prop>",
        "<resourcetype/><getcontentlength/><getlastmodified/><getetag/>",
        "</prop></propfind>"
    );
    let resp = apply_auth(
        client.request(Method::from_bytes(b"PROPFIND").unwrap(), &url),
        cfg,
    )
    .header("Depth", "1")
        .header(reqwest::header::CONTENT_TYPE, "application/xml; charset=utf-8")
        .body(body.to_string())
        .send()
        .await
        .map_err(|e| format!("webdav:propfind_error:{e}"))?;
    let status = resp.status().as_u16();
    if status >= 400 {
        return Err(format!("webdav:propfind_{status}"));
    }
    let xml = resp.text().await.map_err(|e| format!("webdav:read_error:{e}"))?;
    Ok(parse_multistatus(&xml))
}

/// 从 `<response>` 块解析 href / 是否集合 / 长度 / 修改时间 / etag。
fn parse_multistatus(xml: &str) -> Vec<RemoteEntry> {
    let mut out = Vec::new();
    let lower = xml.to_ascii_lowercase();
    let mut cursor = 0usize;
    while let Some(rel_start) = lower[cursor..].find("<response") {
        let start = cursor + rel_start;
        let rel_end = match lower[start..].find("</response>") {
            Some(e) => e + "</response>".len(),
            None => lower.len() - start,
        };
        let block = &xml[start..start + rel_end];
        let block_lower = &lower[start..start + rel_end];
        cursor = start + rel_end;

        let href = extract_tag(block, block_lower, "href").unwrap_or_default();
        if href.trim().is_empty() {
            continue;
        }
        let is_dir = block_lower.contains("<collection") || block_lower.contains("<collection/>");
        let size = extract_tag(block, block_lower, "getcontentlength")
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(0);
        let modified = extract_tag(block, block_lower, "getlastmodified").unwrap_or_default();
        let etag = extract_tag(block, block_lower, "getetag").unwrap_or_default();
        let name = href
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .unwrap_or("")
            .to_string();
        out.push(RemoteEntry { href, name, is_dir, size, modified, etag });
    }
    out
}

fn extract_tag(raw: &str, lower: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}");
    let rel = lower.find(&open)?;
    let gt = lower[rel..].find('>')?;
    let inner_start = rel + gt + 1;
    let close = format!("</{tag}>");
    let rel_close = lower[inner_start..].find(&close)?;
    Some(raw[inner_start..inner_start + rel_close].trim().to_string())
}
