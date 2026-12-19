// WebDAV 手动同步编排（仅 Android 调用）：捕获/合并本地 prefs、备份与原子回滚、互斥锁。
// 关键原则：严格不改现有本地读写逻辑——只读 localStorage 现成键、写回时按主键+更新时间合并去重，
// 历史进度取较新且不回退。源文件与 Cookie 的打包/应用在 Rust 侧完成。
import { STORAGE_KEYS, readWebdavPayloadHash, writeWebdavPayloadHash } from "../../shared/storage/storage";
import { api, logLine } from "../../shared/api/api";
import type { PeerLibraryMergeInput } from "../../shared/model/accountData";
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

// 将分阶段耗时输出到诊断日志与控制台（失败静默，不影响同步）。
function logWebdavTimings(lines: string[]): void {
  try {
    for (const l of lines) console.debug("[webdav]", l);
    if (lines.length) void logLine("[webdav] " + lines.join(" "));
  } catch {
    /* ignore */
  }
}

// 脱敏：隐去 URL 内 userinfo、authorization/password/token 等凭据，压缩换行与长度，供诊断日志落盘。
function redactWebdav(input: unknown): string {
  return String(input ?? "")
    .replace(/\/\/[^/@\s]*@/g, "//***@")
    .replace(/((?:authorization|password|passwd|token)\s*[:=]\s*)\S+/gi, "$1***")
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, 200);
}

// 上传阶段结构化诊断（[webdav] 前缀），覆盖开始/建目录测试/PUT 响应码/异常，避免失败时“静默无日志”。
function webdavDiag(event: string, fields?: Record<string, unknown>): void {
  try {
    const parts = [`[webdav] upload ${event}`];
    if (fields) for (const [k, v] of Object.entries(fields)) parts.push(`${k}=${redactWebdav(v)}`);
    const line = parts.join(" ");
    console.debug(line);
    void logLine(line);
  } catch {
    /* ignore */
  }
}

// SHA-256（hex）：Web Crypto 可用时计算，供上传内容去重；不可用返回空串（则不走去重，避免误判）。
async function sha256Hex(input: string): Promise<string> {
  try {
    const subtle = typeof crypto !== "undefined" ? crypto.subtle : undefined;
    if (!subtle) return "";
    const buf = await subtle.digest("SHA-256", new TextEncoder().encode(input));
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return "";
  }
}

const SYNCED_KEYS: string[] = [
  STORAGE_KEYS.sourceLibrary,
  STORAGE_KEYS.sourceOrganization,
  CREDENTIAL_KEY,
];

