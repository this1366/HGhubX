// 收藏 / 观看历史封面 —— 本机持久化缩略图缓存（IndexedDB）。
// 设计要点：
//  - 仅存本机：写入独立 IndexedDB 库 `hghubz-cover-cache`，与 WebDAV 备份载荷（localStorage 白名单
//    SYNCED_KEYS + deriveFavorites/History）完全无关，封面 Blob 绝不进入同步 JSON。
//  - 上限设置存独立 localStorage 键 `hghubz.cover.cacheLimit`，该键不在 SYNCED_KEYS 白名单内 → 备份结构与体积不受影响。
//  - 命中优先：lookup 返回 objectURL 供 <img> 秒开并刷新 lastAccess（LRU）。
//  - 未命中：capture 抓取网络封面 → 降分辨率压缩(webp，回退 jpeg) → 写入并触发 LRU 淘汰。
//  - 特性缺失（无 IndexedDB / 隐私模式）时所有 API 安全降级为 no-op，调用方自动回退原网络加载。
import { logCoverCache } from "../diagnostics/coverDiagnostics";
import { playbackLogEnabled } from "../diagnostics/playbackDiagnostics";

export type CoverStats = { count: number; bytes: number };
export type CoverLimit = number;

const DB_NAME = "hghubz-cover-cache";
const STORE = "covers";
const DB_VERSION = 1;
const LIMIT_KEY = "hghubz.cover.cacheLimit";
const MAX_SIDE = 360;
const WEBP_QUALITY = 0.72;
const JPEG_QUALITY = 0.72;

// 档位：按字节容量(MB)上限 —— 1 GB / 3 GB / 5 GB / 0(无上限)。
export const COVER_TIERS: readonly CoverLimit[] = [1024, 3072, 5120, 0];
export const COVER_DEFAULT_LIMIT: CoverLimit = 1024;
// 旧「数量」档位(100/300/500)：迁移时安全映射为 1 GB, 避免越界 / 回退空值。
const LEGACY_COUNT_TIERS: readonly number[] = [100, 300, 500];

type CoverRecord = { url: string; blob: Blob; bytes: number; created: number; lastAccess: number };

let dbPromise: Promise<IDBDatabase> | null = null;
const objectUrls = new Map<string, string>();
// 同批 key_hash 去重 + 短节流: inflight 复用同 url 并发查询; missUntil 对近期未命中 url 短路, 避免重复开 IndexedDB 事务。
const inflight = new Map<string, Promise<string | null>>();
const missUntil = new Map<string, number>();
const MISS_TTL_MS = 3000;
const inFlight = new Set<string>();
// 刷新批次去重：一次下拉刷新内对同帧重复的封面 key（url）仅抓取/落盘一次，避免批量重渲染造成的重复 capture。
let batchActive = false;
const batchSeen = new Set<string>();
/** 开启去重批次（下拉刷新开始时调用）。 */
export function beginBatch(): void { batchActive = true; batchSeen.clear(); }
/** 关闭并清空批次（务必在 finally 调用，避免跨分页 / 切源误吞后续正常抓取）。 */
export function endBatch(): void { batchActive = false; batchSeen.clear(); }

function available(): boolean {
  return typeof indexedDB !== "undefined"
    && typeof Blob !== "undefined"
    && typeof document !== "undefined"
    && typeof URL !== "undefined"
    && typeof URL.createObjectURL === "function";
}

function openDb(): Promise<IDBDatabase> {
  if (!available()) return Promise.reject(new Error("idb-unavailable"));
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          const store = db.createObjectStore(STORE, { keyPath: "url" });
          store.createIndex("lastAccess", "lastAccess");
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error("idb-blocked"));
    });
    dbPromise.catch(() => { dbPromise = null; });
  }
  return dbPromise;
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T | null> {
  return new Promise((resolve) => {
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => resolve(null);
  });
}

function done(t: IDBTransaction): Promise<boolean> {
  return new Promise((resolve) => {
    t.oncomplete = () => resolve(true);
    t.onerror = () => resolve(false);
    t.onabort = () => resolve(false);
  });
}

function revokeUrl(url: string): void {
  const u = objectUrls.get(url);
  if (u) { try { URL.revokeObjectURL(u); } catch { /* noop */ } objectUrls.delete(url); }
}

