//! 源广场（hub）客户端：只读目录接入。
//!
//! 契约见 docs/rfc/0002-hub-client.md。这里只做匿名可读的 `GET /api/catalog`，
//! 登录、下载授权与包导入是后续阶段，尚未实现。
//!
//! 约束：origin 固定为 `https://hub.zxsos.codes`（不接受任意 URL），请求走
//! `crate::net::client_for_dns` 的严格安全策略、DNS 固定、代理与超时控制；
//! 响应只解析目录字段，不把任何凭据带进日志。

use serde_json::Value;
use std::time::Duration;

const HUB_ORIGIN: &str = "https://hub.zxsos.codes";
const HUB_HOST: &str = "hub.zxsos.codes";
const CATALOG_PATH: &str = "/api/catalog";
/// 实测目录响应约 490 KB；留出增长余量但必须远小于媒体上限。
const MAX_CATALOG_BYTES: usize = 4 * 1024 * 1024;
const CATALOG_TIMEOUT: Duration = Duration::from_secs(20);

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

/// 读取源广场目录（匿名可用）。返回 `/api/catalog` 的原始文档：
/// `items` / `groups` / `bundles` / `leaderboard` / `announcements` / `site`。
#[tauri::command]
pub async fn hub_catalog() -> Result<Value, String> {
    catalog_document().await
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
