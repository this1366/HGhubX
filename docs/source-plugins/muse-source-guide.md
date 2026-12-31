# HGhubX v1 视频源制源规范（可移植版 · 供任意 AI 模型直接读取）

> **本文件用途**：给「能联网读 GitHub、但不一定有本机运行环境」的 AI 模型作为制源权威规范。
> 它与仓库同目录的 `checklist.md` 同宗，但**增补了大量实机制源踩坑铁律**（媒体域三层盘点、聚合轮换、验收防自欺、频控、QuickJS 兼容等）。
> **边界**：本文件不含任何本机绝对路径、签名私钥、真机/手机操作。凡涉及**签名**与**真机验证**，一律交给持有环境与私钥的一方在本地完成——**你不生成、不索要、不伪造签名，也不假装做过真机验证**。
> 冲突时以更严格的一条为准。开工先读本文件首行版本，并把它写进你回复的第一行。

版本：muse-guide v1.0（2026-12-31 去本机化整合自 one.txt v4.5 / two.txt v4.9）

> **制源模型启动指令**：请先联网阅读 GitHub 仓库 `this1366/HGhubX` 的 `feat-999999` 分支下 `docs/source-plugins/muse-source-guide.md` 与 `docs/source-plugins/checklist.md` 全文，再严格按本规范的快速执行卡与分流路标交付。

---

## 0. 角色分工（重要）
- **你（制源方/外部模型）**负责：探站、判定站点结构、编写 `manifest.json` + `source.js`；若你**有 shell 与 HGhubX 的 SDK 脚本**（`probe-site.mjs` / `verify-source.mjs` / `pack-source.mjs`），可跑 `verify --pack` 出**未签名**包。
- **交付对象（持私钥的本地一方）**负责：验收内容冻结、Ed25519 签名、真机导入与首帧验证。
- **若你没有 shell / 联网抓取工具**：只交付两份源码文本（`manifest.json`、`source.js`），并逐项标注「通过 / 未测 / 待真机验证」，不要声称已打包或已验证。
- 绝不在源码里写死任何凭据；凭据只走宿主 `host.auth.token`（见 §6）。

---

## 1. 快速流程（四道门槛，顺序固定、不可倒）
1. **探站** → 判型（一次拿全结构/接口/加密/域名建议）。
2. **编码落盘** → 同时写 `manifest.json` 与 `source.js`，站点真实存在的模块全接。
3. **离线样本回放**（写盘后、联网验收前，零网络）：用已落盘的每份页面喂解析器，断言条数达真实满额、封面非空非头像、集数字段有效、越界页返空、未知 ID/越界集抛错。
4. **验收打包** → 先 `--check`（秒级：包结构/上限/JS 语法）再 `verify --pack`（联网：静态契约 + 真实请求）。
- **`verify --pack` 全绿是唯一交付门槛**；`--check` 通过不算通过。
- 报错只改报错行重跑，**最多 2 轮**；禁止不带证据地反复改参试版本。
- **沙箱全绿 ≠ 真机可播**：「验收过但打不开」八成是 `mediaOrigins` 白名单缺域 或 错误码前缀不对（见 §5、§7）。

---

## 2. 探站分流与判型
判型五类：`REST_JSON` / `MacCMS_JSON` / `SSR_HTML` / `WAF_BLOCKED` / `UNKNOWN`。

