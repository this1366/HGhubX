# RFC 0002：源广场（hub）客户端接入

- 状态：已实现（v1，持续迭代中）。源广场客户端契约以本文件为准，通用导入/预览管线见 [`docs/subsystems/source-plugins.md`](../subsystems/source-plugins.md)。
- 接口字段来自 2026-12-31 对 `https://hub.zxsos.codes` 的实测抓包与页面脚本；标注「待核实」的项目不得凭猜测实现。

客户端不内嵌源广场网页。源广场只提供「发现 + 授权下载」，源包体一律交回既有导入管线（`source_resolve_import` → `validate_package`/`verify_package` → 覆盖安装），广场不构成任何信任豁免。

## 边界与固定约束

- **固定 origin**：只允许 `https://hub.zxsos.codes`。不新增「任意 URL 打开」入口，不为它放宽全局 CSP、Origin 白名单或 `trusted_auth_origin`（不变量 6）。
- **只读优先**：目录浏览、搜索、详情只发 `GET /api/catalog`（匿名可用）。登录后才出现下载、上传、解锁、点赞等写操作。
- **目录缓存**：`GET /api/catalog` 默认优先读应用数据目录的 `hub_catalog.json`（TTL 30 分钟、权限 `0600`、仅公开目录文档），实现打开秒开；下拉或点刷新按钮以 `hub_catalog({ refresh: true })` 强制联网，联网失败回退旧缓存。
- **本地屏蔽**：按作者（`authorId` / 昵称）、源名称（`name`）、标签（`topics`）精确匹配三类规则，命中条目在客户端目录过滤中隐藏；规则仅存本地 `localStorage`（`hghubx_hub_block_rules_v1`），不上传、不影响服务器数据；常规筛选计数与购物车同步排除已屏蔽条目，可在「屏蔽管理」中逐条移除或清空。「今日更新」与「今日上架」按官网原始目录统计与展示，不受本地屏蔽规则剔除；「已下架」数同样按原始目录计算（即 `unlockedSlugs` 中不出现在原始目录的 slug 数），与官网「另有 N 个暂不在当前可见目录中」同口径。
- **消息中心**：源广场顶栏铃铛按钮显示未读消息总数黑色数字角标（为 0 时不显示，与屏蔽管理角标同款），点开按互动 / 收藏更新 / 关注动态 / 求源 / 协作 / 系统分类浏览 `GET /api/authors/me/inbox`；已读状态按 `authorId` 存本地 `localStorage`（`hghubx_hub_inbox_read_v1`，每账号最多 500 条），不向服务端写已读，切换账号不串状态。
- **积分与转账**：源广场列表顶部账号名与「已购源」按钮之间显示积分图标与余额，点开查看余额、今日新增积分（与「最近流水」同源 `/api/authors/me/points`，按每页 100 条向前翻页覆盖今天一整天流水，仅统计正增量、不记减少；以与「核对对方」同款的描边胶囊显示在余额右侧，文案为「今日新增 +N」）、签到/趣味点数/已解锁摘要、规则说明、最近流水与转账表单；弹窗标题显示当前账号昵称，右上角只保留刷新图标，已购源入口不放在积分页（从列表顶部「已购源」进入）。转账前先核对收款人（支持作者 ID / @TG 用户名 / 数字 ID），按服务端 `transferFeePercent` 与 `transferMinCheckinDays` 做前端校验，提交走 `POST /api/points/transfer`，成功后刷新余额与账号态。不缓存余额、不保存收款账号或转账记录。
- **解锁与导入前置检查**：详情页主按钮对未锁定源保持「导入/更新」，未解锁源显示「解锁」，点击弹确认（成本 = 条目数 × `site.points.unlockCost`，含余额与不足提示，网页同口径），确认后 `POST /api/points/unlock` 并自动继续导入。单源导入若目录版本与本地已装一致，弹「已安装相同版本」确认（可选不导入）；批量导入自动跳过与本地一致的源并提示跳过数量，未解锁的源合并为一次解锁确认后再导入。**批量购买（多于 1 个待导入源）支付成功后不直接全量导入**：先用 `POST /api/download-urls` 取下载链接，再经 `source_preview_urls`（并发抓取、校验并暂存源包，返回 `SourceImportPreview::Bundle`）弹出应用内置的导入选择页（显示新增 / 已安装 / 分组，默认仅选「新增与更新」，可一键「全选」或逐条勾选），用户点「导入所选（N）」后由 `source_commit_preview` 真正安装；单源仍保持直接导入。无论选择导入还是取消，均清空购物车；已付积分的源保持解锁状态，取消后不自动导入，之后可自行在详情页手动点导入；导入成功后停留在源广场列表页，本地源状态后台刷新。
- **求源**：源广场标题栏旗帜图标进入求源广场，匿名可浏览 / 搜索 / 筛选（全部 / 求源中 / 悬赏中 / 已解决，排序同网页）/ 分页（每页 20）；登录后可发布求源（PoW `action=manage`，标题 2–40 字、悬赏 0–100,000 发布即托管、每 24 小时 1 条）、同求、加赏、指路已有源（提交候选 slug）；发起人可采纳候选（`resolve` + slug，结算返回 `bountyPaid`/`bountyRefunded`）或重开（`reopen`）；已解决的求源可直接一键导入其 `resolvedSlug`（走解锁/导入前置检查流程）。
- **凭据**：广场登录凭据（密钥/会话 Cookie）视为秘密：单独存储且权限 `0600`、`Debug` 与日志一律脱敏（不变量 10）、不进入源包体、不进入 `hghubx-src://` 分享与局域网同步，作用域绑定账号与代次（不变量 3）。
- **未知不是空**（不变量 1）：目录请求失败、未登录、认证失效必须分别显示为错误 / 未登录 / 需重新认证，不得显示为「已是最新」或「没有可用源」。

