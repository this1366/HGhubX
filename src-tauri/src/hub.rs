//! 源广场（hub）客户端：目录浏览、登录会话与下载授权。
//!
//! 契约见 docs/rfc/0002-hub-client.md。目录走匿名可读的 `GET /api/catalog`，
//! 并在应用数据目录保留一份带 TTL 的本地缓存，支持打开秒开与下拉强制刷新。
//!
//! 约束：origin 固定为 `https://hub.zxsos.codes`（不接受任意 URL），请求走
//! `crate::net::client_for_dns` 的严格安全策略、DNS 固定、代理与超时控制；
//! 响应只解析目录字段，不把任何凭据带进日志。

use serde_json::Value;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};

const HUB_ORIGIN: &str = "https://hub.zxsos.codes";
const HUB_HOST: &str = "hub.zxsos.codes";
const CATALOG_PATH: &str = "/api/catalog";
/// 实测目录响应约 490 KB；留出增长余量但必须远小于媒体上限。
const MAX_CATALOG_BYTES: usize = 4 * 1024 * 1024;
const CATALOG_TIMEOUT: Duration = Duration::from_secs(20);
const CATALOG_FILE: &str = "hub_catalog.json";
const CATALOG_TTL: Duration = Duration::from_secs(30 * 60);
const LOGIN_PATH: &str = "/api/authors/login";
const LOGOUT_PATH: &str = "/api/authors/logout";
const ME_PATH: &str = "/api/authors/me";
const DOWNLOAD_URLS_PATH: &str = "/api/download-urls";
const SESSION_FILE: &str = "hub_session.json";
const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

static SESSION_DIR: OnceLock<PathBuf> = OnceLock::new();

/// 启动时绑定应用数据目录（与 `source::bind` / `session::bind` 同层）。
pub(crate) fn bind(app_data_dir: &std::path::Path) {
    let _ = SESSION_DIR.set(app_data_dir.to_path_buf());
}

fn session_path() -> Option<PathBuf> {
    SESSION_DIR.get().map(|dir| dir.join(SESSION_FILE))
}

/// 只保存 Cookie 的 name=value，不保存登录密钥。
fn load_cookies() -> Vec<(String, String)> {
    let Some(path) = session_path() else { return Vec::new() };
    let Ok(text) = std::fs::read_to_string(&path) else { return Vec::new() };
    let Ok(doc) = serde_json::from_str::<Value>(&text) else { return Vec::new() };
    doc.get("cookies")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|item| {
                    let name = item.get("name")?.as_str()?.trim();
                    let value = item.get("value")?.as_str()?;
                    if name.is_empty() || value.is_empty() { None } else { Some((name.to_string(), value.to_string())) }
                })
                .collect()
        })
        .unwrap_or_default()
}

fn save_cookies(cookies: &[(String, String)]) -> Result<(), String> {
    let Some(path) = session_path() else {
        return Err(crate::i18n_err::key("error.hubLoginFailed"));
    };
    let list: Vec<Value> = cookies
        .iter()
        .map(|(name, value)| serde_json::json!({ "name": name, "value": value }))
        .collect();
    let text = serde_json::json!({ "version": 1, "cookies": list }).to_string();
    let temp = path.with_extension("json.tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let written = (|| -> std::io::Result<()> {
        use std::io::Write;
        let mut file = options.open(&temp)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        std::fs::rename(&temp, &path)
    })();
    written.map_err(|_| crate::i18n_err::key("error.hubLoginFailed"))
}

fn clear_cookies() {
    if let Some(path) = session_path() {
        let _ = std::fs::remove_file(path);
    }
}

fn cookie_header() -> String {
    load_cookies()
        .into_iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("; ")
}

fn parse_set_cookies(headers: &reqwest::header::HeaderMap) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for value in headers.get_all(reqwest::header::SET_COOKIE) {
        let Ok(raw) = value.to_str() else { continue };
        let pair = raw.split(';').next().unwrap_or("").trim();
        let Some((name, val)) = pair.split_once('=') else { continue };
        let (name, val) = (name.trim(), val.trim());
        if name.is_empty() || val.is_empty() {
            continue;
        }
        // 同名 Cookie 后出现的覆盖先出现的
        if let Some(slot) = out.iter_mut().find(|(n, _): &&mut (String, String)| n == name) {
            slot.1 = val.to_string();
        } else {
            out.push((name.to_string(), val.to_string()));
        }
    }
    out
}

