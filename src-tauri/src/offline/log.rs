//! 离线下载终态事件日志。
//!
//! 仅在「成功 / 失败 / 取消 / 冷启动恢复为可续传」时各记录 1 条事件，**不记逐进度心跳**。
//! 复用全局 `playback_log`（队列上限 512 + 调试文件按上限截断），避免撑爆调试日志上报。
//! 写日志前严格脱敏：下载 URL 经 `resource_id`（剔除 token/签名/Cookie 等敏感 query），
//! 错误短摘要再经 `redact_proxy` 抹去代理凭据；payload 内不出现任何原始 URL / Cookie / 签名。

use crate::net::redact_proxy;
use crate::playback_log::{enabled, error_kind, record, resource_id};
use serde_json::json;

/// 记录一次离线任务状态跃迁。
///
/// - `status`：`completed` / `failed` / `canceled` / `resumed`（冷启动恢复为已暂停可续传）。
/// - `resource`：原始流地址，仅用于脱敏生成 `resource_id`，本身不写入日志。
/// - `error`：错误原文，仅取错误分类码 + 脱敏后的极短摘要。
pub fn transition(
    task_id: &str,
    source_id: &str,
    status: &str,
    bytes: u64,
    resource: &str,
    error: Option<&str>,
) {
    if !enabled() {
        return;
    }
    let mut obj = json!({
        "taskId": task_id,
        "source": source_id,
        "status": status,
        "bytes": bytes,
    });
    if !resource.is_empty() {
        obj["resource"] = json!(resource_id(resource));
    }
    if let Some(e) = error {
        obj["errorKind"] = json!(error_kind(e));
        let short: String = e.chars().take(160).collect();
        obj["error"] = json!(redact_proxy(&short));
    }
    record(&format!("offline.{status}"), obj);
}
