//! 离线下载：数据模型。

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// 任务状态。
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum JobStatus {
    Queued,
    Downloading,
    Merging,
    Done,
    Failed,
    Canceled,
}

/// 已解析的目标流描述（由前端在调用过 api_play 后传入，Referer/Cookie/UA 已登记）。
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct StreamSpec {
    /// "hls" | "mp4"
    pub kind: String,
    /// mp4 直链；或 hls 的 master/media m3u8 地址（可为空，若给了 inline_playlist）
    #[serde(default)]
    pub url: String,
    /// 内联 m3u8 文本（部分源 playback 直接返回清单内容而非地址）
    #[serde(default)]
    pub inline_playlist: Option<String>,
    /// 解析内联/相对分片时使用的基址
    #[serde(default)]
    pub base: Option<String>,
}

/// 入队请求。
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct EnqueueRequest {
    /// 客户端任务 id；留空则由后端生成
    #[serde(default)]
    pub id: String,
    pub source_id: String,
    pub vid: String,
    pub ep: u32,
    pub title: String,
    #[serde(default)]
    pub cover: String,
    #[serde(default)]
    pub quality_label: String,
    pub stream: StreamSpec,
}

/// 任务对外快照（列表/进度事件/持久化索引复用同一结构）。
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct JobInfo {
    pub id: String,
    pub source_id: String,
    pub vid: String,
    pub ep: u32,
    pub title: String,
    pub cover: String,
    pub quality_label: String,
    pub status: JobStatus,
    /// 0..=100
    pub progress: u8,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub error: Option<String>,
    /// 本地清单的离线服务文件名（HLS: playlist.m3u8；MP4: episode.mp4），相对任务目录。
    pub local_file: Option<String>,
    /// 按需合并生成的单文件产物名（相对任务目录，如 merged.mp4），未合并时为 None。
    #[serde(default)]
    pub merged_file: Option<String>,
    /// 任务目录（绝对路径，仅后端记录用）。
    #[serde(default)]
    pub dir: PathBuf,
}

/// 断点续传游标（写在各任务目录 state.json）。
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct JobState {
    /// 已完成文件名集合
    pub done: Vec<String>,
    pub downloaded_bytes: u64,
}

impl JobState {
    pub fn has(&self, name: &str) -> bool {
        self.done.iter().any(|d| d == name)
    }
}

/// 按需合并后返回的单文件描述（供外播/分享/导出使用）。
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct MergePrepared {
    pub file: String,
    pub mime: String,
    pub merged: bool,
}
