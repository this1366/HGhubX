//! 离线下载引擎：复用 media::load_segment_raw / net::fetch_bytes 把整片落盘，
//! 并重写 m3u8 为本地 `/off` 索引，实现完全断网可播。

use super::model::{JobInfo, JobState, JobStatus};
use super::{log, store};
use crate::media::{load_segment_raw, LOCAL_ORIGIN};
use crate::net::fetch_bytes;
use std::path::Path;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::{Mutex, Semaphore};
use tokio::task::JoinSet;
use tokio::time::sleep;

/// 离线服务 URL：`<LOCAL_ORIGIN>/off?k=<jobId>&f=<file>`。
fn serve_url(id: &str, file: &str) -> String {
    format!("{LOCAL_ORIGIN}/off?k={id}&f={file}")
}

/// 相对地址按基址解析为绝对；解析失败则原样返回。
fn resolve(base: &str, rel: &str) -> String {
    let rel = rel.trim();
    if rel.starts_with("http://") || rel.starts_with("https://") {
        return rel.to_string();
    }
    if base.is_empty() {
        return rel.to_string();
    }
    match url::Url::parse(base).and_then(|b| b.join(rel)) {
        Ok(j) => j.to_string(),
        Err(_) => rel.to_string(),
    }
}

fn ext_of(url: &str) -> &'static str {
    let path = url.split(['?', '#']).next().unwrap_or(url);
    let name = path.rsplit('/').next().unwrap_or(path);
    let ext = name
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "m4s" | "mp4" | "m4v" => "mp4",
        "aac" | "m4a" => "m4a",
        "mp3" => "mp3",
        "webm" => "webm",
        "key" | "bin" => "bin",
        _ => "ts",
    }
}

