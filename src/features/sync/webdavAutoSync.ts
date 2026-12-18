// Android 端 WebDAV 后台自动同步：按关键节点事件触发，分品类延长防抖，复用手动同步的同一互斥锁。
// 仅在配置了 baseUrl 且开启自动同步时工作；“同步观看历史”关闭时跳过观看历史上传（其余照常同步，不跳过整体）。
import { readPublicConfig } from "./webdavApi";
import { uploadNow } from "./webdavSync";

type Kind = "favorites" | "history" | "sources" | "groups" | "cookies";

// 防抖窗口（毫秒）：观看历史最长（2~5min），收藏中等（30~60s），低频改动项较短（15~30s）。
const WINDOW: Record<Kind, number> = {
  history: 180_000, // 3min
  favorites: 45_000, // 45s
  sources: 20_000, // 20s
  groups: 20_000,
  cookies: 20_000,
};

// 互斥锁被手动同步占用时的重试间隔（不丢弃本次待同步）。
const BUSY_RETRY_MS = 15_000;

const timers = new Map<Kind, ReturnType<typeof setTimeout>>();
let started = false;
// 互斥锁忙时统一延后，避免多品类各自堆积。
let pendingBusy = false;
// 恢复/合并刚写完本地时的抑制窗口：防止同轮事件立即触发冗余回流上传。
let suppressUntil = 0;

/** 抑制后台自动同步一段时间（默认 12s）并清空待上传定时器；用于 WebDAV 恢复完成后避免回流上传。 */
export function suppressAutoSync(ms = 12_000): void {
  suppressUntil = Date.now() + ms;
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
  pendingBusy = false;
}

async function runAutoUpload(reason: Kind): Promise<void> {
  if (pendingBusy) return; // 已有重试在途
  if (Date.now() < suppressUntil) return; // 抑制窗口内不上传
  const cfg = readPublicConfig();
  if (!cfg.autoSync || !cfg.baseUrl.trim()) return;
  const r = await uploadNow({
    baseUrl: cfg.baseUrl,
    remoteDir: cfg.remoteDir,
    allowInvalidCerts: cfg.allowInvalidCerts,
    syncHistory: cfg.syncHistory,
  });
  // 不跳过同步：锁被占用则延后重试，而非丢弃。
  if (!r.ok && r.message === "webdav.busy") {
    pendingBusy = true;
    setTimeout(() => {
      pendingBusy = false;
      void runAutoUpload(reason);
    }, BUSY_RETRY_MS);
  }
}

function schedule(kind: Kind): void {
  if (Date.now() < suppressUntil) return; // 抑制窗口内不排期
  const prev = timers.get(kind);
  if (prev) clearTimeout(prev);
  const t = setTimeout(() => {
    timers.delete(kind);
    void runAutoUpload(kind);
  }, WINDOW[kind]);
  timers.set(kind, t);
}

// 切后台/隐藏/退出播放：观看历史与收藏按各自较长窗口补传。
function onBackground(): void {
  if (typeof document !== "undefined" && document.visibilityState === "visible") return;
  schedule("history");
  schedule("favorites");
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
  window.addEventListener("hg:source-changed", () => schedule("sources"));
  window.addEventListener("hg:profile-reset", () => schedule("favorites"));
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", onBackground);
  // 手动恢复/合并完成→抑制同轮自动上传（恢复写入不算用户新改动）。
  window.addEventListener("hg:webdav-restored", () => suppressAutoSync());
}
