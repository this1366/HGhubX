// 离线下载前台保活驱动：根据下载队列活跃度，驱动 Android 原生前台服务
// (__HG_ANDROID__.updateDownloadService / clearDownloadService)，让进程在下载期间
// 不被系统冻结，从而让后台 Rust 下载任务持续进行。仅在 Android 生效；其它平台静默 no-op。
//
// 与 useOfflineDownloads 解耦：自带订阅 + 列表快照，即使离线面板未挂载也能维持保活，
// 因此应在 App 启动时调用 ensureOfflineDownloadKeepAlive() 一次。
import { tr } from "../../shared/i18n";
import {
  listOffline,
  subscribeOfflineChanged,
  subscribeOfflineProgress,
  type OfflineJob,
} from "./api";

type DownloadBridge = {
  updateDownloadService?: (payloadJson: string) => void;
  clearDownloadService?: () => void;
  requestNotificationPermission?: () => void;
};

function bridge(): DownloadBridge | null {
  if (typeof window === "undefined") return null;
  const b = (window as Window & { __HG_ANDROID__?: DownloadBridge }).__HG_ANDROID__;
  return b && typeof b.updateDownloadService === "function" ? b : null;
}

let started = false;
let lastPayload = "";
const jobs = new Map<string, OfflineJob>();

function activeJob(job: OfflineJob): boolean {
  return job.status === "queued" || job.status === "downloading";
}

function aggregate(): { active: OfflineJob[]; done: number; total: number } {
  let done = 0;
  let total = 0;
  const active: OfflineJob[] = [];
  for (const job of jobs.values()) {
    if (activeJob(job)) {
      active.push(job);
      total += 1;
    } else if (job.status === "done") {
      done += 1;
    }
  }
  return { active, done, total };
}

function push() {
  const b = bridge();
  if (!b) return;
  const { active, done, total } = aggregate();
  if (active.length === 0) {
    if (lastPayload !== "") {
      lastPayload = "";
      try {
        b.clearDownloadService?.();
      } catch {
        /* ignore */
      }
    }
    return;
  }

  // 进度优先取引擎已计算的各活跃任务 progress（0..100）均值：
  // HLS 不填 total_bytes，旧版按字节比会永远 indeterminate，通知栏卡在空进度条。
  const downloading = active.filter((j) => j.status === "downloading");
  let progress = -1;
  let indeterminate = true;
  if (downloading.length > 0) {
    const sum = downloading.reduce((acc, j) => acc + Math.max(0, Math.min(100, j.progress || 0)), 0);
    progress = Math.min(99, Math.round(sum / downloading.length));
    indeterminate = false;
  }

  const payload: Record<string, unknown> = {
    active: true,
    title: tr("offline.keepAliveTitle"),
    text: tr("offline.keepAliveText"),
    channel: tr("offline.keepAliveChannel"),
    indeterminate,
    progress,
    // done = 已完成数，total = done + 当前活跃队列长度（原生副文本展示 done/total）。
    done,
    total: done + total,
  };

  const json = JSON.stringify(payload);
  if (json === lastPayload) return;
  lastPayload = json;
  try {
    b.updateDownloadService?.(json);
  } catch {
    /* ignore */
  }
}

function upsert(job: OfflineJob) {
  jobs.set(job.id, job);
  push();
}

function reset() {
  jobs.clear();
  lastPayload = "";
}

export function ensureOfflineDownloadKeepAlive(): void {
  if (started) return;
  const b = bridge();
  if (!b) return; // 非 Android 标准版：不启动。
  started = true;

  // 首次启动尝试申请通知权限（Android 13+ 无此权限通知不显示，但仍维持前台进程）。
  try {
    b.requestNotificationPermission?.();
  } catch {
    /* ignore */
  }

  // 初始快照：若已有进行中的任务则立刻拉起保活。
  void listOffline()
    .then((list) => {
      for (const job of list) jobs.set(job.id, job);
      push();
    })
    .catch(() => {});

  void subscribeOfflineProgress((job) => upsert(job))
    .then((u) => {
      // 保活驱动为应用级常驻，故意不卸载订阅。
      void u;
    })
    .catch(() => {});

  void subscribeOfflineChanged(() => {
    // 队列发生结构性变化（增删/清空）：重新拉取以保证快照准确。
    void listOffline()
      .then((list) => {
        const next = new Map<string, OfflineJob>();
        for (const job of list) next.set(job.id, job);
        jobs.clear();
        for (const [id, job] of next) jobs.set(id, job);
        push();
      })
      .catch(() => {});
  }).catch(() => {});
}

// 仅供测试 / 兜底：清空本地快照与去重标记。
export function _resetOfflineDownloadKeepAliveForTest(): void {
  reset();
}