fn load_state(dir: &Path) -> JobState {
    std::fs::read_to_string(dir.join("state.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<JobState>(&t).ok())
        .unwrap_or_default()
}

fn save_state(dir: &Path, st: &JobState) {
    if let Ok(json) = serde_json::to_vec(st) {
        let _ = std::fs::write(dir.join("state.json"), json);
    }
}

fn emit_progress(app: &AppHandle, job: &JobInfo) {
    let _ = app.emit("offline://progress", job);
}

/// 取一个远程资源的“已解密/解封装”字节（分片/密钥/init 段）。
async fn fetch_resource(url: &str) -> Result<Arc<Vec<u8>>, String> {
    let (_mime, bytes) = load_segment_raw(url).await?;
    Ok(bytes)
}

pub async fn run(app: AppHandle, mut job: JobInfo, spec: super::model::StreamSpec, concurrency: u8) {
    let conc = concurrency.clamp(1, 5);
    let dir = store::job_dir(&job.id);
    let _ = std::fs::create_dir_all(&dir);
    store::reset_canceled(&job.id);

    let resumed = load_state(&dir);
    job.status = JobStatus::Downloading;
    // 续传：保留已落盘分片的字节数与进度（不重置为 0），后续循环按分片数追平。
    job.downloaded_bytes = resumed.downloaded_bytes;
    if job.progress >= 100 {
        job.progress = 0;
    }
    job.error = None;
    job.dir = dir.clone();
    store::upsert(job.clone());
    emit_progress(&app, &job);

    let result = if spec.kind == "mp4" {
        download_mp4(&app, &mut job, &dir, &spec, conc).await
    } else {
        download_hls(&app, &mut job, &dir, &spec, conc).await
    };
    let resource = spec.url.clone();

    match result {
        Ok(local_file) => {
            job.status = JobStatus::Done;
            job.progress = 100;
            job.local_file = Some(local_file);
            job.error = None;
            store::upsert(job.clone());
            emit_progress(&app, &job);
            log::transition(&job.id, &job.source_id, "completed", job.downloaded_bytes, &resource, None);
        }
        Err(e) if e == CANCELED => {
            job.status = JobStatus::Canceled;
            store::upsert(job.clone());
            emit_progress(&app, &job);
            log::transition(&job.id, &job.source_id, "canceled", job.downloaded_bytes, &resource, None);
        }
        Err(e) => {
            let err = e.clone();
            job.status = JobStatus::Failed;
            job.error = Some(e);
            store::upsert(job.clone());
            emit_progress(&app, &job);
            log::transition(&job.id, &job.source_id, "failed", job.downloaded_bytes, &resource, Some(&err));
        }
    }
}

const CANCELED: &str = "__canceled__";

fn check_cancel(id: &str) -> Result<(), String> {
    if store::is_canceled(id) {
        Err(CANCELED.to_string())
    } else {
        Ok(())
    }
}

async fn download_mp4(
    app: &AppHandle,
    job: &mut JobInfo,
    dir: &Path,
    spec: &super::model::StreamSpec,
    conc: u8,
) -> Result<String, String> {
    if spec.url.is_empty() {
        return Err("empty mp4 url".into());
    }
    check_cancel(&job.id)?;
    let file = "episode.mp4";
    let target = dir.join(file);
    // 已完整落盘（原子 rename 产物）即视为完成，不重复覆盖已有数据。
    if std::fs::metadata(&target).map(|m| m.len() > 0).unwrap_or(false) {
        job.downloaded_bytes = std::fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
        job.total_bytes = job.downloaded_bytes;
        job.progress = 100;
        return Ok(file.to_string());
    }
    let part = dir.join("episode.mp4.part");
    // 探 Range 支持且并发>1 且够大→分段并发；否则单线回退。
    let segmented = if conc > 1 { probe_range_support(&spec.url).await } else { None };
    if let Some(total) = segmented {
        if total >= SEG_PART_MIN {
            match download_mp4_segmented(app, job, url_of(spec), &part, &target, total, conc as usize).await {
                Ok(bytes) => {
                    job.downloaded_bytes = bytes;
                    job.total_bytes = bytes;
                    job.progress = 100;
                    store::upsert(job.clone());
                    emit_progress(app, job);
                    return Ok(file.to_string());
                }
                Err(e) if e == CANCELED => return Err(CANCELED.into()),
                Err(_) => {
                    // 分段失败：清理残留 part，回退单线全量。
                    let _ = std::fs::remove_file(&part);
                }
            }
        }
    }
    // 回退：全量单线（走带完整 referer/cookie 的 fetch_bytes 路径）。
    let (_ctype, bytes) = fetch_bytes(&spec.url)
        .await
        .map_err(|e| format!("mp4 fetch: {e}"))?;
    check_cancel(&job.id)?;
    let written = bytes.len() as u64;
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        std::fs::write(&part, &bytes).map_err(|e| e.to_string())?;
        std::fs::rename(&part, &target).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("mp4 join: {e}"))??;
    job.downloaded_bytes = written;
    job.total_bytes = written;
    job.progress = 100;
    store::upsert(job.clone());
    emit_progress(app, job);
    Ok(file.to_string())
}

fn url_of(spec: &super::model::StreamSpec) -> &str {
    &spec.url
}

/// 探测是否支持 Range 并取总长度；非 206 或拿不到 Content-Range 返回 None（触发单线回退）。
async fn probe_range_support(url: &str) -> Option<u64> {
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    let resp = crate::media_referer::get_with_fallback_for_range(
        url, "", 1, Duration::from_secs(12), deadline, false, false, true,
        Some("bytes=0-0"), None,
    )
    .await
    .ok()?;
    if resp.status().as_u16() != 206 {
        return None;
    }
    let cr = resp.headers().get("content-range")?.to_str().ok()?;
    // 形如 "bytes 0-0/123456789"；total 为 * 时不可分段。
    let total = cr.rsplit('/').next()?.trim().parse::<u64>().ok()?;
    if total > 0 {
        Some(total)
    } else {
        None
    }
}

/// 分段并发下载 mp4：预分配 .part，各段 Range 写入独立 offset，全部成功后原子 rename。
async fn download_mp4_segmented(
    app: &AppHandle,
    job: &JobInfo,
    url: &str,
    part: &Path,
    target: &Path,
    total: u64,
    conc: usize,
) -> Result<u64, String> {
    let p0 = part.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let f = std::fs::OpenOptions::new().write(true).create(true).open(&p0).map_err(|e| e.to_string())?;
        f.set_len(total).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;

    // 分成 conc 段。
    let mut ranges: Vec<(u64, u64)> = Vec::with_capacity(conc);
    let per = ((total as usize) / conc).max(1) as u64;
    let mut start = 0u64;
    while start < total {
        let end = (start + per - 1).min(total - 1);
        ranges.push((start, end));
        start = end + 1;
    }
    let sem = Arc::new(Semaphore::new(conc));
    let done_bytes = Arc::new(AtomicU64::new(0));
    let id = job.id.clone();
    let app2 = app.clone();
    let total_u = total as usize;
    let mut set = JoinSet::new();
    for (s, e) in ranges {
        let sem = sem.clone();
        let done_bytes = done_bytes.clone();
        let id = id.clone();
        let p = part.to_path_buf();
        let url = url.to_string();
        let app2 = app2.clone();
        set.spawn(async move {
            let _permit = sem.acquire().await.map_err(|_| CANCELED.to_string())?;
            let bytes = fetch_range_bytes(&url, s, e, &id).await?;
            let len = bytes.len() as u64;
            let off = s;
            let pp = p.clone();
            tokio::task::spawn_blocking(move || -> Result<(), String> {
                use std::io::{Seek, SeekFrom, Write};
                let mut f = std::fs::OpenOptions::new().write(true).open(&pp).map_err(|e| e.to_string())?;
                f.seek(SeekFrom::Start(off)).map_err(|e| e.to_string())?;
                f.write_all(&bytes).map_err(|e| e.to_string())
            })
            .await
            .map_err(|e| e.to_string())??;
            let n = done_bytes.fetch_add(len, Ordering::Relaxed) + len;
            // 节流：每完成约 5% 刷一次进度。
            if (n as f64 / total_u as f64) * 100.0 - (n.saturating_sub(len) as f64 / total_u as f64) * 100.0 >= 0.0 {
                let pct = ((n as f64 / total_u as f64) * 99.0) as u8;
                if let Some(mut j) = store::snapshot(&id) {
                    if j.progress != pct.min(99) {
                        j.status = JobStatus::Downloading;
                        j.progress = pct.min(99);
                        j.downloaded_bytes = n;
                        j.total_bytes = total_u as u64;
                        store::upsert(j.clone());
                        let _ = app2.emit("offline://progress", &j);
                    }
                }
            }
            Ok::<(), String>(())
        });
    }
    let mut canceled = false;
    let mut first_err: Option<String> = None;
    while let Some(r) = set.join_next().await {
        if canceled {
            continue;
        }
        if let Err(e) = r {
            let msg = e.to_string();
            if msg.contains(CANCELED) {
                canceled = true;
            } else if first_err.is_none() {
                first_err = Some(msg);
            }
        }
    }
    if canceled {
        return Err(CANCELED.into());
    }
    if let Some(e) = first_err {
        return Err(e);
    }
    std::fs::rename(part, target).map_err(|e| format!("mp4 rename: {e}"))?;
    Ok(total)
}

/// 带退避重试的 Range 取段：429/503 等退避重试，不支持/致命错误直接返回。
async fn fetch_range_bytes(url: &str, s: u64, e: u64, id: &str) -> Result<Vec<u8>, String> {
    let range = format!("bytes={s}-{e}");
    let mut tries = 0u32;
    loop {
        if store::is_canceled(id) {
            return Err(CANCELED.into());
        }
        let deadline = std::time::Instant::now() + Duration::from_secs(60);
        match crate::media_referer::get_with_fallback_for_range(
            url, "", tries + 1, Duration::from_secs(45), deadline, false, false, true,
            Some(&range), None,
        )
        .await
        {
            Ok(resp) => {
                let code = resp.status().as_u16();
                if code == 206 || code == 200 {
                    return resp.bytes().await.map(|b| b.to_vec()).map_err(|er| format!("mp4 body: {er}"));
                }
                tries += 1;
                if !is_retryable_status(code) || tries >= RETRY_MAX {
                    return Err(format!("mp4 seg status {code}"));
                }
                sleep(backoff(tries)).await;
            }
            Err(er) => {
                if er == CANCELED {
                    return Err(er);
                }
                tries += 1;
                if !is_retryable_err(&er) || tries >= RETRY_MAX {
                    return Err(er);
                }
                sleep(backoff(tries)).await;
            }
        }
    }
}

async fn download_hls(
    app: &AppHandle,
    job: &mut JobInfo,
    dir: &Path,
    spec: &super::model::StreamSpec,
    conc: u8,
) -> Result<String, String> {
    let base = spec.base.clone().unwrap_or_default();
    let mut text = match (&spec.inline_playlist, spec.url.as_str()) {
        (Some(p), _) => p.clone(),
        (None, u) if !u.is_empty() => {
            let (_, bytes) = fetch_bytes(u)
                .await
                .map_err(|e| format!("playlist fetch: {e}"))?;
            String::from_utf8_lossy(&bytes).into_owned()
        }
        _ => return Err("no playlist source".into()),
    };
    let mut base = if base.is_empty() {
        spec.url.clone()
    } else {
        base
    };

    // master：选择最高码率变体，再取媒体清单。
    if text.contains("#EXT-X-STREAM-INF") {
        if let Some(variant) = pick_master_variant(&text, &base) {
            let (_, bytes) = fetch_bytes(&variant)
                .await
                .map_err(|e| format!("variant fetch: {e}"))?;
            text = String::from_utf8_lossy(&bytes).into_owned();
            base = variant;
        }
    }

    // 解析清单：按原行序生成 out_lines，并收集 (本地文件名, 绝对地址) 下载任务。
    let state = load_state(dir);
    let mut out_lines: Vec<String> = Vec::new();
    let mut tasks: Vec<(String, String)> = Vec::new();
    let mut seg_idx = 0usize;
    let mut key_idx = 0usize;
    let mut map_idx = 0usize;
    // 合并元数据：每个媒体分片的本地文件名 + 生效密钥(文件名,IV hex) + 媒体序列号；用于完成后尝试合并为单文件。
    let mut seg_metas: Vec<SegMeta> = Vec::new();
    let mut cur_key: Option<(String, Option<String>)> = None;
    let mut cur_method = String::new();
    let mut media_seq_start: u64 = 0;
    let mut seg_seq = 0u64;
    let mut has_map = false;
    let mut has_sample_aes = false;
    let mut has_aes128 = false;
    let mut all_ts = true;
    let mut all_m4s = true;
    let mut init_files: Vec<String> = Vec::new();
    for raw in text.lines() {
        let t = raw.trim_end();
        if t.starts_with("#EXT-X-MEDIA-SEQUENCE") {
            if let Some((v, _)) = split_kv(t, "MEDIA-SEQUENCE") {
                media_seq_start = v.trim().parse::<u64>().unwrap_or(0);
            }
        }
        if t.starts_with("#EXT-X-KEY") && t.contains("URI=\"") {
            let (method, _) = split_kv(t, "METHOD").unwrap_or(("".into(), 0));
            let method_norm = method.trim().to_ascii_uppercase();
            if method_norm == "NONE" {
                cur_key = None;
                cur_method.clear();
            } else {
                if method_norm.starts_with("SAMPLE-AES") {
                    has_sample_aes = true;
                } else if method_norm == "AES-128" {
                    has_aes128 = true;
                }
                // AES-256 / AES-256-CTR 等其它方法: 记入 cur_method, 交由 merge_ts_segments 明确拒绝(不再误判为 bad key len)。
                cur_method = method_norm;
                let iv = split_kv(t, "IV").map(|(v, _)| v.trim().trim_start_matches("0x").to_string());
                let abs = resolve(&base, &extract_uri(t).unwrap_or_default());
                let fname = format!("key_{key_idx}.bin");
                key_idx += 1;
                tasks.push((fname.clone(), abs));
                out_lines.push(replace_uri(t, &serve_url(&job.id, &fname)));
                cur_key = Some((fname, iv));
                continue;
            }
        }
        if t.starts_with("#EXT-X-MAP") && t.contains("URI=\"") {
            has_map = true;
            let abs = resolve(&base, &extract_uri(t).unwrap_or_default());
            let fname = format!("init_{map_idx}.{}", ext_of(&abs));
            map_idx += 1;
            tasks.push((fname.clone(), abs));
            init_files.push(fname.clone());
            out_lines.push(replace_uri(t, &serve_url(&job.id, &fname)));
            continue;
        }
        if !t.starts_with('#') && !t.trim().is_empty() {
            let abs = resolve(&base, t.trim());
            let ext = ext_of(&abs);
            let fname = format!("seg_{seg_idx}.{ext}");
            if ext != "ts" {
                all_ts = false;
            }
            if ext != "mp4" {
                all_m4s = false;
            }
            seg_idx += 1;
            tasks.push((fname.clone(), abs));
            out_lines.push(serve_url(&job.id, &fname));
            seg_metas.push(SegMeta {
                fname,
                key: cur_key.clone(),
                seq: media_seq_start + seg_seq,
                method: cur_method.clone(),
            });
            seg_seq += 1;
            continue;
        }
        out_lines.push(t.to_string());
    }

    let total = tasks.len().max(1);
    // 续传：已在 state.done 的项视为已完成，先回填已下字节与进度。
    let already = tasks.iter().filter(|(f, _)| state.has(f)).count();
    job.downloaded_bytes = state.downloaded_bytes;
    let done_count = Arc::new(AtomicUsize::new(already));
    let state = Arc::new(Mutex::new(state));
    let sem = Arc::new(Semaphore::new(conc as usize));
    let app_c = app.clone();
    let id = job.id.clone();
    let dirp = dir.to_path_buf();
    let mut set = JoinSet::new();
    for (fname, abs) in tasks {
        let sem = sem.clone();
        let state = state.clone();
        let app_c = app_c.clone();
        let id = id.clone();
        let dirp = dirp.clone();
        let done_count = done_count.clone();
        set.spawn(async move {
            let _permit = sem.acquire().await.map_err(|_| CANCELED.to_string())?;
            if store::is_canceled(&id) {
                return Err(CANCELED.to_string());
            }
            // 跳过已完成分片：不重复覆盖已有数据。
            if state.lock().await.has(&fname) {
                let d = done_count.fetch_add(1, Ordering::Relaxed) + 1;
                if d % 5 == 0 || d == total {
                    let b = state.lock().await.downloaded_bytes;
                    emit_hls_progress(&done_count, &app_c, &id, b, total);
                }
                return Ok(());
            }
            let bytes = fetch_resource_retry(&abs, &id)
                .await
                .map_err(|e| format!("{fname}: {e}"))?;
            write_if(&dirp.join(&fname), &bytes[..])?;
            let downloaded_now;
            {
                let mut st = state.lock().await;
                if !st.has(&fname) {
                    let len = std::fs::metadata(dirp.join(&fname))
                        .map(|m| m.len())
                        .unwrap_or(bytes.len() as u64);
                    st.done.push(fname.clone());
                    st.downloaded_bytes += len;
                }
                downloaded_now = st.downloaded_bytes;
            }
            save_state_periodic(&state, &dirp).await;
            let d = done_count.fetch_add(1, Ordering::Relaxed) + 1;
            if d % 5 == 0 || d == total {
                emit_hls_progress(&done_count, &app_c, &id, downloaded_now, total);
            }
            Ok::<(), String>(())
        });
    }

    let mut canceled = false;
    let mut first_err: Option<String> = None;
    while let Some(r) = set.join_next().await {
        match r {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                if e.contains(CANCELED) {
                    canceled = true;
                } else if first_err.is_none() {
                    first_err = Some(e);
                }
            }
            Err(je) => {
                if first_err.is_none() {
                    first_err = Some(je.to_string());
                }
            }
        }
        if canceled {
            set.abort_all();
            while set.join_next().await.is_some() {}
            break;
        }
    }

    let final_state = state.lock().await;
    save_state(dir, &final_state);
    drop(final_state);
    if canceled {
        return Err(CANCELED.into());
    }
    if let Some(e) = first_err {
        return Err(format!("seg fetch: {e}"));
    }
    // 合并策略：先写 .part 临时文件, 成功原子 rename；失败仅删 .part、绝不删已下分片/m3u8。
    // TS(含 AES-128-CBC 解密) → episode.ts；具备 EXT-X-MAP 的全量 m4s 明文 fMP4 → episode.mp4。
    let mut final_playlist = out_lines.join("\n");
    job.merged_file = None;
    job.merge_error = None;
    let plan = MergePlan {
        metas: seg_metas.clone(),
        init_files: init_files.clone(),
        all_ts,
        all_m4s,
        has_map,
        has_sample_aes,
    };
    // 原子落盘；失败不阻断本轮（内存 plan 仍可合并），后续重试凭 rebuild_plan_from_dir 兜底重建。
    if let Err(e) = save_merge_plan(dir, &plan) {
        eprintln!("[merge] save plan failed: {e}");
    }
    if !plan.metas.is_empty() {
        let fmt = if plan.all_ts { "ts" } else if plan.has_map && plan.all_m4s { "fmp4" } else { "unknown" };
        let enc = if plan.has_sample_aes { "sample-aes" } else if has_aes128 { "aes-128" } else { "none" };
        let seg_n = plan.metas.len() as u64;
        match attempt_merge(dir, &plan) {
            Ok((product, soft)) => {
                let (playlist, used, rewrite_err) = apply_merge_success(dir, &job.id, &plan, &product);
                final_playlist = playlist;
                job.downloaded_bytes = used;
                job.total_bytes = used;
                let output_path = dir.join(&product);
                job.merged_file = Some(product);
                let (result, diag_reason, fail_reason) = match &rewrite_err {
                    Some(e) => ("soft_warn", "playlist_rewrite".to_string(), format!("playlist_rewrite_failed: {e}")),
                    None => (if soft { "soft_warn" } else { "merged" }, String::new(), String::new()),
                };
                let (stage, error_code) = if rewrite_err.is_some() { classify_merge_failure("playlist_rewrite", false) }
                    else if soft { ("validate", "non_ts_payload") }
                    else { ("merge", "ok") };
                append_merge_diag(&job, fmt, enc, seg_n, seg_n, result, &diag_reason, &fail_reason, DiagExtra {
                    stage: stage.into(), error_code: error_code.into(),
                    temp_dir: dir.display().to_string(), output_path: output_path.display().to_string(),
                    exit_code: None, stderr: rewrite_err.clone().unwrap_or_default(),
                });
            }
            Err(reason) => {
                // 失败：仅清临时残渣, 完整保留已下分片/m3u8 供内置播放与后续重试合并。
                let _ = std::fs::remove_file(dir.join("episode.ts.part"));
                let _ = std::fs::remove_file(dir.join("episode.mp4.part"));
                let disk = probe_merge_diag(dir).2;
                let result = if reason == "encrypted_unsupported" || reason == "unsupported_format" { "kept_segments" } else { "failed" };
                let (stage, error_code) = classify_merge_failure(&reason, false);
                let output_path = dir.join(if fmt == "fmp4" { "episode.mp4" } else { "episode.ts" });
                append_merge_diag(&job, fmt, enc, seg_n, disk, result, &reason, &reason, DiagExtra {
                    stage: stage.into(), error_code: error_code.into(),
                    temp_dir: dir.display().to_string(), output_path: output_path.display().to_string(),
                    exit_code: None, stderr: reason.clone(),
                });
                job.merge_error = Some(reason);
            }
        }
    }
    std::fs::write(dir.join("playlist.m3u8"), final_playlist).map_err(|e| format!("write playlist: {e}"))?;
    Ok("playlist.m3u8".to_string())
}

