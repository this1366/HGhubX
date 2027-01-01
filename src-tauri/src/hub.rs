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
const INBOX_PATH: &str = "/api/authors/me/inbox";
const POINTS_PATH: &str = "/api/authors/me/points";
const POINTS_RECIPIENT_PATH: &str = "/api/points/recipient";
const POINTS_TRANSFER_PATH: &str = "/api/points/transfer";
const DOWNLOAD_URLS_PATH: &str = "/api/download-urls";
const UNLOCK_PATH: &str = "/api/points/unlock";
const REQUESTS_PATH: &str = "/api/requests";
const CHALLENGE_UPLOAD_PATH: &str = "/api/challenge?action=upload";
const CHALLENGE_MANAGE_PATH: &str = "/api/challenge?action=manage";
const SOURCES_PATH: &str = "/api/sources";
const MAX_UPLOAD_BYTES: usize = 2 * 1024 * 1024;
const SESSION_FILE: &str = "hub_session.json";
/// 已保存账号会话（仅 Cookie，不含登录密钥），与 `hub_session.json` 同目录、同 0600 权限。
const ACCOUNTS_FILE: &str = "hub_accounts.json";
const MAX_SAVED_ACCOUNTS: usize = 10;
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

/// 已保存的广场账号会话；`active` 记录当前生效的 `authorId`。
#[derive(serde::Serialize, serde::Deserialize, Default)]
struct SavedAccounts {
    #[serde(default)]
    active: String,
    #[serde(default)]
    accounts: Vec<SavedAccount>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone)]
struct SavedAccount {
    #[serde(rename = "authorId")]
    author_id: String,
    #[serde(default)]
    nickname: String,
    #[serde(default)]
    saved_at: u64,
    #[serde(default)]
    cookies: Vec<(String, String)>,
}

fn accounts_path() -> Option<PathBuf> {
    SESSION_DIR.get().map(|dir| dir.join(ACCOUNTS_FILE))
}

fn load_saved_accounts() -> SavedAccounts {
    let Some(path) = accounts_path() else { return SavedAccounts::default() };
    let Ok(text) = std::fs::read_to_string(&path) else { return SavedAccounts::default() };
    serde_json::from_str(&text).unwrap_or_default()
}

fn save_saved_accounts(doc: &SavedAccounts) -> Result<(), String> {
    let Some(path) = accounts_path() else {
        return Err(crate::i18n_err::key("error.hubLoginFailed"));
    };
    let text = serde_json::to_string(doc).map_err(|_| crate::i18n_err::key("error.hubLoginFailed"))?;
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

fn now_seconds() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 登记一条账号会话并标记为当前账号；不保存登录密钥。
fn upsert_saved_account(doc: &mut SavedAccounts, author_id: &str, nickname: &str, cookies: &[(String, String)]) {
    let id = author_id.trim();
    if id.is_empty() || cookies.is_empty() {
        return;
    }
    let exists = doc.accounts.iter().any(|a| a.author_id == id);
    if !exists && doc.accounts.len() >= MAX_SAVED_ACCOUNTS {
        // 优先淘汰最旧的保存会话
        if let Some(oldest) = doc.accounts.iter().min_by_key(|a| a.saved_at).map(|a| a.author_id.clone()) {
            doc.accounts.retain(|a| a.author_id != oldest);
        }
    }
    let entry = SavedAccount {
        author_id: id.to_string(),
        nickname: nickname.trim().to_string(),
        saved_at: now_seconds(),
        cookies: cookies.to_vec(),
    };
    if let Some(slot) = doc.accounts.iter_mut().find(|a| a.author_id == id) {
        *slot = entry;
    } else {
        doc.accounts.push(entry);
    }
    doc.active = id.to_string();
}

/// 服务端确认登出后移除对应的保存账号（该会话已失效，不能再用）。
fn forget_active_saved_account() {
    let mut saved = load_saved_accounts();
    if saved.active.is_empty() {
        return;
    }
    let active = saved.active.clone();
    saved.accounts.retain(|a| a.author_id != active);
    saved.active.clear();
    let _ = save_saved_accounts(&saved);
}

/// 当前会话失效（401/403）或断网时清除当前激活标记，但**保留保存的账号条目**：
/// 网关偶发 403 / 断网恢复后仍可一键切换回来，不必重新输入密钥。
fn clear_active_saved_account_flag() {
    let mut saved = load_saved_accounts();
    if saved.active.is_empty() {
        return;
    }
    saved.active.clear();
    let _ = save_saved_accounts(&saved);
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
        clear_active_saved_account_flag();
        return Ok(serde_json::json!({ "authed": false }));
    }
    if !(200..300).contains(&status) {
        return Err(crate::i18n_err::fmt1("error.hubRequestFailed", status));
    }
    if !cookies.is_empty() {
        let _ = save_cookies(&cookies);
    }
    let doc: Value = serde_json::from_str(&text)
        .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource"))?;
    // 以 /me 身份为准登记当前会话：覆盖旧版 hub_session.json 的迁移、
    // Cookie 轮换同步与切换账号后的激活，三者都由这里统一完成。
    let author_id = doc
        .get("author")
        .and_then(|a| a.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if !author_id.is_empty() {
        let session = load_cookies();
        if !session.is_empty() {
            let nickname = doc
                .get("author")
                .and_then(|a| a.get("nickname"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let mut saved = load_saved_accounts();
            upsert_saved_account(&mut saved, &author_id, nickname, &session);
            let _ = save_saved_accounts(&saved);
        }
    }
    Ok(doc)
}

/// 个人消息中心：`GET /api/authors/me/inbox`，返回 `{ authorId, items }`。
/// 401/403 视为登录失效并清空本地 Cookie；已读状态仅在客户端本地维护。
#[tauri::command]
pub async fn hub_inbox() -> Result<Value, String> {
    let cookie = cookie_header();
    if cookie.is_empty() {
        return Ok(serde_json::json!({ "authed": false, "items": [] }));
    }
    let (status, _cookies, text) = send_hub(
        reqwest::Method::GET,
        INBOX_PATH,
        None,
        Some(&cookie),
        &[],
    )
    .await?;
    if matches!(status, 401 | 403) {
        clear_cookies();
        return Ok(serde_json::json!({ "authed": false, "items": [] }));
    }
    if !(200..300).contains(&status) {
        return Err(crate::i18n_err::fmt1("error.hubRequestFailed", status));
    }
    serde_json::from_str(&text)
        .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource"))
}

fn encode_query_value(value: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(*byte, b'-' | b'_' | b'.' | b'~') {
            out.push(*byte as char);
        } else {
            out.push('%');
            out.push(HEX[(byte >> 4) as usize] as char);
            out.push(HEX[(byte & 0x0f) as usize] as char);
        }
    }
    out
}

fn is_valid_author_ref(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '@' | '-'))
}