- **只跑一次探站脚本**；随后对已知页面用**一个参数化脚本**分批跑（换频道/线路/页号）。**禁止每遇一个新疑问就新建一次性探针**（历史上单站留下 17 个 probe、反复重抓 400 KB 级页面 30+ 次，直接把站点打进频控）。
- **MacCMS**：接口常为 `/api.php/provide/vod/`（列表 `?ac=detail|list&pg=`，搜索 `?ac=detail&wd=&pg=`，详情 `?ac=detail&ids=`）；`vod_play_from`/`vod_play_url` 按 `$$$`(线路) → `#`(分集) → `$`(标题$直链) 拆分，**优先取含 `.m3u8` 的那组**（第一组常是无后缀播放器页，直接返回会 502）。顶级大类可能 `total=0`、只有子类型可查——channels 用顶级入口、子类型作二级 sorts，`category` 无 sort 时回退该频道首个子类型。
- **SSR_HTML**：用 `host.htmlQuery` 解析，**不猜 JSON 接口**。**必须先锁定主列表容器，再遍历独立卡片节点**分别取字段；**严禁对整页裸抓 `a[href*='/details/']`**（轮播区隐藏覆盖锚点 `aria-hidden` 排在前、先被兜底成空封面假标题，去重后把真卡片丢了 → 表现为「前十余条白图假标题」）。
- **WAF_BLOCKED / 人机验证页**：立刻停手，禁猜接口、禁绕过；改用离线样本，或声明 `network.mode:"browser"`、抛 `SRC_COOKIE_REQUIRED:<原因>` / `SRC_SITE_VERIFY:<原因>`。
- **UNKNOWN（Vue/React SPA、私有白牌后端、接口信封加密）**：判型失效是常态。① **先读前端 JS 的调用现场**（定位 `url:"/api/x"` 后，在同一 chunk 里找 `fn({...})` 的实参对象，把真实键名一次抄全），**禁参数矩阵穷举**；② **接口返空 ≠ 需登录**，先排参数名/大小写/公共头，确认调用现场对齐过一次再谈鉴权；③ 按需下 chunk，别一上来全量下 128 个。
- **分页路径必须实测**：以页面分页器真实 `href` 为准，绝不凭经验猜 `?page=`（猜错表现是「第 2 页与第 1 页 100% 重叠」或无限翻页）。
- 联网搜索只作补救不作流程：搜到的结构只能当假设，必须回真实站点实测确认，禁直接照抄进源码。

---

## 3. manifest 硬约束与静态上限表

**结构骨架**（纯 JSON）：`schemaVersion:1`、`id`、`name`、`version`（三段 semver）、`apiVersion`、`runtime:{kind:"quickjs",entry}`、`network:{origins,mediaOrigins,publishOrigins,mode?}`、`capabilities`、`catalog`、`media`、`account?`、顶层包为 `{schemaVersion,manifest,code,updateUrls}`（源码字段名是 **`code`** 不是 `source`；平铺会报 `missing field schemaVersion/manifest`）。

- `manifest.name` **一律用站点域名**（子域不同写实际访问域），`author` 填真实署名（禁留占位词 `"author"`）。
- `description` 与实际开启能力一致；`capabilities` 与导出方法 **1:1**，删掉模板死代码；未实现能力设 `false`（禁虚标也禁漏接）。
- **schema 易错点**：`capabilities.detail`/`playback` 是**结构体**不是布尔（写 `detail:true` 报 `invalid type: boolean, expected struct`）；`playback.hls/mp4/flv` 开关必须覆盖 `playback()` **全部真实返回分支**；纯图文源只需 `search:true`+`posts:true` 并导出 `post({id})`，严禁伪造集表/假播放；`catalog.channels` 项为 `{id,label,icon?,sorts?}`，`sorts` 项为 `{key,name,default?}`（不是 id/label）。
- **`updateUrls` 不得填来源短链/个人分享链**（随时失效会造成自动更新静默断掉）；只填确认过的稳定 HTTPS 直链，没有就 `[]`。
- **通配域名只允许** `https://*.<domain>.<tld>`（`*.` 后至少两级、无端口/路径/认证）。

**静态上限表**（超限是**设计输入**，不是等报错再算——写 manifest 前先按此定清单口径）：

| 项 | 上限 | 超限表现 |
| :-- | :-- | :-- |
| `network.origins` | 64 | 反序列化失败 |
| `network.mediaOrigins` | 64 | 反序列化失败；根域太多时**按权重排后截断到 64**，长尾域等真机报错补 |
| `network.publishOrigins` | 16 | 同上；别把业务域放这 |
| `updateUrls` | 8 | 同上 |
| `catalog.channels` | 24 | 多于 24 合并或删空频道 |
| `catalog.shortcuts` | 8 | 首页快捷分区按此截断 |
| `catalog.sorts` / 每频道 `sorts` / `authorSorts` | 各 16，最多 1 个 default | `CatalogSort` 反序列化失败 |
| `media.imageHosts` | 64 | 图床域单独列 |
| 成品 `code` / 输入包 | 2 MiB | 「脚本不能超过 2 MiB」 |
| 单次响应体 | 2 MiB | `RESPONSE_TOO_LARGE`；大记录站先用 `size=20/6/1` 各量一次体积再定分页 |
| `host.storage` | 64 键 / 单值 32 KiB | `STORAGE_QUOTA_EXCEEDED` |
| 单张封面 | 512 KiB | 列表封面取 `w300` 缩略图 |

