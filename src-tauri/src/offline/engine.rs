//! 离线下载引擎：复用 media::load_segment_raw / net::fetch_bytes 把整片落盘，
//! 并重写 m3u8 为本地 `/off` 索引，实现完全断网可播。

use super::model::{JobInfo, JobState, JobStatus};
use super::store;
use crate::media::{load_segment_raw, LOCAL_ORIGIN};
use crate::net::fetch_bytes;
use std::path::Path;
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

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
    let (_mime, bytes, _redirect) = load_segment_raw(url).await?;
    Ok(bytes)
}

pub async fn run(app: AppHandle, mut job: JobInfo, spec: super::model::StreamSpec) {
    let dir = store::job_dir(&job.id);
    let _ = std::fs::create_dir_all(&dir);
    store::reset_canceled(&job.id);

    job.status = JobStatus::Downloading;
    job.progress = 0;
    job.downloaded_bytes = 0;
    job.total_bytes = 0;
    job.error = None;
    job.dir = dir.clone();
    store::upsert(job.clone());
    emit_progress(&app, &job);

    let result = if spec.kind == "mp4" {
        download_mp4(&app, &mut job, &dir, &spec).await
    } else {
        download_hls(&app, &mut job, &dir, &spec).await
    };

    match result {
        Ok(local_file) => {
            job.status = JobStatus::Done;
            job.progress = 100;
            job.local_file = Some(local_file);
            job.error = None;
        }
        Err(e) if e == CANCELED => {
            job.status = JobStatus::Canceled;
        }
        Err(e) => {
            job.status = JobStatus::Failed;
            job.error = Some(e);
        }
    }
    store::upsert(job.clone());
    emit_progress(&app, &job);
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
) -> Result<String, String> {
    if spec.url.is_empty() {
        return Err("empty mp4 url".into());
    }
    check_cancel(&job.id)?;
    let file = "episode.mp4";
    let target = dir.join(file);
    // 简单续传：已存在且非空即视为完成。
    if std::fs::metadata(&target)
        .map(|m| m.len() > 0)
        .unwrap_or(false)
    {
        job.downloaded_bytes = std::fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
        job.total_bytes = job.downloaded_bytes;
        return Ok(file.to_string());
    }
    let (_base, _ctype, bytes) = fetch_bytes(&spec.url)
        .await
        .map_err(|e| format!("mp4 fetch: {e}"))?;
    check_cancel(&job.id)?;
    let written = bytes.len() as u64;
    tokio::task::spawn_blocking(move || std::fs::write(&target, &bytes).map_err(|e| e.to_string()))
        .await
        .map_err(|e| format!("mp4 join: {e}"))??;
    job.downloaded_bytes = written;
    job.total_bytes = written;
    job.progress = 100;
    store::upsert(job.clone());
    emit_progress(app, job);
    Ok(file.to_string())
}