/// 积分余额与流水：`GET /api/authors/me/points?limit=25&offset=0`。
/// 401/403 视为登录失效并清空本地 Cookie；未登录返回 `{ authed: false, ledger: [] }`。
/// 成功响应服务端不携带 `authed` 字段（契约见 docs/rfc/0002-hub-client.md），
/// 能通过 Cookie 校验拿到 200 即视为已登录，这里统一补上 `authed: true`。
#[tauri::command]
pub async fn hub_points(limit: Option<u32>, offset: Option<u32>) -> Result<Value, String> {
    let limit = limit.unwrap_or(25).clamp(1, 100);
    let offset = offset.unwrap_or(0).min(100_000);
    let cookie = cookie_header();
    if cookie.is_empty() {
        return Ok(serde_json::json!({ "authed": false, "balance": 0, "ledger": [] }));
    }
    let path = format!("{POINTS_PATH}?limit={limit}&offset={offset}");
    let (status, _cookies, text) = send_hub(
        reqwest::Method::GET,
        &path,
        None,
        Some(&cookie),
        &[],
    )
    .await?;
    if matches!(status, 401 | 403) {
        clear_cookies();
        return Ok(serde_json::json!({ "authed": false, "balance": 0, "ledger": [] }));
    }
    if !(200..300).contains(&status) {
        return Err(crate::i18n_err::fmt1("error.hubRequestFailed", status));
    }
    let mut doc: Value = serde_json::from_str(&text)
        .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource"))?;
    if let Some(obj) = doc.as_object_mut() {
        obj.insert("authed".into(), Value::Bool(true));
    }
    Ok(doc)
}

/// 核对积分收款人：`GET /api/points/recipient?q=...`，支持作者 ID / @TG 用户名 / 数字 ID。
#[tauri::command]
pub async fn hub_points_recipient(q: String) -> Result<Value, String> {
    let q = q.trim().to_string();
    if q.len() > 128 || !is_valid_author_ref(&q) {
        return Err(crate::i18n_err::key("error.hubRecipientInvalid"));
    }
    let cookie = cookie_header();
    if cookie.is_empty() {
        return Err(crate::i18n_err::key("error.hubNotLoggedIn"));
    }
    let path = format!("{POINTS_RECIPIENT_PATH}?q={}", encode_query_value(&q));
    let (status, _cookies, text) = send_hub(
        reqwest::Method::GET,
        &path,
        None,
        Some(&cookie),
        &[],
    )
    .await?;
    match status {
        401 | 403 => {
            clear_cookies();
            Err(crate::i18n_err::key("error.hubNotLoggedIn"))
        }
        400 | 404 | 422 => Err(crate::i18n_err::key("error.hubRecipientInvalid")),
        200..=299 => serde_json::from_str(&text)
            .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource")),
        _ => Err(crate::i18n_err::fmt1("error.hubRequestFailed", status)),
    }
}