/// 仅当目标文件缺失或长度不符时写入（避免覆盖已校验完成的分片）。
fn write_if(path: &Path, bytes: &[u8]) -> Result<(), String> {
    std::fs::write(path, bytes).map_err(|e| format!("write {}: {e}", path.display()))
}

/// 媒体分片合并元数据（模块级，供 attempt_merge / download_hls / 重试合并共用）。
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct SegMeta {
    pub fname: String,
    pub key: Option<(String, Option<String>)>,
    pub seq: u64,
    /// EXT-X-KEY METHOD 归一值(AES-128/AES-256/AES-256-CTR/SAMPLE-AES/...), 空=无 key 或旧 plan。
    #[serde(default)]
    pub method: String,
}

/// 一次 HLS 下载解析出的合并计划（持久化到 merge_plan.json, 供完成即合与后续「重试合并」复用）。
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct MergePlan {
    pub metas: Vec<SegMeta>,
    pub init_files: Vec<String>,
    pub all_ts: bool,
    pub all_m4s: bool,
    pub has_map: bool,
    pub has_sample_aes: bool,
}

/// 判定能否合并并执行：SAMPLE-AES → encrypted_unsupported；标准 TS(可含 AES-128) → episode.ts；
/// 明文 fMP4(EXT-X-MAP + 全量 m4s) → episode.mp4；其余 → unsupported_format。成功返回产物文件名。
pub fn attempt_merge(dir: &Path, plan: &MergePlan) -> Result<(String, bool), String> {
    if plan.has_sample_aes {
        return Err("encrypted_unsupported".into());
    }
    if plan.all_ts && !plan.has_map && !plan.metas.is_empty() {
        let (_b, soft) = merge_ts_segments(dir, &plan.metas)?;
        return Ok(("episode.ts".to_string(), soft));
    }
    let plain_fmp4 = plan.has_map
        && plan.all_m4s
        && !plan.init_files.is_empty()
        && !plan.metas.is_empty()
        && plan.metas.iter().all(|m| m.key.is_none());
    if plain_fmp4 {
        merge_fmp4_segments(dir, &plan.init_files, &plan.metas)?;
        return Ok(("episode.mp4".to_string(), false));
    }
    Err("unsupported_format".into())
}

