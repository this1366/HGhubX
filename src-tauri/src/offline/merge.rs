//! 离线产物按需合并：按 `playlist.m3u8` 行序清洗分片，经 arm64-v8a 随包 ffmpeg（`-c copy`）
//! 无损转封装为单文件 `merged.mp4`，供外部播放器与系统分享使用。
//!
//! - 落盘分片已由 `load_segment_raw` 解密，喂给 ffmpeg 的临时清单**剥离 `#EXT-X-KEY`**，严禁二次解密。
//! - 输入只经仅监听 `127.0.0.1` 的临时回环服务，不依赖 `http://hg.localhost` 自定义协议。
//! - 先写 `merged.tmp.mp4`，校验退出码与非空后原子重命名为 `merged.mp4`；失败清理 `.tmp` 且保留原分片。

use super::model::{JobInfo, JobStatus};
use super::store;
use crate::i18n_err;
use std::collections::HashSet;
use std::ffi::CString;
#[cfg(target_os = "android")]
use std::os::raw::{c_char, c_int};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const TMP_FILE: &str = "merged.tmp.mp4";
const MERGED_FILE: &str = "merged.mp4";
const INPUT_PLAYLIST: &str = "merge_input.m3u8";
const PROGRESS_FILE: &str = "merge_progress.txt";
const MIN_SPARE_BYTES: u64 = 32 * 1024 * 1024;