export type SyncOutcome = {
  ok: boolean;
  message: string;
  updatedAt: number;
  detail?: { sourceCount?: number; cookieCount?: number; groupCount?: number; activatedSource?: string; timings?: string[]; cooldown?: boolean; failed?: { name: string; status: number }[] };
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

// 合并 source_organization（分组）：按分组 id 与规范化名称去重并集，保留本地新增分组，
// entries 按 sourceId 并集且本地优先（避免覆盖较新整理/误删），并把远端分组 id 归一到合并后有效组。
function mergeSourceOrganization(localRaw: string | null, incomingRaw: string): string {
  const gkey = (n: string) => n.normalize("NFKC").toLowerCase();
  const norm = (s: string | null): { groups: { id: string; name: string }[]; entries: Record<string, Record<string, unknown>> } => {
    let o: unknown;
    try {
      o = s ? JSON.parse(s) : null;
    } catch {
      return { groups: [], entries: {} };
    }
    if (!o || typeof o !== "object") return { groups: [], entries: {} };
    const oo = o as Record<string, unknown>;
    const groups: { id: string; name: string }[] = [];
    const seen = new Set<string>();
    for (const g of Array.isArray(oo.groups) ? oo.groups : []) {
      if (g && typeof g === "object") {
        const gg = g as Record<string, unknown>;
        if (typeof gg.id === "string" && typeof gg.name === "string" && gg.name.trim() && !seen.has(gg.id)) {
          seen.add(gg.id);
          groups.push({ id: gg.id, name: gg.name });
        }
      }
    }
    const entries: Record<string, Record<string, unknown>> = {};
    if (oo.entries && typeof oo.entries === "object" && !Array.isArray(oo.entries)) {
      for (const [sid, e] of Object.entries(oo.entries as Record<string, unknown>)) {
        if (sid && e && typeof e === "object" && !Array.isArray(e)) entries[sid] = e as Record<string, unknown>;
      }
    }
    return { groups, entries };
  };
  const L = norm(localRaw);
  const I = norm(incomingRaw);

  // 合并分组：本地优先，同名/同 id 归一，远端独有分组追加（保留本地新增，避免误删）。
  const outGroups = [...L.groups];
  const idSet = new Set(outGroups.map((g) => g.id));
  const keyToId = new Map(outGroups.map((g) => [gkey(g.name), g.id]));
  const idRemap = new Map<string, string>();
  for (const g of I.groups) {
    if (idSet.has(g.id)) {
      idRemap.set(g.id, g.id);
      continue;
    }
    const k = gkey(g.name);
    if (keyToId.has(k)) {
      idRemap.set(g.id, keyToId.get(k)!);
      continue;
    }
    outGroups.push({ id: g.id, name: g.name });
    idSet.add(g.id);
    keyToId.set(k, g.id);
    idRemap.set(g.id, g.id);
  }
  const validIds = new Set(outGroups.map((g) => g.id));

  // 合并条目：按 sourceId 并集，本地优先；将 groupId 归一到合并后有效组（无效则置 null）。
  const outEntries: Record<string, Record<string, unknown>> = {};
  for (const [sid, e] of Object.entries(I.entries)) outEntries[sid] = { ...e };
  for (const [sid, e] of Object.entries(L.entries)) outEntries[sid] = { ...e };
  for (const sid of Object.keys(outEntries)) {
    const e = outEntries[sid];
    const gid = e.groupId;
    if (typeof gid === "string") {
      const mapped = idRemap.get(gid);
      e.groupId = mapped && validIds.has(mapped) ? mapped : validIds.has(gid) ? gid : null;
    } else {
      e.groupId = null;
    }
  }
  return JSON.stringify({ version: 1, groups: outGroups, entries: outEntries });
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

// 安全解析 sourceLibrary 桶（脏数据/缺字段/异常一律回退空对象，不影响整体）。
const libraryBuckets = (): Record<string, unknown> => {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.sourceLibrary);
    if (!raw) return {};
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object") return {};
    const b = (v as Record<string, unknown>).buckets;
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

// 收藏导出：逐源提取 favs/postFavs/likes/follows/favEpCounts，空列表/空字段安全默认，单条脏数据不崩整份。
const deriveFavorites = (): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  try {
    for (const [sid, b] of Object.entries(libraryBuckets())) {
      const bb = (b && typeof b === "object" ? b : {}) as Record<string, unknown>;
      const ep = bb.favEpCounts && typeof bb.favEpCounts === "object" && !Array.isArray(bb.favEpCounts) ? bb.favEpCounts : {};
      out[sid] = {
        favs: numArray(bb.favs),
        postFavs: numArray(bb.postFavs),
        likes: numArray(bb.likes),
        follows: numArray(bb.follows),
        favEpCounts: ep,
      };
    }
  } catch {
    /* 单源脏数据不影响其余；整体失败回退已收集部分 */
  }
  return out;
};

// 观看记录导出：逐源 history 行 + localHistory id，historyList 已逐行过滤脏数据。
const deriveHistory = (): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  try {
    for (const [sid, b] of Object.entries(libraryBuckets())) {
      const bb = (b && typeof b === "object" ? b : {}) as Record<string, unknown>;
      out[sid] = {
        history: historyList(bb.history),
        localHistory: numArray(bb.localHistory),
      };
    }
  } catch {
    /* 容错同上 */
  }
  return out;
};

// 电视源分组导出：读 source_organization（含分组定义与源→组映射），脏数据安全回退空。
const deriveGroups = (): { version: number; groups: unknown[]; entries: Record<string, unknown> } => {
  const fallback = { version: 1, groups: [] as unknown[], entries: {} as Record<string, unknown> };
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.sourceOrganization);
    if (!raw) return fallback;
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object") return fallback;
    const oo = v as Record<string, unknown>;
    const groups = Array.isArray(oo.groups)
      ? (oo.groups as unknown[]).filter(
          (g): g is { id: string; name: string } => {
            if (!g || typeof g !== "object") return false;
            const gg = g as Record<string, unknown>;
            return typeof gg.id === "string" && typeof gg.name === "string" && gg.name.trim().length > 0;
          },
        )
      : [];
    const entries = oo.entries && typeof oo.entries === "object" && !Array.isArray(oo.entries) ? (oo.entries as Record<string, unknown>) : {};
    return { version: 1, groups, entries };
  } catch {
    return fallback;
  }
};

