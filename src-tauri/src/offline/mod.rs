//! 离线下载与本地播放：Tauri 命令 + `hg://.../off` 本地读路由。
//!
//! 引擎在 `engine.rs`，任务/索引在 `store.rs`。下载落 `app_data_dir/offline/<id>/`，
//! 断网时 WebView 通过 `/off` 直接读本地磁盘，实现完全离线播放。

mod engine;
mod log;
mod model;
mod store;

pub use store::bind;

use crate::media_range::{respond_body, serve_cached_body, MediaBody};
use model::{EnqueueRequest, JobInfo, JobStatus, StreamSpec};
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

    // 确定性 id：同 id 若已完成或正在跑（排队/下载中）→ 复用现有任务，不重复下载、不重复起引擎、不生成重复卡片。
    if let Some(existing) = store::snapshot(&id) {
        if matches!(
            existing.status,
            JobStatus::Done | JobStatus::Queued | JobStatus::Downloading
        ) {
            return Ok(existing);
        }
        // Paused / Failed / Canceled：落到下方用同一 id 复用续传（同目录保留已落盘分片）。
    }

    let stream: StreamSpec = request.stream;
    let conc = request.concurrency.clamp(1, 5);
    // 关键：写 spec.json 前必须先建目录，否则首次入队 spec.json 静默写失败 →
    // 暂停/失败/冷启动后「继续/重试」读不到 spec.json 而「无反应」。
    let _ = std::fs::create_dir_all(store::job_dir(&id));
    // 持久化 {流地址, 并发数}，供杀进程重进后「继续」断点续传（无需前端重新解析地址），并保留并发设置。
    let persist = serde_json::json!({ "stream": &stream, "concurrency": conc });
    let _ = std::fs::write(
        store::job_dir(&id).join("spec.json"),
        serde_json::to_vec(&persist).unwrap_or_default(),
    );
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
        merge_error: None,
        dir: store::job_dir(&id),
    };
    store::upsert(job.clone());

    let app_for_task = app.clone();
    let job_for_task = job.clone();
    tauri::async_runtime::spawn(async move {
        engine::run(app_for_task, job_for_task, stream, conc).await;
    });
    Ok(job)
}

#[tauri::command]
pub async fn offline_list(app: AppHandle) -> Result<Vec<JobInfo>, String> {
    ensure_app_root(&app)?;
    Ok(store::all())
}

#[tauri::command]
pub async fn offline_retry(
    app: AppHandle,
    id: String,
    concurrency: Option<u8>,
) -> Result<JobInfo, String> {
    ensure_app_root(&app)?;
    let job = store::snapshot(&id).ok_or_else(|| "job not found".to_string())?;
    resume_impl(app, job, concurrency.unwrap_or(0)).await
}

/// 「继续」：基于已落盘的 spec.json（流地址/并发）与 state.json（已下分片）断点续传，跳过已完成分片、不覆盖已有数据。
#[tauri::command]
pub async fn offline_resume(
    app: AppHandle,
    id: String,
    concurrency: Option<u8>,
) -> Result<JobInfo, String> {
    ensure_app_root(&app)?;
    let job = store::snapshot(&id).ok_or_else(|| "job not found".to_string())?;
    resume_impl(app, job, concurrency.unwrap_or(0)).await
}