/// 正在合并的任务 id，避免并发重复执行。
static IN_FLIGHT: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
/// 取消请求集合：合并轮询与回环服务共同检查。
static CANCELED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn in_flight() -> &'static Mutex<HashSet<String>> {
    IN_FLIGHT.get_or_init(|| Mutex::new(HashSet::new()))
}
fn cancel_set() -> &'static Mutex<HashSet<String>> {
    CANCELED.get_or_init(|| Mutex::new(HashSet::new()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MergeError {
    Busy,
    NoSpace,
    NotFound,
    UnsupportedPlaylist,
    UnsupportedStream,
    FfmpegUnavailable,
    Failed,
    Canceled,
}

impl MergeError {
    fn key(self) -> String {
        match self {
            Self::Busy => i18n_err::key("offline.mergeBusy"),
            Self::NoSpace => i18n_err::key("offline.mergeNoSpace"),
            Self::NotFound => i18n_err::key("offline.mergeNotFound"),
            Self::UnsupportedPlaylist => i18n_err::key("offline.mergeUnsupportedPlaylist"),
            Self::UnsupportedStream => i18n_err::key("offline.mergeUnsupportedStream"),
            Self::FfmpegUnavailable => i18n_err::key("offline.mergeFfmpegUnavailable"),
            Self::Failed => i18n_err::key("offline.mergeFailed"),
            Self::Canceled => i18n_err::key("offline.mergeCanceled"),
        }
    }
}

#[derive(Debug, Clone)]
struct Segment {
    file: String,
    duration_us: u64,
    byte_range: Option<(u64, u64)>, // (offset, length)
    discontinuity_before: bool,
}

#[derive(Debug, Clone)]
struct CleanPlaylist {
    segments: Vec<Segment>,
    map_file: Option<String>,
    total_us: u64,
    bytes: u64,
}

/// 解析下载引擎生成的 `playlist.m3u8`：按行序取文件名，剥离 `#EXT-X-KEY`。
fn parse_playlist(dir: &Path, text: &str) -> Result<CleanPlaylist, MergeError> {
    let mut segments = Vec::new();
    let mut map_file: Option<String> = None;
    let mut total_us = 0u64;
    let mut bytes = 0u64;
    let mut pending_dur = 0u64;
    let mut pending_range: Option<(u64, u64)> = None;
    let mut pending_discontinuity = false;

    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("#EXT-X-KEY") {
            // 落盘分片已解密，丢弃 key 声明，避免 ffmpeg 二次解密。
            continue;
        }
        if line.starts_with("#EXT-X-DISCONTINUITY") {
            pending_discontinuity = true;
            continue;
        }
        if line.starts_with("#EXT-X-MAP") {
            let uri = extract_uri(line).ok_or(MergeError::UnsupportedPlaylist)?;
            let file = file_from_off_uri(&uri).ok_or(MergeError::UnsupportedPlaylist)?;
            if map_file.is_some() {
                return Err(MergeError::UnsupportedStream);
            }
            map_file = Some(file.clone());
            bytes += std::fs::metadata(dir.join(&file))
                .map_err(|_| MergeError::NotFound)?
                .len();
            continue;
        }
        if line.starts_with("#EXT-X-BYTERANGE") {
            pending_range = Some(parse_byte_range(line).ok_or(MergeError::UnsupportedPlaylist)?);
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXTINF:") {
            let val = rest.split(',').next().unwrap_or("0").trim();
            let secs: f64 = val.parse().map_err(|_| MergeError::UnsupportedPlaylist)?;
            pending_dur = (secs.max(0.0) * 1_000_000.0) as u64;
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        let file = file_from_off_uri(line).ok_or(MergeError::UnsupportedPlaylist)?;
        let len = std::fs::metadata(dir.join(&file))
            .map_err(|_| MergeError::NotFound)?
            .len();
        let range = match pending_range {
            Some((offset, length)) => {
                if offset + length > len {
                    return Err(MergeError::UnsupportedPlaylist);
                }
                Some((offset, length))
            }
            None => None,
        };
        segments.push(Segment {
            file,
            duration_us: pending_dur,
            byte_range: range,
            discontinuity_before: pending_discontinuity,
        });
        total_us += pending_dur;
        bytes += range.map(|(_, l)| l).unwrap_or(len);
        pending_dur = 0;
        pending_range = None;
        pending_discontinuity = false;
    }

    if segments.is_empty() {
        return Err(MergeError::UnsupportedPlaylist);
    }
    // 不同容器类型的分片不能靠 concat 直接合并；ffmpeg 单输入需要统一格式。
    let families: HashSet<&str> = segments
        .iter()
        .map(|s| s.file.as_str())
        .chain(map_file.iter().map(|s| s.as_str()))
        .map(|f| match f.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).as_deref() {
            Some("ts") => "ts",
            Some("mp4") | Some("m4s") => "fmp4",
            _ => "other",
        })
        .collect();
    if families.len() != 1 || families.contains("other") {
        return Err(MergeError::UnsupportedStream);
    }
    if total_us == 0 {
        return Err(MergeError::UnsupportedPlaylist);
    }
    Ok(CleanPlaylist { segments, map_file, total_us, bytes })
}

fn extract_uri(line: &str) -> Option<String> {
    let (_, rest) = line.split_once("URI=\"")?;
    let (val, _) = rest.split_once('"')?;
    Some(val.trim().to_string())
}

/// 从 `{LOCAL_ORIGIN}/off?k=<jobId>&f=<file>` 提取安全文件名。
fn file_from_off_uri(uri: &str) -> Option<String> {
    let (_, query) = uri.split_once('?')?;
    let file = url::form_urlencoded::parse(query.as_bytes())
        .find(|(k, _)| k == "f")
        .map(|(_, v)| v.into_owned())?;
    super::safe_component(&file).then_some(file)
}

fn parse_byte_range(line: &str) -> Option<(u64, u64)> {
    let val = line.strip_prefix("#EXT-X-BYTERANGE:")?.trim();
    let (len, off) = match val.split_once('@') {
        Some((l, o)) => (l.parse::<u64>().ok()?, o.parse::<u64>().ok()?),
        None => (val.parse::<u64>().ok()?, 0),
    };
    (len > 0).then_some((off, len))
}

fn available_space(path: &Path) -> u64 {
    let c = match CString::new(path.to_string_lossy().as_bytes()) {
        Ok(c) => c,
        Err(_) => return 0,
    };
    unsafe {
        let mut st: libc::statvfs = std::mem::zeroed();
        if libc::statvfs(c.as_ptr(), &mut st) != 0 {
            return 0;
        }
        st.f_bavail as u64 * st.f_frsize as u64
    }
}

/// 仅监听 127.0.0.1 的临时回环服务；只放行本任务清单引用的文件，支持 Range。
struct Loopback {
    port: u16,
    stop: Arc<AtomicBool>,
    task: tokio::task::JoinHandle<()>,
}

impl Loopback {
    async fn start(dir: PathBuf, allowed: HashSet<String>, stop: Arc<AtomicBool>) -> Result<Self, MergeError> {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|_| MergeError::Failed)?;
        let port = listener.local_addr().map_err(|_| MergeError::Failed)?.port();
        let stop_clone = Arc::clone(&stop);
        let task = tokio::spawn(async move {
            loop {
                if stop_clone.load(Ordering::Relaxed) {
                    break;
                }
                let accept = tokio::time::timeout(std::time::Duration::from_millis(200), listener.accept()).await;
                match accept {
                    Ok(Ok((stream, _))) => {
                        let dir = dir.clone();
                        let allowed = allowed.clone();
                        let stop = Arc::clone(&stop_clone);
                        tokio::spawn(async move {
                            let _ = serve_loopback(stream, &dir, &allowed, &stop).await;
                        });
                    }
                    Ok(Err(_)) => break,
                    Err(_) => continue,
                }
            }
        });
        Ok(Self { port, stop, task })
    }

    fn origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    fn shutdown(self) {
        self.stop.store(true, Ordering::Relaxed);
        self.task.abort();
    }
}