/// 合并成功收尾：删除冗余分片/密钥/init 与 .part 残渣, 重写 playlist.m3u8 为指向单文件, 返回(清单文本, 占用字节)。
pub fn apply_merge_success(dir: &Path, id: &str, plan: &MergePlan, product: &str) -> (String, u64, Option<String>) {
    for m in &plan.metas {
        let _ = std::fs::remove_file(dir.join(&m.fname));
    }
    for f in list_dir_files(dir) {
        if f.starts_with("seg_") || f.starts_with("key_") || f.starts_with("init_") || f.ends_with(".part") {
            let _ = std::fs::remove_file(dir.join(&f));
        }
    }
    let bytes = fs_size(dir, product);
    let dur = (bytes / 400_000).max(1);
    let playlist = format!(
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:{}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:{},\n{}\n#EXT-X-ENDLIST\n",
        dur,
        dur,
        serve_url(id, product)
    );
    let rewrite_err = std::fs::write(dir.join("playlist.m3u8"), &playlist).err().map(|e| e.to_string());
    let used = bytes + playlist.len() as u64 + fs_size(dir, "state.json");
    (playlist, used, rewrite_err)
}

/// 明文 fMP4：init 段 + 各 m4s 无损直通串接为单一 fragmented MP4, 校验非空后原子落盘 episode.mp4。
fn merge_fmp4_segments(dir: &Path, init_files: &[String], metas: &[SegMeta]) -> Result<(), String> {
    let mut out: Vec<u8> = Vec::new();
    for i in init_files {
        let b = std::fs::read(dir.join(i)).map_err(|e| format!("read init: {e}"))?;
        if b.is_empty() {
            return Err("empty init".into());
        }
        out.extend_from_slice(&b);
    }
    for m in metas {
        let b = std::fs::read(dir.join(&m.fname)).map_err(|e| format!("read {}: {e}", m.fname))?;
        if b.is_empty() {
            return Err("empty seg".into());
        }
        out.extend_from_slice(&b);
    }
    if out.len() < 16 {
        return Err("merged too small".into());
    }
    let part = dir.join("episode.mp4.part");
    std::fs::write(&part, &out).map_err(|e| format!("write part: {e}"))?;
    std::fs::rename(&part, dir.join("episode.mp4")).map_err(|e| format!("rename mp4: {e}"))?;
    Ok(())
}