---

## 4. mediaOrigins 三层域名盘点（写 manifest 之前完成）
`mediaOrigins` 的来源是「逐线路、逐域名类型实测后的完整清单」，**不是探站那一次输出**（探站只跑一次、只命中默认线路）。覆盖：① 列表与详情封面域 ② 播放接口域 ③ 真实 m3u8/mp4 直链域 ④ 302 跳转终点域（对象存储/R2/文档托管）⑤ 分片域与 `#EXT-X-KEY` URI 域 ⑥ 主域带数字的家族域 ⑦ 带端口主机与裸 IP。

- **三层做完再落盘**：master 清单 → master 指向的子清单域 → **首个分片的 302/301 终点 + `#EXT-X-KEY` URI 域**（用 `redirect:false` 手动跟两跳打印域名链）。只扫清单前 N 行、不跟重定向 = 只做了第一层，补域循环的真因。
- **分片落点是一个池时**（随机公共 IPFS 网关/池化域）：发现即对该池**批量采样一次收敛**（如 200 条 CID 并发采样），再整表生成 `mediaOrigins`；**禁验收逐轮补一个域**（每补一次多跑一轮整站验收）。补域清单**由脚本生成数组直接喂编辑器，不手抄**（手抄漏项会造成第三轮 FAIL）。
- **轮换型聚合站必须「通配域 + 运行时现取」**：`mediaOrigins` 写 `https://*.主域` 覆盖同族并保留已知具体域；播放域在 `playback()` 内运行时现取，**禁把某次实测域写死进 code 常量或回退链**；换域不得影响旧 ID（收藏/历史/选季映射继续可用），把轮换写进 `description` 让偶发失败被认成站情不是源坏。

---

## 5. QuickJS 运行时红线
- 请求只用 `host.fetchAsync({url,method,headers,timeoutMs})`（返回 `{ok,status,text}`）/ `host.fetch` / `host.browserFetch`；**无 `host.http`/`res.bodyText`/`res.json()`**。
- **禁用**：`fetch`、`new URL`、`URLSearchParams`、`atob/btoa`、`Buffer`、`TextEncoder/Decoder`、`console`、`setTimeout/setInterval/AbortController`、`require/import/export default`、`DOMParser/window/document`、`crypto.subtle`、`eval`、`host.storage.remove/.delete/.clear`（删除用 `set(k,null)`）。替代：`host.crypto.base64Encode/Decode、utf8ToBytes/bytesToUtf8、sha256Hex`；`host.htmlQuery`；HTML 解析、末尾 `module.exports={init,home,search,category,detail,playback,...}`。
- **URL 拼接先判绝对**：`^[a-z][a-z0-9+.\-]*://` 命中则原样用，只有相对地址才与「清单目录」拼接，且目录只取到最后一个 `/`（把整条清单 URL 当目录基准会把所有分片拼错）。整片 403 且换多种 `Referer` 无效时，**先打印拼好的地址自检**，别直接判成站点防盗链——用同一套错误拼接试 5 种 Referer 只是把错重复 5 次。
- **正则兼容**：`[^>]{0,400}?` 这类有界懒量词在 QuickJS 与 V8 行为不一致（node 正常、冷沙箱抛内部异常），改无界；用 `[\s\S]` 而非 `.` 容忍属性跨行；`player_aaaa` 内含嵌套对象，非贪婪 `\{[\s\S]*?\}` 会在第一个内层 `}` 截断，先定位 script 块再取 `"url"`。
- **`host.htmlQuery` 返回的是节点「内部」HTML**，不含节点自身标签——卡片自己的 `href`/`title` 只在 `attrs` 上；想从卡片 HTML 再找该卡片自己的 `<a>` 会拿空。取卡片链接用 `cards[i].attrs.href`，下钻才对该节点 html 再查询。**返回值可能是 `null`**（选择器无命中/改版/沙箱差异），所有解析入口用 `safeArr()/safeStr()` 包裹，单卡解析失败只跳过该卡，**不得让一张坏卡搞崩整页**。
- **storage**：单键上限约 32 KiB，撑爆表现为 `SRC_RUNTIME`；**不要逐卡片读写 storage**，整页汇总 slug 后按桶批量读写一次；字符串 ID 哈希取模会生日碰撞（用桶内线性探测保证单射）、非数字 ID 必须持久化（只放内存 Map 冷沙箱直开会「未找到影片」）；分桶接近上限时淘汰最旧键，**禁静默跳过写入**。
- 大段切片替换函数体后，**跑「函数定义名与调用名差集自检」**确认无遗漏（索引替换极易连带删掉相邻辅助函数）。
- 网络层按**全调用时间预算**设计，不是单请求超时（宿主常规脚本总时限仅约 12 秒：初始化 6 / 线路探测 6 / 主线路首探 3）；时限由 `host.info.limits.timeoutMs` 暴露。