// 无已启用视频源时的自动兜底：取已安装列表排序第一条；若收藏/历史中存在已安装的源 ID 则优先匹配。
// 已有活跃源时不强行切换；返回本次启用的源 id（未动作时 null）。
export async function ensureActiveSource(preferIds: readonly string[] = []): Promise<string | null> {
  try {
    const snap = await api.sourceState();
    const ids = snap.sources.map((s) => s.id).filter(Boolean);
    if (ids.length === 0) return null;
    if (snap.activeSourceId && ids.includes(snap.activeSourceId)) return null; // 已有活跃源，不切换
    const matched = preferIds.find((id) => ids.includes(id));
    const target = matched ?? ids[0];
    await api.sourceActivate(target);
    return target;
  } catch {
    return null;
  }
}

// 从合并后的 sourceLibrary 取有收藏/历史的源 ID，按条目数降序（作为自动启用优先候选）。
function favoriteHistorySourceIds(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.sourceLibrary);
    if (!raw) return [];
    const v = JSON.parse(raw) as unknown;
    const buckets = v && typeof v === "object" ? (v as Record<string, unknown>).buckets : null;
    if (!buckets || typeof buckets !== "object" || Array.isArray(buckets)) return [];
    const scored: { id: string; n: number }[] = [];
    for (const [sid, b] of Object.entries(buckets as Record<string, unknown>)) {
      if (!sid) continue;
      const bb = (b && typeof b === "object" ? b : {}) as Record<string, unknown>;
      const n = numArray(bb.favs).length + numArray(bb.postFavs).length + numArray(bb.likes).length + numArray(bb.follows).length + historyList(bb.history).length;
      if (n > 0) scored.push({ id: sid, n });
    }
    scored.sort((a, b) => b.n - a.n);
    return scored.map((s) => s.id);
  } catch {
    return [];
  }
}

/** 剔除 sourceLibrary JSON 中各桶的 history/localHistory/dirtyHistory（用于“同步观看历史”关闭时）。
 *  任何解析异常一律返回原值，绝不影响上传。 */
function stripHistoryKey(raw: string): string {
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object") return raw;
    const buckets = (v as Record<string, unknown>).buckets;
    if (!buckets || typeof buckets !== "object" || Array.isArray(buckets)) return raw;
    for (const b of Object.values(buckets as Record<string, unknown>)) {
      if (!b || typeof b !== "object" || Array.isArray(b)) continue;
      const bb = b as Record<string, unknown>;
      bb.history = [];
      bb.localHistory = [];
      if (bb.dirtyHistory && typeof bb.dirtyHistory === "object") {
        const dh = bb.dirtyHistory as Record<string, unknown>;
        for (const key of Object.keys(dh)) delete dh[key];
      }
    }
    return JSON.stringify(v);
  } catch {
    return raw;
  }
}

/** 上传：捕获本地 prefs 三键 → 调用 Rust 打包源+Cookie → PUT。成功后记录最近同步时间。
 *  syncHistory=false 时（自动同步且关了“同步观看历史”）剔除 sourceLibrary 桶与 derived 的历史字段，不上传历史。 */
// 上传冷却与去重：记录最近一次成功上传时间，冷却窗口内跳过重复上传，抑制手动/自动/事件回流连发。
let lastUploadOkAt = 0;
const UPLOAD_COOLDOWN_MS = 12_000; // 自动同步上传冷却窗口
const MANUAL_DEDUP_MS = 3_000;     // 手动“立即上传”连发去重窗口