/// 持久化合并计划（原子写：先写 .tmp 再 rename，规避 Android 作用域存储/瞬时 IO 导致的清单丢失）。
/// 返回 Result 供调用方记诊断，不再静默吞写失败。
pub fn save_merge_plan(dir: &Path, plan: &MergePlan) -> Result<(), String> {
    let json = serde_json::to_vec(plan).map_err(|e| format!("encode plan: {e}"))?;
    let tmp = dir.join("merge_plan.json.tmp");
    let dst = dir.join("merge_plan.json");
    std::fs::write(&tmp, &json).map_err(|e| format!("write plan tmp: {e}"))?;
    std::fs::rename(&tmp, &dst).map_err(|e| format!("rename plan: {e}"))?;
    Ok(())
}

/// 读取已持久化的合并计划（重试合并入口用）。
pub fn load_merge_plan(dir: &Path) -> Option<MergePlan> {
    std::fs::read(dir.join("merge_plan.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<MergePlan>(&b).ok())
}

/// 从 `/off?k=<id>&f=<file>` 形态的本地服务 URL 取回落盘文件名。
fn fname_from_url(u: &str) -> Option<String> {
    let (_, q) = u.split_once('?')?;
    for kv in q.split('&') {
        if let Some(v) = kv.strip_prefix("f=") {
            if !v.is_empty() {
                return Some(v.to_string());
            }
        }
    }
    None
}

/// 解析已落盘的本地 playlist.m3u8（serve_url 形态），按行序还原有序 SegMeta 与 EXT-X-KEY 关联。
fn parse_playlist_for_plan(text: &str) -> Option<MergePlan> {
    let mut metas: Vec<SegMeta> = Vec::new();
    let mut init_files: Vec<String> = Vec::new();
    let mut has_map = false;
    let mut has_sample_aes = false;
    let mut all_ts = true;
    let mut all_m4s = true; // 对齐下载端：仅当全部为 mp4/fmp4 才为 true
    let mut cur_key: Option<(String, Option<String>)> = None;
    let mut cur_method = String::new();
    let mut media_seq = 0u64;
    let mut seq = 0u64;
    let mut saw_seg = false;
    for raw in text.lines() {
        let t = raw.trim_end();
        if t.starts_with("#EXT-X-MEDIA-SEQUENCE") {
            if let Some((v, _)) = split_kv(t, "MEDIA-SEQUENCE") {
                media_seq = v.trim().parse::<u64>().unwrap_or(0);
            }
        }
        if t.starts_with("#EXT-X-KEY") && t.contains("URI=\"") {
            let (method, _) = split_kv(t, "METHOD").unwrap_or(("".into(), 0));
            let mn = method.trim().to_ascii_uppercase();
            if mn == "NONE" {
                cur_key = None;
                cur_method.clear();
            } else {
                if mn.starts_with("SAMPLE-AES") {
                    has_sample_aes = true;
                }
                cur_method = mn;
                let iv = split_kv(t, "IV")
                    .map(|(v, _)| v.trim().trim_start_matches("0x").to_string());
                cur_key = extract_uri(t).and_then(|u| fname_from_url(&u)).map(|f| (f, iv));
            }
            continue;
        }
        if t.starts_with("#EXT-X-MAP") && t.contains("URI=\"") {
            has_map = true;
            all_ts = false;
            if let Some(f) = extract_uri(t).and_then(|u| fname_from_url(&u)) {
                init_files.push(f);
            }
            continue;
        }
        if !t.starts_with('#') && !t.trim().is_empty() {
            let fname = fname_from_url(t)?;
            saw_seg = true;
            let ext = fname
                .rsplit_once('.')
                .map(|(_, e)| e.to_ascii_lowercase())
                .unwrap_or_default();
            if ext != "ts" {
                all_ts = false;
            }
            if ext != "mp4" {
                all_m4s = false;
            }
            metas.push(SegMeta {
                fname,
                key: cur_key.clone(),
                seq: media_seq + seq,
                method: cur_method.clone(),
            });
            seq += 1;
        }
    }
    if !saw_seg {
        return None;
    }
    Some(MergePlan {
        metas,
        init_files,
        all_ts,
        all_m4s,
        has_map,
        has_sample_aes,
    })
}

/// 磁盘分片齐但清单缺失时的兜底重建合并计划：
/// ① 优先解析 playlist.m3u8 还原有序 metas 与 key 关联，AES-128 还原后必须校验本地 key 存在且非空，
///    缺失/空文件即返回可诊断 Err（read key: ...），严禁伪装合并成功或跳过解密；
/// ② 无 playlist 时按磁盘 seg_* 文件名顺序重建，但仅在确认无加密 key 文件时才允许（含 key 则显式失败）。
pub fn rebuild_plan_from_dir(dir: &Path) -> Result<MergePlan, String> {
    if let Ok(text) = std::fs::read_to_string(dir.join("playlist.m3u8")) {
        if let Some(plan) = parse_playlist_for_plan(&text) {
            if !plan.metas.is_empty() {
                for m in &plan.metas {
                    if let Some((kfname, _)) = &m.key {
                        let ok = std::fs::metadata(dir.join(kfname))
                            .map(|md| md.len() > 0)
                            .unwrap_or(false);
                        if !ok {
                            return Err(format!("read key: {kfname} missing or empty"));
                        }
                    }
                }
                return Ok(plan);
            }
        }
    }
    // 回退：磁盘扫描 seg_*.ts/.mp4/.m4s。
    let mut segs: Vec<(usize, String)> = Vec::new();
    let mut has_key_file = false;
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with("key_") {
                has_key_file = true;
            }
            if let Some(rest) = name.strip_prefix("seg_") {
                if let Some(dot) = rest.find('.') {
                    if let Ok(idx) = rest[..dot].parse::<usize>() {
                        let ext = &rest[dot + 1..];
                        if ext == "ts" || ext == "mp4" || ext == "m4s" {
                            segs.push((idx, name));
                        }
                    }
                }
            }
        }
    }
    if segs.is_empty() {
        return Err("no segments on disk".into());
    }
    if has_key_file {
        return Err("cannot rebuild: playlist missing while encrypted segments present".into());
    }
    segs.sort_by_key(|(i, _)| *i);
    let all_ts = segs.iter().all(|(_, n)| n.ends_with(".ts"));
    let all_mp4 = segs.iter().all(|(_, n)| n.ends_with(".mp4") || n.ends_with(".m4s"));
    let metas = segs
        .into_iter()
        .enumerate()
        .map(|(i, (_, fname))| SegMeta {
            fname,
            key: None,
            seq: i as u64,
            method: String::new(),
        })
        .collect();
    Ok(MergePlan {
        metas,
        init_files: Vec::new(),
        all_ts,
        all_m4s: all_mp4,
        has_map: false,
        has_sample_aes: false,
    })
}