---

## 6. 卡片 / 详情 / 搜索 / 账号（真机高频项）
- **卡片集数字段**：每卡显式返回**数字** `episode_count≥1`、`total_episodes≥ep_count`、布尔 `is_finished`；缺失或为 0 → 真机渲染未替换的 `更新至 {0} 集`，而静态与沙箱全过。文字徽标转整数（`20集`→20、`更新至第476集`→476 且 `is_finished:false`、`全30集`→30 且 `is_finished:true`）；8 位日期期号**不计入集数**，非数字最新集用 `update_label`（完整显示名，不带「更新至/集」前后缀）承载，只填 `episode_count:1` 会让真机显示「更新至 1 集」；解析后把集数文案从 tag 剔除避免重复；占位/预告/待播卡（无资源）从列表屏蔽；**禁在列表阶段预判能不能播**（判断需逐条探播放地址，请求量不现实；留到 `playback()` 用 `APP_ERROR` 说清楚）。占位符残留（`{}`/`[object`/`undefined`/`NaN`）返回前逐卡正则过一遍。
- **详情**：完结态/热度/作者/标签等元数据**限定详情头部信息容器解析**，禁对整页模糊正则（`/完结/.test(html)` 会命中底部「猜你喜欢」把在更剧标成已完结）；标签选择器对照真实 HTML 写精确（`/tag/` vs `/video-tag/` 写错会恒空）；简介剥离区块标题前缀（`剧情简介：`）；`detail` 只取**一条主线路**的集按集号连续排序（多线路同集全拼会造数百集假数据触发 `SRC_PARSE`）。**主线路择优分两步、先保可播再优集数**：① 先剔除不可播线路（无后缀播放器页、空容器、只有标题无地址）② 在可播线路中按集号去重统计有效集数取最多者；**禁按 DOM 顺序取第一条**（首条常是残缺线路）。
- **多季**（客户端 3.9.3+，沿用 `apiVersion:"1"`，不需新能力开关）：卡片与详情返回**一致**的字符串 `series_id`（系列组号，非单季视频 ID）与整数 `season`（1 起）；有可靠季清单详情补 `seasons:VideoCard[]`；**集号 `ep` 只在本季集表内使用**，每季独立 ID/集表/续播；上游只有一份连续集表、无独立季详情时**保留原集表别复制视频造假第二季**；季号未知就省略，不用发布时间/热度/下标编造；大组号必须在 JSON 解析前保留十进制原文（被数值舍入转字符串救不回）。分集名来自 `episodes[].title`，不是季名或 URL。图文混排条目补 `kind:"post"` 并 `posts:true`+导出 `post({id})`，否则客户端按视频 ID 请求 detail/playback 报错。
- **搜索**：固定回传 `keyword:q`；空词/0 命中严格 `items:[] pages:0 total:0`（别虚报 pages1）；参数名从真实页/接口确认（`wd/name/keywords/kw`）；**锁定搜索结果主容器**排除底部猜你喜欢/热榜，避免误杀标签/演员命中；客户端二次过滤**只在上游确实兜底吐热榜时**启用，且过滤文本覆盖标题+简介+标签（只 `title.indexOf(q)` 会误杀）。上游真不支持分页就显式 `pages=items.length?1:0` 且 `page>1` 返空。
- **账号**：多集源第 2 集起仅需登录即可解锁时，**必须 `account:true` + 按真实页面声明 `manifest.account`**（登录标识、密码长度规则、验证码字段、`register` 确认密码用 `confirmOf`、不开放注册设 `register.enabled:false`、云端 `features` 按实有）；凭据只走 `host.auth.token`/SessionStore，**禁写 `host.storage`**；`features`（favorites/history/following/profile **默认全 true**）与导出方法 1:1，站点无个人主页显式关，否则「我的主页」满屏「资料未完整加载」；`history:true` 须**成套**导出 `accountHistory/accountHistoryRecord/accountHistoryDelete`；**取址需建会话时，在同一次 `playback()` 内用 `host.fetch` 发原生 HTTPS 并等待成功**（宿主才把本次 `Set-Cookie` 限定到该源本次媒体会话，供主清单/子清单/分片/Range 用），只在 `detail()` 请求、读浏览器 Cookie、复用上次的链都建不起会话；Cookie 不进返回值/URL/日志/storage。开放邮箱注册且无人机验证的账号源，用公开一次性临时邮箱自行跑通 `authSendCode→register→logout→login→me→受限集 playback→登出后 401` 闭环（试 2 家拿不到码就停手问用户要号，别无限换服务；判付费墙优先看接口报错文案）。

