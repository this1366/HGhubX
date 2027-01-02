# 离线下载

本页描述 `feat-2` 分支离线下载功能的**当前实际行为**。单文件化（外播 / 分享）的详细契约见
[`docs/rfc/0002-hub-client.md`](../rfc/0002-hub-client.md)；公共组件与跨端规则见
[`ui-components.md`](ui-components.md)。

## 1. 功能范围与入口

| 入口 | 行为 |
| --- | --- |
| 播放页竖屏侧栏 / 全屏顶栏 / 「更多」快捷中心（仅全屏） | 下载当前集；`DownloadControl.tsx` 统一使用公共 `Button` 与共享图标 `IToBottom`，竖屏侧栏不带文字标签 |
| 选集面板「下载全部」 | `Panels.tsx` 的 `EpisodesPanel` 通过 `downloadEpisodes` 批量入队，解析 `api.play` 真实流地址，限并发 3，按 `vid:ep` 去重 |
| 我的 → 离线播放 | 分组卡片列表 + 选集式弹窗；长按剧卡进入批量管理（全选 / 取消 / 移除，与观看历史一致）；弹窗内选集可外播或系统分享 |

「离线播放」标签在「我的收藏 / 观看历史 / 离线播放」分段控件中显示计数：无下载任务时显示「离线播放 N」（N 为全部任务数），点击显示全部；有下载任务时显示「下载中 N」（N 为下载中/排队/合并中数），点击显示下载中视频，再点一次切回全部。下载完成自动回到「离线播放 N」。

## 2. 前端结构（`src/features/offline/`）

- `api.ts`：`OfflineStatus`（`queued / downloading / merging / done / failed / canceled`）、`OfflineJob`、`OfflineStats`、`buildStreamSpec`（`isHls = 内联清单或 URL 含 .m3u8`）、Tauri 命令封装与事件订阅（`offline://progress`、`offline://changed`、`offline://merge-progress`）。
- `batch.ts`：`queueOneEpisode` / `downloadEpisodes` 批量入队与去重。
- `useOfflineDownloads.ts`：拉取列表与统计、订阅进度/变更/合并进度事件；`offline_stats` 返回 `usedBytes = partsBytes + mergedBytes`。
- `DownloadControl.tsx`：下载按钮（胶囊 / 竖屏侧栏两种形态）。
- `OfflinePanel.tsx`：按「视频源 + vid」分组，卡片点击打开选集式弹窗，弹窗内选集直接触发该集外部播放，底部提供「外部播放 / 分享」；长按进入批量移除；「已用空间」以 GB 显示。非 Android 平台外播置灰，iOS 分享走系统分享面板。
- `downloadKeepAlive.ts`：Android 前台下载保活与进度通知桥接。

## 3. 后端引擎与本地服务（`src-tauri/src/offline/`）

- `model.rs`：`JobStatus`、`StreamSpec`、`EnqueueRequest`、`JobInfo`（含 `local_file`、`merged_file`）、`JobState`、`MergePrepared`。
- `store.rs`：`ROOT` 绑定 `app_data_dir/offline`，`index.json` 持久化任务表，`state.json` 记录断点续传已完成文件名；启动恢复时 `Downloading / Queued / Merging` 复位为 `Canceled` 并清理 `merged.tmp.mp4`。
- `engine.rs`：
  - MP4 直链：`fetch_bytes` 整片写入 `episode.mp4`。
  - HLS：master 清单选最高 `BANDWIDTH` 变体；`#EXT-X-KEY` 落 `key_N.bin`、`#EXT-X-MAP` 落 `init_N.*`、分片落 `seg_N.{ts,mp4,m4a}`；分片经 `load_segment_raw → decode_and_decrypt_segment_async` **解密后落盘**；输出 `playlist.m3u8`，所有分片与 key URI 重写为 `{LOCAL_ORIGIN}/off?k=<id>&f=<file>`，并保留 `#EXT-X-DISCONTINUITY` 等原标记。
- `mod.rs`：命令 `offline_enqueue / list / retry / cancel / delete / clear_completed / stats / merge_prepare / merge_cancel / open_external / share`；`/off` 本地路由从磁盘读文件并支持 Range（`safe_component` 防路径穿越）；`offline_stats` 区分原分片与合并产物占用；`offline_delete` 删除整任务目录（含合并产物与临时文件）并先中止进行中的合并。
- `merge.rs`：按需合并器，详见 [RFC 0002](../rfc/0002-hub-client.md)。

## 4. 合并、外播与分享

- **按需合并 + 缓存复用**：点击外播/分享时检查 `merged.mp4` 是否存在、非空且 mtime 不早于 `playlist.m3u8`；命中直接复用，否则清洗清单（剥离 `#EXT-X-KEY`、保留 `#EXT-X-DISCONTINUITY`、处理 `#EXT-X-BYTERANGE`），经仅监听 `127.0.0.1` 的临时回环服务喂给随包 `libffmpegkit.so` 的 `ffmpeg_execute`，`-c copy` 无损转封装到 `merged.tmp.mp4`，校验后原子重命名。失败清理 `.tmp` 并保留原分片。
- **随包 ffmpeg**：仅纳入 `arm64-v8a` 的 ffmpeg-kit 6.0.LTS（LGPL v3）共享库于 `src-tauri/android/libs/arm64-v8a/`，由 `scripts/patch-android-splash.mjs` 拷入 jniLibs；`FfmpegKitConfigStub.kt` 提供 `JNI_OnLoad` 所需最小 Java 类面，避免第三方 `classes.jar` 触发 AGP `ExtractJniTransform` 失败。
- **外播与分享**：`android_share.rs` 通过 JNI 调用 `HgShareBridge.kt`，FileProvider `content://` + `FLAG_GRANT_READ_URI_PERMISSION` + `ClipData` + `createChooser` 并在主线程启动；分享交互与「设置 > 导出诊断日志」一致。iOS 的 MP4 直链分享复用 `ios_layout.rs::present_share_sheet`。不提供公共下载目录导出降级。

## 5. 平台支持与限制

| 平台 | 下载 | 按需合并 | 外播 / 分享 |
| --- | --- | --- | --- |
| Android `arm64-v8a` | 支持（含前台保活服务 `OfflineDownloadService.kt`） | 支持 | `ACTION_VIEW` / `ACTION_SEND` |
| Android 其他 ABI | 支持 | 返回 `offline.mergeFfmpegUnavailable` | 仅 MP4 直链 |
| iOS / 桌面 | 支持 | 不支持 | 外播置灰；iOS 可分享 MP4 直链 |

已知限制：master 多码率只取最高带宽变体；`#EXT-X-MEDIA` 额外音轨/字幕、多 `#EXT-X-MAP`、混合分片容器族不支持合并；应用内播放仍读取原 `playlist.m3u8` 与分片，不走合并产物。

## 6. 文案与验证

用户可见文案与后端语义键同步 `i18n/packs/{zh-CN,zh-TW,en,th}.json` 与 `src/shared/i18n/backendKeys.ts`。
验证命令：`node scripts/typecheck.mjs`、`node scripts/check-i18n.mjs`、`node scripts/check-doc-links.mjs`、Android 目标 `cargo check --lib --target aarch64-linux-android`（需 NDK）；真机需验证 arm64-v8a 打包、TS/fMP4 转封装、音画同步、外播/分享、取消与空间不足回滚。