async fn resume_impl(app: AppHandle, mut job: JobInfo, override_conc: u8) -> Result<JobInfo, String> {
    // 正在下载/排队/已完成：不重复触发。
    if matches!(
        job.status,
        JobStatus::Downloading | JobStatus::Queued | JobStatus::Done
    ) {
        return Ok(job);
    }
    let spec_file = store::job_dir(&job.id).join("spec.json");
    let spec_text = std::fs::read_to_string(&spec_file)
        .map_err(|_| "no saved stream to resume".to_string())?;
    let v: serde_json::Value = serde_json::from_str(&spec_text).map_err(|e| e.to_string())?;
    let saved_conc = v
        .get("concurrency")
        .and_then(|c| c.as_u64())
        .unwrap_or(3) as u8;
    // 兼容旧版（纯 StreamSpec）与新版（{stream, concurrency}）。
    let stream: StreamSpec = if v.get("stream").is_some() {
        serde_json::from_value(v["stream"].clone()).map_err(|e| e.to_string())?
    } else {
        serde_json::from_value(v).map_err(|e| e.to_string())?
    };
    let conc = if override_conc == 0 {
        saved_conc
    } else {
        override_conc
    }
    .clamp(1, 5);
    // 并发调整即时生效：回写 persist 供下次续传。
    if override_conc != 0 && override_conc.clamp(1, 5) != saved_conc {
        let persist = serde_json::json!({ "stream": &stream, "concurrency": conc });
        let _ = std::fs::write(&spec_file, serde_json::to_vec(&persist).unwrap_or_default());
    }
    // 唤醒前先清残留取消锁与旧错误码，避免 engine 一进入就被旧 CANCELED 标志打断（保留已落盘分片）。
    store::reset_canceled(&job.id);
    job.status = JobStatus::Queued;
    job.error = None;
    store::upsert(job.clone());
    let _ = app.emit("offline://progress", job.clone());
    // 防重复入队：已有活跃下载实例(连点重试/并发续传)时不重复 spawn，避免并发写同一任务导致异常/闪退。
    if !store::try_begin_download(&job.id) {
        return Ok(job);
    }
    let app_for_task = app.clone();
    let job_for_task = job.clone();
    let id_for_guard = job.id.clone();
    tauri::async_runtime::spawn(async move {
        // guard 在 run 正常返回或 panic 展开时均释放，确保活跃标记不泄漏。
        let _guard = store::ActiveGuard::new(&id_for_guard);
        engine::run(app_for_task, job_for_task, stream, conc).await;
    });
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

/// 清洗用作文件名的标题: 去掉路径/非法字符与控制符, 限长。
fn sanitize_file_name(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        match c {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => out.push('_'),
            c if (c as u32) < 0x20 => {}
            c => out.push(c),
        }
    }
    let t: String = out.trim().chars().take(60).collect();
    if t.is_empty() { "video".to_string() } else { t }
}

/// 公共 Download 候选目录（尽力而为）：优先 EXTERNAL_STORAGE，再常见标准路径。
fn download_candidates() -> Vec<std::path::PathBuf> {
    let mut v = Vec::new();
    if let Ok(p) = std::env::var("EXTERNAL_STORAGE") {
        if !p.trim().is_empty() {
            v.push(std::path::PathBuf::from(p).join("Download"));
        }
    }
    for e in ["/storage/emulated/0/Download", "/storage/self/primary/Download", "/sdcard/Download"] {
        v.push(std::path::PathBuf::from(e));
    }
    v
}