// LRU 访问时间刷新（节流）：内存/本地命中时延迟回写 lastAccess，避免每帧渲染都写 IndexedDB。
const lastBump = new Map<string, number>();
async function bumpAccess(url: string): Promise<void> {
  const now = Date.now();
  if (now - (lastBump.get(url) ?? 0) < 5000) return;
  lastBump.set(url, now);
  try {
    const db = await openDb();
    const rec = await reqToPromise<CoverRecord>(db.transaction(STORE, "readonly").objectStore(STORE).get(url) as IDBRequest<CoverRecord>);
    if (!rec || !rec.blob) return;
    const t = db.transaction(STORE, "readwrite");
    t.objectStore(STORE).put({ ...rec, lastAccess: now });
    void done(t);
  } catch { /* noop */ }
}

// 缓存变化事件总线：写入/淘汰/清空后通知订阅者（如设置页计数）刷新。
const changeListeners = new Set<() => void>();
export function subscribeCoverChange(cb: () => void): () => void {
  changeListeners.add(cb);
  return () => { changeListeners.delete(cb); };
}
let notifyTimer: ReturnType<typeof setTimeout> | undefined;
function emitChange(): void {
  if (notifyTimer !== undefined) return;
  notifyTimer = setTimeout(() => {
    notifyTimer = undefined;
    for (const l of [...changeListeners]) { try { l(); } catch { /* noop */ } }
  }, 250);
}

/** 同步探测内存镜像：命中返回已建 objectURL，未命中 null。用于首帧秒开、免占位与免联网。 */
export function peekMemory(url: string): string | null {
  return objectUrls.get(url) ?? null;
}

export function getLimit(): CoverLimit {
  try {
    const raw = localStorage.getItem(LIMIT_KEY);
    if (raw == null) return COVER_DEFAULT_LIMIT;
    const n = parseInt(raw, 10);
    if (COVER_TIERS.includes(n)) return n;
    if (n === 0) return 0; // 无上限沿用现有语义
    // 旧数量档(100/300/500)或落在 (0,1024) 的未知值：安全映射为 1 GB；其余取最近可用档。
    if (LEGACY_COUNT_TIERS.includes(n) || (n > 0 && n < 1024)) return COVER_DEFAULT_LIMIT;
    return COVER_TIERS.find((mb) => mb > 0 && mb >= n) ?? COVER_DEFAULT_LIMIT;
  } catch { return COVER_DEFAULT_LIMIT; }
}

/** 设置上限并立即执行一次 LRU 收敛；返回新上限。 */
export function setLimit(limit: CoverLimit): CoverLimit {
  try { localStorage.setItem(LIMIT_KEY, String(limit)); } catch { /* noop */ }
  void enforce();
  emitChange();
  return limit;
}

/** 先查内存镜像→再查本地持久化（IndexedDB）；命中返回 objectURL 并刷新 LRU 时间。 */
export async function lookup(url: string, tab?: string): Promise<string | null> {
  if (!url) return null;
  // 埋点可见性：IndexedDB 不可用（隐私模式/被禁）时也必须可观测，否则无法定性「根本没写入」。
  if (!available()) { logCoverCache({ op: "lookup", url, tab, status: "idb-unavailable" }); return null; }
  // 内存镜像优先：已建 objectURL 直接返回（同会话切 Tab 秒开、零 IndexedDB 读、不联网）。
  const mem = objectUrls.get(url);
  if (mem) { void bumpAccess(url); logCoverCache({ op: "lookup", url, tab, source: "memory" }); return mem; }
  // 短节流: 近期 miss 的 url 直接返回 null, 不再重复开 IndexedDB 事务。
  const until = missUntil.get(url);
  if (until !== undefined) {
    if (Date.now() < until) { logCoverCache({ op: "lookup", url, tab, source: "miss", status: "throttled" }); return null; }
    missUntil.delete(url);
  }
  // 同批去重: 同 url 并发复用同一 Promise, 一屏多卡命中同一封面只走一次 IDB。
  const pending = inflight.get(url);
  if (pending) { logCoverCache({ op: "lookup", url, tab, status: "inflight" }); return pending; }
  const task = (async (): Promise<string | null> => {
    try {
      const db = await openDb();
      const rec = await reqToPromise<CoverRecord>(db.transaction(STORE, "readonly").objectStore(STORE).get(url) as IDBRequest<CoverRecord>);
      if (!rec || !rec.blob) { missUntil.set(url, Date.now() + MISS_TTL_MS); logCoverCache({ op: "lookup", url, tab, source: "miss" }); return null; }
      let u = objectUrls.get(url);
      if (!u) { u = URL.createObjectURL(rec.blob); objectUrls.set(url, u); }
      void bumpAccess(url);
      logCoverCache({ op: "lookup", url, tab, source: "local" });
      return u;
    } catch (e) { missUntil.set(url, Date.now() + MISS_TTL_MS); logCoverCache({ op: "lookup", url, tab, source: "miss", status: e instanceof Error ? "openDb:" + e.name : "openDb-error" }); return null; }
    finally { inflight.delete(url); }
  })();
  inflight.set(url, task);
  return task;
}

