// WebDAV 手动同步编排（仅 Android 调用）：捕获/合并本地 prefs、备份与原子回滚、互斥锁。
// 关键原则：严格不改现有本地读写逻辑——只读 localStorage 现成键、写回时按主键+更新时间合并去重，
// 历史进度取较新且不回退。源文件与 Cookie 的打包/应用在 Rust 侧完成。
import { STORAGE_KEYS, readWebdavPayloadHash, writeWebdavPayloadHash, readWebdavCatHashes, writeWebdavCatHashes } from "../../shared/storage/storage";
import { api, logLine } from "../../shared/api/api";
import type { PeerLibraryMergeInput } from "../../shared/model/accountData";
import { tr } from "../../shared/i18n";
import { mergeSourceOrganization } from "./webdavOrgMerge";
import { mergeFavoriteDetails, mergeFavoriteOrder } from "./webdavFavoritesMerge";
import { reloadFavoriteSnapshotsFromStorage } from "../../shared/model/favoriteDetailCache";
import {
  buildConfig,
  readPublicConfig,
  secureAvailable,
  webdavHasCoreBackup,
  webdavRestore,
  webdavScope,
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

// 纯 JS SHA-256（标准实现）：Android WebView 非安全上下文下 crypto.subtle 缺失时的回退，
// 与 crypto.subtle 结果一致，保证去重哈希恒定可得（否则哈希为空会使去重与写回双双失效）。
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function bytesToHex(b: Uint8Array): string {
  let out = "";
  for (let i = 0; i < b.length; i++) out += b[i].toString(16).padStart(2, "0");
  return out;
}

function sha256BytesHex(msg: Uint8Array): string {
  const len = msg.length;
  const bitLen = len * 8;
  const total = (Math.ceil((len + 9) / 64)) * 64;
  const buf = new Uint8Array(total);
  buf.set(msg);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(total - 8, Math.floor(bitLen / 0x100000000));
  dv.setUint32(total - 4, bitLen >>> 0);
  const rotr = (x: number, n: number) => ((x >>> n) | (x << (32 - n))) >>> 0;
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let i = 0; i < total; i += 64) {
    for (let t = 0; t < 16; t++) w[t] = dv.getUint32(i + t * 4);
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let t = 0; t < 64; t++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[t] + w[t]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0; d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => x.toString(16).padStart(8, "0")).join("");
}

// SHA-256（hex）：优先 Web Crypto，非安全上下文/不可用时回退纯 JS；保证恒返回稳定 64-hex，使去重可靠生效。
async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  try {
    const subtle = typeof crypto !== "undefined" ? crypto.subtle : undefined;
    if (subtle) {
      const buf = await subtle.digest("SHA-256", bytes);
      const hex = bytesToHex(new Uint8Array(buf));
      if (/^[0-9a-f]{64}$/.test(hex)) return hex;
    }
  } catch {
    /* crypto.subtle 不可用/失败 → 回退纯 JS */
  }
  try {
    return sha256BytesHex(bytes);
  } catch {
    return "";
  }
}