## 已核实的接口

| 接口 | 方法 | 鉴权 | 请求 | 响应要点 |
| --- | --- | --- | --- | --- |
| `/api/catalog` | GET | 匿名 | 无（一次返回全量目录，客户端本地筛选） | `items[]`、`groups[]`、`bundles{}`、`leaderboard[]`、`latestAnnouncement`、`announcementCount`、`announcements[]`、`site` |
| `/api/authors/me` | GET | Cookie（same-origin） | 可选头 `X-Plaza-Home: 1`、`X-Plaza-Catalog: 1` | `authed`、`isAdmin`、`author{id,nickname,createdAt}`、`telegramBound`、`telegramSuffix`、`telegramRebind`、`channelFrozen`、`channelVerifiedAt`、`points`、`checkinDays`、`checkinStreak`、`unlockedSlugs[]`、`nicknameQuota`、`sources[]`、`incomingInvites[]`、`sentInvites[]` |
| `/api/authors/me/inbox` | GET | Cookie | 无 | `{ authorId, items:[{ id?, kind, title, text?, time, slug? }] }`；`401`/`403` 视为登录失效并清空本地 Cookie |
| `/api/authors/me/points` | GET | Cookie | `?limit=25&offset=0` | `{ balance, checkedInToday, checkinStreak, checkinDays, checkinReward, diceRemainingToday, diceDailyLimit, unlockedCount, unlockCost, likeReward, unlockAuthorEvery, unlockAuthorShare, transferFeePercent, transferExempt, transferMinCheckinDays, ledger:[{ id?, kind, delta, balanceAfter, createdAt, meta? }] }`；`401`/`403` 清空本地 Cookie；成功响应不含 `authed` 字段，由客户端 Rust 层注入 `authed: true` |
| `/api/points/recipient` | GET | Cookie | `?q=<urlencoded>`（作者 ID / @TG 用户名 / 数字 ID） | `{ authorId, nickname, bound }`；`400`/`404`/`422` 映射为收款账号无效 |
| `/api/points/transfer` | POST | Cookie | `{ toAuthorId, amount }`（`amount` 为正整数） | `{ recipientNickname, amount, fee, netAmount, balance }`；`402` 余额不足、`400`/`404`/`409`/`422` 不满足转账条件、`401`/`403` 登录失效 |
| `/api/points/unlock` | POST | Cookie | `{ slugs, expectedCost }`（`expectedCost` = 条目数 × `site.points.unlockCost`，与网页 `UnlockConfirmModal` 同口径） | `{ unlockedSlugs, balance }`；`402` 余额不足、`400`/`409`/`422` 请求被拒（如成本校验不符）、`401`/`403` 登录失效 |
| `/api/requests` | GET | 匿名可读（可带 Cookie） | `?status=all\|open\|bounty\|resolved&sort=hot\|bounty\|latest&page=N&limit=20&q=...` | `{ items, counts, page, totalPages, filteredTotal }`；条目含 `id/title/status/authorId/authorNickname/createdAt/siteUrl/note/upvoteCount/bountyPoints/bountyStatus/bountyContributors/resolvedSource/submissions` |
| `/api/requests` | POST | Cookie + PoW（`GET /api/challenge?action=manage` → body `powToken`/`powSolution`） | `{ title(2–40字), siteUrl?, note?(≤300), bounty(0–100,000), website:""（蜜罐固定空） }` | 创建的求源条目；每位作者每 24 小时 1 条，超限 `429`；`402` 余额不足 |
| `/api/requests/{id}/upvote` | POST | Cookie + `X-Plaza-Vote-Author: <authorId>` | `{ active: boolean }` | `{ upvoteCount }` |
| `/api/requests/{id}/bounty` | POST | Cookie | `{ amount: 1–100,000 }` | 更新后的求源条目；`402` 余额不足 |
| `/api/requests/{id}/submissions` | POST | Cookie | `{ slug, note? }` | 更新后的求源条目（候选源） |
| `/api/requests/{id}/resolve` | POST | Cookie（发起人/管理员） | `{ action: "resolve"\|"reopen", slug? }`（resolve 需带候选 `slug`） | `{ bountyPaid, bountyRefunded, bountyRecipientNickname }`；采纳结算 100% 发放给源主作者，采纳本人作品则原路退还 |
| `/api/authors/me/library` | GET | Cookie | 带账号标识（字段名待核实）；账号变化时返回 `409`、`{code:"LIBRARY_ACCOUNT_CHANGED"}` | 待核实 |
| `/api/challenge?action=upload` | GET | Cookie | 无 | `{ token, salt, difficulty }`；PoW 为 SHA-256(`${salt}:${nonce.toString(36)}`) 前 `difficulty` 位为 0 |
| `/api/sources` | POST | Cookie + PoW | `{ packageInput, manageToken?, authorNote?, isAdult?, allowReplaceSignature?, powToken, powSolution, website }`；单源包 ≤ 2 MiB | `{ status, action, slug, version, item, ... }`；`SIGNATURE_MISMATCH_OWNER_CAN_OVERRIDE` 可开启替换自签名重试，`TURNSTILE_REQUIRED`/`CAPTCHA_REQUIRED` 需网页人机验证。客户端支持"从本地已安装导入"：本地源包 JSON 经 `source_export_package` 命令导出（与分享/局域网推送同口径），可按本地自定义分组整组勾选（含「未分组」行，同样带整组勾选框）、单个勾选或全选批量上传，列表上方不设分组筛选胶囊、直接展示分组行（含未分组块）且默认折叠、经分组头箭头展开，逐个串行提交、出错即停并保留已完成计数；「上传所选」旁的「保存本地」经 `source_export_package_file` 把所选源合并导出为单个可再导入的 `bundleVersion: 1` 合集 JSON 文件（单源直接写原始包 JSON），桌面写入下载目录并打开位置、iOS/鸿蒙拉起原生分享、Android 经 `AppBridge.shareFile`（FileProvider + ACTION_SEND）调起系统分享，交互与「设置 → 导出诊断日志」同链路（导出文件不含 Cookie、凭据与插件 KV） |
| `/api/sources/{slug}/like` | POST | Cookie + `X-Plaza-Vote-Author: <authorId>` | `{ active: boolean }`（点赞/取消点赞，与官网 `yt()` 同口径） | 投票计数结果（如 `likeCount`/`userVote`）；`401`/`403` 登录失效 |
| `/api/sources/{slug}/unavailable` | POST | Cookie + `X-Plaza-Vote-Author: <authorId>` | `{ active: boolean }`（反馈不可用/撤回，与官网 `bt()` 同口径） | 投票计数结果；`401`/`403` 登录失效 |
| `/api/source-votes` | GET | 匿名 | 无 | `{ asOf, items:[{ slug, updateCount, likeCount, unavailableCount, commentCount, recentLikes7d, recentUnavailable7d }] }` |
| `/api/source-votes/me` | GET | Cookie + `X-Plaza-Vote-Author: <authorId>` | 无 | 当前账号各 slug 的投票状态（`like`/`unavailable`） |
| `/api/sources/{slug}/comments` | GET / POST | 匿名可读 / Cookie 写 | `?page=N&limit=20`；POST `{ content(≤500), parentId? }` | `{ items:[{ id, authorId, authorNickname, isSourceOwner, isAdmin, kind, content, createdAt, replyTo? }], total, page, totalPages }`；POST 返回 `{ comment, commentCount }` |
| `/api/sources/{slug}/comments/{id}` | DELETE | Cookie | 无 | `{ commentCount }` |
| `/api/download-urls` | POST | Cookie（**不带** `X-Plaza-Download`；该头仅用于 `/s/<slug>.json` 与 `/api/bundle`） | `{ account, slugs:[...] }`（`slugs` 按字典序排序）；批量/预设另有 `{ account, preset, selection }` | `{ mode:"direct", items:[{slug,url}] }` 或 `{ mode:"preset", url }`；`402` 需解锁、`404`/`409` 集合已变更 |
| `/api/bundle` | GET | Cookie + `X-Plaza-Download` | `?slugs=a,b,c` 或 `?preset=all&selection=<hash>` | `{ bundleVersion:1, sources:[...] }`；`413` 时页面按半数拆分重试 |
| `/s/<slug>.json` | GET | **需登录**（匿名返回 `{"error":"链接无效，请登录源广场重新获取"}`） | 头同上 | 单个源包（`.hgsrc` 同款 JSON） |
| 下载 CDN（`download-urls` 返回的 `url`） | GET | 无（`credentials: omit`） | 无 | 源包 JSON |
| `/api/authors/me/member` | POST | Cookie + `X-Plaza-Author: <authorId>` | `{ action:"preview"|…, ticket, suffix, reason? }` | Telegram 绑定/换绑（客户端不做，仅留档） |

