# WebDAV 备份与同步

Android 端把收藏、观看历史、视频源、源组织信息与站点 Cookie 备份到自建 WebDAV，并在本机按主键与时间做非破坏合并恢复。Rust 侧只做传输与源包/Cookie 的打包应用，偏好类 JSON 由前端解析合并。

## 责任与边界

- 负责：WebDAV 连通性测试与目录探测、固定名 JSON 备份文件的上传/恢复、视频源分享码与站点 Cookie 的打包应用、Android Keystore 凭据存取、自动同步排期与状态透出。
- 不负责：图片/封面磁盘缓存、源运行期 KV（脚本 storage）、源检测结果、最近使用源与全局偏好（主题/播放器等）——这些不进入同步载荷，也不写进备份文件。云端账号同步另见 [storage-and-preferences.md](storage-and-preferences.md) 与 [feed-and-detail.md](feed-and-detail.md)。
- 平台：Rust 命令在 `generate_handler!` 全平台注册、`webdav.rs` 跨平台可编译，但只有 Android 暴露入口（`platform === "android"` 且 `secureAvailable()` 为真）；其他平台面板显示「当前设备不支持安全存储，仅 Android 端可用」并禁用操作，后台自动同步不启动。

## 事实来源

- 传输层：[`src-tauri/src/webdav.rs`](../../src-tauri/src/webdav.rs)（`WebDavConfig`、`WebDavTestResult`、`RemoteEntry`、`resolve_root()`、`test()`、`ensure_dir()`、`put()`、`delete()`、`get()`、`propfind()`、`category_file_name()`、`sha256_hex()`）。复用既有 `reqwest`（rustls）与 `base64`，不新增依赖；超时默认 20s，UA `HGhubX-WebDAV/1.0`，Basic Auth 手动加头，`allowInvalidCerts` 打开时放宽证书校验；`put` 遇 403 先 `DELETE` 同名资源再重试一次（坚果云兼容）；`remoteDir` 路径段做 percent 编码。
- 命令与源/Cookie 打包：[`src-tauri/src/source/commands.rs`](../../src-tauri/src/source/commands.rs) 末尾「手动 WebDAV 同步」块（`webdav_test`、`webdav_list`、`webdav_upload`、`webdav_restore`、`collect_source_share_codes()`、`upload_category_item()`、`WebDavUploadResult`、`WebDavRestoreResult`），注册在 [`src-tauri/src/lib.rs`](../../src-tauri/src/lib.rs) 的 `generate_handler!`；源分享码走 [`src-tauri/src/source/manifest.rs`](../../src-tauri/src/source/manifest.rs) 的 `encode_share_code_from_raw_json()`/`decode_package_input()`；Cookie 走 [`src-tauri/src/source/clearance.rs`](../../src-tauri/src/source/clearance.rs) 的 `export_source_cookies_for_lan()`/`import_lan_cookies()`（原始 Cookie 值只在 Rust 与本机持久化之间流转，不返回 WebView）。
- 源存储墓碑与版本元数据：[`src-tauri/src/source/store.rs`](../../src-tauri/src/source/store.rs) 的注册表字段 `uninstalled`、`uninstalled_map()`、`source_meta()`、`remove_for_sync()`、`merge_uninstalled()`、`prune_uninstalled()`。
- 前端 API 与配置：[`src/features/sync/webdavApi.ts`](../../src/features/sync/webdavApi.ts)（`readPublicConfig()`、`writePublicConfig()`、`secureAvailable()`、`secureSaveCredentials()`、`secureLoadCredentials()`、`secureClearCredentials()`、`buildConfig()`、`webdavScope()`、`webdavHasCoreBackup()` 与四个 Tauri 命令封装）。
- 同步编排：[`src/features/sync/webdavSync.ts`](../../src/features/sync/webdavSync.ts)（`uploadNow()`、`restoreNow()`、`runWebdavRestore()`、`webdavRestoreLabel()`、`SYNCED_KEYS`、`mergeKey()`、`mergeSourceLibrary()`、`mergeCredential()`、`stripHistoryKey()`、`stripFavoritesKey()`、去重/冷却/超时常量）。
- 自动同步：[`src/features/sync/webdavAutoSync.ts`](../../src/features/sync/webdavAutoSync.ts)（`ensureAutoSyncStarted()`、`getAutoSyncState()`、`suppressAutoSync()`、事件监听、防抖与退避）。
- 恢复合并模块：[`src/features/sync/webdavOrgMerge.ts`](../../src/features/sync/webdavOrgMerge.ts) 的 `mergeSourceOrganization()`；[`src/features/sync/webdavFavoritesMerge.ts`](../../src/features/sync/webdavFavoritesMerge.ts) 的 `mergeFavoriteOrder()`、`mergeFavoriteDetails()`。
- 同步键来源：[`src/shared/storage/storage.ts`](../../src/shared/storage/storage.ts)（`STORAGE_KEYS.webdavPayloadHash`/`webdavCatHashes`、`readWebdavPayloadHash()`/`writeWebdavPayloadHash()`、`readWebdavCatHashes()`/`writeWebdavCatHashes()`、`FAVORITES_CHANGED_EVENT`）；[`src/shared/model/sourceOrganization.ts`](../../src/shared/model/sourceOrganization.ts)（条目与分组的 `updatedAt`、`deletedGroups` 墓碑）；[`src/shared/model/favoriteDetailCache.ts`](../../src/shared/model/favoriteDetailCache.ts)（`reloadFavoriteSnapshotsFromStorage()`）。
- 界面：[`src/features/sync/WebDavSyncSettings.tsx`](../../src/features/sync/WebDavSyncSettings.tsx)（设置面板与配置弹窗）、[`src/features/settings/Settings.tsx`](../../src/features/settings/Settings.tsx)（`webdav` 分组、`SettingsSection` 折叠摘要与图标）、[`src/features/settings/settingsSearch.ts`](../../src/features/settings/settingsSearch.ts)（`webdav` 分组/搜索词与 `availableSettingGroups()` 非 Android 过滤）、[`src/features/account/Profile.tsx`](../../src/features/account/Profile.tsx)（「我的」顶栏快捷按钮）、[`src/app/App.tsx`](../../src/app/App.tsx)（仅 Android 启动自动同步）、[`src/shared/ui/icons.tsx`](../../src/shared/ui/icons.tsx)（新增 `ISliders`、`ICloudDownload`、`IUpload`；复用 `IGlobe`、`IChevR`、`IEye`/`IEyeOff`、`IClock`、`IHistory`、`IHeart`）。
- Android 安全存储：[`scripts/patch-android-splash.mjs`](../../scripts/patch-android-splash.mjs) 向 `__HG_ANDROID__` 注入 `secretSet`/`secretGet`/`secretRemove`（AndroidKeyStore AES-256-GCM，别名 `hghubx_webdav_key`，密文以 `iv || ciphertext` 的 Base64 存入应用私有 SharedPreferences `hghubx_secure_v1`，键为 `webdav.u`/`webdav.p`）。
- 文案：[`i18n/packs/zh-CN.json`](../../i18n/packs/zh-CN.json) 的 55 个 `webdav.*` 语义键（`zh-TW`/`en` 一对一，共 2751 键）。

