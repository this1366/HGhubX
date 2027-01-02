// Android 端 WebDAV 后台自动同步：关键节点事件统一汇入单一防抖窗口触发一次上传，
// 复用手动同步的同一互斥锁；鉴权(401/403)/网络失败进入退避，避免凭据未就绪时短时连发。
// 仅在配置了 baseUrl 且开启自动同步时工作；“同步观看历史”关闭时跳过观看历史上传（其余照常同步，不跳过整体）。
import { readPublicConfig } from "./webdavApi";
import { uploadNow } from "./webdavSync";
import { FAVORITES_CHANGED_EVENT } from "../../shared/storage/storage";

type Kind = "favorites" | "history" | "sources" | "groups" | "cookies";

// 统一合并防抖窗口：任一品类改动都并入同一次后台上传，避免 5 个独立定时器各自到期造成短时连发。
const DEBOUNCE_MS = 30_000;
// ②：视频源为结构性变更且用户最关注，单独用更短窗口尽快同步；仍保留合并，避免逐条连发撞频控。
const SOURCE_DEBOUNCE_MS = 10_000;
// 切后台/退出播放时的快速补传窗口。
const BACKGROUND_FLUSH_MS = 5_000;
// 互斥锁被手动同步占用时的延后重试间隔（不丢弃本次待同步）。
const BUSY_RETRY_MS = 15_000;
// 鉴权失败退避：401/403 后暂停自动上传一段时间，避免凭据未就绪/失效时反复撞 401。
const AUTH_BACKOFF_MS = 5 * 60_000;
// 网络失败（超时/断网）退避：较短，避免 16:09 类 put_error 超时反复重试造成请求风暴。
const CONN_BACKOFF_MS = 60_000;

let started = false;
// 互斥锁忙时统一延后，避免堆积。
let pendingBusy = false;
// 恢复/合并刚写完本地时的抑制窗口：防止同轮事件立即触发冗余回流上传。
let suppressUntil = 0;
// 鉴权/网络退避截止点：在该时刻前跳过自动上传；上传成功后清零。
let authBackoffUntil = 0;
// 单一合并防抖定时器（取代原 per-kind timers）。
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let pendingReason: Kind = "history";

// ③：对外透出的自动同步可见状态，供设置页非阻断徽标订阅（不引入额外 store，走 window 事件）。
export type AutoSyncState = "on" | "pending" | "uploading" | "ok" | "latest" | "backoff";

let lastState: AutoSyncState = "on";

function emitStatus(state: AutoSyncState): void {
  lastState = state;
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("hg:webdav-autosync-status", { detail: { state } }));
}

/** 读取最近一次自动同步状态（供设置页折叠行在面板未挂载时回显）。 */
export function getAutoSyncState(): AutoSyncState {
  return lastState;
}

/** 抑制后台自动同步一段时间（默认 12s）并清空待上传定时器；用于 WebDAV 恢复完成后避免回流上传。 */
export function suppressAutoSync(ms = 12_000): void {
  suppressUntil = Date.now() + ms;
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  pendingBusy = false;
}

async function runAutoUpload(reason: Kind): Promise<void> {
  if (pendingBusy) return; // 已有重试在途
  if (Date.now() < suppressUntil) return; // 抑制窗口内不上传
  if (Date.now() < authBackoffUntil) return; // 鉴权/网络退避窗口内不自动上传
  const cfg = readPublicConfig();
  if (!cfg.autoSync || !cfg.baseUrl.trim()) return;
  emitStatus("uploading");
  const r = await uploadNow({
    baseUrl: cfg.baseUrl,
    remoteDir: cfg.remoteDir,
    allowInvalidCerts: cfg.allowInvalidCerts,
    syncHistory: cfg.syncHistory,
    syncFavorites: cfg.syncFavorites,
  });
  // 成功（含“无变更已跳过”）→ 清除退避，恢复正常节奏；③透出 ok/latest 结论。
  if (r.ok) {
    authBackoffUntil = 0;
    emitStatus(r.message === "webdav.uploadDone" ? "ok" : "latest");
    return;
  }
  // 不跳过同步：互斥锁被占用则延后重试，而非丢弃；③仍显示待同步。
  if (r.message === "webdav.busy") {
    pendingBusy = true;
    emitStatus("pending");
    setTimeout(() => {
      pendingBusy = false;
      void runAutoUpload(reason);
    }, BUSY_RETRY_MS);
    return;
  }
  // 鉴权失败（401/403）：进入较长退避，抑制凭据未就绪时的反复撞 401。
  if (r.message === "webdav.authFail") {
    authBackoffUntil = Date.now() + AUTH_BACKOFF_MS;
    emitStatus("backoff");
    return;
  }
  // 连接/超时失败：进入较短退避，避免超时风暴；期间改动仍会合并到下次窗口后重试。
  if (r.message === "webdav.connFail") {
    authBackoffUntil = Date.now() + CONN_BACKOFF_MS;
    emitStatus("backoff");
  }
}

function schedule(reason: Kind, delay = DEBOUNCE_MS): void {
  if (Date.now() < suppressUntil) return; // 抑制窗口内不排期
  pendingReason = reason;
  // 合并：无论多少品类/事件，始终只保留一个待触发定时器，到期只发一次上传。
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void runAutoUpload(pendingReason);
  }, delay);
  emitStatus("pending");
}

// 切后台/隐藏/退出播放：按较短窗口尽快补传一次。
function onBackground(): void {
  if (typeof document !== "undefined" && document.visibilityState === "visible") return;
  schedule("history", BACKGROUND_FLUSH_MS);
}

function onVisibility(): void {
  if (document.visibilityState === "hidden") onBackground();
}

/** 在 Android WebDAV 面板挂载时启动一次（模块级单例，离开设置页后监听仍存续）。 */
export function ensureAutoSyncStarted(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  window.addEventListener("hg:source-org-changed", () => schedule("groups"));
  window.addEventListener("hg:source-cookies-updated", () => schedule("cookies"));
  window.addEventListener("hg:source-changed", () => schedule("sources", SOURCE_DEBOUNCE_MS));
  window.addEventListener("hg:profile-reset", () => schedule("favorites"));
  window.addEventListener(FAVORITES_CHANGED_EVENT, () => schedule("favorites"));
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", onBackground);
  // 手动恢复/合并完成→抑制同轮自动上传（恢复写入不算用户新改动）。
  window.addEventListener("hg:webdav-restored", () => suppressAutoSync());
  // 手动上传/恢复成功（凭据可用）→ 立即清除自动同步退避，恢复后台同步节奏。
  window.addEventListener("hg:webdav-synced", () => {
    authBackoffUntil = 0;
  });
}