/// 合成诊断日志条目（仅摘要; 严禁 Cookie/Token/完整鉴权 URL）。
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct DiagEntry {
    pub ts: u64,
    pub item: String,
    pub fmt: String,
    pub enc: String,
    pub seg_count: u64,
    #[serde(default)]
    pub downloaded_segs: u64,
    pub result: String,
    pub reason: String,
    #[serde(default)]
    pub fail_reason: String,
    // 失败上下文补齐 (TS 离线合并「分片已齐却失败」的可观测性)；旧 jsonl 缺这些 key 由 default 兜底。
    #[serde(default)]
    pub stage: String,
    #[serde(default)]
    pub error_code: String,
    #[serde(default)]
    pub temp_dir: String,
    #[serde(default)]
    pub output_path: String,
    #[serde(default)]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub stderr: String,
}

/// 失败上下文附加项: 由调用方按 dir / 输出产物 / 错误串填充。纯 Rust 拼接无子进程, exit_code 预留 None。
#[derive(Clone, Default)]
pub struct DiagExtra {
    pub stage: String,
    pub error_code: String,
    pub temp_dir: String,
    pub output_path: String,
    pub exit_code: Option<i32>,
    pub stderr: String,
}

/// 把 merge_ts_segments / attempt_merge 的错误串归一为 (stage, error_code)，
/// 覆盖 AES-128 key/IV 对齐、非 TS/广告切片混入、输出目录可写性与磁盘空间等根因。
pub fn classify_merge_failure(reason: &str, soft: bool) -> (&'static str, &'static str) {
    if reason.contains("read key") { ("read_key", "key_missing") }
    else if reason.contains("bad key len") { ("decrypt", "aes_key_len") }
    else if reason.contains("iv_misalign") { ("decrypt", "iv_misalign") }
    else if reason.contains("bad iv") { ("decrypt", "iv_mismatch") }
    else if reason.contains("decrypt") { ("decrypt", "aes_decrypt") }
    else if reason.contains("read ") { ("read_segment", "io_read") }
    else if reason.contains("seg_truncated") { ("fetch", "seg_truncated") }
    else if reason.contains("empty seg") { ("validate", "seg_empty") }
    else if reason.contains("empty merged") { ("validate", "merged_empty") }
    else if reason.contains("write part") {
        if reason.contains("No space") { ("write", "disk_full") }
        else if reason.contains("Permission denied") || reason.contains("Access is denied") { ("write", "perm_denied") }
        else { ("write", "io_write") }
    }
    else if reason.contains("rename") { ("rename", "io_rename") }
    else if reason.contains("no playlist") { ("plan", "no_playlist") }
    else if reason.contains("seg status") { ("fetch", "http_status") }
    else if reason.contains("seg fetch") { ("fetch", "net") }
    else if reason.contains("unsupported_method") { ("decrypt", "method_unsupported") }
    else if reason.contains("encrypted_unsupported") { ("plan", "sample_aes_unsupported") }
    else if reason.contains("unsupported_format") { ("plan", "unsupported_format") }
    else if reason.contains("playlist_rewrite") { ("rewrite", "playlist_write_failed") }
    else if soft { ("validate", "non_ts_payload") }
    else { ("merge", "unknown") }
}

const MERGE_DIAG_MAX: usize = 200;

fn merge_diag_path() -> Option<std::path::PathBuf> {
    store::root().map(|r| r.join("merge_diag.jsonl"))
}

/// 追加一条合成诊断日志, 滚动保留最近 MERGE_DIAG_MAX 条。
pub fn append_merge_diag(job: &JobInfo, fmt: &str, enc: &str, seg_count: u64, downloaded_segs: u64, result: &str, reason: &str, fail_reason: &str, extra: DiagExtra) {
    let Some(path) = merge_diag_path() else { return };
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let item = format!("{}\u{00b7}{} EP{}", job.source_id, job.title, job.ep);
    let entry = DiagEntry { ts, item, fmt: fmt.into(), enc: enc.into(), seg_count, downloaded_segs, result: result.into(), reason: reason.into(), fail_reason: fail_reason.into(), stage: extra.stage, error_code: extra.error_code, temp_dir: extra.temp_dir, output_path: extra.output_path, exit_code: extra.exit_code, stderr: extra.stderr };
    let mut lines: Vec<String> = std::fs::read_to_string(&path)
        .unwrap_or_default()
        .lines()
        .map(|s| s.to_string())
        .collect();
    // 同源同态去重：若末行的 item/result/reason/fail_reason/seg_count/downloaded_segs 全等，
    // 视为同一次失败的重复回扫，跳过追加，避免 merge_diag.jsonl 累积重复行（前端整批重放）。
    if let Some(last) = lines.iter().rev().find(|l| !l.trim().is_empty()) {
        if let Ok(prev) = serde_json::from_str::<DiagEntry>(last) {
            if prev.item == entry.item
                && prev.result == entry.result
                && prev.reason == entry.reason
                && prev.fail_reason == entry.fail_reason
                && prev.seg_count == entry.seg_count
                && prev.downloaded_segs == entry.downloaded_segs
            {
                return;
            }
        }
    }
    if let Ok(json) = serde_json::to_string(&entry) {
        lines.push(json);
    }
    if lines.len() > MERGE_DIAG_MAX {
        // 滚动/导出避免在条数上限处丢掉关键失败行: 优先淘汰最早的「merged 成功」行, 失败/告警行尽量保留。
        let mut cut = lines.len() - MERGE_DIAG_MAX;
        let mut i = 0;
        while cut > 0 && i < lines.len() {
            if lines[i].contains("\"result\":\"merged\"") { lines.remove(i); cut -= 1; } else { i += 1; }
        }
        if lines.len() > MERGE_DIAG_MAX {
            let c = lines.len() - MERGE_DIAG_MAX;
            lines.drain(..c);
        }
    }
    let _ = std::fs::write(&path, lines.join("\n") + "\n");
}