## 配置与本地键

`hghubx_webdav_cfg_v1` 保存 `WebDavPublicConfig`：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `baseUrl` | `http://127.0.0.1:5244/dav/移动云盘` | 服务器地址（空值回退默认） |
| `remoteDir` | `HGhubZ` | 远端目录；仅存配置，面板输入框不暴露（沿用已保存值） |
| `allowInvalidCerts` | `true` | 自签证书放宽校验 |
| `autoSync` | `false` | 自动同步总开关 |
| `syncHistory` | `true` | 同步观看历史（作用于自动同步与「我的」快捷上传） |
| `syncFavorites` | `true` | 同步我的收藏（上传与恢复都跳过收藏列表、收藏排序与收藏详情快照） |
| `lastSyncAt` / `lastResult` | `0` / `""` | 最近成功同步时间与最近结果短码 |

账号与密码不进 localStorage：`secureSaveCredentials()` 经 Android Keystore 写入，未保存时 `secureLoadCredentials()` 回退用户名/密码均为 `admin`。去重基线：`hghubx_webdav_payload_hash_v1` 存 `{ t, hash }`，`hghubx_webdav_cat_hashes_v1` 存 `{ t, map }`，`t` 为 `webdavScope()` 计算的 8 位十六进制坐标指纹（规范化 `baseUrl` + 去首尾斜杠的 `remoteDir` + `username` 的 FNV-1a，**不含密码**）；坐标变化基线自动失效，只改密码不触发全量重传。

