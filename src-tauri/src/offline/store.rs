//! 离线下载：任务注册表与持久化（JSON 落 app_data_dir/offline）。

use super::model::{JobInfo, JobStatus};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

static ROOT: OnceLock<PathBuf> = OnceLock::new();
static JOBS: Mutex<Vec<JobInfo>> = Mutex::new(Vec::new());
static CANCELED: std::sync::LazyLock<std::sync::Mutex<HashSet<String>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(HashSet::new()));

// 活跃下载实例守卫：防止同一任务被重复入队(如连点重试/并发续传)导致双引擎并发写同一文件触发异常。
static ACTIVE: std::sync::LazyLock<std::sync::Mutex<HashSet<String>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(HashSet::new()));

/// 尝试标记任务进入活跃下载；返回 false 表示已有活跃实例在跑(拒绝重复入队)。
pub fn try_begin_download(id: &str) -> bool {
    ACTIVE.lock().map(|mut s| s.insert(id.to_string())).unwrap_or(true)
}

/// RAII 守卫：Drop 时清除活跃标记，run 正常返回或 panic 展开都会释放，避免标记泄漏卡死后续重试。
pub struct ActiveGuard(String);
impl ActiveGuard {
    pub fn new(id: &str) -> Self {
        ActiveGuard(id.to_string())
    }
}
impl Drop for ActiveGuard {
    fn drop(&mut self) {
        if let Ok(mut s) = ACTIVE.lock() {
            s.remove(self.0.as_str());
        }
    }
}

fn index_path() -> PathBuf {
    root()
        .map(|r| r.join("index.json"))
        .unwrap_or_else(|| PathBuf::from("offline-index.json"))
}

/// 启动时绑定 app_data_dir，恢复上次任务。
pub fn bind(dir: &Path) {
    let root = dir.join("offline");
    let _ = std::fs::create_dir_all(&root);
    let _ = ROOT.set(root);
    // 恢复索引；进程重启后仍在“下载中/排队”的任务视为已暂停（保留已落盘分片与进度），等待用户点击「继续」断点续传。
    if let Ok(text) = std::fs::read_to_string(index_path()) {
        if let Ok(mut jobs) = serde_json::from_str::<Vec<JobInfo>>(&text) {
            let mut resumed: Vec<JobInfo> = Vec::new();
            for j in jobs.iter_mut() {
                if matches!(j.status, JobStatus::Downloading | JobStatus::Queued) {
                    j.status = JobStatus::Paused;
                    resumed.push(j.clone());
                }
            }
            // 冷启动恢复为「已暂停可续传」记 1 条事件（URL/代理脱敏在 log::transition 内）。
            for j in resumed {
                let resource = std::fs::read_to_string(job_dir(&j.id).join("spec.json"))
                    .ok()
                    .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
                    .and_then(|v| {
                        v.get("stream")
                            .and_then(|s| s.get("url"))
                            .and_then(|u| u.as_str())
                            .map(|s| s.to_string())
                    })
                    .unwrap_or_default();
                super::log::transition(
                    &j.id,
                    &j.source_id,
                    "resumed",
                    j.downloaded_bytes,
                    &resource,
                    None,
                );
            }
            if let Ok(mut g) = JOBS.lock() {
                *g = jobs;
            }
        }
    }
}

pub fn root() -> Option<&'static Path> {
    ROOT.get().map(|p| p.as_path())
}

pub fn job_dir(id: &str) -> PathBuf {
    root()
        .map(|r| r.join(id))
        .unwrap_or_else(|| PathBuf::from(id))
}

/// 任务 id = 源标识 + 视频/剧集标识 + 归一化集数（确定性、幂等）：
/// 同源同集多次入队得到同一 id，`snapshot`/`upsert` 自然复用，不生成重复卡片；
/// 目录名 = id，因此重复入队还天然复用已落盘分片目录。
pub fn gen_id(source_id: &str, vid: &str, ep: u32) -> String {
    format!("{source_id}_{vid}_{ep}")
}

fn persist_locked() {
    if let Ok(guard) = JOBS.lock() {
        if let Ok(json) = serde_json::to_vec_pretty(&*guard) {
            let _ = std::fs::write(index_path(), json);
        }
    }
}

pub fn upsert(job: JobInfo) {
    if let Ok(mut g) = JOBS.lock() {
        if let Some(existing) = g.iter_mut().find(|j| j.id == job.id) {
            *existing = job;
        } else {
            g.push(job);
        }
    }
    persist_locked();
}

pub fn snapshot(id: &str) -> Option<JobInfo> {
    JOBS.lock()
        .ok()
        .and_then(|g| g.iter().find(|j| j.id == id).cloned())
}

pub fn all() -> Vec<JobInfo> {
    JOBS.lock().map(|g| g.clone()).unwrap_or_default()
}

/// 仅内存移除并写索引；磁盘目录由调用方删除。
pub fn remove_meta(id: &str) -> Option<JobInfo> {
    let removed = JOBS.lock().ok().and_then(|mut g| {
        if let Some(pos) = g.iter().position(|j| j.id == id) {
            Some(g.remove(pos))
        } else {
            None
        }
    });
    if removed.is_some() {
        persist_locked();
    }
    removed
}

pub fn mark_canceled(id: &str) {
    if let Ok(mut c) = CANCELED.lock() {
        c.insert(id.to_string());
    }
    if let Some(mut j) = snapshot(id) {
        if matches!(j.status, JobStatus::Downloading | JobStatus::Queued) {
            j.status = JobStatus::Canceled;
            upsert(j);
        }
    }
}

pub fn is_canceled(id: &str) -> bool {
    CANCELED.lock().map(|c| c.contains(id)).unwrap_or(false)
}

pub fn reset_canceled(id: &str) {
    if let Ok(mut c) = CANCELED.lock() {
        c.remove(id);
    }
}