---

## 7. 验收的有效性（防自欺，最重要）
- **禁写死「只认抓到的那一份 HTML」**：解析器带兜底链（链接 `href→data-url→封面内资源ID`；标题 `<h1>→og:title→<title>`；封面 `data-src→src→背景图`）。任一属性改名就整页 0 条。
- **沙箱与制作者用同一份 HTML → 全绿却救不了真机**：必须拿**多份不同模板样本**（首页/分类/详情/播放各≥1，最好换频道再取一份）验解析；**跨根域实证**——一条域名规律只在**一个根域**验过就写成通用规则会在下个根域失效，至少 2–3 个不同页面绝对 URL 各实测一次再写推断函数。
- **条数>0 ≠ 正确**：用站点单页真实满额（如 81/61/24）逐页反查；**同选择器命中多个并列容器要枚举合并**，只取首项会漏容器却照样 PASS。
- **诊断脚本先自校准再下结论**：探针用已知答案样本先验一遍；探针自崩（`ERR_INVALID_URL`/拼接错）先修探针，**绝不把探针失败当站点失败**。无阶段名的 `fetch failed` 直接读验收器实现定位（别用 `--json` 碰运气）。
- **多集源必须探活 `ep>=2`**（自动化默认只测第 1 集试看，第 2 集登录门槛会被漏掉）。
- **沙盒探活因 IP 绑定回 403** 可加 `--skip-media`，但**用之前先回查自己本版改了什么**（归因顺序：自己的改动→沙盒网络/IP→站点），跳过项在交付里 **❗ 单独标注**、只能说「静态/解析全绿、媒体未验」；**绝不为凑全绿退回真机播不了的链路**；以真机实证为准并如实披露。

---

## 8. 频控与稳定性
- **并发默认 ≤4（硬上限）**。对没画像过的新站/SSR/聚合站，**首轮默认串行或 ≤2、间隔 ≥1.5–2 秒**；HTML 大页（>100 KB）并发 1、间隔 ≥4 秒、每轮 ≤6 个；列表/线路优先走 5 KB 级 JSON 接口；证实不限流才升到 ≤4。实证：8 路打首轮把「1 轮探站」打成 4 轮；8 并发抓一页 526 KB 直接封禁、纯冷却 24 分钟。
- **同页只抓一次、落盘复用**；浏览页别每屏都打接口（一屏 9 次很快把 IP 推进频控区）。
- 站点会间歇返回验证页（HTTP 200 但结构不符）：别只校验长度，要校验内容特征 + 有限重试。
- **多个制源任务并行时频控额度是共享的**（同出口 IP），撞 429/间歇 502/挂起先怀疑并发打太满，**不得因「我这轮没发多少请求」就断定站侧问题**，更不得据此退回真机播不了的链路。

---

## 9. 交付与汇报口径
- 交付可直接导入的 v1 单文件 JSON；**无脚本环境就交付 `manifest.json`+`source.js` 两份源码文本**，并说明未签名、待本地签名与真机。
- **逐项标「通过 / 未通过 / 未测 / 不适用 / 待真机验证」并写明测试平台**：能打包、能导入、能播放、已上架是**四个不同结论**；只测手机就不标 TV 通过。
- **写进 `description` 与汇报的计数一律由脚本从实测数据算出再注入，别手写**（频道数/线路数/域名数/集数上限从数据 reduce）。
- 已知限制写进 `description` 或当面说明（搜索上限、部分影片无可播源、账号链路未实测），**别隐瞒成「完全可用」**；失败先分清是站点侧还是我方可控，别把网络侧问题包装成已修复。
- 回复语言跟随用户；不在回复里复述站点露骨标题/标签/缩略图。