同步的本地键（`SYNCED_KEYS`）：`hghubx_source_library_v1`、`hghubx_source_organization_v1`、`hghubx_credential_v1`、`hghubx_favorite_order_v1`、`hghubx_favorite_details_v1`。

## 入口与界面

- **设置 → 数据与诊断 → WebDAV**（`WebDAV` 与「存储与诊断」同级的 `SettingsSection`，分组图标 `IGlobe`）。折叠行右侧摘要在 `autoSync` 为真且 `baseUrl` 非空时显示 `自动同步: <状态>`（监听 `hg:webdav-autosync-status` 与 `getAutoSyncState()`；`hg:webdav-synced`/`hg:webdav-restored` 触发重新读取）。
- 面板行自上而下：
  1. 「编辑 WebDAV 配置」：`ISliders` + 副标题（`最近同步: <时间> <结果>`，无记录回退 `webdav.desc`）+ 右侧显示当前服务器地址的值框（带 `IChevR`）。点击打开居中 `Modal`（同「清理日志」：`DialogHeader` + `ios-confirm-body` + `ios-confirm-actions`）。
  2. 「立即同步」：`IUpload` + 说明 `webdav.syncNowDesc`；与「网络诊断」同款可点击设置行，无右侧箭头。
  3. 「云端恢复」：`ICloudDownload` + 说明 `webdav.restoreCloudDesc`；同上，位于「立即同步」下方。
  4. 开关行「自动同步」`IClock` + 说明、「同步观看历史」`IHistory` + 说明、「同步我的收藏」`IHeart` + 说明。
  5. 底部状态行（`role="status"`，仅 `autoSync` 且 `baseUrl` 非空时显示）：状态圆点 + `自动同步: <状态>`。
- 配置弹窗：三枚输入框以 `placeholder` 显示「服务器地址 / 用户名 / 密码」（密码带 `IEye`/`IEyeOff` 显示切换）；底部左「测试连接」右「确定」。`测试连接` 先应用当前草稿（写配置并保存凭据）再 `webdav_test`，结果映射为「连接成功 / 账号或密码错误 / 无法连接服务器」；`确定` 写入配置与凭据、成功关闭弹窗并提示 `webdav.saved`。`disabled = busy !== "" || !secureOk` 时所有控件禁用，弹窗在忙碌中不可关闭。
- **「我的」顶栏**（仅 Android）：胶囊中位于「扫一扫」左侧，`IUpload` 图标按钮（直接子元素 `ios-icon-button`，忙碌时旋转）；短按 `uploadNow(..., manual: true)`（遵循配置里的 `syncHistory`/`syncFavorites`），长按经 `useLongPress` 触发 `runWebdavRestore`（短按随后被 `consumeSuppressedClick()` 抑制）；无文字、无右侧箭头。仅 Android 渲染。
- 设置搜索：`settingsSearch.ts` 注册 `webdav` 分组、`SettingGroup`、`dataDiagnostics` 集群 `["storage", "webdav"]`、对应语义键与中英文关键词；`availableSettingGroups()` 在非 Android 环境隐藏 `webdav`。
- 图标规范：新增三个图标与设置类图标一致（24×24 网格、纯描边、`strokeWidth=2`、圆头圆角，不填充）。

## 远端文件布局

远端目录为 `remoteDir`（默认 `HGhubZ`），文件固定名、前缀 `HGhubX-Android-`，每次覆盖写同名文件；不再写带时间戳的历史快照（`webdav_timestamp_name()` 仅保留未使用）：

| 文件 | 内容 |
| --- | --- |
| `HGhubX-Android-latest.json` | 清单 + 全量 `prefs`（`keys` 与 `derived.favorites/history/groups`）；`sources`/`cookies` 只放 `{ kind: "ref", file, count }` 引用；含 `schemaVersion`、`appVersion`、`updatedAt`、`platform: "android"` |
| `HGhubX-Android-sources.json` | `sources: [{ id, name, version, installedAt, code }]`（`code` 为标准分享码 `hghubx-src://…`，即源 `package.json` 的 gzip+base64url）与 `uninstalled: { sourceId: 卸载毫秒时间 }` |
| `HGhubX-Android-keys.json` | `keys`：上述 5 个同步键的 localStorage 原文 |
| `HGhubX-Android-favorites.json` | `favorites`：按源导出的 `favs`/`postFavs`/`likes`/`follows`/`favEpCounts` |
| `HGhubX-Android-history.json` | `history`：按源导出的 `history` 行与 `localHistory` |
| `HGhubX-Android-groups.json` | `groups`：`{ version, groups: [{ id, name, updatedAt? }], entries, deletedGroups? }`（即 `source_organization` 的派生副本） |
| `HGhubX-Android-cookies.json` | `cookies: [{ sourceId, origins: { origin: { name: value } }, learnedUa, updatedAt }]`（已安装源的站点 Cookie） |