#[tauri::command]
pub async fn offline_retry_merge(app: AppHandle, id: String) -> Result<String, String> {
    use tauri::Emitter;
    // 重试合并入口：基于持久化的 merge_plan.json 重跑合并; 失败仍仅清 .part、保留分片。
    let mut job = store::snapshot(&id).ok_or_else(|| "job not found".to_string())?;
    let dir = store::job_dir(&job.id);
    let plan = match engine::load_merge_plan(&dir) {
        Some(p) => p,
        None => match engine::rebuild_plan_from_dir(&dir) {
            Ok(p) => {
                // 兜底重建成功 → 原子落盘（后续重试直接命中），AES-128 缺 key 已在 rebuild 内显式失败。
                let _ = engine::save_merge_plan(&dir, &p);
                p
            }
            Err(re) => {
                let (pfmt, penc, pseg) = engine::probe_merge_diag(&dir);
                engine::append_merge_diag(&job, &pfmt, &penc, pseg, pseg, "failed", "no_merge_plan", re.as_str(), engine::DiagExtra { stage: "plan".into(), error_code: "plan_missing".into(), temp_dir: dir.display().to_string(), output_path: String::new(), exit_code: None, stderr: re.clone() });
                job.merge_error = Some("no_merge_plan".to_string());
                store::upsert(job.clone());
                return Err(re);
            }
        },
    };
    let fmt = if plan.all_ts { "ts" } else if plan.has_map && plan.all_m4s { "fmp4" } else { "unknown" };
    let enc = if plan.has_sample_aes { "sample-aes" } else if plan.metas.iter().any(|m| m.key.is_some()) { "aes-128" } else { "none" };
    if plan.metas.is_empty() {
        let (pfmt, penc, pseg) = engine::probe_merge_diag(&dir);
        engine::append_merge_diag(&job, &pfmt, &penc, pseg, pseg, "failed", "no_segments", "merge_plan has empty metas", engine::DiagExtra { stage: "validate".into(), error_code: "empty_metas".into(), temp_dir: dir.display().to_string(), output_path: String::new(), exit_code: None, stderr: "merge_plan has empty metas".into() });
        job.merge_error = Some("no_segments".to_string());
        store::upsert(job.clone());
        return Err("no segments".to_string());
    }
    match engine::attempt_merge(&dir, &plan) {
        Ok((product, soft)) => {
            let (playlist, used, rewrite_err) = engine::apply_merge_success(&dir, &job.id, &plan, &product);
            let _ = playlist;
            // 合并产物已成功落盘, 但若收尾重写 playlist.m3u8 失败仍报成功会断掉「断网可播」→ 记 soft_warn + fail_reason, 保留分片可回退 /off 播放。
            let (result, diag_reason, fail_reason) = match &rewrite_err {
                Some(e) => ("soft_warn", "playlist_rewrite".to_string(), format!("playlist_rewrite_failed: {e}")),
                None => (if soft { "soft_warn" } else { "merged" }, String::new(), String::new()),
            };
            let (stage, error_code) = if rewrite_err.is_some() { engine::classify_merge_failure("playlist_rewrite", false) }
                else if soft { ("validate", "non_ts_payload") }
                else { ("merge", "ok") };
            engine::append_merge_diag(&job, fmt, enc, plan.metas.len() as u64, plan.metas.len() as u64, result, &diag_reason, &fail_reason, engine::DiagExtra {
                stage: stage.into(), error_code: error_code.into(),
                temp_dir: dir.display().to_string(), output_path: dir.join(&product).display().to_string(),
                exit_code: None, stderr: rewrite_err.clone().unwrap_or_default(),
            });
            job.merged_file = Some(product.clone());
            job.merge_error = None;
            job.downloaded_bytes = used;
            job.total_bytes = used;
            store::upsert(job.clone());
            let _ = app.emit("offline://progress", &job);
            Ok(product)
        }
        Err(reason) => {
            let _ = std::fs::remove_file(dir.join("episode.ts.part"));
            let _ = std::fs::remove_file(dir.join("episode.mp4.part"));
            let disk = engine::probe_merge_diag(&dir).2;
            let result = if reason == "encrypted_unsupported" || reason == "unsupported_format" { "kept_segments" } else { "failed" };
            let (stage, error_code) = engine::classify_merge_failure(&reason, false);
            let output_path = dir.join(if fmt == "fmp4" { "episode.mp4" } else { "episode.ts" });
            engine::append_merge_diag(&job, fmt, enc, plan.metas.len() as u64, disk, result, &reason, &reason, engine::DiagExtra {
                stage: stage.into(), error_code: error_code.into(),
                temp_dir: dir.display().to_string(), output_path: output_path.display().to_string(),
                exit_code: None, stderr: reason.clone(),
            });
            job.merge_error = Some(reason.clone());
            store::upsert(job.clone());
            let _ = app.emit("offline://progress", &job);
            Err(reason)
        }
    }
}