/// 积分转账：`POST /api/points/transfer` `{ toAuthorId, amount }`。
/// 402 映射为余额不足，400/404/409/422 映射为不满足转账条件（如签到天数、未绑定、不能转给自己）。
#[tauri::command]
pub async fn hub_points_transfer(to_author_id: String, amount: u64) -> Result<Value, String> {
    let to_author_id = to_author_id.trim().to_string();
    if !is_valid_author_ref(&to_author_id) || !(1..=1_000_000_000).contains(&amount) {
        return Err(crate::i18n_err::key("error.hubTransferNotAllowed"));
    }
    let cookie = cookie_header();
    if cookie.is_empty() {
        return Err(crate::i18n_err::key("error.hubNotLoggedIn"));
    }
    let (status, _cookies, text) = send_hub(
        reqwest::Method::POST,
        POINTS_TRANSFER_PATH,
        Some(serde_json::json!({ "toAuthorId": to_author_id, "amount": amount })),
        Some(&cookie),
        &[],
    )
    .await?;
    match status {
        401 | 403 => {
            clear_cookies();
            Err(crate::i18n_err::key("error.hubNotLoggedIn"))
        }
        402 => Err(crate::i18n_err::key("error.hubInsufficientPoints")),
        400 | 404 | 409 | 422 => Err(crate::i18n_err::key("error.hubTransferNotAllowed")),
        200..=299 => serde_json::from_str(&text)
            .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource")),
        _ => Err(crate::i18n_err::fmt1("error.hubRequestFailed", status)),
    }
}

fn valid_request_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}

/// 取 PoW 挑战并在阻塞线程求解，返回 `(powToken, powSolution)`。
async fn solve_challenge(
    cookie: &str,
    path: &str,
    fallback_error: &str,
) -> Result<(String, String), String> {
    let (status, _cookies, text) = send_hub(reqwest::Method::GET, path, None, Some(cookie), &[]).await?;
    if !(200..300).contains(&status) {
        return Err(crate::i18n_err::fmt1("error.hubRequestFailed", status));
    }
    let challenge: Value = serde_json::from_str(&text)
        .map_err(|_| crate::i18n_err::key(fallback_error))?;
    let token = challenge.get("token").and_then(Value::as_str).unwrap_or("").to_string();
    let salt = challenge.get("salt").and_then(Value::as_str).unwrap_or("").to_string();
    let difficulty = challenge.get("difficulty").and_then(Value::as_u64).unwrap_or(0) as u32;
    if token.is_empty() || salt.is_empty() || difficulty == 0 || difficulty > 256 {
        return Err(crate::i18n_err::key(fallback_error));
    }
    let solution = tokio::task::spawn_blocking(move || solve_pow(&salt, difficulty))
        .await
        .map_err(|_| crate::i18n_err::key(fallback_error))?
        .ok_or_else(|| crate::i18n_err::key(fallback_error))?;
    Ok((token, solution))
}

/// 求源列表：`GET /api/requests`（匿名可读），支持 status/sort/page/q，每页 20 条。
#[tauri::command]
pub async fn hub_requests(
    status: Option<String>,
    sort: Option<String>,
    page: Option<u32>,
    q: Option<String>,
) -> Result<Value, String> {
    let mut params: Vec<(&str, String)> = Vec::new();
    let status = status.unwrap_or_default();
    if !status.is_empty() && status != "all" && status.len() <= 24 {
        params.push(("status", status));
    }
    let sort = sort.unwrap_or_default();
    if !sort.is_empty() && sort != "hot" && sort.len() <= 24 {
        params.push(("sort", sort));
    }
    let page = page.unwrap_or(1).clamp(1, 1000);
    if page > 1 {
        params.push(("page", page.to_string()));
    }
    params.push(("limit", "20".to_string()));
    if let Some(q) = q {
        let q = q.trim().to_string();
        if !q.is_empty() && q.len() <= 80 {
            params.push(("q", q));
        }
    }
    let query = params
        .iter()
        .map(|(k, v)| format!("{k}={}", encode_query_value(v)))
        .collect::<Vec<_>>()
        .join("&");
    let path = if query.is_empty() { REQUESTS_PATH.to_string() } else { format!("{REQUESTS_PATH}?{query}") };
    let cookie = cookie_header();
    let (code, _cookies, text) = send_hub(
        reqwest::Method::GET,
        &path,
        None,
        if cookie.is_empty() { None } else { Some(&cookie) },
        &[],
    )
    .await?;
    if !(200..300).contains(&code) {
        return Err(crate::i18n_err::fmt1("error.hubRequestFailed", code));
    }
    serde_json::from_str(&text)
        .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource"))
}