分项文件只含数据字段，不含 `appVersion`/`updatedAt`，保证内容哈希稳定。`latest` 里的 `prefs` 与 `keys`/`favorites`/`history`/`groups` 分项是同一份数据的重复副本，用于分项重组与旧格式兼容。备份为未加密 JSON：源 Cookie 与 `hghubx_credential_v1` 原文在内，WebDAV 自身的账号密码不在其中。

## 同步范围

| 数据 | 上传与恢复 | 位置 |
| --- | --- | --- |
| 已安装视频源的完整包（manifest、脚本 `code`、`updateUrls`、签名） | 是 | `sources` 每源 `code` |
| 源 `version` 与 `installedAt` | 是 | `sources` 每源字段（防旧备份降级） |
| 源卸载墓碑（最多 200 条，重装同 id 清除） | 是 | `sources.uninstalled` / 注册表 `uninstalled` |
| 置顶、归档、备注名、备注、分组归属（含多分组） | 是 | `source_organization`（`keys` 与 `groups`） |
| 分组定义、分组 `updatedAt`、删除分组墓碑（最多 200 条） | 是 | 同上 |
| 源站点 Cookie 与学到的 UA | 是 | `cookies`（仅已安装源） |
| 登录凭据（`hghubx_credential_v1`） | 是 | `keys` |
| 收藏列表/点赞/关注/收藏集数 | 是（`syncFavorites`，默认开） | `keys` 内 `source_library` 桶 + `favorites` |
| 收藏排序、收藏详情元数据快照 | 是（`syncFavorites`，默认开） | `keys` 内原键 + `favorite_details`/`favorite_order` |
| 观看历史与本地历史 id | 上传方向受 `syncHistory` 控制（见下） | `keys` 内 `source_library` 桶 + `history` |
| 图片/封面二进制缓存、磁盘图片缓存 | 否 | 仅本机 |
| 源运行期 KV、当前激活源、源检测结果、最近使用源、全局设置 | 否 | 仅本机 |

`syncHistory` 的当前行为：`uploadNow` 在 `syncHistory: false` 时从 `source_library` 剔除 `history`/`localHistory`/`dirtyHistory` 且 `derived.history = {}`，自动同步与「我的」快捷上传按配置传入；设置面板的「立即同步」固定传 `syncHistory: true`；`restoreNow` 不因该开关跳过历史合并，只在恢复后重算整体哈希时按当前开关裁剪。`syncFavorites` 在 `uploadNow` 与 `restoreNow` 都生效：上传跳过 `favorite_order`/`favorite_details` 键并剔除 `source_library` 桶中 `favs`/`postFavs`/`likes`/`follows`/`favEpCounts` 与 `derived.favorites`；恢复跳过这两个键、`mergeSourceLibrary` 不合并收藏字段且不调用 `applyFavorites`。

## 上传流程（`uploadNow`）