**登录**：`POST /api/authors/login`（same-origin 凭据），请求体 `{"key":"hgak_…"}`；成功响应通过 `Set-Cookie` 下发会话，Cookie 名不固定，客户端按 `Set-Cookie` 原样保存 name=value，登录后再用 `GET /api/authors/me` 取账号态。`POST /api/authors/logout` 为登出入口。登录只保存 Cookie（`hub_session.json`，0600），不保存密钥本身。**待核实**：Cookie 过期时间与登录失败时的错误响应字段（当前任意非 2xx 均映射为 `error.hubLoginFailed`）。

**多账号切换（本地）**：保存列表存 `hub_accounts.json`（0600，上限 10 个，条目为 `authorId/nickname/savedAt/cookies`，不含密钥）。`GET /api/authors/me` 成功后以响应身份自动登记/刷新当前会话条目（同时覆盖旧版单会话文件的迁移与 Cookie 轮换），401/403 时移除 `active` 条目；命令 `hub_saved_accounts` / `hub_switch_account(authorId)`（换 Cookie 后立即 /me 校验并激活）/ `hub_remove_saved_account(authorId)`（删除当前生效账号时同时清空本地会话）。登出走服务端 `POST /api/authors/logout`，会话随之失效，故同步从保存列表移除当前账号；其他保存账号不受影响，未登录状态下也可直接切回。账号弹窗标题显示「账号 · 当前账号昵称」，列表中各账号的作者 ID 支持长按复制。源广场账号行昵称在「已登录且存在其他保存账号」时点击直接切换到该账号、长按打开账号弹窗（含退出登录）；未登录或仅有一个保存账号时点击与长按均打开账号弹窗。

