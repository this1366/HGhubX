// WebDAV 手动同步编排（仅 Android 调用）：捕获/合并本地 prefs、备份与原子回滚、互斥锁。
// 关键原则：严格不改现有本地读写逻辑——只读 localStorage 现成键、写回时按主键+更新时间合并去重，
// 历史进度取较新且不回退。源文件与 Cookie 的打包/应用在 Rust 侧完成。
import { STORAGE_KEYS } from "../../shared/storage/storage";
import {
  buildConfig,
  readPublicConfig,
  secureAvailable,
  webdavRestore,
  webdavUpload,
  webdavTest,
  writePublicConfig,
  type WebDavPrefsBlob,
  type WebDavRestoreResult,
  type WebDavTestResult,
  type WebDavUploadResult,
} from "./webdavApi";

const CREDENTIAL_KEY = "hghubx_credential_v1";
const ROLLBACK_KEY = "hghubx_webdav_rollback_v1";

const SYNCED_KEYS: string[] = [
  STORAGE_KEYS.sourceLibrary,
  STORAGE_KEYS.sourceOrganization,
  CREDENTIAL_KEY,
];

export type SyncOutcome = {
  ok: boolean;
  message: string;
  updatedAt: number;
  detail?: { sourceCount?: number; cookieCount?: number };
};

// 互斥锁：防止连点并发触发多次上传/恢复。
let mutex = false;
export function isSyncing(): boolean {
  return mutex;
}
function acquire(): boolean {
  if (mutex) return false;
  mutex = true;
  return true;
}
function release(): void {
  mutex = false;
}

const numArray = (v: unknown): number[] =>
  Array.isArray(v) ? v.filter((x): x is number => Number.isSafeInteger(x) && (x as number) > 0) : [];

const dedupeUnion = (a: unknown, b: unknown): number[] => {
  const set = new Set<number>([...numArray(a), ...numArray(b)]);
  return [...set];
};

type HistoryRow = { id: number; ep: number; t: number; dur: number; at: number };
const historyList = (v: unknown): HistoryRow[] =>
  Array.isArray(v)
    ? v.filter(
        (r): r is HistoryRow =>
          !!r &&
          typeof r === "object" &&
          Number.isSafeInteger((r as HistoryRow).id) &&
          (r as HistoryRow).id > 0,
      )
    : [];

const mergeHistory = (local: unknown, incoming: unknown): HistoryRow[] => {
  const byId = new Map<number, HistoryRow>();
  for (const row of [...historyList(local), ...historyList(incoming)]) {
    const prev = byId.get(row.id);
    if (!prev) {
      byId.set(row.id, row);
      continue;
    }
    // 取更新时间较新的一条；同条比较时进度 t 不回退。
    const winner = row.at >= prev.at ? row : prev;
    const loser = row.at >= prev.at ? prev : row;
    const t = Math.max(winner.t || 0, loser.t || 0);
    const dur = Math.max(winner.dur || 0, loser.dur || 0);
    const ep = (winner.t || 0) >= (loser.t || 0) ? winner.ep : loser.ep;
    byId.set(row.id, { ...winner, t, dur, ep, at: Math.max(winner.at, loser.at) });
  }
  return [...byId.values()].sort((a, b) => b.at - a.at).slice(0, 5000);
};

const mergeEpCounts = (local: unknown, incoming: unknown): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const src of [local, incoming]) {
    if (!src || typeof src !== "object" || Array.isArray(src)) continue;
    for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isSafeInteger(v) && v > 0) {
        out[k] = Math.max(out[k] || 0, v);
      }
    }
  }
  return out;
};