---

## 10. 新建 vs 升级 差异
- **新建**：先探站判型，再逐模块盘点；站点真实存在的模块全接（禁漏接禁虚标）；`manifest.version` 默认从 `1.0.0` 起，之后每改最后一段 +1（semver）。
- **升级旧源**：
  1. **对照合并旧源、不由零重写**——先读懂旧 code 的播放/账号/频道/排序/封面处理，能复用就复用。
  2. **保留原 `manifest.id`**（原地更新才保点赞），`version` 三段递增；**签名源必须由原签发方重新签名**（去掉签名或换私钥重签都不算等价更新，投上游会被判成变更签发方）。
  3. **升级第一步 = diff 旧包的 `network.origins` 与代码里的 fetch 路径**，标出「它为什么能播」，**默认全部保留**——宿主 `host.fetchAsync` 白名单**只认 `origins`、`mediaOrigins` 不参与**，旧包能播常靠某媒体 CDN 在 origins 里，别照「第三方媒体域只写 mediaOrigins」把它删了（这是最常见的升级翻车）。
  4. 老源最常缺 `mediaOrigins` 全量清单与绝对地址护栏，优先复核。
  5. 改主线路择优逻辑要极谨慎：无可用可播性判据时**沿用旧源取序**（可播性优先），把「集数择优」留到真机确认某线路可播之后再开。
  6. 材料不全就停下来问，不猜域名/接口/站点有没有某模块。

---

## 11. 能力 ↔ 导出方法 对照（开 `true` 必须补齐）
| 能力 | 必选方法 | 最易写错 |
| :-- | :-- | :-- |
| `home` | `home({page,size})` | 检测默认调它，第 1 页≥1 条，越界返 `[]` |
| `search` | `search({q,page,size,kind})` | 回传 `keyword:q`；乱码词别兜底热榜 |
| `detail.episodes` | `detail({id})` | `ep_num` 是 1 起始集号且本季唯一；未知 ID `throw`；纯图文可省此项只需 `posts` |
| `playback.hls/mp4/flv` | `playback({id,ep})` | 按真实 ep 定位、越界 `throw`；返回上游原始 `https://`，与开关一致 |
| `catalog.categories` | `category({cate,page,size,sort,order})` + 非空 `manifest.catalog.channels` | 只开能力不写 channels → 分类页全空；`category` 只回 `{items,pagination}` |
| `catalog.tags` | `tags()`/`hotTags()`/`tagVideos({tag,...})` | 入参 `tag` 是 `TagItem.name` 显示名非 slug |
| `catalog.rankings` | `rank({kind})`+`searchHot()` | 两方法缺一不可；`rank` 按 kind 映射；条目字段是 `video_id` 非 id |
| `catalog.authors` | `popularAuthors()`/`user()`/`userStats()`/`userVideos()` | 稳定正整数作者 ID |
| `detail.related` | `related({id})` | 返回 `{items}`，去重排除失效 |
| `detail.comments` | `comments({id,ep,page,size})` | 时间字段 `time`、头像 `avatar` |
| `posts` | `posts()`/`post({id})` | 混排补 `kind:"post"`；不伪造假集 |
| `account` | `login()/logout()/me()`+实际互动方法 | 凭据走 `host.auth.token` |
| `lines` | `discoverMirrors()`+`probeLine({baseUrl})` | **开 lines 必须实现 `probeLine`**，内部只做 1 次最轻业务请求、不碰播放 CDN（缺失时宿主退回用 `home({page:1,size:1})` 判活，重且慢易误判坏线路）|

**ID 选型**：正整数（≤15 位）直接转 Number 零存储；聚合「源代号+正整数」用 `sourceCode*1e9+vodId` 双射编码零存储；仅 slug/UUID 用确定性 52-bit 哈希 + 分桶映射（≤64 键、单值≤32 KiB），绝不每条单占一键。