export async function uploadNow(input: {
  baseUrl: string;
  remoteDir: string;
  allowInvalidCerts: boolean;
  syncHistory?: boolean;
  manual?: boolean;
}): Promise<SyncOutcome> {
  if (!acquire()) return { ok: false, message: "webdav.busy", updatedAt: 0 };
  const nowTs = Date.now();
  const cooldownMs = input.manual ? MANUAL_DEDUP_MS : UPLOAD_COOLDOWN_MS;
  if (lastUploadOkAt > 0 && nowTs - lastUploadOkAt < cooldownMs) {
    release();
    return { ok: true, message: "webdav.cooldown", updatedAt: lastUploadOkAt, detail: { cooldown: true } };
  }
  const withHistory = input.syncHistory !== false;
  const uTimings: string[] = [];
  try {
    if (!secureAvailable()) { webdavDiag("abort", { reason: "secureUnavailable" }); return { ok: false, message: "webdav.secureUnavailable", updatedAt: 0 }; }
    if (!input.baseUrl.trim()) { webdavDiag("abort", { reason: "noUrl" }); return { ok: false, message: "webdav.noUrl", updatedAt: 0 }; }

    const keys: Record<string, string> = {};
    for (const k of SYNCED_KEYS) {
      let v: string | null = localStorage.getItem(k);
      if (v != null && !withHistory && k === STORAGE_KEYS.sourceLibrary) v = stripHistoryKey(v);
      if (v != null) keys[k] = v;
    }
    const prefs: WebDavPrefsBlob = {
      schemaVersion: 1,
      capturedAt: Date.now(),
      keys,
      // 附加派生副本（收藏/观看历史/分组）供分项备份；不改变 keys 原有透传（恢复仍走合并）。
      derived: { favorites: deriveFavorites(), history: withHistory ? deriveHistory() : {}, groups: deriveGroups() },
    };

    // 去重与空库护栏依据：采集已安装源指纹（同步载荷仅含收藏/历史/分组/源/必要 Cookie；
    // SYNCED_KEYS 为严格白名单，诊断日志、播放调试、缓存统计、临时失败状态天然不入包）。
    const snap = await api.sourceState().catch(() => null);
    const srcList = ((snap as { sources?: Array<{ id: string; version?: string; installedAt?: number }> } | null)?.sources) ?? [];
    const sourceFingerprint = srcList.map((s) => `${s.id}@${s.version ?? ""}@${s.installedAt ?? ""}`).sort().join(",");
    const derived = prefs.derived as { favorites: Record<string, unknown>; history: Record<string, unknown>; groups: { groups?: unknown[] } };
    const countField = (rec: Record<string, unknown>, field: string) =>
      Object.values(rec || {}).reduce<number>((n, entry) => {
        const arr = (entry as Record<string, unknown> | undefined)?.[field];
        return n + (Array.isArray(arr) ? arr.length : 0);
      }, 0);
    const favCount = countField(derived.favorites, "favs") + countField(derived.favorites, "postFavs") + countField(derived.favorites, "likes") + countField(derived.favorites, "follows");
    const histCount = countField(derived.history, "history") + countField(derived.history, "localHistory");
    const groupCount = Array.isArray(derived.groups?.groups) ? derived.groups.groups.length : 0;
    // 空库防覆盖：本地无源且收藏/历史/分组均为空时，不上传，避免用空数据冲掉云端旧备份。
    if (srcList.length === 0 && favCount === 0 && histCount === 0 && groupCount === 0) {
      webdavDiag("abort", { reason: "emptyGuard" });
      writePublicConfig({ lastResult: "webdav.emptyGuard" });
      return { ok: true, message: "webdav.emptyGuard", updatedAt: lastUploadOkAt };
    }

    const cfg = buildConfig(input);
    webdavDiag("start", { dir: cfg.remoteDir, history: withHistory, manual: !!input.manual, certs: cfg.allowInvalidCerts ? "trust-all" : "strict" });
    const tTest0 = performance.now();
    const test = await webdavTest(cfg);
    uTimings.push(`test:${Math.round(performance.now() - tTest0)}ms`);
    webdavDiag("test", { ok: test.ok, status: test.status, reason: test.message });
    if (!test.ok) {
      const msg = test.status === 401 || test.status === 403 ? "webdav.authFail" : "webdav.connFail";
      writePublicConfig({ lastResult: msg });
      logWebdavTimings(uTimings);
      return { ok: false, message: msg, updatedAt: 0 };
    }
    const tUp0 = performance.now();
    // 内容哈希去重：与上次成功上传一致则跳过 PUT（省流量）；仅在连通性测试通过后进行，保证不会掩盖离线错误。
    const payloadHash = await sha256Hex(JSON.stringify({ keys, derived, sourceFingerprint }));
    if (payloadHash && payloadHash === readWebdavPayloadHash()) {
      webdavDiag("skip", { reason: "noChange", hash: payloadHash.slice(0, 12) });
      writePublicConfig({ lastResult: "webdav.noChange" });
      logWebdavTimings(uTimings);
      return { ok: true, message: "webdav.noChange", updatedAt: lastUploadOkAt };
    }
    const res: WebDavUploadResult = await webdavUpload(cfg, prefs);
    uTimings.push(`upload_rtt:${Math.round(performance.now() - tUp0)}ms`);
    if (Array.isArray(res.timings)) uTimings.push(...res.timings);
    logWebdavTimings(uTimings);
    webdavDiag("put", {
      ok: res.ok, fileName: res.fileName, source: res.sourceCount, cookie: res.cookieCount, bytes: res.bytes,
      items: (res.items || []).map((i) => `${i.name}:${i.ok ? "ok" : `code=${i.status} err=${redactWebdav(i.error)}`}`).join(" "),
    });
    const failedItems = (res.items || []).filter((i) => !i.ok).map((i) => ({ name: i.name, status: i.status }));
    if (res.ok) {
      lastUploadOkAt = Date.now();
      if (payloadHash) writeWebdavPayloadHash(payloadHash);
      writePublicConfig({ lastSyncAt: res.updatedAt, lastResult: "ok" });
      return {
        ok: true,
        message: "webdav.uploadDone",
        updatedAt: res.updatedAt,
        detail: { sourceCount: res.sourceCount, cookieCount: res.cookieCount, timings: uTimings },
      };
    }
    // 主备份成功但分项失败：透出失败项+状态码；否则视为失败。
    const failMsg =
      failedItems.length > 0
        ? "webdav.partialFail"
        : "webdav.uploadFail";
    writePublicConfig({ lastResult: `${failMsg}:${failedItems.map((f) => `${f.name}:${f.status || 0}`).join(",") || "combined"}` });
    return {
      ok: false,
      message: failMsg,
      updatedAt: res.updatedAt,
      detail: { sourceCount: res.sourceCount, cookieCount: res.cookieCount, timings: uTimings, failed: failedItems },
    };
  } catch (e) {
    const msg = String((e as Error)?.message || e || "webdav.uploadFail");
    writePublicConfig({ lastResult: msg });
    webdavDiag("error", { type: (e as Error)?.name || "Error", message: redactWebdav(msg) });
    logWebdavTimings(uTimings);
    return { ok: false, message: msg, updatedAt: 0 };
  } finally {
    release();
  }
}