const SYNCED_KEYS: string[] = [
  STORAGE_KEYS.sourceLibrary,
  STORAGE_KEYS.sourceOrganization,
  CREDENTIAL_KEY,
  STORAGE_KEYS.favoriteOrder,
  STORAGE_KEYS.favoriteDetails,
];
const FAVORITE_ONLY_KEYS = new Set<string>([STORAGE_KEYS.favoriteOrder, STORAGE_KEYS.favoriteDetails]);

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
// includeFavorites=false（关闭「同步我的收藏」）时只合并历史等其它字段，收藏列表/点赞/关注保持本地原值。
const FAVORITE_BUCKET_FIELDS = ["favs", "postFavs", "likes", "follows", "favEpCounts"] as const;
function withoutFavoriteFields(bucket: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...bucket };
  for (const field of FAVORITE_BUCKET_FIELDS) delete out[field];
  return out;
}
function mergeSourceLibrary(localRaw: string | null, incomingRaw: string, includeFavorites = true): string {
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
  // 防覆盖：incoming 解析失败或无有效桶（空备份/脏数据）时，绝不用其覆盖本地收藏与历史，保留本地原值。
  if (Object.keys(ib).length === 0) return localRaw ?? JSON.stringify({ version: 1, buckets: {} });
  const out: Record<string, unknown> = { ...lb };
  for (const [sid, incBucket] of Object.entries(ib)) {
    const cur = (out[sid] && typeof out[sid] === "object" ? out[sid] : {}) as Record<string, unknown>;
    const rawInc = (incBucket && typeof incBucket === "object" ? incBucket : {}) as Record<string, unknown>;
    const inc = includeFavorites ? rawInc : withoutFavoriteFields(rawInc);
    const merged: Record<string, unknown> = { ...cur };
    if (includeFavorites) {
      merged.favs = dedupeUnion(cur.favs, inc.favs);
      merged.postFavs = dedupeUnion(cur.postFavs, inc.postFavs);
      merged.likes = dedupeUnion(cur.likes, inc.likes);
      merged.follows = dedupeUnion(cur.follows, inc.follows);
      if (cur.favEpCounts || inc.favEpCounts) merged.favEpCounts = mergeEpCounts(cur.favEpCounts, inc.favEpCounts);
    }
    merged.localHistory = dedupeUnion(cur.localHistory, inc.localHistory);
    merged.history = mergeHistory(cur.history, inc.history);
    if (!merged.dirtyHistory && inc.dirtyHistory && typeof inc.dirtyHistory === "object") {
      merged.dirtyHistory = inc.dirtyHistory;
    }
    out[sid] = merged;
  }
  return JSON.stringify({ version: 1, ...(incoming.legacyClaimedBy ? { legacyClaimedBy: incoming.legacyClaimedBy } : local.legacyClaimedBy ? { legacyClaimedBy: local.legacyClaimedBy } : {}), buckets: out });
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

function mergeKey(key: string, localRaw: string | null, incomingRaw: string, includeFavorites = true): string {
  if (key === STORAGE_KEYS.sourceLibrary) return mergeSourceLibrary(localRaw, incomingRaw, includeFavorites);
  if (key === STORAGE_KEYS.sourceOrganization) return mergeSourceOrganization(localRaw, incomingRaw);
  if (key === STORAGE_KEYS.favoriteOrder) return mergeFavoriteOrder(localRaw, incomingRaw);
  if (key === STORAGE_KEYS.favoriteDetails) return mergeFavoriteDetails(localRaw, incomingRaw);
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

/** 剔除 sourceLibrary JSON 中各桶的收藏字段（favs/postFavs/likes/follows/favEpCounts），
 *  用于关闭「同步我的收藏」时不上传收藏。任何解析异常一律返回原值，绝不影响上传。 */
function stripFavoritesKey(raw: string): string {
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object") return raw;
    const buckets = (v as Record<string, unknown>).buckets;
    if (!buckets || typeof buckets !== "object" || Array.isArray(buckets)) return raw;
    for (const b of Object.values(buckets as Record<string, unknown>)) {
      if (!b || typeof b !== "object" || Array.isArray(b)) continue;
      const bb = b as Record<string, unknown>;
      for (const field of FAVORITE_BUCKET_FIELDS) delete bb[field];
    }
    return JSON.stringify(v);
  } catch {
    return raw;
  }
}

// 电视源分组导出：读 source_organization（含分组定义、更新时间、删除墓碑与源→组映射），脏数据安全回退空。
const deriveGroups = (): { version: number; groups: unknown[]; entries: Record<string, unknown>; deletedGroups?: Record<string, number> } => {
  const fallback = { version: 1, groups: [] as unknown[], entries: {} as Record<string, unknown> };
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.sourceOrganization);
    if (!raw) return fallback;
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object") return fallback;
    const oo = v as Record<string, unknown>;
    const groups = Array.isArray(oo.groups)
      ? (oo.groups as unknown[]).filter(
          (g): g is { id: string; name: string; updatedAt?: number } => {
            if (!g || typeof g !== "object") return false;
            const gg = g as Record<string, unknown>;
            return /^group-[0-9a-f]{16}$/.test(String(gg.id ?? "")) && typeof gg.name === "string" && gg.name.trim().length > 0 && gg.name.length <= 32;
          },
        ).map((g) => ({
          id: g.id,
          name: g.name,
          ...(typeof g.updatedAt === "number" && Number.isFinite(g.updatedAt) && g.updatedAt > 0 ? { updatedAt: Math.floor(g.updatedAt) } : {}),
        }))
      : [];
    const entries = oo.entries && typeof oo.entries === "object" && !Array.isArray(oo.entries) ? (oo.entries as Record<string, unknown>) : {};
    const deletedGroups: Record<string, number> = {};
    if (oo.deletedGroups && typeof oo.deletedGroups === "object" && !Array.isArray(oo.deletedGroups)) {
      for (const [id, ts] of Object.entries(oo.deletedGroups as Record<string, unknown>)) {
        if (/^group-[0-9a-f]{16}$/.test(id) && typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
          deletedGroups[id] = Math.floor(ts);
        }
      }
    }
    return { version: 1, groups, entries, ...(Object.keys(deletedGroups).length ? { deletedGroups } : {}) };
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
const UPLOAD_TIMEOUT_MS = 150_000; // C: 单次上传整体超时兜底（含分项+latest 多请求），超时必出失败提示，避免按钮卡“正在同步”

export async function uploadNow(input: {
  baseUrl: string;
  remoteDir: string;
  allowInvalidCerts: boolean;
  syncHistory?: boolean;
  syncFavorites?: boolean;
  manual?: boolean;
}): Promise<SyncOutcome> {
  if (!acquire()) return { ok: false, message: "webdav.busy", updatedAt: 0 };
  const nowTs = Date.now();
  const cooldownMs = input.manual ? MANUAL_DEDUP_MS : UPLOAD_COOLDOWN_MS;
  // P2-4：cooldown 基线取内存与持久 lastSyncAt 的较大值，WebView 重启后仍生效（避免冷启动立即上传）。
  const lastOk = Math.max(lastUploadOkAt, readPublicConfig().lastSyncAt || 0);
  if (lastOk > 0 && nowTs - lastOk < cooldownMs) {
    release();
    return { ok: true, message: "webdav.cooldown", updatedAt: lastOk, detail: { cooldown: true } };
  }
  const withHistory = input.syncHistory !== false;
  const withFavorites = input.syncFavorites !== false;
  const uTimings: string[] = [];
  try {
    if (!secureAvailable()) { webdavDiag("abort", { reason: "secureUnavailable" }); return { ok: false, message: "webdav.secureUnavailable", updatedAt: 0 }; }
    if (!input.baseUrl.trim()) { webdavDiag("abort", { reason: "noUrl" }); return { ok: false, message: "webdav.noUrl", updatedAt: 0 }; }

    const keys: Record<string, string> = {};
    for (const k of SYNCED_KEYS) {
      if (!withFavorites && FAVORITE_ONLY_KEYS.has(k)) continue;
      let v: string | null = localStorage.getItem(k);
      if (v != null && !withHistory && k === STORAGE_KEYS.sourceLibrary) v = stripHistoryKey(v);
      if (v != null && !withFavorites && k === STORAGE_KEYS.sourceLibrary) v = stripFavoritesKey(v);
      if (v != null) keys[k] = v;
    }
    const prefs: WebDavPrefsBlob = {
      schemaVersion: 1,
      capturedAt: Date.now(),
      keys,
      // 附加派生副本（收藏/观看历史/分组）供分项备份；不改变 keys 原有透传（恢复仍走合并）。
      derived: { favorites: withFavorites ? deriveFavorites() : {}, history: withHistory ? deriveHistory() : {}, groups: deriveGroups() },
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
    const scope = webdavScope(cfg);
    webdavDiag("start", { dir: cfg.remoteDir, history: withHistory, favorites: withFavorites, manual: !!input.manual, certs: cfg.allowInvalidCerts ? "trust-all" : "strict" });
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
    // 命中基线须同时满足：内容哈希匹配当前坐标，且目标目录确实已有核心备份（空盘/换目录兜底→放行补传）。
    if (payloadHash && payloadHash === readWebdavPayloadHash(scope) && (await webdavHasCoreBackup(cfg))) {
      webdavDiag("skip", { reason: "noChange", hash: payloadHash.slice(0, 12) });
      writePublicConfig({ lastResult: "webdav.noChange" });
      // 去重命中同样续 cooldown：内容已是最新，避免紧随其后的自动补传再发一次 test 探测（test 级连发残留）。
      lastUploadOkAt = Date.now();
      logWebdavTimings(uTimings);
      return { ok: true, message: "webdav.noChange", updatedAt: lastUploadOkAt };
    }
    const res: WebDavUploadResult = await Promise.race([
      webdavUpload(cfg, prefs, readWebdavCatHashes(scope)),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("webdav.timeout")), UPLOAD_TIMEOUT_MS)),
    ]);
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
      if (payloadHash) writeWebdavPayloadHash(payloadHash, scope);
      // 持久化本次分项内容哈希表（绑定坐标），下次仅重传变化的分项（sources/cookies 大头不反复重传）。
      writeWebdavCatHashes(res.catHashes ?? {}, scope);
      // A: 远端无真实 PUT（全分项 skip；旧 Rust 无 changed 字段时默认视为有变化以兼容）→ 报"已是最新"，不误显示"已上传"。
      const anyChange = res.changed !== false;
      writePublicConfig({ lastSyncAt: res.updatedAt, lastResult: anyChange ? "ok" : "webdav.noChange" });
      return {
        ok: true,
        message: anyChange ? "webdav.uploadDone" : "webdav.noChange",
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
    const rawMsg = String((e as Error)?.message || e || "webdav.uploadFail");
    // C: 超时兜底归一为"连接失败"，确保按钮不卡"正在同步"且有明确常驻结论。
    const msg = rawMsg.includes("timeout") ? "webdav.connFail" : rawMsg;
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
    const withFavorites = readPublicConfig().syncFavorites !== false;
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
        localStorage.setItem(libKey, mergeKey(libKey, localStorage.getItem(libKey), libInc, withFavorites));
      }
      // 自动选源兜底（无活跃源时优先命中收藏/历史源）→ 灌回实时 store 刷新“我的”。
      const tActive0 = performance.now();
      activatedSource = (await ensureActiveSource(favoriteHistorySourceIds())) ?? undefined;
      timings.push(`auto_select:${Math.round(performance.now() - tActive0)}ms`);
      const tRefresh0 = performance.now();
      const mergedBuckets = buildFavoriteBuckets(localStorage.getItem(libKey) ?? undefined);
      if (input.applyFavorites && withFavorites && Object.keys(mergedBuckets).length > 0) input.applyFavorites(mergedBuckets);
      if (input.applyActive) {
        const snap = await api.sourceState();
        const ab = snap.activeSourceId ? mergedBuckets[snap.activeSourceId] : undefined;
        if (ab) input.applyActive(ab);
      }
      timings.push(`refresh:${Math.round(performance.now() - tRefresh0)}ms`);

      // —— 优先级 3：分组 / 凭证等其余分片 ——
      const tRest0 = performance.now();
      let favoriteDetailsMerged = false;
      for (const k of [STORAGE_KEYS.sourceOrganization, CREDENTIAL_KEY, STORAGE_KEYS.favoriteOrder, STORAGE_KEYS.favoriteDetails] as string[]) {
        if (FAVORITE_ONLY_KEYS.has(k) && !withFavorites) continue;
        const inc = incoming[k];
        if (typeof inc !== "string") continue;
        localStorage.setItem(k, mergeKey(k, localStorage.getItem(k), inc, withFavorites));
        if (k === STORAGE_KEYS.favoriteDetails) favoriteDetailsMerged = true;
      }
      localStorage.removeItem(ROLLBACK_KEY);
      // 分组写入后通知现有分组订阅者刷新（复用 sourceOrganization 已有事件）。
      if (typeof window !== "undefined") window.dispatchEvent(new Event("hg:source-org-changed"));
      if (favoriteDetailsMerged) reloadFavoriteSnapshotsFromStorage();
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

    // P1-3：恢复写入完成→基于恢复后的本地内容重算 combined 内容哈希并落库，
    // 使下次无改动上传直接命中外层去重闸门→不再把刚恢复的内容回流再传一次（消除 restore 回流）。
    try {
      const withHistoryR = readPublicConfig().syncHistory !== false;
      const withFavoritesR = readPublicConfig().syncFavorites !== false;
      const rk: Record<string, string> = {};
      for (const k of SYNCED_KEYS) {
        if (!withFavoritesR && FAVORITE_ONLY_KEYS.has(k)) continue;
        let v = localStorage.getItem(k);
        if (v != null && !withHistoryR && k === STORAGE_KEYS.sourceLibrary) v = stripHistoryKey(v);
        if (v != null && !withFavoritesR && k === STORAGE_KEYS.sourceLibrary) v = stripFavoritesKey(v);
        if (v != null) rk[k] = v;
      }
      const rSnap = await api.sourceState().catch(() => null);
      const rSrc = ((rSnap as { sources?: Array<{ id: string; version?: string; installedAt?: number }> } | null)?.sources) ?? [];
      const rFingerprint = rSrc.map((s) => `${s.id}@${s.version ?? ""}@${s.installedAt ?? ""}`).sort().join(",");
      const rDerived = { favorites: withFavoritesR ? deriveFavorites() : {}, history: withHistoryR ? deriveHistory() : {}, groups: deriveGroups() };
      const rHash = await sha256Hex(JSON.stringify({ keys: rk, derived: rDerived, sourceFingerprint: rFingerprint }));
      const rScope = webdavScope(cfg);
      if (rHash) writeWebdavPayloadHash(rHash, rScope);
      // 恢复自云端备份→本地分项内容即“上次成功上传”内容，分项基线 catHashes 仍有效，故不再清空。
      // （旧实现清空会迫使恢复后首次同步对 3.7MB 的 sources 整包全量重传。）
      // 跨设备恢复使某分项哈希与本地不符时，下次该分项因哈希不等仍会正常 PUT，不会漏传。
    } catch {
      /* 重算失败不影响恢复结果；下次上传退化为一次全量重建 */
    }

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

/** 统一 WebDAV 恢复提示文案（设置页「立即恢复」与「我的」顶栏长按恢复共用）。 */
export function webdavRestoreLabel(r: SyncOutcome): string {
  return r.ok
    ? tr("webdav.restoreDone") + (r.detail?.groupCount != null ? ` · ${tr("webdav.catGroups")} ${r.detail.groupCount}` : "")
    : r.message === "webdav.busy"
      ? tr("webdav.busy")
      : r.message === "webdav.noUrl"
        ? tr("webdav.noUrl")
        : r.message === "webdav.secureUnavailable"
          ? tr("webdav.secureUnavailable")
          : (r.message || "").includes("401")
            ? tr("webdav.errUnauthorized")
            : (r.message || "").includes("403")
              ? tr("webdav.errForbidden")
              : (r.message || "").includes("429")
                ? tr("webdav.errRateLimit")
                : tr("webdav.restoreFail");
}

/** 统一恢复入口：复用 restoreNow（acquire 防重入 + 就地合并 + 历史刷新）并产出与设置页一致的提示。 */
export async function runWebdavRestore(input: Parameters<typeof restoreNow>[0]): Promise<{ ok: boolean; label: string }> {
  const r = await restoreNow(input);
  return { ok: r.ok, label: webdavRestoreLabel(r) };
}