#[tauri::command]
pub async fn offline_merge_diag() -> Result<Vec<engine::DiagEntry>, String> {
    Ok(engine::read_merge_diag())
}

#[tauri::command]
pub async fn offline_clear_merge_diag() -> Result<(), String> {
    engine::clear_merge_diag();
    Ok(())
}

#[tauri::command]
pub async fn offline_export_to_download(app: AppHandle, id: String) -> Result<String, String> {
    let _ = &app;
    // 仅对可直读单文件(mp4/ts 等)导出副本到公共 Download/HGhubZ; 不动私有目录与容量统计。
    let job = store::snapshot(&id).ok_or_else(|| "job not found".to_string())?;
    let fname = job
        .merged_file
        .clone()
        .or_else(|| job.local_file.clone())
        .ok_or_else(|| "no local file".to_string())?;
    let lower = fname.to_ascii_lowercase();
    if ![
        ".mp4", ".m4v", ".mov", ".webm", ".mkv", ".ts", ".m2ts",
    ]
    .iter()
    .any(|e| lower.ends_with(e))
    {
        return Err("not_direct_file".to_string());
    }
    let src = store::job_dir(&job.id).join(&fname);
    if !src.is_file() {
        return Err("file_missing".to_string());
    }
    let ext = fname.rsplit_once('.').map(|(_, e)| e).unwrap_or("mp4");
    let base = format!("{}_ep{}.{ext}", sanitize_file_name(&job.title), job.ep);
    for d in download_candidates() {
        let target = d.join("HGhubZ");
        if std::fs::create_dir_all(&target).is_err() {
            continue;
        }
        let tmp = target.join(format!("{base}.part"));
        let dst = target.join(&base);
        if std::fs::copy(&src, &tmp).is_err() {
            let _ = std::fs::remove_file(&tmp);
            continue;
        }
        match std::fs::rename(&tmp, &dst) {
            Ok(()) => return Ok(dst.to_string_lossy().into_owned()),
            Err(_) => {
                let _ = std::fs::remove_file(&tmp);
            }
        }
    }
    Err("no_writable_download_dir".to_string())
}

#[tauri::command]
pub async fn offline_open_external(app: AppHandle, id: String) -> Result<(), String> {
    // 优先调起外部视频 App: 仅可直读单文件(mp4/mov/webm/mkv)才拉起; 分片/HLS 清单或缺文件均回退内置。
    let job = store::snapshot(&id).ok_or_else(|| "job not found".to_string())?;
    // 优先合并单文件 episode.ts(外部播放)，否则回退原生单文件 mp4。
    let lf = job
        .merged_file
        .clone()
        .or_else(|| job.local_file.clone())
        .ok_or_else(|| "no local file".to_string())?;
    let lower = lf.to_ascii_lowercase();
    if !(lower.ends_with(".mp4") || lower.ends_with(".m4v") || lower.ends_with(".mov") || lower.ends_with(".webm") || lower.ends_with(".mkv") || lower.ends_with(".ts") || lower.ends_with(".m2ts")) {
        return Err("not_direct_file".to_string());
    }
    let path = store::job_dir(&job.id).join(&lf);
    if !path.is_file() {
        return Err("file_missing".to_string());
    }
    use tauri_plugin_opener::OpenerExt;
    let target = path.to_string_lossy().to_string();
    #[cfg(mobile)]
    {
        app.opener().open_path(target, None::<&str>).map_err(|e| e.to_string())?;
    }
    #[cfg(not(mobile))]
    {
        app.opener().open_path(target, None::<&str>).await.map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn offline_stats(app: AppHandle) -> Result<serde_json::Value, String> {
    let jobs = offline_list(app).await?;
    let done = jobs.iter().filter(|j| j.status == JobStatus::Done).count();
    let root = store::root().map(|p| p.to_path_buf());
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
        "usedMb": (used_bytes as f64 / (1024.0 * 1024.0) * 10.0).round() / 10.0,
    }))
}
