// WebDAV 云端恢复合并：收藏排序（hghubx_favorite_order_v1）与收藏详情快照（hghubx_favorite_details_v1）。
// 纯 JSON 字符串处理，不依赖 Tauri/浏览器存储，独立成模块便于单测。
// 注意：这里只合并「收藏详情元数据快照」（标题、封面 URL、集数等紧凑字段），
// 图片二进制/封面缓存属于本机磁盘缓存，不在同步载荷内，本模块也不会读取或合并任何图片缓存。

const MAX_ORDER_ENTRIES = 2000;

function parseObject(raw: string | null): Record<string, unknown> | null {
  try {
    const v = raw ? (JSON.parse(raw) as unknown) : null;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 合并收藏排序表：同一排序键取较大时间戳（较新的收藏时间），键并集并按时间保留最近 2000 条。 */
export function mergeFavoriteOrder(localRaw: string | null, incomingRaw: string): string {
  const read = (raw: string | null): Record<string, number> => {
    const o = parseObject(raw);
    const byKey = o?.version === 1 ? o.byKey : undefined;
    const out: Record<string, number> = {};
    if (!byKey || typeof byKey !== "object" || Array.isArray(byKey)) return out;
    for (const [k, v] of Object.entries(byKey as Record<string, unknown>)) {
      if (!k || k === "__proto__" || k === "constructor" || k === "prototype") continue;
      if (typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = Math.floor(v);
    }
    return out;
  };
  const merged: Record<string, number> = read(localRaw);
  for (const [k, v] of Object.entries(read(incomingRaw))) {
    if (!(k in merged) || v > merged[k]) merged[k] = v;
  }
  const entries = Object.entries(merged);
  if (entries.length > MAX_ORDER_ENTRIES) {
    entries.sort((a, b) => b[1] - a[1]);
    return JSON.stringify({ version: 1, byKey: Object.fromEntries(entries.slice(0, MAX_ORDER_ENTRIES)) });
  }
  return JSON.stringify({ version: 1, byKey: merged });
}

type SnapshotBucket = { videos: Record<string, unknown>; posts: Record<string, unknown> };

const MAX_ENTRIES_PER_KIND = 600;
const MAX_BUCKETS = 64;

function validBucketKey(key: string): boolean {
  const idx = key.indexOf(":");
  if (idx <= 0) return false;
  const accountKey = key.slice(idx + 1);
  if (accountKey === "guest") return true;
  if (!accountKey.startsWith("user:")) return false;
  const id = Number(accountKey.slice(5));
  return Number.isSafeInteger(id) && id > 0 && accountKey === `user:${id}`;
}

function readBuckets(raw: string | null): { buckets: Record<string, SnapshotBucket>; order: string[] } {
  const out: Record<string, SnapshotBucket> = {};
  const order: string[] = [];
  const o = parseObject(raw);
  if (!o || o.version !== 2 || !o.buckets || typeof o.buckets !== "object" || Array.isArray(o.buckets)) {
    return { buckets: out, order };
  }
  for (const [bucketKey, bucket] of Object.entries(o.buckets as Record<string, unknown>)) {
    if (!validBucketKey(bucketKey) || !bucket || typeof bucket !== "object" || Array.isArray(bucket)) continue;
    const bb = bucket as Record<string, unknown>;
    const videos = readKind(bb.videos);
    const posts = readKind(bb.posts);
    if (Object.keys(videos).length || Object.keys(posts).length) {
      out[bucketKey] = { videos, posts };
      order.push(bucketKey);
    }
  }
  return { buckets: out, order };
}

function readKind(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    const id = typeof entry.id === "number" ? entry.id : Number(key);
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    if (typeof entry.title !== "string" || !entry.title) continue;
    out[String(id)] = entry;
  }
  return out;
}

function freshness(entry: Record<string, unknown>): number {
  const raw = entry.updated_at ?? entry.updatedAt ?? entry.last_ep_at ?? entry.publish_time ?? entry.published_at ?? entry.time ?? entry.created_at;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
    const t = Date.parse(raw);
    if (Number.isFinite(t)) return t;
  }
  return 0;
}

function episodeCount(entry: Record<string, unknown>): number {
  if (Array.isArray(entry.ep_nums)) return entry.ep_nums.length;
  if (Array.isArray(entry.episodes)) return entry.episodes.length;
  return 0;
}

function pickNewer(local: Record<string, unknown>, incoming: Record<string, unknown>): Record<string, unknown> {
  const lf = freshness(local);
  const inf = freshness(incoming);
  if (inf !== lf) return inf > lf ? incoming : local;
  const le = episodeCount(local);
  const ine = episodeCount(incoming);
  return ine > le ? incoming : local;
}

function mergeKind(local: Record<string, unknown>, incoming: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const localKeys = Object.keys(local);
  const allKeys = [...new Set([...localKeys, ...Object.keys(incoming)])];
  // 先按本地原有顺序保留本地条目，再追加远端新增；超过上限时按收藏条目数量截断（与本地存储上限一致）。
  const ordered = [...localKeys, ...allKeys.filter((k) => !(k in local))];
  let count = 0;
  for (const key of ordered) {
    if (count >= MAX_ENTRIES_PER_KIND) break;
    const l = local[key] as Record<string, unknown> | undefined;
    const r = incoming[key] as Record<string, unknown> | undefined;
    if (l && r) out[key] = pickNewer(l, r);
    else if (l || r) out[key] = l ?? r;
    else continue;
    count += 1;
  }
  return out;
}

/** 合并收藏详情快照：按 (sourceId, accountKey) 分桶并集视频/帖子的紧凑字段，同 id 取更「新」的一条（更新时间/集数）。 */
export function mergeFavoriteDetails(localRaw: string | null, incomingRaw: string): string {
  const local = readBuckets(localRaw);
  const incoming = readBuckets(incomingRaw);
  const out: Record<string, SnapshotBucket> = {};
  const order: string[] = [];
  const addBucket = (key: string, bucket: SnapshotBucket) => {
    if (order.length >= MAX_BUCKETS) return;
    out[key] = bucket;
    order.push(key);
  };
  for (const key of local.order) addBucket(key, local.buckets[key]);
  for (const key of incoming.order) {
    const inc = incoming.buckets[key];
    const cur = local.buckets[key];
    if (!cur) {
      if (key in out) continue;
      addBucket(key, inc);
      continue;
    }
    const merged = { videos: mergeKind(cur.videos, inc.videos), posts: mergeKind(cur.posts, inc.posts) };
    const idx = order.indexOf(key);
    if (idx >= 0) out[order[idx]] = merged;
    else addBucket(key, merged);
  }
  const buckets: Record<string, SnapshotBucket> = {};
  for (const key of order) buckets[key] = out[key];
  return JSON.stringify({ version: 2, buckets });
}