// 将备份 sourceLibrary 转为按源 ID 的实时 store 合并入参（favs/postFavs/history）。
// 仅做容错转换；mergePeerLibraries 内部与本地并集，不会丢弃未传入的源。
function buildFavoriteBuckets(incomingRaw: string | undefined): Record<string, PeerLibraryMergeInput> {
  const out: Record<string, PeerLibraryMergeInput> = {};
  try {
    if (!incomingRaw) return out;
    const v = JSON.parse(incomingRaw) as unknown;
    if (!v || typeof v !== "object") return out;
    const buckets = (v as Record<string, unknown>).buckets;
    if (!buckets || typeof buckets !== "object" || Array.isArray(buckets)) return out;
    for (const [sid, b] of Object.entries(buckets as Record<string, unknown>)) {
      if (!sid) continue;
      const bb = (b && typeof b === "object" ? b : {}) as Record<string, unknown>;
      out[sid] = {
        favoritesKnown: true,
        favs: numArray(bb.favs),
        postFavs: numArray(bb.postFavs),
        // 类型差异由 store 内部并集处理；此处按备份行透传。
        history: historyList(bb.history) as unknown as PeerLibraryMergeInput["history"],
      };
    }
  } catch {
    /* 脏数据回退空，不影响原始写盘 */
  }
  return out;
}