async fn send_hub(
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
    cookie: Option<&str>,
    extra_headers: &[(&str, &str)],
) -> Result<(u16, Vec<(String, String)>, String), String> {
    let raw = format!("{HUB_ORIGIN}{path}");
    let target = crate::network_policy::parse_target(&raw)?;
    if target.scheme() != "https" || target.host_str() != Some(HUB_HOST) || target.port().is_some() {
        return Err(crate::i18n_err::key("error.targetUrlInvalid"));
    }
    let (pinned, client) = crate::net::client_for_dns(target.as_str(), false).await?;
    let mut req = client
        .request(method, pinned)
        .timeout(CATALOG_TIMEOUT)
        .header("Accept", "application/json");
    if let Some(c) = cookie {
        req = req.header("Cookie", c);
    }
    for (name, value) in extra_headers {
        req = req.header(*name, *value);
    }
    let req = if let Some(payload) = body {
        req.header("Content-Type", "application/json").body(payload.to_string())
    } else {
        req
    };
    let resp = req.send().await.map_err(|err| crate::net::err_text(&err))?;
    let status = resp.status().as_u16();
    if resp.content_length().is_some_and(|len| len > MAX_RESPONSE_BYTES as u64) {
        return Err(crate::i18n_err::key("error.i18nResponseTooLarge"));
    }
    let cookies = parse_set_cookies(resp.headers());
    let bytes = resp.bytes().await.map_err(|err| crate::net::err_text(&err))?;
    if bytes.len() > MAX_RESPONSE_BYTES {
        return Err(crate::i18n_err::key("error.i18nResponseTooLarge"));
    }
    let text = String::from_utf8_lossy(&bytes).to_string();
    Ok((status, cookies, text))
}

fn catalog_url() -> Result<url::Url, String> {
    let raw = format!("{HUB_ORIGIN}{CATALOG_PATH}");
    let target = crate::network_policy::parse_target(&raw)?;
    if target.scheme() != "https"
        || target.host_str() != Some(HUB_HOST)
        || target.port().is_some()
        || target.path() != CATALOG_PATH
    {
        return Err(crate::i18n_err::key("error.targetUrlInvalid"));
    }
    Ok(target)
}

async fn fetch_catalog_text() -> Result<Vec<u8>, String> {
    let target = catalog_url()?;
    let (pinned, client) = crate::net::client_for_dns(target.as_str(), false).await?;
    let resp = client
        .get(pinned)
        .timeout(CATALOG_TIMEOUT)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|err| crate::net::err_text(&err))?;
    let status = resp.status().as_u16();
    if !resp.status().is_success() {
        return Err(crate::i18n_err::fmt1(
            "error.remoteSourceUrlIsUnreachableHttp",
            &status.to_string(),
        ));
    }
    if resp
        .content_length()
        .is_some_and(|len| len > MAX_CATALOG_BYTES as u64)
    {
        return Err(crate::i18n_err::key("error.i18nResponseTooLarge"));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|err| crate::net::err_text(&err))?;
    if bytes.len() > MAX_CATALOG_BYTES {
        return Err(crate::i18n_err::key("error.i18nResponseTooLarge"));
    }
    Ok(bytes.to_vec())
}

/// 解析目录文档：必须是 JSON 对象且带 `items` 数组。未知不是空 —— 缺字段直接报错，
/// 不得当成「没有可用源」。
fn parse_catalog(bytes: &[u8]) -> Result<Value, String> {
    let doc: Value = serde_json::from_slice(bytes)
        .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource"))?;
    if doc.get("items").and_then(Value::as_array).is_none() {
        return Err(crate::i18n_err::key("error.invalidDataReturnedByVideoSource"));
    }
    Ok(doc)
}

async fn catalog_document() -> Result<Value, String> {
    let bytes = fetch_catalog_text().await?;
    parse_catalog(&bytes)
}

/// 读取本地目录缓存（`require_fresh` 控制是否要求未超过 TTL）。
/// 缓存只保存公开目录文档，损坏或结构不合法时直接视为未命中。
fn read_catalog_cache(require_fresh: bool) -> Option<Value> {
    let path = SESSION_DIR.get()?.join(CATALOG_FILE);
    let meta = std::fs::metadata(&path).ok()?;
    if require_fresh {
        let modified = meta.modified().ok()?;
        if SystemTime::now().duration_since(modified).unwrap_or(CATALOG_TTL) > CATALOG_TTL {
            return None;
        }
    }
    if meta.len() > MAX_CATALOG_BYTES as u64 {
        return None;
    }
    let bytes = std::fs::read(&path).ok()?;
    let doc: Value = serde_json::from_slice(&bytes).ok()?;
    if doc.get("items").and_then(Value::as_array).is_none() {
        return None;
    }
    Some(doc)
}

/// 原子写入目录缓存（0600）；缓存失败不影响目录展示。
fn write_catalog_cache(bytes: &[u8]) {
    let Some(path) = SESSION_DIR.get().map(|dir| dir.join(CATALOG_FILE)) else { return };
    let temp = path.with_extension("json.tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let _ = (|| -> std::io::Result<()> {
        use std::io::Write;
        let mut file = options.open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        std::fs::rename(&temp, &path)
    })();
}

/// 读取源广场目录（匿名可用）。返回 `/api/catalog` 的原始文档：
/// `items` / `groups` / `bundles` / `leaderboard` / `announcements` / `site`。
/// 默认优先读 TTL 内的本地缓存以实现秒开；`refresh=true` 强制联网。
/// 联网失败时回退旧缓存，避免离线无法查看已缓存目录。
#[tauri::command]
pub async fn hub_catalog(refresh: Option<bool>) -> Result<Value, String> {
    if !refresh.unwrap_or(false) {
        if let Some(doc) = read_catalog_cache(true) {
            return Ok(doc);
        }
    }
    match catalog_document().await {
        Ok(doc) => {
            write_catalog_cache(doc.to_string().as_bytes());
            Ok(doc)
        }
        Err(err) => read_catalog_cache(false).ok_or(err),
    }
}