async fn serve_loopback(
    mut stream: TcpStream,
    dir: &Path,
    allowed: &HashSet<String>,
    stop: &AtomicBool,
) -> std::io::Result<()> {
    let mut buf = Vec::with_capacity(1024);
    let mut tmp = [0u8; 1024];
    let header_end = loop {
        if stop.load(Ordering::Relaxed) {
            return Ok(());
        }
        let n = tokio::time::timeout(std::time::Duration::from_secs(10), stream.read(&mut tmp))
            .await
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "loopback timeout"))??;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() > 8192 {
            return Ok(());
        }
    };
    let head = String::from_utf8_lossy(&buf[..header_end]).into_owned();
    let mut lines = head.lines();
    let req = lines.next().unwrap_or("");
    let path = req.split_whitespace().nth(1).unwrap_or("");
    let file = path.trim_start_matches('/').split('?').next().unwrap_or("");
    if !allowed.contains(file) || !super::safe_component(file) {
        let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
        return Ok(());
    }
    let bytes = tokio::task::spawn_blocking({
        let p = dir.join(file);
        move || std::fs::read(p)
    })
    .await
    .map_err(|_| std::io::Error::new(std::io::ErrorKind::Other, "join failed"))??;
    let total = bytes.len() as u64;
    let range = lines
        .find(|l| l.to_ascii_lowercase().starts_with("range:"))
        .and_then(|l| l.split_once(':').map(|(_, v)| v.trim()))
        .and_then(parse_http_range);
    let (status, start, end, body): (&str, u64, u64, &[u8]) = match range {
        Some((s, e)) if s < total && e < total && s <= e => {
            ( "HTTP/1.1 206 Partial Content", s, e, &bytes[s as usize..=e as usize] )
        }
        Some(_) => {
            let _ = stream.write_all(b"HTTP/1.1 416 Range Not Satisfiable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
            return Ok(());
        }
        None => ("HTTP/1.1 200 OK", 0, total.saturating_sub(1), &bytes[..]),
    };
    let mime = super::mime_for(file);
    let header = format!(
        "{status}\r\nContent-Type: {mime}\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {start}-{end}/{total}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes()).await?;
    stream.write_all(body).await?;
    Ok(())
}

fn parse_http_range(v: &str) -> Option<(u64, u64)> {
    let spec = v.strip_prefix("bytes=")?;
    let (s, e) = spec.split_once('-')?;
    let start = s.parse::<u64>().ok()?;
    let end = if e.is_empty() { u64::MAX } else { e.parse::<u64>().ok()? };
    Some((start, end.min(u64::MAX)))
}

/// 写清洗后的临时清单（剥离 `#EXT-X-KEY`，输入指向回环服务）。
fn write_clean_playlist(dir: &Path, clean: &CleanPlaylist, origin: &str) -> Result<(), MergeError> {
    let mut out = String::from("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-MEDIA-SEQUENCE:0\n");
    let max_dur_sec = clean
        .segments
        .iter()
        .map(|s| (s.duration_us + 999_999) / 1_000_000)
        .max()
        .unwrap_or(6)
        .max(1);
    out.push_str(&format!("#EXT-X-TARGETDURATION:{max_dur_sec}\n"));
    if let Some(map) = &clean.map_file {
        out.push_str(&format!("#EXT-X-MAP:URI=\"{origin}/{map}\"\n"));
    }
    for seg in &clean.segments {
        if seg.discontinuity_before {
            out.push_str("#EXT-X-DISCONTINUITY\n");
        }
        out.push_str(&format!("#EXTINF:{:.6},\n", seg.duration_us as f64 / 1_000_000.0));
        if let Some((offset, length)) = seg.byte_range {
            out.push_str(&format!("#EXT-X-BYTERANGE:{length}@{offset}\n"));
        }
        out.push_str(&format!("{origin}/{}\n", seg.file));
    }
    out.push_str("#EXT-X-ENDLIST\n");
    std::fs::write(dir.join(INPUT_PLAYLIST), out).map_err(|_| MergeError::Failed)
}

/// 调用随包 `libffmpegkit.so` 导出的 `ffmpeg_execute(int argc, char **argv)`。
#[cfg(target_os = "android")]
fn invoke_ffmpeg(args: &[CString]) -> Result<i32, MergeError> {
    use libloading::{Library, Symbol};
    type FnExecute = unsafe extern "C" fn(c_int, *mut *mut c_char) -> c_int;
    unsafe {
        // ffmpegkit 的 JNI_OnLoad 启动了常驻日志线程，必须保持库驻留，不能 dlclose。
        let lib: &'static Library = Box::leak(Box::new(
            Library::new("libffmpegkit.so").map_err(|_| MergeError::FfmpegUnavailable)?,
        ));
        let exec: Symbol<FnExecute> = lib
            .get(b"ffmpeg_execute")
            .map_err(|_| MergeError::FfmpegUnavailable)?;
        let mut argv: Vec<*mut c_char> = args.iter().map(|a| a.as_ptr() as *mut c_char).collect();
        Ok(exec(argv.len() as c_int, argv.as_mut_ptr()))
    }
}