/** 恢复：Rust 取回并应用源+Cookie → 前端按主键+时间合并 prefs（带备份+原子回滚）。 */
export async function restoreNow(input: {
  baseUrl: string;
  remoteDir: string;
  allowInvalidCerts: boolean;
  applyFavorites?: (buckets: Record<string, PeerLibraryMergeInput>) => void;
  // 将“当前活跃源”的合并桶灌回实时 store（走未限定 target 的活跃分支），
  // 触发 persist→render+发布外部历史快照，使“我的”免重启立即刷新。
  applyActive?: (b: PeerLibraryMergeInput) => void;
}): Promise<SyncOutcome> {
  if (!acquire()) return { ok: false, message: "webdav.busy", updatedAt: 0 };
  try {
    if (!secureAvailable()) return { ok: false, message: "webdav.secureUnavailable", updatedAt: 0 };
    if (!input.baseUrl.trim()) return { ok: false, message: "webdav.noUrl", updatedAt: 0 };

    const cfg = buildConfig(input);
    const timings: string[] = [];
    const tRust0 = performance.now();
    const res: WebDavRestoreResult = await webdavRestore(cfg);
    // Rust 端目录检查/下载/解析/源导入/Cookie 各阶段耗时。
    timings.push(`fetch:${Math.round(performance.now() - tRust0)}ms`);
    if (Array.isArray(res.timings)) timings.push(...res.timings);
    const incomingKeys = (res.prefs && typeof res.prefs === "object" && res.prefs.keys) || {};
    const incoming = incomingKeys as Record<string, unknown>;

    // 生成本地临时备份（恢复前）。
    const snapshot: Record<string, string | null> = {};
    for (const k of SYNCED_KEYS) snapshot[k] = localStorage.getItem(k);
    try {
      localStorage.setItem(ROLLBACK_KEY, JSON.stringify(snapshot));
    } catch {
      /* ignore backup write error */
    }

    let activatedSource: string | undefined;
    const tMerge0 = performance.now();
    try {
      // —— 优先级 2：我的收藏 + 观看历史（视频源已在 Rust 阶段落盘）——
      const libKey = STORAGE_KEYS.sourceLibrary;
      const libInc = incoming[libKey];
      if (typeof libInc === "string") {
        localStorage.setItem(libKey, mergeKey(libKey, localStorage.getItem(libKey), libInc));
      }
      // 自动选源兜底（无活跃源时优先命中收藏/历史源）→ 灌回实时 store 刷新“我的”。
      const tActive0 = performance.now();
      activatedSource = (await ensureActiveSource(favoriteHistorySourceIds())) ?? undefined;
      timings.push(`auto_select:${Math.round(performance.now() - tActive0)}ms`);
      const tRefresh0 = performance.now();
      const mergedBuckets = buildFavoriteBuckets(localStorage.getItem(libKey) ?? undefined);
      if (input.applyFavorites && Object.keys(mergedBuckets).length > 0) input.applyFavorites(mergedBuckets);
      if (input.applyActive) {
        const snap = await api.sourceState();
        const ab = snap.activeSourceId ? mergedBuckets[snap.activeSourceId] : undefined;
        if (ab) input.applyActive(ab);
      }
      timings.push(`refresh:${Math.round(performance.now() - tRefresh0)}ms`);

      // —— 优先级 3：分组 / 凭证等其余分片 ——
      const tRest0 = performance.now();
      for (const k of [STORAGE_KEYS.sourceOrganization, CREDENTIAL_KEY] as string[]) {
        const inc = incoming[k];
        if (typeof inc !== "string") continue;
        localStorage.setItem(k, mergeKey(k, localStorage.getItem(k), inc));
      }
      localStorage.removeItem(ROLLBACK_KEY);
      // 分组写入后通知现有分组订阅者刷新（复用 sourceOrganization 已有事件）。
      if (typeof window !== "undefined") window.dispatchEvent(new Event("hg:source-org-changed"));
      timings.push(`groups:${Math.round(performance.now() - tRest0)}ms`);
      timings.push(`merge_total:${Math.round(performance.now() - tMerge0)}ms`);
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

    // 读取合并后分组数，供结果提示体现分组项状态。
    let groupCount: number | undefined;
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.sourceOrganization);
      const oo = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
      if (oo && Array.isArray(oo.groups)) groupCount = oo.groups.length;
    } catch {
      /* ignore */
    }

    logWebdavTimings(timings);
    // 恢复写入本地完成→抑制同轮后台自动上传，避免无用户改动立即回流 upload。
    if (typeof window !== "undefined") window.dispatchEvent(new Event("hg:webdav-restored"));
    return {
      ok: true,
      message: "webdav.restoreDone",
      updatedAt: res.updatedAt,
      detail: { sourceCount: res.sourceImported, cookieCount: res.cookieApplied, groupCount, activatedSource, timings },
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