1. 进程内互斥锁 `mutex` 防连点（返回 `webdav.busy`）；冷却窗口取内存 `lastUploadOkAt` 与持久 `lastSyncAt` 较大值，手动 3 秒、自动 12 秒（返回 `webdav.cooldown`）。
2. 校验 `secureAvailable()`、`baseUrl` 非空；按 `SYNCED_KEYS` 收集 `prefs.keys`（按开关裁剪），构造 `prefs.derived`（`favorites`/`history`/`groups`）。
3. 空库护栏：`api.sourceState()` 无已安装源，且收藏/历史/分组计数均为 0 时不上传（返回 `webdav.emptyGuard`，`lastResult` 记录但视为 ok），避免空数据覆盖云端。
4. `webdav_test`（OPTIONS，失败回退 GET 根）连通性检查；失败记 `webdav.authFail` 或 `webdav.connFail`。
5. 整体内容指纹 `sha256({ keys, derived, sourceFingerprint })`（`sourceFingerprint` 为 `id@version@installedAt` 排序拼接）：与当前 `webdavScope` 的基线一致且 `webdavHasCoreBackup()` 探测到远端已有 `HGhubX-Android-*.json`（list 失败保守返回 true）→ 直接返回 `webdav.noChange`，不写任何文件。
6. `webdav_upload`（前端 150 秒超时兜底）：Rust 按源 id 读取 `package.json` 并编码分享码、导出 Cookie、`ensure_dir`（MKCOL）；`sources`/`favorites`/`history`/`keys`/`groups`/`cookies` 六个分项逐一计算内容 SHA-256，与 `last_cat_hashes` 相同则跳过 PUT，不同则 PUT `HGhubX-Android-<name>.json`；任一分项有真实 PUT 时才重写 `HGhubX-Android-latest.json`（全 skip 不重写）。`ok = latest 写成功 || 六个分项全部成功`。
7. 成功后记录 `lastSyncAt`、`lastResult`（有变更 `ok`，全 skip `webdav.noChange`）、整体与分项哈希基线；调用方（设置面板/我的页）派发 `hg:webdav-synced`。失败时 `lastResult` 记录 `webdav.partialFail:<name:status,…>` 或错误短码，返回 `items` 失败列表供 UI 展示。
8. 诊断日志 `webdavDiag()` 以 `[webdav] upload` 前缀写入诊断日志（脱敏 `//userinfo@`、`authorization`/`password`/`token` 值，截断 200 字符），不记录 Cookie 值。

## 恢复流程（`restoreNow`）与合并规则

1. 定位数据源：优先 `GET HGhubX-Android-latest.json`，仅当其为可解析备份且 `sources` 为内嵌非空数组（旧版全量格式）时直接使用；否则读取六个分项文件重组出等价文档（`prefs.keys` 取 `keys` 分项、`derived` 取 `favorites`/`history`/`groups`、`sources`/`uninstalled`/`cookies` 取各自分项）。分项中 `keys` 为空且 `sources` 为空时，回退 `PROPFIND` 旧版带时间戳快照并按日期段取最新，再没有则报 `webdav:no_backup`。
2. Rust 应用源（`webdav_restore`）：
   - 解码 `sources[].code`（`decode_package_input`）→ `validate_package` → `verify_package`（沿用本机 `allow_untrusted` 信任策略）；失败计入 `sourceFailed`。
   - 版本比较（按源 id）：本机未安装 → 安装；版本相同 → 跳过；云端 `semver_gt` 更高 → 升级；云端更旧或非 semver 不同 → 仅当云端 `installedAt`（秒）大于本机安装时间才覆盖（视为主动降级），否则保留本机较新版本。
   - 批量 `install_many(..., false)` 落盘（清除同 id 卸载墓碑），清对应源浏览器会话，统一 `sync_active_source_side_effects(true)`。
   - 卸载传播：本机已安装、不在云端 `sources` 列表、且云端 `uninstalled[id]`（毫秒）晚于本机 `installedAt`（秒×1000）的源，经 `remove_for_sync()` 卸载并保留墓碑原时间戳；同时 `merge_uninstalled()` 合并云端墓碑（仅未安装源），供下次上传继续传播。
   - Cookie：仅当源存在且解析出授权 origin 时 `import_lan_cookies()` 导入，失败计 `cookieFailed`。
