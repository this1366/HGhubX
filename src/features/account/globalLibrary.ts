// 「我的」页面跨视频源全局汇总：把所有已保存源桶里的收藏 / 观看历史聚合成统一列表，
// 切换视频源不清空；非当前源的卡片用各自详情快照回填封面与标题，并在封面左上角标注来源。
// 严格只读现有数据（exportSourceLibraries + readFavoriteSnapshot），不改动 WebDAV 备份/恢复格式、加密存储与同步逻辑。
import type { Detail, Post } from "../../shared/api/types";
import type { InstalledSourceSummary } from "../../shared/api/api";
import type { WatchProgress } from "../../shared/model/store";
import type { LanSourceLibraryBucket } from "../../shared/lan/types";
import { readFavoriteSnapshot } from "../../shared/model/favoriteDetailCache";

export type GlobalEntryKind = "fav" | "post" | "history";

export type GlobalEntry = {
  key: string;
  sourceId: string;
  sourceName: string;
  id: number;
  kind: GlobalEntryKind;
  row?: WatchProgress;
  detail?: Detail;
  post?: Post;
};

export type GlobalLibrary = {
  favOthers: GlobalEntry[];
  postFavOthers: GlobalEntry[];
  historyOthers: GlobalEntry[];
  favTotal: number;
  postFavTotal: number;
  historyTotal: number;
  sourceCount: number;
};

export function computeGlobalLibrary(opts: {
  buckets: Record<string, LanSourceLibraryBucket>;
  sources: InstalledSourceSummary[];
  activeSourceId: string | null;
  userId: number | null;
}): GlobalLibrary {
  const nameById = new Map<string, string>();
  for (const s of opts.sources) nameById.set(s.id, s.name);
  const snapCache = new Map<string, { videos: Record<number, Detail>; posts: Record<number, Post> }>();
  const snapFor = (sid: string) => {
    let cached = snapCache.get(sid);
    if (!cached) {
      cached = readFavoriteSnapshot({ sourceId: sid, userId: opts.userId });
      snapCache.set(sid, cached);
    }
    return cached;
  };

  const favOthers: GlobalEntry[] = [];
  const postFavOthers: GlobalEntry[] = [];
  const historyOthers: GlobalEntry[] = [];
  let favTotal = 0;
  let postFavTotal = 0;
  let historyTotal = 0;
  let sourceCount = 0;

  for (const [sid, bucket] of Object.entries(opts.buckets)) {
    const hasData = bucket.favs.length > 0 || bucket.postFavs.length > 0 || bucket.history.length > 0;
    if (hasData) sourceCount += 1;
    favTotal += bucket.favs.length;
    postFavTotal += bucket.postFavs.length;
    historyTotal += bucket.history.length;
    // 当前源交给主列表（带实时水合/筛选/批量），此处只汇总其余源，避免重复。
    if (sid === opts.activeSourceId) continue;
    const name = nameById.get(sid) ?? sid;
    const snap = snapFor(sid);
    for (const id of bucket.favs) {
      favOthers.push({ key: `${sid}:${id}`, sourceId: sid, sourceName: name, id, kind: "fav", detail: snap.videos[id] });
    }
    for (const id of bucket.postFavs) {
      postFavOthers.push({ key: `${sid}:${id}`, sourceId: sid, sourceName: name, id, kind: "post", post: snap.posts[id] });
    }
    for (const row of bucket.history) {
      historyOthers.push({ key: `${sid}:${row.id}`, sourceId: sid, sourceName: name, id: row.id, kind: "history", row, detail: snap.videos[row.id] });
    }
  }

  historyOthers.sort((a, b) => (b.row?.at ?? 0) - (a.row?.at ?? 0));
  return { favOthers, postFavOthers, historyOthers, favTotal, postFavTotal, historyTotal, sourceCount };
}