### 目录条目字段

`slug`、`baseManifestId`、`groupId`、`groupName`、`isGroupPinned`、`name`、`version`、`description`、`topics[]`、`authorNote`、`author`、`authorId`、`authorNickname`、`coowners[{authorId,nickname,joinedAt}]`、`networkMode`（`http`/`browser`）、`origins[]`、`capabilities{home,search,categories,rankings,authors,posts,account,lines,hls,mp4}`、`signatureStatus`（`unsigned`/`self_signed`/…）、`signatureFingerprint`、`rawBytes`、`originalRawBytes`、`codeMinified`、`importCount`、`likeCount`、`unavailableCount`、`commentCount`、`recentUnavailable7d`、`recentLikes7d`、`healthWarning`、`isFeatured`、`isAdult`、`updateCount`、`contentUpdatedAt`、`createdAt`、`updatedAt`。

`site.points` 提供积分口径（`unlockCost`、`unlockAuthorShare` 等），详情页未解锁源的按钮显示「解锁」，确认弹窗按 N 计算成本与余额。`bundles` 是页面预生成的预设合集（`all`/`safe`/…）元数据，**不是**客户端必用路径。

## 版本分组与来源比对

- 同一 `groupId` 的目录条目互为「另有 N 版」；`groups[].pinnedSlug` 表示组内主推版本。
- 源包与本地条目的比对规则与页面一致：`signatureStatus === "self_signed"` 时取 `baseManifestId`，否则取 `slug`，与包体 `manifest.id` 比较；不一致视为集合已变更（页面报「合集与选择不一致」）。
- 更新判定：本地已装源的有效 id 与目录条目 id 匹配后，按语义版本比较 `version`（`updatedAt`/`updateCount` 仅用于提示），与 Rust `source::manifest::semver_gt` 同口径。
- 目录筛选状态（客户端口径）：目录条目有效 ID 为 `signatureStatus === "self_signed" ? baseManifestId : slug`，**只与 `source_state().sources[].id`（即包体 `manifest.id`）精确匹配**。同组多版本共享 `baseManifestId`，仅凭 ID 无法区分装了哪一条，因此当同有效 ID 在目录中有多个条目时需二次消歧：本地 `name`+`version` 与该条目一致，或本地 `author` 与条目作者一致且版本更高，才算命中；否则不视为已安装。命中且同版本为「已安装」（与账号解锁状态无关，切账号计数稳定）；命中且版本更高时，仅当 `unlockedSlugs` 含该条目 `slug`（或为本人上传）才标「可更新」，否则按未解锁走积分确认，避免点击更新直接触发下载 `402`。未命中且非本人上传、`unlockedSlugs` 不含该 `slug` 时为「未解锁」。导入前置解锁检查 `needsUnlockFor` 严格按下载鉴权口径：非本人上传且 `unlockedSlugs` 不含该 `slug` 时，一律先走 `POST /api/points/unlock` 确认。版本比较与 Rust `source::manifest::semver_gt` 同口径（取 `major.minor.patch`，忽略 `-` 后缀）。
- 「今日更新」四态循环按钮（客户端口径，对齐官网排序/筛选）：默认「今日更新」（`item.updatedAt >= 本地时区当天 0 点`），每点一次按 今日更新 → 今日上架（`createdAt >= 当天 0 点`）→ 最多点赞（`likeCount` 降序）→ 最多导入（`importCount` 降序）→ 今日更新 循环；当天 0 点随目录刷新重算，计数与列表基于官网原始目录 `catalog.items`（不剔除已购源或本地屏蔽项）。「全部」按钮兼作 全部 ↔ 关注 切换（默认「全部」，点击切到「关注」，再点击回到「全部」），「未解锁」按钮兼作 未解锁 ↔ 已安装 切换（默认「未解锁」，点击切到「已安装」，再点击回到「未解锁」），原独立「关注」「已安装」筛选按钮移除。关注筛选与关注动态的源列表均按「未解锁优先、其余按更新日期倒序」排列。详情页标签点击改为按 `topics` 精确筛出同标签源（不再直接屏蔽），列表顶部显示可清除的标签筛选条。
- 源广场列表卡片（客户端口径，仅列表页）：四行内容居中排布——第一行名称（最多 5 个字，超出以 `...` 代替）与版本号；第二行「未解锁 / 已解锁 / 可更新」状态（未解锁、可更新统一使用 `text-danger`，与关注动态作者名同色；已解锁为 `text-mut`）后接「已安装 / 未安装」（未安装同样 `text-danger`），再接 18+/健康提示；第三行作者名（不带「作者：」前缀）+ 导入数 + 点赞数；第四行 `MM/DD HH:mm` 时间。不显示简介；源广场内所有红色状态文字统一为 `--p-danger`（与关注动态作者名一致），右侧「加入购物车」按钮相对左侧卡片垂直居中，已解锁/已安装/可更新时置灰（`text-mut bg-s2`）且禁用，仅未解锁源可点；状态为「已解锁且未安装」（`statusOf` 返回 `unlocked`，含本人上传）的条目在「加入购物车」按钮上方显示与「试播检测」同款的黑色「安装」按钮（`IDownload` 图标），点击直接走单源导入流程（`runImport`，已解锁无需积分确认），导入中显示「正在导入…」并禁用其余列表操作，导入成功后随本地源状态刷新消失，已安装/可更新条目不显示。详情页与求源等页面仍保留完整名称、简介、作者前缀与 `YYYY/MM/DD HH:mm` 时间。
- 详情页交互：左上角标题区长按屏蔽/取消屏蔽此源；「作者：昵称」以与标签按钮同款的胶囊样式排在「关注」按钮左侧，点击按 `authorNickname` 搜索该作者全部源，长按屏蔽/取消屏蔽作者（已存在对应维度屏蔽规则时移除，否则新增）。点赞/点踩按钮与 `/api/sources/{slug}/like|unavailable` 同步，可再次点击撤回，状态来自 `/api/source-votes/me`。评论弹窗对接 `/api/sources/{slug}/comments` 的读取、发表、回复与删除。「加入购物车」仅在该源状态为「未解锁」时显示，已解锁/已安装/可更新时隐藏。导入/解锁期间设关闭保护窗口，成功后仅退回源广场列表而不关闭弹窗。
- 筛选（客户端口径）：目录筛选按钮中「可更新」与「上传」（原「我的上传」）在计数为 0 时隐藏、不为 0 时显示；当前正停留在被隐藏的筛选上时自动回到「全部」。上传弹窗标题为「上传源广场」。
- 顶栏角标显隐：屏蔽管理按钮与关注动态按钮的黑色数字角标各自支持长按显隐（长按切换、再长按恢复），偏好存 `localStorage`（`hghubx_hub_badge_visibility_v1`）；角标数值计算与按钮原有的打开弹窗功能不变。
- 列表页购物车操作：不显示独立的「选源篮」横栏；只有在购物车非空（点过「加入购物车」）时，列表计数行右侧才出现「导入全部（N）」（primary 小胶囊）与「清空」（secondary 红字小胶囊，与「全选」同款）两个按钮，顺序为 导入全部 → 清空 → 选 10 个 → 全选；购物车为空时这两个按钮隐藏。
- 关注作者（纯本地，无服务端接口）：关注跟随广场账号隔离，存 `localStorage`（`hghubx_hub_follow_authors_v2`，按当前账号 `author.id` 分桶，仅保留最近 8 个账号；旧全局键 `hghubx_hub_follow_authors_v1` 的数据首次打开源广场时一次性迁移给当时的当前账号，先写新键成功再清旧键），按 `authorId` 去重，作者维度含 `nickname`/`since`/`lastSeenUpdatedAt`；切换账号只加载并显示该账号自己的关注，在其他账号点关注的作者互不可见。详情页可关注/取关；「关注动态」按作者分组列出目录内其全部源，默认全部折叠，标题显示「关注动态 ♥ 源总数」（心型图标位于文字与纯数字总数之间），`updatedAt > lastSeenUpdatedAt` 视为「新」并计入源广场顶栏红点，点开作者条目或其任一源即把 `lastSeenUpdatedAt` 推进到该作者目录内最大 `updatedAt`。关注作者的源中若与本地安装/解锁口径比对为「未解锁」或「可更新」，则名称与版本号、以及原更新时间位置的状态文字均以红色显示，且该作者行名字也变红以便快速定位。顶栏关注按钮角标（与屏蔽管理角标同款）显示关注作者中「未解锁 + 可更新」的源总数，为 0 时退回显示未读新更新数；该角标是状态计数而非已读计数，点开源详情只推进「新更新」已读，只有解锁/购买或更新安装后对应计数才会减少。从关注动态点开源进入详情后，返回回到关注动态弹窗并保持该作者的展开状态；展开状态在源广场会话内持续保留，完整退出源广场（关闭整个弹窗）后恢复默认全部折叠。已屏蔽作者的条目不进入目录，天然不计入关注动态。
- 「上传」筛选与一键试播（客户端口径）：以 `/api/authors/me` 的 `author.id`（缺失时退回 `author.nickname`）匹配目录条目的 `authorId`（或 `authorNickname`），列出当前登录账号发布的全部源；切换账号后自动跟随新身份。「试播检测」先确保本地已安装（未安装/需更新先导入，未解锁先走 `POST /api/points/unlock`），再 `source_activate` 激活该本地源并 `notifySourceChanged(next)`，随后从 `api_feed` 随机一页（前 20 页内）的视频中随机选一个以页面栈方式进入播放页，返回即回到源广场，不切首页也不触发 `hg:home-refresh`，用于快速验证源是否正常。