3. 前端合并 prefs（`incoming = res.prefs.keys`）：
   - 先把 5 个同步键原文快照到 `hghubx_webdav_rollback_v1`，任一步抛错则恢复这 5 键（Rust 阶段已落盘的源与 Cookie 不在前端回滚范围）。
   - `source_library`：桶按源并集；收藏字段（`favs`/`postFavs`/`likes`/`follows` 去重并集、`favEpCounts` 取较大值）仅在 `syncFavorites` 为真时合并，否则保留本地；`localHistory` 并集；`history` 按视频 id 取 `at` 较新的一条、进度 `t` 不回退、`dur` 取大、`ep` 跟随进度较新者，按 `at` 倒序保留 5000 条；`dirtyHistory` 本地不存在时采用远端；远端无有效桶时保留本地原文防覆盖。
   - 自动选源：本机无有效活跃源时优先按收藏/历史条目数降序选一个已安装源并 `source_activate`，已有活跃源不动；随后 `applyFavorites`/`applyActive` 刷新「我的」实时数据。
   - `source_organization`：见下节。
   - `hghubx_credential_v1`：`bySource` 并集、本地已存在优先；`legacy` 本地优先远端兜底。
   - `favorite_order` / `favorite_details`：仅在 `syncFavorites` 为真时合并。
   - 成功后删除回滚键，派发 `hg:source-org-changed`；合并了 `favorite_details` 时调用 `reloadFavoriteSnapshotsFromStorage()` 重置内存镜像并广播刷新；本机原活跃源若被恢复卸载则清空。
   - 重新计算恢复后本地整体哈希并写入 `webdavScope` 基线（恢复内容不立即回流重传）；写 `lastSyncAt`/`lastResult: "ok"`；派发 `hg:webdav-restored`，自动同步据此抑制 12 秒。
4. 结果文案由 `webdavRestoreLabel()` / `restoreNow` 映射：`webdav.restoreDone`（附分组数）、`webdav.busy`、`webdav.noUrl`、`webdav.secureUnavailable`、401/403/429 对应文案或 `webdav.restoreFail`。

### 合并规则：源组织信息（`mergeSourceOrganization`）

- 条目（置顶/归档/备注名/备注/分组归属）：按 `sourceId` 并集；带 `updatedAt` 时较新整条胜出（远端新采用远端、本地新保留本地），同戳或双方均无戳时逐字段并集（`pinned`/`archived` 取或，`alias`/`note` 取非空优先，`groupIds` 并集），输出 `updatedAt = max`，并在输出前剔除指向无效组的引用、空条目（全默认且无父组）不再写出。清空操作因 `updateSourceOrganization` 保留带时间戳的墓碑条目或刷新 `updatedAt` 而可传播。
- 分组：按 id 合并存活记录与 `deletedGroups` 墓碑，`updatedAt` 较新者胜出；同戳时存活分组优先于删除墓碑，再平手本地优先。同名分组（NFKC + 小写比较）保留 `updatedAt` 较新的 id，其余 id 归并到它并写墓碑；输出分组保持本地已有分组的相对顺序，远端/新增分组追加在后；输出 `deletedGroups` 只保留当前不存在的分组并按时间保留最近 200 条。
- 旧版无 `updatedAt`/`deletedGroups` 的备份：条目走逐字段并集、分组本地优先并按同名归并，仍可导入。

### 合并规则：收藏（`mergeFavoriteOrder` / `mergeFavoriteDetails`）

- `mergeFavoriteOrder`：读取 `{ version: 1, byKey }`，同键取较大时间戳，并集后按时间戳降序截断至 2000 条。
- `mergeFavoriteDetails`：只接受 `version: 2` 快照，桶键须为 `sourceId:guest` 或 `sourceId:user:<id>`；按桶并集 `videos`/`posts`，同 id 取 `freshness`（`updated_at`/`updatedAt`/`last_ep_at`/`publish_time`/`published_at`/`time`/`created_at` 的数值或可解析日期）较新者，相同则取集数（`ep_nums`/`episodes` 长度）较多者；保留本地条目顺序并追加远端新增，每类最多 600 条、最多 64 个桶。只处理详情元数据快照，不读取也不合并任何图片缓存。

### 向后兼容

- 旧版备份（无 `uninstalled`/`installedAt`/`version`、条目/分组无 `updatedAt`、无 `deletedGroups`、无 `favorite_order`/`favorite_details` 键）在最新版恢复时按各字段缺失回退规则合并；源默认按安装处理，不会触发卸载或降级。
- 旧版全量 `latest`（`sources` 内嵌数组）仍可作为恢复数据源。
- 新备份给旧版（含未带本轮新增字段的 WebDAV 版本）读取时，旧代码忽略不认识的字段；不含 WebDAV 功能的版本没有读取入口，不读取也不影响本机数据（源仍为标准分享码，可在普通版逐条导入）。

## 自动同步（`webdavAutoSync.ts`）

启动：仅 Android 在 [`App.tsx`](../../src/app/App.tsx) 的应用挂载 effect 中动态导入并调用 `ensureAutoSyncStarted()`（设置面板挂载时也会调用，模块级单例只启动一次）。上传前检查 `autoSync` 与 `baseUrl`。事件与默认窗口：

