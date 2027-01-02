import assert from "node:assert/strict";
import { mergeFavoriteDetails, mergeFavoriteOrder } from "../src/features/sync/webdavFavoritesMerge";

export function runWebdavFavoritesSyncTests(): { passed: number; scenarios: string[] } {
  const scenarios: string[] = [];
  const run = (name: string, fn: () => void) => {
    fn();
    scenarios.push(name);
  };

  run("favorite order keeps the newer timestamp per key and unions keys", () => {
    const out = JSON.parse(mergeFavoriteOrder(
      JSON.stringify({ version: 1, byKey: { "a:video:1": 100, "b:video:2": 300 } }),
      JSON.stringify({ version: 1, byKey: { "a:video:1": 200, "c:post:3": 150 } }),
    )) as { version: number; byKey: Record<string, number> };
    assert.equal(out.version, 1);
    assert.deepEqual(out.byKey, { "a:video:1": 200, "b:video:2": 300, "c:post:3": 150 });
  });

  run("favorite order tolerates invalid payloads and ignores negative timestamps", () => {
    const out = JSON.parse(mergeFavoriteOrder(
      JSON.stringify({ version: 1, byKey: { "a:video:1": 100, "bad": -5 } }),
      "not-json",
    )) as { byKey: Record<string, number> };
    assert.deepEqual(out.byKey, { "a:video:1": 100 });
  });

  run("favorite details merge buckets and pick the newer snapshot per item", () => {
    const local = {
      version: 2,
      buckets: {
        "srcA:guest": {
          videos: {
            1: { id: 1, title: "本地标题", updated_at: "2024-01-01", ep_nums: [1] },
            2: { id: 2, title: "仅本地", updated_at: "2024-01-01", ep_nums: [1] },
          },
          posts: { 9: { id: 9, title: "本地帖子", updated_at: "2024-02-01" } },
        },
      },
    };
    const incoming = {
      version: 2,
      buckets: {
        "srcA:guest": {
          videos: {
            1: { id: 1, title: "远端新标题", updated_at: "2024-03-01", ep_nums: [1, 2] },
            3: { id: 3, title: "仅远端", updated_at: "2024-01-01", ep_nums: [1] },
          },
          posts: {},
        },
        "srcB:user:7": {
          videos: { 5: { id: 5, title: "新源视频", updated_at: "2024-01-01" } },
          posts: {},
        },
      },
    };
    const out = JSON.parse(mergeFavoriteDetails(JSON.stringify(local), JSON.stringify(incoming))) as {
      version: number;
      buckets: Record<string, { videos: Record<string, { title: string; ep_nums?: number[] }>; posts: Record<string, { title: string }> }>;
    };
    assert.equal(out.version, 2);
    assert.equal(out.buckets["srcA:guest"].videos["1"].title, "远端新标题");
    assert.deepEqual(out.buckets["srcA:guest"].videos["1"].ep_nums, [1, 2]);
    assert.equal(out.buckets["srcA:guest"].videos["2"].title, "仅本地");
    assert.equal(out.buckets["srcA:guest"].videos["3"].title, "仅远端");
    assert.equal(out.buckets["srcA:guest"].posts["9"].title, "本地帖子");
    assert.equal(out.buckets["srcB:user:7"].videos["5"].title, "新源视频");
    // 图片缓存等非快照字段不会进入合并结果（只合并非图片二进制元数据）。
    assert.equal("imageCache" in out, false);
  });

  run("favorite details keep local snapshot on equal freshness and drop invalid buckets", () => {
    const out = JSON.parse(mergeFavoriteDetails(
      JSON.stringify({
        version: 2,
        buckets: {
          "src:guest": {
            videos: { 1: { id: 1, title: "本地", updated_at: "2024-01-01", ep_nums: [1, 2] } },
            posts: {},
          },
        },
      }),
      JSON.stringify({
        version: 2,
        buckets: {
          "src:guest": {
            videos: { 1: { id: 1, title: "远端同新", updated_at: "2024-01-01", ep_nums: [1, 2] } },
            posts: {},
          },
          "bad key": { videos: { 2: { id: 2, title: "非法桶", updated_at: "2024-01-01" } }, posts: {} },
        },
      }),
    )) as { buckets: Record<string, { videos: Record<string, { title: string }> }> };
    assert.equal(out.buckets["src:guest"].videos["1"].title, "本地");
    assert.equal("bad key" in out.buckets, false);
  });

  return { passed: scenarios.length, scenarios };
}