## 失败与状态

| 场景 | 客户端表现 |
| --- | --- |
| 目录请求失败 / 超时 | 显示错误与重试，保留上次成功的目录快照并标记「可能已过期」 |
| 未登录 | 可浏览、可看详情；导入按钮引导登录，不显示「已是最新」 |
| 登录失效 | 清除本地凭据，提示重新登录；已装源与本地数据不受影响 |
| 下载 `402` | 弹积分解锁确认（成本 = 条目数 × `site.points.unlockCost`，含余额与不足提示），确认后 `POST /api/points/unlock` 再继续导入 |
| 下载 `404`/`409` | 提示目录已变更，要求刷新目录后重试，不自动重试 |
| 下载 `413` | 批量下载按半数拆分重试（仅批量路径） |
| 下载 `429` | 遵守 `Retry-After`，超过 60 秒则直接报错，不循环重试 |
| 包体验签失败 | 拒绝安装，保留旧版本；错误走既有 `verify_package` 语义键 |
| 广场凭据 / 下载 URL | 不写入日志、不落盘到源包体、不进入 LAN 同步 |

## 登录与导入（已实现）

1. 登录：`POST /api/authors/login` 下发 `Set-Cookie` → 仅保存 Cookie（0600）→ `GET /api/authors/me` 刷新账号态并登记到多账号保存列表；支持在保存账号间直接切换与长按复制作者 ID。
2. 导入：单源走 `POST /api/download-urls` → 拉取 `url`（`direct`）或 `preset.url` → `source_resolve_import` 校验并安装；批量购买（多于 1 个待导入源）支付成功后先经 `source_preview_urls` 生成 bundle 预览并由用户勾选，再 `source_commit_preview` 安装；覆盖升级沿用 `SourceStore` 既有流程并保留分组、备注名与别名。
3. 更新检查：按有效 ID（`signatureStatus === "self_signed" ? baseManifestId : slug` 且同族消歧）对照目录 → 列出「可更新」→ 逐条走导入流程；不新增独立更新通道。

## 验证

- 单元测试（需维护者批准后新增）：目录解析与版本分组、`self_signed` 比对规则、`402/404/409` 分支。
- 手工：匿名浏览 `GET /api/catalog` 与页面列表一致；登录态下导入一个已解锁源并覆盖升级。
- 沙箱内 `hub.zxsos.codes` 受地区限制（302 到 `/region-blocked/`），本地联调需走代理；不得为联调绕过网络策略。