// 合并 source_library（按 sourceId 分桶，桶内按主键/时间合并去重，进度不回退）。
function mergeSourceLibrary(localRaw: string | null, incomingRaw: string): string {
  const parse = (s: string | null) => {
    try {
      const v = s ? JSON.parse(s) : null;
      return v && typeof v === "object" ? v : { version: 1, buckets: {} };
    } catch {
      return { version: 1, buckets: {} };
    }
  };
  const local = parse(localRaw);
  const incoming = parse(incomingRaw);
  const lb = (local.buckets && typeof local.buckets === "object" ? local.buckets : {}) as Record<string, unknown>;
  const ib = (incoming.buckets && typeof incoming.buckets === "object" ? incoming.buckets : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = { ...lb };
  for (const [sid, incBucket] of Object.entries(ib)) {
    const cur = (out[sid] && typeof out[sid] === "object" ? out[sid] : {}) as Record<string, unknown>;
    const inc = (incBucket && typeof incBucket === "object" ? incBucket : {}) as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...cur };
    merged.favs = dedupeUnion(cur.favs, inc.favs);
    merged.postFavs = dedupeUnion(cur.postFavs, inc.postFavs);
    merged.likes = dedupeUnion(cur.likes, inc.likes);
    merged.follows = dedupeUnion(cur.follows, inc.follows);
    merged.localHistory = dedupeUnion(cur.localHistory, inc.localHistory);
    merged.history = mergeHistory(cur.history, inc.history);
    if (cur.favEpCounts || inc.favEpCounts) merged.favEpCounts = mergeEpCounts(cur.favEpCounts, inc.favEpCounts);
    if (!merged.dirtyHistory && inc.dirtyHistory && typeof inc.dirtyHistory === "object") {
      merged.dirtyHistory = inc.dirtyHistory;
    }
    out[sid] = merged;
  }
  return JSON.stringify({ version: 1, ...(incoming.legacyClaimedBy ? { legacyClaimedBy: incoming.legacyClaimedBy } : local.legacyClaimedBy ? { legacyClaimedBy: local.legacyClaimedBy } : {}), buckets: out });
}