async fn account_document() -> Result<Value, String> {
    let cookie = cookie_header();
    if cookie.is_empty() {
        return Ok(serde_json::json!({ "authed": false }));
    }
    let (status, cookies, text) = send_hub(
        reqwest::Method::GET,
        ME_PATH,
        None,
        Some(&cookie),
        &[("X-Plaza-Home", "1")],
    )
    .await?;
    if matches!(status, 401 | 403) {
        clear_cookies();
        return Ok(serde_json::json!({ "authed": false }));
    }
    if !(200..300).contains(&status) {
        return Err(crate::i18n_err::fmt1("error.hubRequestFailed", status));
    }
    if !cookies.is_empty() {
        let _ = save_cookies(&cookies);
    }
    serde_json::from_str(&text)
        .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource"))
}

/// 用广场密钥登录：`POST /api/authors/login` `{ "key": "..." }`。
/// 只保存响应下发的 Cookie（`hub_session.json`，权限 0600），不保存密钥本身。
#[tauri::command]
pub async fn hub_login(key: String) -> Result<Value, String> {
    let key = key.trim().to_string();
    if key.is_empty() || key.len() > 256 {
        return Err(crate::i18n_err::key("error.hubLoginFailed"));
    }
    let (status, cookies, _text) = send_hub(
        reqwest::Method::POST,
        LOGIN_PATH,
        Some(serde_json::json!({ "key": key })),
        None,
        &[],
    )
    .await?;
    if !(200..300).contains(&status) || cookies.is_empty() {
        return Err(crate::i18n_err::key("error.hubLoginFailed"));
    }
    save_cookies(&cookies)?;
    account_document().await
}

/// 当前广场账号态（`GET /api/authors/me`）；未登录返回 `{ "authed": false }`。
#[tauri::command]
pub async fn hub_account() -> Result<Value, String> {
    account_document().await
}

/// 退出广场登录：尽力调用 `POST /api/authors/logout`，随后清空本地 Cookie。
#[tauri::command]
pub async fn hub_logout() -> Result<(), String> {
    let cookie = cookie_header();
    if !cookie.is_empty() {
        let _ = send_hub(reqwest::Method::POST, LOGOUT_PATH, None, Some(&cookie), &[]).await;
    }
    clear_cookies();
    Ok(())
}

/// 取下载地址：`POST /api/download-urls` `{ account, slugs }`。
/// `402` 映射为需解锁、`404/409` 映射为目录已变更；成功原样返回服务端文档。
#[tauri::command]
pub async fn hub_download_urls(slugs: Vec<String>) -> Result<Value, String> {
    let slugs: Vec<String> = slugs
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s.len() <= 200 && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')))
        .collect();
    if slugs.is_empty() || slugs.len() > 100 {
        return Err(crate::i18n_err::key("error.hubCatalogChanged"));
    }
    let cookie = cookie_header();
    if cookie.is_empty() {
        return Err(crate::i18n_err::key("error.hubNotLoggedIn"));
    }
    let account = account_document().await?;
    if account.get("authed").and_then(Value::as_bool) != Some(true) {
        return Err(crate::i18n_err::key("error.hubNotLoggedIn"));
    }
    let author_id = account
        .get("author")
        .and_then(|a| a.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if author_id.is_empty() {
        return Err(crate::i18n_err::key("error.hubNotLoggedIn"));
    }
    let (status, _cookies, text) = send_hub(
        reqwest::Method::POST,
        DOWNLOAD_URLS_PATH,
        Some(serde_json::json!({ "account": author_id, "slugs": slugs })),
        Some(&cookie),
        &[("X-Plaza-Download", author_id.as_str())],
    )
    .await?;
    match status {
        402 => Err(crate::i18n_err::key("error.hubUnlockRequired")),
        404 | 409 => Err(crate::i18n_err::key("error.hubCatalogChanged")),
        200..=299 => serde_json::from_str(&text)
            .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource")),
        _ => Err(crate::i18n_err::fmt1("error.hubRequestFailed", status)),
    }
}

#[cfg(test)]
mod tests {
    use super::parse_catalog;

    #[test]
    fn rejects_catalog_without_items() {
        assert!(parse_catalog(b"{\"groups\":[]}").is_err());
        assert!(parse_catalog(b"not json").is_err());
        assert!(parse_catalog(b"[]").is_err());
    }

    #[test]
    fn accepts_catalog_with_items_array() {
        let doc = parse_catalog(b"{\"items\":[{\"slug\":\"a\",\"version\":\"1.0.0\"}],\"groups\":[]}")
            .expect("valid catalog");
        assert_eq!(doc["items"][0]["slug"], "a");
    }
}