/// 发布求源：`GET /api/challenge?action=manage` 取 PoW 后 `POST /api/requests`。
/// 规则与网页一致：标题 2–40 字、站点链接 http/https ≤200、备注 ≤300 字、
/// 悬赏 0–100,000 积分（发布即托管）；每位作者每 24 小时 1 条，超限返回 429。
#[tauri::command]
pub async fn hub_request_create(
    title: String,
    site_url: Option<String>,
    note: Option<String>,
    bounty: u64,
) -> Result<Value, String> {
    let title = title.trim().to_string();
    let title_chars = title.chars().count();
    if title_chars < 2 || title_chars > 40 || bounty > 100_000 {
        return Err(crate::i18n_err::key("error.hubRequestActionFailed"));
    }
    let site_url = site_url.map(|s| s.trim().to_string()).unwrap_or_default();
    if (!site_url.is_empty()
        && (!site_url.starts_with("http://") && !site_url.starts_with("https://") || site_url.len() > 200))
        || note.as_deref().map(|n| n.trim().chars().count() > 300).unwrap_or(false)
    {
        return Err(crate::i18n_err::key("error.hubRequestActionFailed"));
    }
    let cookie = cookie_header();
    if cookie.is_empty() {
        return Err(crate::i18n_err::key("error.hubNotLoggedIn"));
    }
    let (token, solution) = solve_challenge(&cookie, CHALLENGE_MANAGE_PATH, "error.hubRequestActionFailed").await?;
    let mut body = serde_json::json!({
        "title": title,
        "bounty": bounty,
        "website": "",
        "powToken": token,
        "powSolution": solution,
    });
    let obj = body.as_object_mut().expect("json! object");
    if !site_url.is_empty() {
        obj.insert("siteUrl".into(), Value::String(site_url));
    }
    if let Some(note) = note {
        let note = note.trim().to_string();
        if !note.is_empty() {
            obj.insert("note".into(), Value::String(note));
        }
    }
    let (code, _cookies, text) = send_hub(
        reqwest::Method::POST,
        REQUESTS_PATH,
        Some(body),
        Some(&cookie),
        &[
            ("Origin", HUB_ORIGIN),
            ("Referer", "https://hub.zxsos.codes/"),
        ],
    )
    .await?;
    match code {
        401 | 403 => {
            clear_cookies();
            Err(crate::i18n_err::key("error.hubNotLoggedIn"))
        }
        402 => Err(crate::i18n_err::key("error.hubInsufficientPoints")),
        429 => Err(crate::i18n_err::key("error.hubRequestRateLimited")),
        400 | 409 | 422 => Err(crate::i18n_err::key("error.hubRequestActionFailed")),
        200..=299 => serde_json::from_str(&text)
            .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource")),
        _ => Err(crate::i18n_err::fmt1("error.hubRequestFailed", code)),
    }
}