/** 命中缓存的 objectURL 渲染失败时，删除坏条目以便回退网络。 */
export async function demote(url: string): Promise<void> {
  revokeUrl(url);
  if (!available() || !url) return;
  try {
    const db = await openDb();
    const t = db.transaction(STORE, "readwrite");
    t.objectStore(STORE).delete(url);
    await done(t);
  } catch { /* noop */ }
}

async function compress(blob: Blob): Promise<Blob | null> {
  try {
    let img: ImageBitmap | HTMLImageElement;
    let w = 0; let h = 0;
    if (typeof createImageBitmap === "function") {
      img = await createImageBitmap(blob);
      w = (img as ImageBitmap).width; h = (img as ImageBitmap).height;
    } else {
      const u = URL.createObjectURL(blob);
      try {
        img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const im = new Image(); im.onload = () => resolve(im); im.onerror = () => reject(new Error("decode")); im.src = u;
        });
        w = img.naturalWidth; h = img.naturalHeight;
      } finally { URL.revokeObjectURL(u); }
    }
    if (!w || !h) { if ("close" in img) (img as ImageBitmap).close(); return null; }
    const sc = Math.min(1, MAX_SIDE / Math.max(w, h));
    const dw = Math.max(1, Math.round(w * sc));
    const dh = Math.max(1, Math.round(h * sc));
    const canvas = document.createElement("canvas");
    canvas.width = dw; canvas.height = dh;
    const ctx = canvas.getContext("2d");
    if (!ctx) { if ("close" in img) (img as ImageBitmap).close(); return null; }
    ctx.drawImage(img as CanvasImageSource, 0, 0, dw, dh);
    if ("close" in img) (img as ImageBitmap).close();
    const webp = await new Promise<Blob | null>((res) => canvas.toBlob((b) => res(b), "image/webp", WEBP_QUALITY));
    if (webp) return webp;
    return await new Promise<Blob | null>((res) => canvas.toBlob((b) => res(b), "image/jpeg", JPEG_QUALITY));
  } catch { return null; }
}