#[cfg(not(target_os = "android"))]
fn invoke_ffmpeg(_args: &[CString]) -> Result<i32, MergeError> {
    Err(MergeError::FfmpegUnavailable)
}

fn build_args(origin: &str, progress: &Path, tmp_out: &Path) -> Result<Vec<CString>, MergeError> {
    let items = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel", "error",
        "-nostdin",
        "-rw_timeout", "3000000",
        "-progress", &progress.to_string_lossy(),
        "-i", &format!("{origin}/{INPUT_PLAYLIST}"),
        "-map", "0:v:0?",
        "-map", "0:a:0?",
        "-c", "copy",
        "-movflags", "+faststart",
        "-y", &tmp_out.to_string_lossy(),
    ];
    items.iter().map(|s| CString::new(*s).map_err(|_| MergeError::Failed)).collect()
}

fn read_progress_us(progress: &Path) -> u64 {
    let Ok(text) = std::fs::read_to_string(progress) else {
        return 0;
    };
    let mut last = 0u64;
    for line in text.lines().rev() {
        if let Some(v) = line.strip_prefix("out_time_us=") {
            if let Ok(us) = v.trim().parse::<u64>() {
                last = us;
                break;
            }
        }
    }
    last
}

fn emit_merge(app: &AppHandle, job: &JobInfo, progress: u8, status: JobStatus) {
    let mut j = job.clone();
    j.status = status;
    j.progress = progress;
    let _ = app.emit("offline://merge-progress", serde_json::json!({
        "id": j.id,
        "status": status,
        "progress": progress,
    }));
}

/// 按需确保单文件产物存在并返回其文件名（MP4 直链直接返回 `episode.mp4`）。
pub(crate) async fn ensure_merged_file(app: &AppHandle, id: &str) -> Result<String, String> {
    let job = store::snapshot(id).ok_or_else(|| MergeError::NotFound.key())?;
    if job.status != JobStatus::Done {
        return Err(MergeError::NotFound.key());
    }
    let local = job.local_file.clone().unwrap_or_default();
    if local == "episode.mp4" {
        return Ok(local);
    }
    if local != "playlist.m3u8" {
        return Err(MergeError::UnsupportedPlaylist.key());
    }
    let dir = store::job_dir(id);
    let merged = dir.join(MERGED_FILE);
    let playlist = dir.join(&local);
    if let (Ok(m), Ok(p)) = (std::fs::metadata(&merged), std::fs::metadata(&playlist)) {
        let mtime = |t: std::time::SystemTime| t.duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
        if m.len() > 1024 && mtime(m.modified().unwrap_or(std::time::UNIX_EPOCH)) >= mtime(p.modified().unwrap_or(std::time::UNIX_EPOCH)) {
            return Ok(MERGED_FILE.to_string());
        }
    }
    merge_hls(app, &job, &dir, &playlist).await.map_err(|e| e.key())?;
    Ok(MERGED_FILE.to_string())
}

pub(crate) fn cancel(id: &str) {
    if let Ok(mut set) = cancel_set().lock() {
        set.insert(id.to_string());
    }
}

async fn merge_hls(app: &AppHandle, job: &JobInfo, dir: &Path, playlist: &Path) -> Result<(), MergeError> {
    {
        let mut set = in_flight().lock().map_err(|_| MergeError::Failed)?;
        if !set.insert(job.id.clone()) {
            return Err(MergeError::Busy);
        }
        if let Ok(mut c) = cancel_set().lock() {
            c.remove(&job.id);
        }
    }
    let result = merge_hls_inner(app, job, dir, playlist).await;
    if let Ok(mut set) = in_flight().lock() {
        set.remove(&job.id);
    }
    if let Ok(mut c) = cancel_set().lock() {
        c.remove(&job.id);
    }
    result
}