/// 求源同求 / 取消同求：`POST /api/requests/{id}/upvote` `{ active }`，
/// 带 `X-Plaza-Vote-Author: <authorId>`（与网页 `H(e)` 同口径）。
#[tauri::command]
pub async fn hub_request_upvote(id: String, active: bool) -> Result<Value, String> {
    let id = id.trim().to_string();
    if !valid_request_id(&id) {
        return Err(crate::i18n_err::key("error.hubRequestActionFailed"));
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
    let path = format!("{REQUESTS_PATH}/{}", encode_query_value(&id));
    let (code, _cookies, text) = send_hub(
        reqwest::Method::POST,
        &format!("{path}/upvote"),
        Some(serde_json::json!({ "active": active })),
        Some(&cookie),
        &[("X-Plaza-Vote-Author", author_id.as_str())],
    )
    .await?;
    match code {
        401 | 403 => {
            clear_cookies();
            Err(crate::i18n_err::key("error.hubNotLoggedIn"))
        }
        400 | 404 | 409 | 422 => Err(crate::i18n_err::key("error.hubRequestActionFailed")),
        200..=299 => serde_json::from_str(&text)
            .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource")),
        _ => Err(crate::i18n_err::fmt1("error.hubRequestFailed", code)),
    }
}

/// 求源加赏：`POST /api/requests/{id}/bounty` `{ amount }`（1–100,000，从余额托管扣除）。
#[tauri::command]
pub async fn hub_request_bounty(id: String, amount: u64) -> Result<Value, String> {
    let id = id.trim().to_string();
    if !valid_request_id(&id) || !(1..=100_000).contains(&amount) {
        return Err(crate::i18n_err::key("error.hubRequestActionFailed"));
    }
    let cookie = cookie_header();
    if cookie.is_empty() {
        return Err(crate::i18n_err::key("error.hubNotLoggedIn"));
    }
    let path = format!("{REQUESTS_PATH}/{}", encode_query_value(&id));
    let (code, _cookies, text) = send_hub(
        reqwest::Method::POST,
        &format!("{path}/bounty"),
        Some(serde_json::json!({ "amount": amount })),
        Some(&cookie),
        &[],
    )
    .await?;
    match code {
        401 | 403 => {
            clear_cookies();
            Err(crate::i18n_err::key("error.hubNotLoggedIn"))
        }
        402 => Err(crate::i18n_err::key("error.hubInsufficientPoints")),
        400 | 404 | 409 | 422 => Err(crate::i18n_err::key("error.hubRequestActionFailed")),
        200..=299 => serde_json::from_str(&text)
            .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource")),
        _ => Err(crate::i18n_err::fmt1("error.hubRequestFailed", code)),
    }
}

/// 为求源指路已有源：`POST /api/requests/{id}/submissions` `{ slug, note? }`。
#[tauri::command]
pub async fn hub_request_submit(id: String, slug: String, note: Option<String>) -> Result<Value, String> {
    let id = id.trim().to_string();
    let slug = slug.trim().to_string();
    let slug_ok = !slug.is_empty()
        && slug.len() <= 200
        && slug.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    if !valid_request_id(&id) || !slug_ok
        || note.as_deref().map(|n| n.trim().chars().count() > 300).unwrap_or(false)
    {
        return Err(crate::i18n_err::key("error.hubRequestActionFailed"));
    }
    let cookie = cookie_header();
    if cookie.is_empty() {
        return Err(crate::i18n_err::key("error.hubNotLoggedIn"));
    }
    let mut body = serde_json::json!({ "slug": slug });
    if let Some(note) = note {
        let note = note.trim().to_string();
        if !note.is_empty() {
            body["note"] = Value::String(note);
        }
    }
    let path = format!("{REQUESTS_PATH}/{}", encode_query_value(&id));
    let (code, _cookies, text) = send_hub(
        reqwest::Method::POST,
        &format!("{path}/submissions"),
        Some(body),
        Some(&cookie),
        &[],
    )
    .await?;
    match code {
        401 | 403 => {
            clear_cookies();
            Err(crate::i18n_err::key("error.hubNotLoggedIn"))
        }
        400 | 404 | 409 | 422 => Err(crate::i18n_err::key("error.hubRequestActionFailed")),
        200..=299 => serde_json::from_str(&text)
            .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource")),
        _ => Err(crate::i18n_err::fmt1("error.hubRequestFailed", code)),
    }
}

/// 发起人关闭 / 重开求源：`POST /api/requests/{id}/resolve` `{ action, slug? }`。
/// 关闭时托管悬赏自动原路退还；采纳候选（action=resolve 带 slug）时 100% 发放给源主作者。
#[tauri::command]
pub async fn hub_request_resolve(id: String, action: String, slug: Option<String>) -> Result<Value, String> {
    let id = id.trim().to_string();
    let action = action.trim().to_string();
    if !valid_request_id(&id) || !matches!(action.as_str(), "resolve" | "reopen") {
        return Err(crate::i18n_err::key("error.hubRequestActionFailed"));
    }
    let cookie = cookie_header();
    if cookie.is_empty() {
        return Err(crate::i18n_err::key("error.hubNotLoggedIn"));
    }
    let mut body = serde_json::json!({ "action": action });
    if action == "resolve" {
        let slug = slug.map(|s| s.trim().to_string()).unwrap_or_default();
        let slug_ok = !slug.is_empty()
            && slug.len() <= 200
            && slug.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
        if !slug_ok {
            return Err(crate::i18n_err::key("error.hubRequestActionFailed"));
        }
        body["slug"] = Value::String(slug);
    }
    let path = format!("{REQUESTS_PATH}/{}", encode_query_value(&id));
    let (code, _cookies, text) = send_hub(
        reqwest::Method::POST,
        &format!("{path}/resolve"),
        Some(body),
        Some(&cookie),
        &[],
    )
    .await?;
    match code {
        401 | 403 => {
            clear_cookies();
            Err(crate::i18n_err::key("error.hubNotLoggedIn"))
        }
        402 => Err(crate::i18n_err::key("error.hubInsufficientPoints")),
        400 | 404 | 409 | 422 => Err(crate::i18n_err::key("error.hubRequestActionFailed")),
        200..=299 => serde_json::from_str(&text)
            .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource")),
        _ => Err(crate::i18n_err::fmt1("error.hubRequestFailed", code)),
    }
}

/// 消耗积分解锁源：`POST /api/points/unlock` `{ slugs, expectedCost }`，
/// 与网页 `UnlockConfirmModal` 同口径（expectedCost 由前端按 `site.points.unlockCost` 计算）。
/// 成功返回 `{ unlockedSlugs, balance }`；402 映射为余额不足。
#[tauri::command]
pub async fn hub_unlock_source(slugs: Vec<String>, expected_cost: u64) -> Result<Value, String> {
    let mut slugs: Vec<String> = slugs
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s.len() <= 200 && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')))
        .collect();
    slugs.sort();
    slugs.dedup();
    if slugs.is_empty() || slugs.len() > 1000 || !(1..=1_000_000_000).contains(&expected_cost) {
        return Err(crate::i18n_err::key("error.hubUnlockRejected"));
    }
    let cookie = cookie_header();
    if cookie.is_empty() {
        return Err(crate::i18n_err::key("error.hubNotLoggedIn"));
    }
    let (status, _cookies, text) = send_hub(
        reqwest::Method::POST,
        UNLOCK_PATH,
        Some(serde_json::json!({ "slugs": slugs, "expectedCost": expected_cost })),
        Some(&cookie),
        &[
            ("Origin", HUB_ORIGIN),
            ("Referer", "https://hub.zxsos.codes/"),
        ],
    )
    .await?;
    match status {
        401 | 403 => {
            clear_cookies();
            Err(crate::i18n_err::key("error.hubNotLoggedIn"))
        }
        402 => Err(crate::i18n_err::key("error.hubInsufficientPoints")),
        400 | 409 | 422 => Err(crate::i18n_err::key("error.hubUnlockRejected")),
        200..=299 => serde_json::from_str(&text)
            .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource")),
        _ => Err(crate::i18n_err::fmt1("error.hubRequestFailed", status)),
    }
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
/// 服务端会话随登出失效，因此同步移除保存列表中的当前账号；其他保存账号不受影响。
#[tauri::command]
pub async fn hub_logout() -> Result<(), String> {
    let cookie = cookie_header();
    let mut server_confirmed = false;
    if !cookie.is_empty() {
        match send_hub(reqwest::Method::POST, LOGOUT_PATH, None, Some(&cookie), &[]).await {
            Ok((status, _, _)) => server_confirmed = (200..300).contains(&status) || matches!(status, 401 | 403),
            Err(_) => { /* 断网：仅清本地会话，保留保存账号以便重连后切回 */ }
        }
    }
    if server_confirmed {
        forget_active_saved_account();
    } else {
        clear_active_saved_account_flag();
    }
    clear_cookies();
    Ok(())
}

/// 已保存的账号列表（不含 Cookie 内容）；`active` 标记当前生效账号。
#[tauri::command]
pub async fn hub_saved_accounts() -> Result<Value, String> {
    let saved = load_saved_accounts();
    let accounts: Vec<Value> = saved
        .accounts
        .iter()
        .map(|account| {
            serde_json::json!({
                "authorId": account.author_id,
                "nickname": account.nickname,
                "savedAt": account.saved_at,
                "active": account.author_id == saved.active,
            })
        })
        .collect();
    Ok(serde_json::json!({ "accounts": accounts, "activeAuthorId": saved.active }))
}

/// 切换到已保存的账号：换上其 Cookie 后立即请求 /me 校验并激活；
/// 登录已失效时该账号会被自动移除并返回 `{ authed: false }`。
#[tauri::command]
pub async fn hub_switch_account(author_id: String) -> Result<Value, String> {
    let author_id = author_id.trim().to_string();
    if !is_valid_author_ref(&author_id) {
        return Err(crate::i18n_err::key("error.hubSavedAccountMissing"));
    }
    let saved = load_saved_accounts();
    let Some(entry) = saved.accounts.iter().find(|a| a.author_id == author_id).cloned() else {
        return Err(crate::i18n_err::key("error.hubSavedAccountMissing"));
    };
    // 先备份当前 Cookie：网络异常时 /me 请求会失败，此时恢复原会话，
    // 避免断网点切换把当前登录态弄丢。
    let previous = load_cookies();
    save_cookies(&entry.cookies)?;
    match account_document().await {
        Ok(doc) => Ok(doc),
        Err(err) => {
            let _ = save_cookies(&previous);
            Err(err)
        }
    }
}

/// 删除已保存的账号；删除当前生效账号时同时清空本地会话。
#[tauri::command]
pub async fn hub_remove_saved_account(author_id: String) -> Result<Value, String> {
    let author_id = author_id.trim().to_string();
    if !is_valid_author_ref(&author_id) {
        return Err(crate::i18n_err::key("error.hubSavedAccountMissing"));
    }
    let mut saved = load_saved_accounts();
    if !saved.accounts.iter().any(|a| a.author_id == author_id) {
        return Err(crate::i18n_err::key("error.hubSavedAccountMissing"));
    }
    saved.accounts.retain(|a| a.author_id != author_id);
    if saved.active == author_id {
        saved.active.clear();
        clear_cookies();
    }
    save_saved_accounts(&saved)?;
    Ok(serde_json::json!({ "removed": true }))
}

/// 取下载地址：`POST /api/download-urls` `{ account, slugs }`，与网页 `CartModal.ge` 同口径。
/// 注意此接口**不带** `X-Plaza-Download`（该头仅用于 `/s/<slug>.json` 与 `/api/bundle`），
/// 且 `slugs` 需按字典序排序。402 映射为需解锁、404/409 映射为目录已变更。
#[tauri::command]
pub async fn hub_download_urls(slugs: Vec<String>) -> Result<Value, String> {
    let mut slugs: Vec<String> = slugs
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s.len() <= 200 && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')))
        .collect();
    slugs.sort();
    slugs.dedup();
    if slugs.is_empty() || slugs.len() > 1000 {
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
        &[
            ("Origin", HUB_ORIGIN),
            ("Referer", "https://hub.zxsos.codes/"),
        ],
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

fn base36(mut value: u64) -> String {
    if value == 0 {
        return "0".to_string();
    }
    const ALPHABET: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = Vec::new();
    while value > 0 {
        out.push(ALPHABET[(value % 36) as usize] as char);
        value /= 36;
    }
    out.into_iter().rev().collect()
}

/// 与广场 `pow.worker` 同口径：SHA-256(`${salt}:${nonce.toString(36)}`) 前 difficulty 位为 0。
fn solve_pow(salt: &str, difficulty: u32) -> Option<String> {
    if difficulty == 0 || difficulty > 256 {
        return None;
    }
    let full_bytes = (difficulty / 8) as usize;
    let rem_bits = difficulty % 8;
    let mask = if rem_bits == 0 { 0 } else { 0xffu8 << (8 - rem_bits) };
    for nonce in 0..50_000_000u64 {
        let candidate = format!("{salt}:{}", base36(nonce));
        let digest = ring::digest::digest(&ring::digest::SHA256, candidate.as_bytes());
        let bytes = digest.as_ref();
        if bytes[..full_bytes].iter().all(|&b| b == 0)
            && (rem_bits == 0 || (bytes[full_bytes] & mask) == 0)
        {
            return Some(base36(nonce));
        }
    }
    None
}

fn hub_error_code(text: &str) -> Option<String> {
    serde_json::from_str::<Value>(text)
        .ok()?
        .get("code")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
}

/// 上传单源包：`GET /api/challenge?action=upload` 取得 PoW 挑战，求解后 `POST /api/sources`。
/// 只透传白名单字段，不记录源包内容或 Cookie；上传包体积上限 2 MiB。
#[tauri::command]
pub async fn hub_upload_source(payload: Value) -> Result<Value, String> {
    let cookie = cookie_header();
    if cookie.is_empty() {
        return Err(crate::i18n_err::key("error.hubNotLoggedIn"));
    }
    let account = account_document().await?;
    if account.get("authed").and_then(Value::as_bool) != Some(true) {
        return Err(crate::i18n_err::key("error.hubNotLoggedIn"));
    }
    let package_input = payload
        .get("packageInput")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if package_input.is_empty() || package_input.len() > MAX_UPLOAD_BYTES {
        return Err(crate::i18n_err::key("error.hubUploadFailed"));
    }
    let (status, _cookies, text) = send_hub(
        reqwest::Method::GET,
        CHALLENGE_UPLOAD_PATH,
        None,
        Some(&cookie),
        &[],
    )
    .await?;
    if !(200..300).contains(&status) {
        return Err(crate::i18n_err::fmt1("error.hubRequestFailed", status));
    }
    let challenge: Value = serde_json::from_str(&text)
        .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource"))?;
    let token = challenge.get("token").and_then(Value::as_str).unwrap_or("").to_string();
    let salt = challenge.get("salt").and_then(Value::as_str).unwrap_or("").to_string();
    let difficulty = challenge.get("difficulty").and_then(Value::as_u64).unwrap_or(0) as u32;
    if token.is_empty() || salt.is_empty() || difficulty == 0 || difficulty > 256 {
        return Err(crate::i18n_err::key("error.hubUploadFailed"));
    }
    let solution = tokio::task::spawn_blocking(move || solve_pow(&salt, difficulty))
        .await
        .map_err(|_| crate::i18n_err::key("error.hubUploadFailed"))?
        .ok_or_else(|| crate::i18n_err::key("error.hubUploadFailed"))?;

    let mut body = serde_json::Map::new();
    body.insert("packageInput".into(), Value::String(package_input));
    for field in ["manageToken", "requestId", "groupMode", "groupName", "groupId", "authorNote"] {
        if let Some(val) = payload.get(field).and_then(Value::as_str) {
            body.insert(field.into(), Value::String(val.trim().to_string()));
        }
    }
    if let Some(adult) = payload.get("isAdult").and_then(Value::as_bool) {
        body.insert("isAdult".into(), Value::Bool(adult));
    }
    if let Some(topics) = payload.get("topics").and_then(Value::as_array) {
        let list: Vec<Value> = topics
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .take(8)
            .map(|s| Value::String(s.to_string()))
            .collect();
        if !list.is_empty() {
            body.insert("topics".into(), Value::Array(list));
        }
    }
    if payload.get("allowReplaceSignature").and_then(Value::as_bool) == Some(true) {
        body.insert("allowReplaceSignature".into(), Value::Bool(true));
    }
    body.insert("powToken".into(), Value::String(token));
    body.insert("powSolution".into(), Value::String(solution));
    body.insert("website".into(), Value::String(String::new()));

    let (status, _cookies, text) = send_hub(
        reqwest::Method::POST,
        SOURCES_PATH,
        Some(Value::Object(body)),
        Some(&cookie),
        &[],
    )
    .await?;
    match status {
        200..=299 => serde_json::from_str(&text)
            .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource")),
        _ => {
            let code = hub_error_code(&text).unwrap_or_default();
            if code == "SIGNATURE_MISMATCH_OWNER_CAN_OVERRIDE" {
                Err(crate::i18n_err::key("error.hubSignatureOverrideNeeded"))
            } else if code == "TURNSTILE_REQUIRED" || code == "CAPTCHA_REQUIRED" {
                Err(crate::i18n_err::key("error.hubUploadCaptchaRequired"))
            } else {
                Err(crate::i18n_err::fmt1("error.hubRequestFailed", status))
            }
        }
    }
}

fn safe_slug(slug: &str) -> Result<&str, String> {
    if slug.is_empty() || !slug.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')) {
        return Err(crate::i18n_err::key("error.hubRequestActionFailed"));
    }
    Ok(slug)
}

/// 取当前登录作者 ID，用于 `X-Plaza-Vote-Author` 投票头。
async fn current_vote_author() -> Result<String, String> {
    let doc = account_document().await?;
    let id = doc.get("author").and_then(|a| a.get("id"))
        .and_then(Value::as_str).unwrap_or("").to_string();
    if id.is_empty() {
        return Err(crate::i18n_err::key("error.hubNotLoggedIn"));
    }
    Ok(id)
}

/// 点赞可用 / 反馈不可用切换：与网页 `POST /api/sources/{slug}/like|unavailable` 同口径。
#[tauri::command]
pub async fn hub_source_vote(slug: String, kind: String, active: bool) -> Result<Value, String> {
    let slug = safe_slug(&slug)?;
    let suffix = match kind.as_str() {
        "like" => "like",
        "unavailable" => "unavailable",
        _ => return Err(crate::i18n_err::key("error.hubRequestActionFailed")),
    };
    let author_id = current_vote_author().await?;
    let cookie = cookie_header();
    let path = format!("{SOURCES_PATH}/{slug}/{suffix}");
    let (status, _cookies, text) = send_hub(
        reqwest::Method::POST,
        &path,
        Some(serde_json::json!({ "active": active })),
        Some(&cookie),
        &[("X-Plaza-Vote-Author", author_id.as_str())],
    )
    .await?;
    match status {
        200..=299 => serde_json::from_str(&text)
            .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource")),
        401 | 403 => {
            clear_cookies();
            clear_active_saved_account_flag();
            Err(crate::i18n_err::key("error.hubNotLoggedIn"))
        }
        _ => Err(crate::i18n_err::fmt1("error.hubRequestFailed", status)),
    }
}

/// 当前账号的源投票状态：`GET /api/source-votes/me`。
#[tauri::command]
pub async fn hub_source_votes_me() -> Result<Value, String> {
    let author_id = current_vote_author().await?;
    let cookie = cookie_header();
    let (status, _cookies, text) = send_hub(
        reqwest::Method::GET,
        "/api/source-votes/me",
        None,
        Some(&cookie),
        &[("X-Plaza-Vote-Author", author_id.as_str())],
    )
    .await?;
    match status {
        200..=299 => serde_json::from_str(&text)
            .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource")),
        401 | 403 => {
            clear_cookies();
            clear_active_saved_account_flag();
            Err(crate::i18n_err::key("error.hubNotLoggedIn"))
        }
        _ => Err(crate::i18n_err::fmt1("error.hubRequestFailed", status)),
    }
}

/// 读取某源的评论列表：`GET /api/sources/{slug}/comments?page=N&limit=M`。
#[tauri::command]
pub async fn hub_source_comments(slug: String, page: Option<u32>, limit: Option<u32>) -> Result<Value, String> {
    let slug = safe_slug(&slug)?;
    let page = page.unwrap_or(1).clamp(1, 1000);
    let limit = limit.unwrap_or(20).clamp(1, 50);
    let cookie = cookie_header();
    let path = format!("{SOURCES_PATH}/{slug}/comments?page={page}&limit={limit}");
    let (status, _cookies, text) = send_hub(
        reqwest::Method::GET,
        &path,
        None,
        if cookie.is_empty() { None } else { Some(&cookie) },
        &[],
    )
    .await?;
    match status {
        200..=299 => serde_json::from_str(&text)
            .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource")),
        _ => Err(crate::i18n_err::fmt1("error.hubRequestFailed", status)),
    }
}

/// 发表评论（可选回复）：`POST /api/sources/{slug}/comments` `{ content, parentId? }`。
#[tauri::command]
pub async fn hub_source_comment_create(
    slug: String,
    content: String,
    parent_id: Option<String>,
) -> Result<Value, String> {
    let slug = safe_slug(&slug)?;
    let content = content.trim().to_string();
    if content.is_empty() || content.chars().count() > 500 {
        return Err(crate::i18n_err::key("error.hubRequestActionFailed"));
    }
    let mut body = serde_json::json!({ "content": content });
    if let Some(parent) = parent_id.filter(|s| !s.is_empty()) {
        body["parentId"] = Value::String(parent);
    }
    let cookie = cookie_header();
    let path = format!("{SOURCES_PATH}/{slug}/comments");
    let (status, _cookies, text) = send_hub(
        reqwest::Method::POST,
        &path,
        Some(body),
        Some(&cookie),
        &[],
    )
    .await?;
    match status {
        200..=299 => serde_json::from_str(&text)
            .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource")),
        401 | 403 => {
            clear_cookies();
            clear_active_saved_account_flag();
            Err(crate::i18n_err::key("error.hubNotLoggedIn"))
        }
        _ => Err(crate::i18n_err::fmt1("error.hubRequestFailed", status)),
    }
}

/// 删除自己的评论：`DELETE /api/sources/{slug}/comments/{id}`。
#[tauri::command]
pub async fn hub_source_comment_delete(slug: String, comment_id: String) -> Result<Value, String> {
    let slug = safe_slug(&slug)?;
    let comment_id = safe_slug(&comment_id)?;
    let cookie = cookie_header();
    let path = format!("{SOURCES_PATH}/{slug}/comments/{comment_id}");
    let (status, _cookies, text) = send_hub(
        reqwest::Method::DELETE,
        &path,
        None,
        Some(&cookie),
        &[],
    )
    .await?;
    match status {
        200..=299 => serde_json::from_str(&text)
            .map_err(|_| crate::i18n_err::key("error.invalidDataReturnedByVideoSource")),
        401 | 403 => {
            clear_cookies();
            clear_active_saved_account_flag();
            Err(crate::i18n_err::key("error.hubNotLoggedIn"))
        }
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
