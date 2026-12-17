//! 全源聚合只读搜索：对单个已安装源执行 `search`，供前端「全部源」模式并发调用。
//!
//! 与 `api_search`（仅命中激活源）不同，本命令按 `sourceId` 定向调度指定源，复用
//! `source_test` 的无 session、无交互只读通道，不改变激活源、不触碰会话与线路。
//! 前端负责并发限流、防抖、增量渲染与跨源去重合并；后端只做「取一个源的一页搜索结果」。

use serde_json::Value;
use tauri::State;

use super::Api;

/// 对指定已安装源执行只读 `search`，返回注入了 `source_id`/`source_name` 的条目与分页。
#[tauri::command]
#[allow(dead_code)]
pub async fn api_aggregate_search_source(
    _state: State<'_, Api>,
    source_id: String,
    q: String,
    page: u32,
    size: u32,
) -> Result<Value, String> {
    crate::source::commands::aggregate_search_source(&source_id, q, page, size).await
}