// 合并 source_organization（按 sourceId 取并集，本地优先，避免覆盖较新整理）。
function mergeSourceOrganization(localRaw: string | null, incomingRaw: string): string {
  const parse = (s: string | null) => {
    try {
      const v = s ? JSON.parse(s) : null;
      return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };
  const local = parse(localRaw);
  const incoming = parse(incomingRaw);
  // 结构可能为 {version, map:{...}} 或扁平 map；尽量定位到条目容器。
  const containerOf = (o: Record<string, unknown>): Record<string, unknown> =>
    (o.map && typeof o.map === "object" && !Array.isArray(o.map) ? (o.map as Record<string, unknown>) : o);
  const lm = containerOf(local);
  const im = containerOf(incoming);
  const merged: Record<string, unknown> = { ...im };
  for (const [k, v] of Object.entries(lm)) merged[k] = v; // 本地优先
  if (local.map && typeof local.map === "object") return JSON.stringify({ ...local, map: merged });
  return JSON.stringify(merged);
}

// 合并 credential（按 sourceId 并集，本地已存在则保留——站点验证以本机会话为准）。
function mergeCredential(localRaw: string | null, incomingRaw: string): string {
  const parse = (s: string | null) => {
    try {
      const v = s ? JSON.parse(s) : null;
      return v && typeof v === "object" ? (v as Record<string, unknown>) : { version: 2, bySource: {} };
    } catch {
      return { version: 2, bySource: {} };
    }
  };
  const local = parse(localRaw);
  const incoming = parse(incomingRaw);
  const lbs = (local.bySource && typeof local.bySource === "object" ? local.bySource : {}) as Record<string, unknown>;
  const ibs = (incoming.bySource && typeof incoming.bySource === "object" ? incoming.bySource : {}) as Record<string, unknown>;
  const bySource: Record<string, unknown> = { ...ibs };
  for (const [k, v] of Object.entries(lbs)) bySource[k] = v; // 本地优先
  const legacy = local.legacy ?? incoming.legacy;
  return JSON.stringify({ version: 2, bySource, ...(legacy ? { legacy } : {}) });
}

function mergeKey(key: string, localRaw: string | null, incomingRaw: string): string {
  if (key === STORAGE_KEYS.sourceLibrary) return mergeSourceLibrary(localRaw, incomingRaw);
  if (key === STORAGE_KEYS.sourceOrganization) return mergeSourceOrganization(localRaw, incomingRaw);
  if (key === CREDENTIAL_KEY) return mergeCredential(localRaw, incomingRaw);
  // 其它键：本地优先保留。
  return localRaw ?? incomingRaw;
}

/** 上传：捕获本地 prefs 三键 → 调用 Rust 打包源+Cookie → PUT。成功后记录最近同步时间。 */
export async function uploadNow(input: {
  baseUrl: string;
  remoteDir: string;
  allowInvalidCerts: boolean;
}): Promise<SyncOutcome> {
  if (!acquire()) return { ok: false, message: "webdav.busy", updatedAt: 0 };
  try {
    if (!secureAvailable()) return { ok: false, message: "webdav.secureUnavailable", updatedAt: 0 };
    if (!input.baseUrl.trim()) return { ok: false, message: "webdav.noUrl", updatedAt: 0 };

    const keys: Record<string, string> = {};
    for (const k of SYNCED_KEYS) {
      const v = localStorage.getItem(k);
      if (v != null) keys[k] = v;
    }
    const prefs: WebDavPrefsBlob = { schemaVersion: 1, capturedAt: Date.now(), keys };

    const cfg = buildConfig(input);
    const test = await webdavTest(cfg);
    if (!test.ok) {
      const msg = test.status === 401 || test.status === 403 ? "webdav.authFail" : "webdav.connFail";
      writePublicConfig({ lastResult: msg });
      return { ok: false, message: msg, updatedAt: 0 };
    }
    const res: WebDavUploadResult = await webdavUpload(cfg, prefs);
    writePublicConfig({ lastSyncAt: res.updatedAt, lastResult: "ok" });
    return {
      ok: true,
      message: "webdav.uploadDone",
      updatedAt: res.updatedAt,
      detail: { sourceCount: res.sourceCount, cookieCount: res.cookieCount },
    };
  } catch (e) {
    const msg = String((e as Error)?.message || e || "webdav.uploadFail");
    writePublicConfig({ lastResult: msg });
    return { ok: false, message: msg, updatedAt: 0 };
  } finally {
    release();
  }
}

/** 恢复：Rust 取回并应用源+Cookie → 前端按主键+时间合并 prefs（带备份+原子回滚）。 */
export async function restoreNow(input: {
  baseUrl: string;
  remoteDir: string;
  allowInvalidCerts: boolean;
}): Promise<SyncOutcome> {
  if (!acquire()) return { ok: false, message: "webdav.busy", updatedAt: 0 };
  try {
    if (!secureAvailable()) return { ok: false, message: "webdav.secureUnavailable", updatedAt: 0 };
    if (!input.baseUrl.trim()) return { ok: false, message: "webdav.noUrl", updatedAt: 0 };

    const cfg = buildConfig(input);
    const res: WebDavRestoreResult = await webdavRestore(cfg);
    const incomingKeys = (res.prefs && typeof res.prefs === "object" && res.prefs.keys) || {};

    // 生成本地临时备份（恢复前）。
    const snapshot: Record<string, string | null> = {};
    for (const k of SYNCED_KEYS) snapshot[k] = localStorage.getItem(k);
    try {
      localStorage.setItem(ROLLBACK_KEY, JSON.stringify(snapshot));
    } catch {
      /* ignore backup write error */
    }

    try {
      for (const [k, incomingRaw] of Object.entries(incomingKeys)) {
        if (!SYNCED_KEYS.includes(k)) continue;
        if (typeof incomingRaw !== "string") continue;
        const localRaw = localStorage.getItem(k);
        const merged = mergeKey(k, localRaw, incomingRaw);
        localStorage.setItem(k, merged);
      }
      localStorage.removeItem(ROLLBACK_KEY);
    } catch (e) {
      // 原子回滚：把三键恢复到备份值。
      try {
        for (const k of SYNCED_KEYS) {
          const v = snapshot[k];
          if (v == null) localStorage.removeItem(k);
          else localStorage.setItem(k, v);
        }
      } catch {
        /* best-effort */
      }
      throw new Error("webdav.rollback:" + String((e as Error)?.message || e));
    }

    writePublicConfig({ lastSyncAt: res.updatedAt, lastResult: "ok" });
    return {
      ok: true,
      message: "webdav.restoreDone",
      updatedAt: res.updatedAt,
      detail: { sourceCount: res.sourceImported, cookieCount: res.cookieApplied },
    };
  } catch (e) {
    const msg = String((e as Error)?.message || e || "webdav.restoreFail");
    writePublicConfig({ lastResult: msg });
    return { ok: false, message: msg, updatedAt: 0 };
  } finally {
    release();
  }
}

export { readPublicConfig };
