//! 离线下载与本地播放：Tauri 命令 + `hg://.../off` 本地读路由。
//!
//! 引擎在 `engine.rs`，任务/索引在 `store.rs`。下载落 `app_data_dir/offline/<id>/`，
//! 断网时 WebView 通过 `/off` 直接读本地磁盘，实现完全离线播放。

mod engine;
mod merge;
mod model;
mod store;

pub use store::bind;

use crate::media_range::{respond_body, serve_cached_body, MediaBody};
use model::{EnqueueRequest, JobInfo, JobStatus, MergePrepared, StreamSpec};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::http::Response;
use tauri::{AppHandle, Emitter, Manager};

/// 仅保留文件名安全字符，杜绝路径穿越。
fn safe_component(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 160
        && s != "."
        && s != ".."
        && !s.contains('/')
        && !s.contains('\\')
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn sanitize_id(raw: &str) -> String {
    let filtered: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = filtered.trim_matches('_').to_string();
    if trimmed.is_empty() {
        "job".to_string()
    } else {
        trimmed
    }
}

fn mime_for(name: &str) -> &'static str {
    let ext = name
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "m3u8" => "application/vnd.apple.mpegurl",
        "ts" => "video/mp2t",
        "m4s" => "video/iso.segment",
        "mp4" | "m4v" => "video/mp4",
        "m4a" => "audio/mp4",
        "mp3" => "audio/mpeg",
        "webm" => "video/webm",
        "vtt" => "text/vtt",
        _ => "application/octet-stream",
    }
}

/// `<LOCAL_ORIGIN>/off?k=<jobId>&f=<file>` 的处理：从磁盘读取，支持 Range。
pub(crate) async fn serve(query: &str, range: Option<&str>) -> Response<MediaBody> {
    let (mut k, mut f) = (None, None);
    for kv in query.split('&') {
        if let Some(v) = kv.strip_prefix("k=") {
            k = Some(v.to_string());
        } else if let Some(v) = kv.strip_prefix("f=") {
            f = Some(v.to_string());
        }
    }
    let (id, file) = match (k, f) {
        (Some(id), Some(file)) if safe_component(&id) && safe_component(&file) => (id, file),
        _ => {
            return respond_body(
                400,
                "text/plain",
                MediaBody::Static(b"bad request"),
                "no-store",
            )
        }
    };
    let Some(dir) = store::root().map(|r| r.join(&id)) else {
        return respond_body(
            404,
            "text/plain",
            MediaBody::Static(b"no offline root"),
            "no-store",
        );
    };
    let path = dir.join(&file);
    let read = tokio::task::spawn_blocking(move || std::fs::read(&path)).await;
    match read {
        Ok(Ok(bytes)) => serve_cached_body(mime_for(&file), Arc::new(bytes), range, "no-store"),
        _ => respond_body(
            404,
            "text/plain",
            MediaBody::Static(b"not found"),
            "no-store",
        ),
    }
}

fn dir_size(dir: &Path) -> u64 {
    let mut total = 0u64;
    let Ok(rd) = std::fs::read_dir(dir) else {
        return 0;
    };
    for entry in rd.flatten() {
        let p = entry.path();
        let ft = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => continue,
        };
        if ft.is_dir() {
            total += dir_size(&p);
        } else if let Ok(meta) = entry.metadata() {
            total += meta.len();
        }
    }
    total
}

fn ensure_app_root(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(r) = store::root() {
        return Ok(r.to_path_buf());
    }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    store::bind(&dir);
    store::root()
        .map(|p| p.to_path_buf())
        .ok_or_else(|| "offline root unavailable".to_string())
}

#[tauri::command]
pub async fn offline_enqueue(app: AppHandle, request: EnqueueRequest) -> Result<JobInfo, String> {
    ensure_app_root(&app)?;
    let raw_id = if request.id.trim().is_empty() {
        store::gen_id(
            &sanitize_id(&request.source_id),
            &sanitize_id(&request.vid),
            request.ep,
        )
    } else {
        request.id.clone()
    };
    let id = sanitize_id(&raw_id);

    // 同 id 已完成则直接返回，不重复下载。
    if let Some(existing) = store::snapshot(&id) {
        if existing.status == JobStatus::Done {
            return Ok(existing);
        }
    }

    let stream: StreamSpec = request.stream;
    let job = JobInfo {
        id: id.clone(),
        source_id: request.source_id,
        vid: request.vid,
        ep: request.ep,
        title: request.title,
        cover: request.cover,
        quality_label: request.quality_label,
        status: JobStatus::Queued,
        progress: 0,
        downloaded_bytes: 0,
        total_bytes: 0,
        error: None,
        local_file: None,
        merged_file: None,
        dir: store::job_dir(&id),
    };
    store::upsert(job.clone());

    let app_for_task = app.clone();
    let job_for_task = job.clone();
    tauri::async_runtime::spawn(async move {
        engine::run(app_for_task, job_for_task, stream).await;
    });
    Ok(job)
}

#[tauri::command]
pub async fn offline_list(app: AppHandle) -> Result<Vec<JobInfo>, String> {
    ensure_app_root(&app)?;
    Ok(store::all())
}

#[tauri::command]
pub async fn offline_retry(app: AppHandle, id: String) -> Result<JobInfo, String> {
    ensure_app_root(&app)?;
    let mut job = store::snapshot(&id).ok_or_else(|| "job not found".to_string())?;
    // 重试需要一个原始 StreamSpec；引擎从已落盘的 state.json 续传，URL 由前端重新解析后再次 enqueue。
    // 这里仅把状态复位为已取消（待前端重新入队），避免在后台无地址时空转。
    job.status = JobStatus::Canceled;
    store::upsert(job.clone());
    let _ = app.emit("offline://progress", &job);
    Ok(job)
}