/** 抓取已加载成功的网络封面，压缩后入库；带并发去重。 */
export async function capture(url: string, loadedUrl: string, tab?: string): Promise<void> {
  if (!url || !loadedUrl) return;
  if (!available()) { logCoverCache({ op: "capture", url, tab, status: "idb-unavailable" }); return; }
  if (url.startsWith("blob:") || url.startsWith("data:")) return; // 已是缓存/内联
  if (inFlight.has(url)) return;
  // 同批次同 key 已处理过则跳过（消除刷新批次内同帧重复 key_hash 抓取）。
  if (batchActive) { if (batchSeen.has(url)) return; batchSeen.add(url); }
  inFlight.add(url);
  const diag = playbackLogEnabled();
  try {
    const db = await openDb();
    const countNow = async (): Promise<number> => ((await reqToPromise<number>(db.transaction(STORE, "readonly").objectStore(STORE).count() as IDBRequest<number>)) ?? 0);
    const existing = await reqToPromise<CoverRecord>(db.transaction(STORE, "readonly").objectStore(STORE).get(url) as IDBRequest<CoverRecord>);
    if (existing && existing.blob) return; // 已缓存，跳过
    const before = diag ? await countNow() : -1;
    const res = await fetch(loadedUrl, { cache: "force-cache", credentials: "omit" });
    if (!res.ok) { logCoverCache({ op: "capture", url, tab, source: "network", status: res.status, beforeCount: before }); return; }
    const raw = await res.blob();
    if (!raw || !raw.size) { logCoverCache({ op: "capture", url, tab, source: "network", status: "empty-body", beforeCount: before }); return; }
    // 优先存压缩缩略图；压缩失败（如 AVIF/HEIF/动图解码失败）时兜底存原图字节，
    // 保证至少能命中秒开，体积由 LRU 上限收敛。
    const payload = (await compress(raw)) ?? raw;
    if (!payload || !payload.size) { logCoverCache({ op: "capture", url, tab, source: "network", status: "compress-fail", beforeCount: before }); return; }
    const t = db.transaction(STORE, "readwrite");
    t.objectStore(STORE).put({ url, blob: payload, bytes: payload.size, created: Date.now(), lastAccess: Date.now() } satisfies CoverRecord);
    const committed = await done(t);
    // 仅在事务真正 commit 后才报成功；失败暴露可观测状态，不再吞错伪报 200。
    if (!committed) { logCoverCache({ op: "capture", url, tab, source: "network", status: "put-abort", beforeCount: before }); emitChange(); return; }
    // 回填内存镜像：同会话即时命中，规避并发多事务对 IndexedDB 可见性时序造成的「刚写即 miss / 重复重抓」。
    try { if (!objectUrls.has(url)) objectUrls.set(url, URL.createObjectURL(payload)); } catch { /* noop */ }
    await enforce();
    if (diag) logCoverCache({ op: "capture", url, tab, source: "network", status: 200, beforeCount: before, afterCount: await countNow() });
    // 计数快照更新严格晚于 put 事务 commit 与 enforce() 淘汰，保证订阅方读到落盘后的最终值。
    emitChange();
  } catch (e) {
    logCoverCache({ op: "capture", url, tab, source: "network", status: e instanceof Error ? e.name : "error" });
  } finally { inFlight.delete(url); }
}

/** LRU：超出上限（非无上限）时删除最久未访问的封面。 */
export async function enforce(): Promise<void> {
  const limit = getLimit();
  if (!available() || limit === 0) return;
  try {
    const db = await openDb();
    const all = await reqToPromise<CoverRecord[]>(db.transaction(STORE, "readonly").objectStore(STORE).index("lastAccess").getAll() as IDBRequest<CoverRecord[]>);
    const list = all ?? [];
    if (!list.length) return;
    const limitBytes = limit * 1024 * 1024; // limit 单位为 MB
    // lastAccess 升序：从最新往旧累计，保留总字节 <= 上限；装不下的更旧条目淘汰。
    let total = 0;
    let keepFrom = list.length;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const b = list[i]?.bytes || 0;
      if (total + b <= limitBytes) { total += b; keepFrom = i; } else { keepFrom = i + 1; break; }
    }
    // 至少保留最新一条，避免单条即超上限导致缓存被清空。
    keepFrom = Math.min(keepFrom, list.length - 1);
    const doomed = list.slice(0, keepFrom);
    if (!doomed.length) return;
    const t = db.transaction(STORE, "readwrite");
    for (const rec of doomed) { if (rec && rec.url) { t.objectStore(STORE).delete(rec.url); revokeUrl(rec.url); } }
    await done(t);
  } catch { /* noop */ }
}

export async function getStats(): Promise<CoverStats> {
  if (!available()) return { count: 0, bytes: 0 };
  try {
    const db = await openDb();
    const all = await reqToPromise<CoverRecord[]>(db.transaction(STORE, "readonly").objectStore(STORE).getAll() as IDBRequest<CoverRecord[]>);
    let bytes = 0;
    for (const r of all ?? []) bytes += r.bytes || 0;
    return { count: (all ?? []).length, bytes };
  } catch { return { count: 0, bytes: 0 }; }
}

/** 清空全部封面缓存（计入「清理缓存」）。 */
export async function clear(): Promise<void> {
  if (!available()) return;
  try {
    const db = await openDb();
    const t = db.transaction(STORE, "readwrite");
    t.objectStore(STORE).clear();
    await done(t);
  } catch { /* noop */ }
  for (const u of objectUrls.values()) { try { URL.revokeObjectURL(u); } catch { /* noop */ } }
  objectUrls.clear();
  lastBump.clear();
  emitChange();
}