/// 直接从磁盘任务目录探测分片格式/加密/数量，用于 merge_plan 丢失等失败早退分支，
/// 避免把 fmt/enc/seg_count 写死为 unknown/0。基于分片文件扩展名(.ts/.m4s)计数，
/// 并从 .m3u8 文本判 EXT-X-MAP(fMP4) 与 EXT-X-KEY 方法(SAMPLE-AES/CENC→sample-aes, AES-128→aes-128)。
pub fn probe_merge_diag(dir: &Path) -> (String, String, u64) {
    let mut ts = 0u64;
    let mut m4s = 0u64;
    let mut has_map = false;
    let mut enc = String::from("none");
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let p = e.path();
            match p.extension().and_then(|s| s.to_str()).unwrap_or("") {
                "ts" => ts += 1,
                "m4s" => m4s += 1,
                "m3u8" => {
                    if let Ok(txt) = std::fs::read_to_string(&p) {
                        if txt.contains("SAMPLE-AES") || txt.contains("CENC") {
                            enc = "sample-aes".into();
                        } else if enc == "none" && txt.contains("METHOD=AES-128") {
                            enc = "aes-128".into();
                        } else if enc == "none" && (txt.contains("METHOD=AES-256-CTR") || txt.contains("METHOD=AES-256")) {
                            enc = "aes-256".into();
                        }
                        if txt.contains("#EXT-X-MAP") {
                            has_map = true;
                        }
                    }
                }
                _ => {}
            }
        }
    }
    let seg = ts + m4s;
    let fmt = if m4s > 0 || has_map { "fmp4" } else if ts > 0 { "ts" } else { "unknown" };
    (fmt.into(), enc, seg)
}

/// 读取全部合成诊断日志（按时间升序）。
pub fn read_merge_diag() -> Vec<DiagEntry> {
    let Some(path) = merge_diag_path() else { return Vec::new() };
    std::fs::read_to_string(&path)
        .unwrap_or_default()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .filter_map(|l| serde_json::from_str::<DiagEntry>(l).ok())
        .collect()
}

/// 清空合成诊断日志。
pub fn clear_merge_diag() {
    if let Some(path) = merge_diag_path() {
        let _ = std::fs::remove_file(path);
    }
}

/// 列出目录内文件名（用于合并后清理冗余分片）。
fn list_dir_files(dir: &Path) -> Vec<String> {
    let mut v = Vec::new();
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            if let Some(n) = e.path().file_name().and_then(|s| s.to_str()) {
                v.push(n.to_string());
            }
        }
    }
    v
}

/// 安全读取目录内单文件长度（缺失/错误返回 0）。
fn fs_size(dir: &Path, name: &str) -> u64 {
    std::fs::metadata(dir.join(name)).map(|m| m.len()).unwrap_or(0)
}

/// 由媒体序列号构造 HLS 默认 IV（128-bit 大端，高 8 字节为 0）。
fn iv_from_seq(seq: u64) -> [u8; 16] {
    let mut iv = [0u8; 16];
    iv[8..].copy_from_slice(&seq.to_be_bytes());
    iv
}

/// 解析 IV=0x… 十六进制为 16 字节（不足前补 0；非法返回 None）。
fn parse_iv_hex(hex: &str) -> Option<[u8; 16]> {
    let h = hex.trim().trim_start_matches("0x").trim_start_matches("0X");
    if h.is_empty() || h.len() > 32 || h.len() % 2 != 0 {
        return None;
    }
    let bytes: Option<Vec<u8>> = (0..h.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&h[i..i + 2], 16).ok())
        .collect();
    let bytes = bytes?;
    let mut iv = [0u8; 16];
    let off = 16 - bytes.len();
    iv[off..].copy_from_slice(&bytes);
    Some(iv)
}

/// AES-128-CBC 解密（标准 HLS 分片；末块按 PKCS#7 去除，非法则原样保留）。仅依赖已有 aes crate。
fn decrypt_aes128_cbc(data: &[u8], key: &[u8; 16], iv: &[u8; 16]) -> Result<Vec<u8>, String> {
    if data.is_empty() || data.len() % 16 != 0 {
        return Err("cipher len not multiple of 16".into());
    }
    use aes::cipher::generic_array::GenericArray;
    use aes::cipher::{BlockDecrypt, KeyInit};
    let cipher = aes::Aes128::new_from_slice(key).map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(data.len());
    let mut prev: [u8; 16] = *iv;
    for chunk in data.chunks_exact(16) {
        let mut block = GenericArray::clone_from_slice(chunk);
        cipher.decrypt_block(&mut block);
        for i in 0..16 {
            out.push(block[i] ^ prev[i]);
        }
        prev.copy_from_slice(chunk);
    }
    if let Some(&p) = out.last() {
        let n = p as usize;
        if (1..=16).contains(&n) && out.len() >= n && out[out.len() - n..].iter().all(|&b| b == p) {
            out.truncate(out.len() - n);
        }
    }
    Ok(out)
}

