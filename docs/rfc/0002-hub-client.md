# RFC 0002：离线产物单文件化（外播 / 分享）

> 状态：Implemented（feat-2）。本文件仅约定离线下载产物的单文件化契约，不涉及源广场或 Hub 客户端协议。

## 1. 目标与范围

离线下载存在两种产物：MP4 直链单文件 `episode.mp4`，以及 HLS 多切片 `playlist.m3u8` + `seg_*.{ts,mp4,m4s}` + `init_*.mp4` + `key_*.bin`。后者无法直接交给外部播放器或第三方 IM。

本契约约定：**按需将 HLS 产物无损转封装为单个标准 MP4（`merged.mp4`）**，供外部播放器播放与系统分享；MP4 直链直接复用原文件。应用内播放仍读取原 `playlist.m3u8` 与分片，合并失败不删原分片。

## 2. 产物与缓存

| 文件 | 位置 | 说明 |
| --- | --- | --- |
| `episode.mp4` | `offline/<id>/` | MP4 直链下载产物，天然单文件 |
| `playlist.m3u8` | `offline/<id>/` | HLS 下载引擎生成的本地索引（分片 URI 指向 `LOCAL_ORIGIN/off`） |
| `merged.mp4` | `offline/<id>/` | 按需合并产物；存在、非空（>1024B）且 mtime 不早于 `playlist.m3u8` 时直接复用 |
| `merged.tmp.mp4` | `offline/<id>/` | 合并临时输出；校验通过后原子重命名为 `merged.mp4`，失败即清理 |

`JobInfo.merged_file` 记录合并产物文件名（未合并为 `None`）；`JobStatus::Merging` 表示按需合并中。进程重启时 `Merging` 与 `Downloading/Queued` 一并复位为 `Canceled`，并清理残留 `.tmp`。

## 3. 按需合并流程

1. `offline_merge_prepare(id)`：校验任务为 `Done` 且 `local_file` 为 `episode.mp4` 或 `playlist.m3u8`；命中合法缓存则直接返回。
2. 解析 `playlist.m3u8`：**严格按行序**取分片与 `init_*.mp4`，处理 `#EXT-X-BYTERANGE`，累加 `#EXTINF` 时长；忽略 `#EXT-X-KEY`。
3. 保留 `#EXT-X-DISCONTINUITY` 标记并按行序写入清洗清单，交由 ffmpeg 转封装处理；若 ffmpeg 失败或非零退出则返回 `offline.mergeFailed` 并保留原分片，不静默产出坏文件。
   明确拒绝并返回语义键错误码的情况：
   - 分片容器族混杂或非 TS/fMP4、多 `#EXT-X-MAP` → `offline.mergeUnsupportedStream`
   - 清单格式异常 / 缺少分片 → `offline.mergeUnsupportedPlaylist` / `offline.mergeNotFound`
4. 空间预检：目标目录可用空间需 ≥ 分片有效字节 + 32 MiB 余量，不足返回 `offline.mergeNoSpace`。
5. 生成清洗后的临时清单 `merge_input.m3u8`：**剥离 `#EXT-X-KEY`**（落盘分片已在 `load_segment_raw` 阶段解密，严禁二次解密），输入 URI 指向仅监听 `127.0.0.1` 的临时回环服务（白名单仅本任务清单引用的文件，支持 Range）。不得依赖 `http://hg.localhost` 自定义协议。
6. 调用随包 `libffmpegkit.so` 导出的 `ffmpeg_execute(int argc, char **argv)`，参数 `-c copy -movflags +faststart` 无损转封装；`-progress` 写临时文件供进度上报；`-rw_timeout` + 关闭回环服务实现取消。
7. 退出码为 0 且 `.tmp` 非空才原子重命名；失败或取消清理 `.tmp` 与临时清单，状态恢复 `Done` 并保留原分片。

## 4. 平台能力与桥接

| 平台 | 合并 | 外播 | 分享 | 导出公共下载 |
| --- | --- | --- | --- | --- |
| Android `arm64-v8a`（`com.hghubx.app`） | 支持（随包 ffmpeg-kit 6.0.LTS，LGPL v3） | `ACTION_VIEW` + `content://` + `FLAG_GRANT_READ_URI_PERMISSION` | `ACTION_SEND`（与诊断日志导出同款 chooser） | 不提供 |
| Android 其他 ABI | 返回 `offline.mergeFfmpegUnavailable` | 同上（仅 MP4 直链） | 同上 | 同上 |
| iOS | 返回 `offline.mergeFfmpegUnavailable` | 置灰，提示 `offline.externalPlayerUnsupported` | MP4 直链走 `present_share_sheet` | 不提供 |
| 桌面 | 返回 `offline.mergeFfmpegUnavailable` | 置灰 | 置灰 | 不提供 |

Android 需在 `res/xml/file_paths.xml` 放行 `<files-path name="hg_offline" path="offline/" />`；`System.loadLibrary("ffmpegkit")` 触发 `JNI_OnLoad`，由 `FfmpegKitConfigStub.kt` 提供最小 Java 类面并保留 `com.arthenica.ffmpegkit.**` 的 R8 规则。系统分享面板与「设置 > 导出诊断日志」一致（FileProvider + ClipData + `createChooser` + 主线程启动）；不提供公共下载目录导出降级动作。

## 5. 存储统计与清理

`offline_stats` 返回 `usedBytes = partsBytes + mergedBytes`（原分片与合并产物合计）、`partsBytes`、`mergedBytes`；`offline_delete` / `offline_clear_completed` 删除整任务目录（含 `merged.mp4` 与 `.tmp`），并先置取消标记中止进行中的合并。

## 6. 安全与日志不变量

- 回环服务只绑定 `127.0.0.1`、随机端口，文件名经 `safe_component` 与白名单双重校验，杜绝路径穿越。
- 临时清单与 ffmpeg 参数只含本地文件名与本机回环地址；不记录 token、Cookie、播放直链等秘密到日志。
- 所有用户可见文案与后端错误均走 i18n 语义键，同步 `zh-CN / zh-TW / en / th` 与 `backendKeys.ts`。

## 7. 必须由 CI / 真机验证的清单

- `arm64-v8a` APK 打包：确认 `jniLibs/arm64-v8a/*.so` 与 `FFmpegKitConfig.kt` stub 入包、`JNI_OnLoad` 成功、`ffmpeg_execute` 可调用。
- TS 分片与 fMP4（`init_*.mp4` + `seg_*.m4s`）样本转封装、`#EXT-X-BYTERANGE` 样本、剥离 `#EXT-X-KEY` 后无二次解密。
- 音画同步、时长与 moov/faststart 完整性；含 `#EXT-X-DISCONTINUITY` 的流转封装、混杂格式明确报错。
- 外部播放器 `ACTION_VIEW`、系统分享 `ACTION_SEND`。
- 合并中取消、存储空间不足回滚、删除任务中止合并、缓存复用与 `offline_stats` 口径。