#[tauri::command]
pub async fn offline_cancel(app: AppHandle, id: String) -> Result<JobInfo, String> {
    store::mark_canceled(&id);
    let job = store::snapshot(&id).ok_or_else(|| "job not found".to_string())?;
    let _ = app.emit("offline://progress", &job);
    Ok(job)
}

#[tauri::command]
pub async fn offline_delete(app: AppHandle, id: String) -> Result<(), String> {
    merge::cancel(&id);
    store::mark_canceled(&id);
    let dir = store::job_dir(&id);
    let path = tokio::task::spawn_blocking(move || {
        let _ = std::fs::remove_dir_all(&dir);
    });
    path.await.map_err(|e| e.to_string())?;
    store::remove_meta(&id);
    let _ = app.emit("offline://changed", serde_json::json!({ "id": id }));
    Ok(())
}

#[tauri::command]
pub async fn offline_clear_completed(app: AppHandle) -> Result<usize, String> {
    ensure_app_root(&app)?;
    let done: Vec<String> = store::all()
        .iter()
        .filter(|j| j.status == JobStatus::Done)
        .map(|j| j.id.clone())
        .collect();
    for id in &done {
        merge::cancel(id);
        let dir = store::job_dir(id);
        let _ = tokio::task::spawn_blocking(move || {
            let _ = std::fs::remove_dir_all(&dir);
        })
        .await;
        store::remove_meta(id);
    }
    let _ = app.emit(
        "offline://changed",
        serde_json::json!({ "cleared": done.len() }),
    );
    Ok(done.len())
}

#[tauri::command]
pub async fn offline_stats(app: AppHandle) -> Result<serde_json::Value, String> {
    let jobs = offline_list(app).await?;
    let done = jobs.iter().filter(|j| j.status == JobStatus::Done).count();
    let root = store::root().map(|p| p.to_path_buf());
    let merged_bytes = tokio::task::spawn_blocking(|| {
        store::root().map(|r| {
            store::all().iter().filter_map(|j| {
                let f = j.merged_file.as_deref()?;
                std::fs::metadata(r.join(&j.id).join(f)).ok().map(|m| m.len())
            }).sum::<u64>()
        }).unwrap_or(0)
    }).await.unwrap_or(0);
    let used_bytes = tokio::task::spawn_blocking(move || match root {
        Some(r) => dir_size(&r),
        None => 0u64,
    })
    .await
    .unwrap_or(0);
    Ok(serde_json::json!({
        "done": done,
        "total": jobs.len(),
        "usedBytes": used_bytes,
        "partsBytes": used_bytes.saturating_sub(merged_bytes),
        "mergedBytes": merged_bytes,
        "usedMb": (used_bytes as f64 / (1024.0 * 1024.0) * 10.0).round() / 10.0,
    }))
}

/// 按需确保单文件产物存在（MP4 直链直接复用；HLS 检查 merged.mp4 缓存，无则转封装）。
#[tauri::command]
pub async fn offline_merge_prepare(app: AppHandle, id: String) -> Result<MergePrepared, String> {
    let file = merge::ensure_merged_file(&app, &id).await?;
    Ok(MergePrepared {
        mime: mime_for(&file).to_string(),
        merged: file == "merged.mp4",
        file,
    })
}

/// 取消正在进行的合并；原分片与已有合法 merged.mp4 均保留。
#[tauri::command]
pub async fn offline_merge_cancel(_app: AppHandle, id: String) -> Result<(), String> {
    merge::cancel(&id);
    Ok(())
}

async fn single_file(app: &AppHandle, id: &str) -> Result<(PathBuf, String), String> {
    let file = merge::ensure_merged_file(app, id).await?;
    let path = store::job_dir(id).join(&file);
    let mime = mime_for(&file).to_string();
    Ok((path, mime))
}

/// 用外部播放器打开单文件（Android FileProvider content://；其他平台明确不支持）。
#[tauri::command]
pub async fn offline_open_external(app: AppHandle, id: String) -> Result<(), String> {
    let (path, mime) = single_file(&app, &id).await?;
    let title = store::snapshot(&id).map(|j| j.title).unwrap_or_default();
    #[cfg(target_os = "android")]
    {
        crate::android_share::open_external(&path.to_string_lossy(), &mime, &title)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (path, mime, title);
        Err(crate::i18n_err::key("offline.externalPlayerUnsupported"))
    }
}

/// 系统分享单文件（Android ACTION_SEND；iOS UIActivityViewController）。
#[tauri::command]
pub async fn offline_share(app: AppHandle, id: String) -> Result<(), String> {
    let (path, mime) = single_file(&app, &id).await?;
    let title = store::snapshot(&id).map(|j| j.title).unwrap_or_default();
    #[cfg(target_os = "android")]
    {
        crate::android_share::share_file(&path.to_string_lossy(), &mime, &title)
    }
    #[cfg(target_os = "ios")]
    {
        crate::ios_layout::present_share_sheet(&app, &path)
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _ = (path, mime, title);
        Err(crate::i18n_err::key("offline.shareUnsupported"))
    }
}

/// 降级：导出一份可见副本到公共下载目录（三方应用拒收 content:// 时使用）。
#[tauri::command]
pub async fn offline_export_public(app: AppHandle, id: String) -> Result<String, String> {
    let (path, mime) = single_file(&app, &id).await?;
    let title = store::snapshot(&id).map(|j| j.title).unwrap_or_default();
    #[cfg(target_os = "android")]
    {
        crate::android_share::export_public(&path.to_string_lossy(), &mime, &title)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (path, mime, title);
        Err(crate::i18n_err::key("offline.exportUnsupported"))
    }
}