async fn merge_hls_inner(app: &AppHandle, job: &JobInfo, dir: &Path, playlist: &Path) -> Result<(), MergeError> {
    let text = std::fs::read_to_string(playlist).map_err(|_| MergeError::NotFound)?;
    let clean = parse_playlist(dir, &text)?;
    let required = clean.bytes.saturating_add(MIN_SPARE_BYTES);
    if available_space(dir) < required {
        return Err(MergeError::NoSpace);
    }

    let stop = Arc::new(AtomicBool::new(false));
    let stop_for_cancel = Arc::clone(&stop);
    let id_for_cancel = job.id.clone();
    let cancel_watch = tokio::spawn(async move {
        loop {
            if stop_for_cancel.load(Ordering::Relaxed) {
                break;
            }
            if cancel_set().lock().map(|s| s.contains(&id_for_cancel)).unwrap_or(false) {
                stop_for_cancel.store(true, Ordering::Relaxed);
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
    });

    let allowed: HashSet<String> = clean
        .segments
        .iter()
        .map(|s| s.file.clone())
        .chain(clean.map_file.clone())
        .collect();
    let loopback = Loopback::start(dir.to_path_buf(), allowed, Arc::clone(&stop)).await?;
    let origin = loopback.origin();
    let tmp_out = dir.join(TMP_FILE);
    let progress_path = dir.join(PROGRESS_FILE);
    let _ = std::fs::remove_file(&tmp_out);
    let _ = std::fs::remove_file(&progress_path);
    write_clean_playlist(dir, &clean, &origin)?;

    let mut merged_job = job.clone();
    merged_job.status = JobStatus::Merging;
    merged_job.progress = 0;
    store::upsert(merged_job.clone());
    let _ = app.emit("offline://progress", &merged_job);

    let args = build_args(&origin, &progress_path, &tmp_out)?;
    let app_for_progress = app.clone();
    let job_for_progress = merged_job.clone();
    let total_us = clean.total_us;
    let progress_ref = progress_path.clone();
    let stop_for_progress = Arc::clone(&stop);
    let progress_task = tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(600)).await;
            if stop_for_progress.load(Ordering::Relaxed) {
                break;
            }
            let pct = ((read_progress_us(&progress_ref) as f64 / total_us.max(1) as f64) * 95.0).min(95.0) as u8;
            emit_merge(&app_for_progress, &job_for_progress, pct, JobStatus::Merging);
        }
    });

    let args_for_block = args.clone();
    let rc = tokio::task::spawn_blocking(move || invoke_ffmpeg(&args_for_block))
        .await
        .unwrap_or(Err(MergeError::Failed));
    stop.store(true, Ordering::Relaxed);
    let _ = cancel_watch.await;
    let _ = progress_task.await;
    loopback.shutdown();
    let _ = std::fs::remove_file(dir.join(INPUT_PLAYLIST));
    let _ = std::fs::remove_file(&progress_path);

    let canceled = cancel_set().lock().map(|s| s.contains(&job.id)).unwrap_or(false);
    let ok = matches!(rc, Ok(0))
        && !canceled
        && std::fs::metadata(&tmp_out).map(|m| m.len() > 1024).unwrap_or(false);
    if ok {
        if std::fs::rename(&tmp_out, dir.join(MERGED_FILE)).is_ok() {
            let mut done = store::snapshot(&job.id).unwrap_or_else(|| job.clone());
            done.status = JobStatus::Done;
            done.progress = 100;
            done.merged_file = Some(MERGED_FILE.to_string());
            store::upsert(done.clone());
            let _ = app.emit("offline://progress", &done);
            return Ok(());
        }
    }
    let _ = std::fs::remove_file(&tmp_out);
    let mut restored = store::snapshot(&job.id).unwrap_or_else(|| job.clone());
    restored.status = JobStatus::Done;
    restored.progress = 100;
    restored.merged_file = None;
    store::upsert(restored.clone());
    let _ = app.emit("offline://progress", &restored);
    let _ = app.emit("offline://merge-progress", serde_json::json!({
        "id": restored.id,
        "status": JobStatus::Done,
        "progress": 0,
    }));
    Err(if canceled || matches!(rc, Ok(c) if c != 0) && stop.load(Ordering::Relaxed) {
        MergeError::Canceled
    } else {
        match rc {
            Ok(_) => MergeError::Failed,
            Err(e) => e,
        }
    })
}