| 触发事件 | 品类 | 防抖窗口 |
| --- | --- | --- |
| `hg:source-changed` | `sources` | 10 秒 |
| `hg:source-org-changed` | `groups` | 30 秒 |
| `hg:source-cookies-updated` | `cookies` | 30 秒 |
| `hg:profile-reset`、`hg:favorites-changed`（收藏/取消收藏派发） | `favorites` | 30 秒 |
| `visibilitychange` 隐藏 / `pagehide` | `history` | 5 秒 |

所有事件合入单一 `flushTimer`，任何时刻只保留一个待触发定时器，到期只调用一次 `uploadNow`（传 `syncHistory`/`syncFavorites`）。状态机 `AutoSyncState = "on" | "pending" | "uploading" | "ok" | "latest" | "backoff"`：`schedule()` 置 `pending`；上传前置 `uploading`；成功按消息置 `ok`（`webdav.uploadDone`）或 `latest`（`webdav.noChange`/`webdav.emptyGuard`）；互斥锁被占（`webdav.busy`）置 `pending` 并在 15 秒后重试；`webdav.authFail` 进入 5 分钟退避、`webdav.connFail` 进入 60 秒退避并置 `backoff`。成功上传清零退避；手动 `hg:webdav-synced` 也清零退避；`hg:webdav-restored` 调 `suppressAutoSync(12_000)` 清定时器并抑制排期，防止恢复内容立即回流。状态经 `getAutoSyncState()` 与 `window` 自定义事件 `hg:webdav-autosync-status`（`detail.state`）透出，供设置折叠行与面板底部状态行显示。

## 错误与失败行为

- 前端消息键：`webdav.noUrl`、`webdav.secureUnavailable`、`webdav.busy`、`webdav.cooldown`、`webdav.noChange`、`webdav.emptyGuard`、`webdav.uploadDone`、`webdav.partialFail`、`webdav.uploadFail`、`webdav.connFail`、`webdav.authFail`、`webdav.restoreDone`、`webdav.restoreFail`、`webdav.errUnauthorized`（401）、`webdav.errForbidden`（403）、`webdav.errRateLimit`（429）。
- Rust 稳定短码：`webdav:busy`、`webdav:no_backup`、`webdav:bad_doc`、`webdav:empty_base`、`webdav:bad_scheme`、`webdav:not_found`、`webdav:put_<status>`、`webdav:mkdir_<status>`、`webdav:get_<status>`、`webdav:propfind_<status>` 等，由前端按状态码/短码映射为语义键。
- 上传失败不更新哈希基线（下次自动重试）；部分失败时已成功分项保留、失败分项下次按哈希差异补传；最新版 `latest` 写失败但六个分项全部成功仍视为可恢复（`ok = true`）。
- 恢复期间前端抛错时回滚 5 个 localStorage 同步键；Rust 阶段源安装与 Cookie 导入无回滚（保留已完成的导入）；失败记 `lastResult` 并提示。
- 空库护栏与远端空桶保护防止空数据覆盖：本地无任何可备份内容不执行上传；远端 `source_library` 无有效桶时不覆盖本地；`favorite_details` 仅接受合法 `version: 2` 结构。
- 凭据与 Cookie 原文不进入日志与 WebView 返回值；诊断日志仅输出脱敏后的结构信息。

## 验证命令

```sh
node scripts/typecheck.mjs
node scripts/test-webdav-org-sync.mjs
node scripts/test-webdav-favorites-sync.mjs
node scripts/check-i18n.mjs
node scripts/check-doc-links.mjs
cargo check --manifest-path src-tauri/Cargo.toml --lib
```

`test-webdav-org-sync.mjs`（[`tests/webdav-org-sync.ts`](../../tests/webdav-org-sync.ts)，9 个场景）覆盖条目 `updatedAt` 刷新与墓碑、字段并集与较新整条胜出、分组改名/删除与同名归并、多分组归一；`test-webdav-favorites-sync.mjs`（[`tests/webdav-favorites-sync.ts`](../../tests/webdav-favorites-sync.ts)，4 个场景）覆盖收藏排序取较新时间戳与上限、收藏详情分桶合并、非法桶键/脏数据过滤、`version: 2` 结构保护。两者也分别注册为 `pnpm test:webdav-org-sync` 与 `pnpm test:webdav-favorites-sync`。