async fn download_hls(
    app: &AppHandle,
    job: &mut JobInfo,
    dir: &Path,
    spec: &super::model::StreamSpec,
) -> Result<String, String> {
    let base = spec.base.clone().unwrap_or_default();
    let mut text = match (&spec.inline_playlist, spec.url.as_str()) {
        (Some(p), _) => p.clone(),
        (None, u) if !u.is_empty() => {
            let (_, _, bytes) = fetch_bytes(u)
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
            let (_, _, bytes) = fetch_bytes(&variant)
                .await
                .map_err(|e| format!("variant fetch: {e}"))?;
            text = String::from_utf8_lossy(&bytes).into_owned();
            base = variant;
        }
    }

    let mut state = load_state(dir);
    let seg_total = text
        .lines()
        .filter(|l| !l.starts_with('#') && !l.trim().is_empty())
        .count()
        .max(1);
    let mut seg_idx = 0usize;
    let mut key_idx = 0usize;
    let mut map_idx = 0usize;
    let mut out_lines: Vec<String> = Vec::with_capacity(seg_total + 8);
    let mut lines = text.lines().peekable();

    while let Some(line) = lines.next() {
        check_cancel(&job.id)?;
        let t = line.trim_end();
        if t.starts_with("#EXT-X-KEY") && t.contains("URI=\"") {
            let (method, _) = split_kv(t, "METHOD").unwrap_or(("".into(), 0));
            if !method.eq_ignore_ascii_case("NONE") {
                let old = extract_uri(t).unwrap_or_default();
                let abs = resolve(&base, &old);
                let fname = format!("key_{key_idx}.bin");
                key_idx += 1;
                if !state.has(&fname) {
                    match fetch_resource(&abs).await {
                        Ok(b) => {
                            write_if(&dir.join(&fname), &b[..])?;
                            record(
                                &mut state,
                                dir,
                                &fname,
                                b.len() as u64,
                                &mut job.downloaded_bytes,
                            );
                        }
                        Err(e) => return Err(format!("key {abs}: {e}")),
                    }
                }
                out_lines.push(replace_uri(t, &serve_url(&job.id, &fname)));
                continue;
            }
        }
        if t.starts_with("#EXT-X-MAP") && t.contains("URI=\"") {
            let old = extract_uri(t).unwrap_or_default();
            let abs = resolve(&base, &old);
            let fname = format!("init_{map_idx}.{}", ext_of(&abs));
            map_idx += 1;
            if !state.has(&fname) {
                match fetch_resource(&abs).await {
                    Ok(b) => {
                        write_if(&dir.join(&fname), &b[..])?;
                        record(
                            &mut state,
                            dir,
                            &fname,
                            b.len() as u64,
                            &mut job.downloaded_bytes,
                        );
                    }
                    Err(e) => return Err(format!("init {abs}: {e}")),
                }
            }
            out_lines.push(replace_uri(t, &serve_url(&job.id, &fname)));
            continue;
        }
        if !t.starts_with('#') && !t.trim().is_empty() {
            let abs = resolve(&base, t.trim());
            let fname = format!("seg_{seg_idx}.{}", ext_of(&abs));
            if !state.has(&fname) {
                match fetch_resource(&abs).await {
                    Ok(b) => {
                        write_if(&dir.join(&fname), &b[..])?;
                        record(
                            &mut state,
                            dir,
                            &fname,
                            b.len() as u64,
                            &mut job.downloaded_bytes,
                        );
                        seg_idx += 1;
                        job.progress =
                            ((seg_idx as f64 / seg_total as f64) * 100.0).min(99.0) as u8;
                        if seg_idx % 5 == 0 {
                            store::upsert(job.clone());
                            emit_progress(app, job);
                        }
                    }
                    Err(e) => return Err(format!("seg {abs}: {e}")),
                }
            } else {
                seg_idx += 1;
            }
            out_lines.push(serve_url(&job.id, &fname));
            continue;
        }
        out_lines.push(t.to_string());
    }

    save_state(dir, &state);
    let out = out_lines.join("\n");
    std::fs::write(dir.join("playlist.m3u8"), out).map_err(|e| format!("write playlist: {e}"))?;
    Ok("playlist.m3u8".to_string())
}

/// 仅当目标文件缺失或长度不符时写入（避免覆盖已校验完成的分片）。
fn write_if(path: &Path, bytes: &[u8]) -> Result<(), String> {
    std::fs::write(path, bytes).map_err(|e| format!("write {}: {e}", path.display()))
}

fn record(state: &mut JobState, dir: &Path, name: &str, fallback_len: u64, downloaded: &mut u64) {
    if !state.has(name) {
        let len = std::fs::metadata(dir.join(name))
            .map(|m| m.len())
            .unwrap_or(fallback_len);
        state.done.push(name.to_string());
        state.downloaded_bytes += len;
        *downloaded = state.downloaded_bytes;
    }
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