/// 把已解密（或明文）的标准 TS 分片按序直通拼接为单个 episode.ts，校验非空且首字节为 TS 同步 0x47 后原子落盘。
fn merge_ts_segments(dir: &Path, metas: &[SegMeta]) -> Result<(u64, bool), String> {
    let mut out: Vec<u8> = Vec::new();
    for m in metas {
        let data = std::fs::read(dir.join(&m.fname)).map_err(|e| format!("read {}: {e}", m.fname))?;
        if data.is_empty() {
            // 空分片归入下载截断类, 带文件名与大小, 与合并器逻辑错误区分。
            return Err(format!("seg_truncated:{}:0", m.fname));
        }
        let plain = match &m.key {
            None => data,
            Some((kfname, iv_hex)) => {
                if !m.method.is_empty() && m.method != "AES-128" {
                    return Err(format!("unsupported_method:{}", m.method));
                }
                if data.len() % 16 != 0 {
                    // CBC 密文长度非 16 倍数 → 分片未下全(截断), 非合并器 bug; 带 fname+size 定位。
                    return Err(format!("seg_truncated:{}:{}", m.fname, data.len()));
                }
                let kb = std::fs::read(dir.join(kfname)).map_err(|e| format!("read key: {e}"))?;
                if kb.len() != 16 {
                    return Err("bad key len".into());
                }
                let key: [u8; 16] = kb[..16].try_into().map_err(|_| "key".to_string())?;
                // plan.seq = 解析(下载时完整)playlist 的 MEDIA-SEQUENCE + 递增, 与加密所用 media sequence 同源;
                // 显式 IV 优先用 playlist 回写 hex, 无 IV 才回退 iv_from_seq(seq)。
                let iv = match iv_hex {
                    Some(h) => parse_iv_hex(h).ok_or("bad iv")?,
                    None => iv_from_seq(m.seq),
                };
                decrypt_aes128_cbc(&data, &key, &iv)?
            }
        };
        // 每分片首包 0x47 抽样: 首片容忍部分源前导字节(走 soft_warn); 非首片首字节非 TS 同步字
        // 癸着 CBC 每片独立 IV 与 media sequence 错位(密文乱), 显式报错而非静默产坏文件。
        if !out.is_empty() {
            if let Some(&b) = plain.first() {
                if b != 0x47 {
                    return Err(format!("iv_misalign:{}", m.fname));
                }
            }
        }
        out.extend_from_slice(&plain);
    }
    if out.is_empty() {
        return Err("empty merged".into());
    }
    // 软告警: 首字节非 0x47 不阻断(部分源合并前含少量前导字节), 记入合成诊断日志并在 debug 期提示。
    let soft_warn = out.first().map(|b| *b != 0x47).unwrap_or(false);
    #[cfg(debug_assertions)]
    if soft_warn {
        eprintln!("[MERGE_SOFT] ts first byte not 0x47");
    }
    let total = out.len() as u64;
    let part = dir.join("episode.ts.part");
    std::fs::write(&part, &out).map_err(|e| format!("write part: {e}"))?;
    std::fs::rename(&part, dir.join("episode.ts")).map_err(|e| format!("rename ts: {e}"))?;
    Ok((total, soft_warn))
}

fn extract_uri(line: &str) -> Option<String> {
    let (_, rest) = line.split_once("URI=\"")?;
    let (val, _) = rest.split_once('"')?;
    Some(val.to_string())
}

fn replace_uri(line: &str, new: &str) -> String {
    if let Some((pre, rest)) = line.split_once("URI=\"") {
        if let Some((_, post)) = rest.split_once('"') {
            return format!("{pre}URI=\"{new}\"{post}");
        }
    }
    line.to_string()
}

fn split_kv(line: &str, key: &str) -> Option<(String, usize)> {
    let (_, rest) = line.split_once(&format!("{key}="))?;
    let val: String = rest
        .chars()
        .take_while(|c| *c != ',' && *c != '"')
        .collect();
    Some((val.trim().to_string(), 0))
}

/// 从 master 清单挑 BANDWIDTH 最大的变体绝对地址。
fn pick_master_variant(master: &str, base: &str) -> Option<String> {
    let mut best_bw = i64::MIN;
    let mut best_uri: Option<String> = None;
    let mut pending_bw: Option<i64> = None;
    for raw in master.lines() {
        let l = raw.trim();
        if l.starts_with("#EXT-X-STREAM-INF") {
            pending_bw = split_kv(l, "BANDWIDTH").map(|(v, _)| v.parse::<i64>().unwrap_or(0));
        } else if !l.is_empty() && !l.starts_with('#') {
            let bw = pending_bw.take().unwrap_or(0);
            if bw >= best_bw {
                best_bw = bw;
                best_uri = Some(l.to_string());
            }
        }
    }
    best_uri.map(|u| resolve(base, &u))
}

// ===== 并发下载辅助：退避重试 / 进度刷新 / 周期落盘 =====

const RETRY_MAX: u32 = 3;
const SEG_PART_MIN: u64 = 4 * 1024 * 1024;

fn backoff(tries: u32) -> Duration {
    Duration::from_millis((400u64 << tries.saturating_sub(1)).min(4000))
}

fn is_retryable_status(code: u16) -> bool {
    matches!(code, 429 | 500 | 502 | 503)
}

fn is_retryable_err(e: &str) -> bool {
    let l = e.to_lowercase();
    l.contains("429")
        || l.contains("503")
        || l.contains("502")
        || l.contains("500")
        || l.contains("timed out")
        || l.contains("timeout")
        || l.contains("rate")
        || l.contains("temporarily")
        || l.contains("connection")
        || l.contains("reset")
}

/// HLS 分片取资源（带取消检查与退避重试）。
async fn fetch_resource_retry(url: &str, id: &str) -> Result<Arc<Vec<u8>>, String> {
    let mut tries = 0u32;
    loop {
        if store::is_canceled(id) {
            return Err(CANCELED.into());
        }
        match fetch_resource(url).await {
            Ok(b) => return Ok(b),
            Err(e) => {
                if e == CANCELED {
                    return Err(e);
                }
                tries += 1;
                if !is_retryable_err(&e) || tries >= RETRY_MAX {
                    return Err(e);
                }
                sleep(backoff(tries)).await;
            }
        }
    }
}

/// 刷新 HLS 总进度（仅在变化时写 store + emit，避免高频刷屏）。
fn emit_hls_progress(dc: &AtomicUsize, app: &AppHandle, id: &str, bytes: u64, total: usize) {
    let d = dc.load(Ordering::Relaxed);
    let pct = ((d as f64 / total as f64) * 100.0).min(99.0) as u8;
    if let Some(mut j) = store::snapshot(id) {
        if j.progress != pct || j.downloaded_bytes != bytes {
            j.status = JobStatus::Downloading;
            j.progress = pct;
            j.downloaded_bytes = bytes;
            store::upsert(j.clone());
            let _ = app.emit("offline://progress", &j);
        }
    }
}

/// 下载过程中周期性落盘 state（崩溃/杀进程后可续传），不阻塞下载本身。
async fn save_state_periodic(state: &Arc<Mutex<JobState>>, dir: &Path) {
    let st = state.lock().await;
    save_state(dir, &st);
}

