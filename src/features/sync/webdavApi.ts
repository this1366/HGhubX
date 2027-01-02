// WebDAV 同步的 API 与凭据存取层（仅 Android 调用；类型/逻辑本地自包含，不改共享逻辑）。
import { invoke } from "@tauri-apps/api/core";

export type WebDavConfig = {
  baseUrl: string;
  username: string;
  password: string;
  remoteDir: string;
  timeoutMs?: number;
  allowInvalidCerts?: boolean;
};

export type WebDavTestResult = { ok: boolean; status: number; message: string };

export type WebDavRemoteEntry = {
  href: string;
  name: string;
  isDir: boolean;
  size: number;
  modified: string;
  etag: string;
};

export type WebDavUploadItem = {
  name: string; // favorites / history / sources / cookies / keys / groups
  ok: boolean;
  status: number;
  error: string;
  skipped?: boolean; // 内容未变已跳过 PUT
  hash?: string; // 本次分项内容 SHA-256（成功/跳过时为 64-hex）
};

export type WebDavUploadResult = {
  ok: boolean;
  updatedAt: number;
  fileName: string;
  sourceCount: number;
  cookieCount: number;
  bytes: number;
  items?: WebDavUploadItem[];
  failed?: string[];
  timings?: string[];
  catHashes?: Record<string, string>; // 各分项本次内容哈希，供下次上传做分项级去重
  changed?: boolean; // 本次是否有任一分项真实 PUT（false=内容一致未改动远端）
};

export type WebDavRestoreResult = {
  ok: boolean;
  updatedAt: number;
  prefs: WebDavPrefsBlob;
  sourceImported: number;
  sourceFailed: number;
  /** 本次按云端卸载墓碑卸载的本地源数量（可选以兼容旧后端）。 */
  sourceRemoved?: number;
  cookieApplied: number;
  cookieFailed: number;
  timings?: string[];
};

export type WebDavDerivedBlob = {
  favorites: unknown;
  history: unknown;
  // 电视源分组：{ version:1, groups:[{id,name}], entries:{sourceId:{pinned,alias,note,groupId}} }。
  groups: unknown;
};

export type WebDavPrefsBlob = {
  schemaVersion: number;
  capturedAt: number;
  keys: Record<string, string>;
  derived?: WebDavDerivedBlob;
};

// ---- 非敏感配置存 localStorage；账号/密码存 Android Keystore ----
const CFG_KEY = "hghubx_webdav_cfg_v1";
const SECRET_NS = "webdav";
// 启动页/未配置时的 WebDAV 默认值（仅空值/未配置兑底，不覆盖已保存的非空配置）。
const DEFAULT_BASE_URL = "http://127.0.0.1:5244/dav/移动云盘";
const DEFAULT_CRED = "admin";

export type WebDavPublicConfig = {
  baseUrl: string;
  remoteDir: string;
  allowInvalidCerts: boolean;
  // Android：后台自动同步总开关（默认开）。
  autoSync: boolean;
  // Android：“同步观看历史”独立开关（默认开）；关闭时自动同步跳过观看历史上传。
  syncHistory: boolean;
  // Android：“同步我的收藏”独立开关（默认开）；关闭时上传/恢复均跳过收藏列表、排序与详情快照。
  syncFavorites: boolean;
  lastSyncAt: number;
  lastResult: string;
};

export function readPublicConfig(): WebDavPublicConfig {
  try {
    const raw = localStorage.getItem(CFG_KEY);
    const p = raw ? (JSON.parse(raw) as Partial<WebDavPublicConfig>) : {};
    return {
      baseUrl: typeof p.baseUrl === "string" && p.baseUrl.trim() ? p.baseUrl.trim() : DEFAULT_BASE_URL,
      remoteDir: typeof p.remoteDir === "string" && p.remoteDir.trim() ? p.remoteDir.trim() : "HGhubZ",
      allowInvalidCerts: typeof p.allowInvalidCerts === "boolean" ? p.allowInvalidCerts : true,
      autoSync: typeof p.autoSync === "boolean" ? p.autoSync : false,
      syncHistory: typeof p.syncHistory === "boolean" ? p.syncHistory : true,
      syncFavorites: typeof p.syncFavorites === "boolean" ? p.syncFavorites : true,
      lastSyncAt: typeof p.lastSyncAt === "number" ? p.lastSyncAt : 0,
      lastResult: typeof p.lastResult === "string" ? p.lastResult : "",
    };
  } catch {
    return { baseUrl: DEFAULT_BASE_URL, remoteDir: "HGhubZ", allowInvalidCerts: true, autoSync: false, syncHistory: true, syncFavorites: true, lastSyncAt: 0, lastResult: "" };
  }
}

export function writePublicConfig(patch: Partial<WebDavPublicConfig>): WebDavPublicConfig {
  const next = { ...readPublicConfig(), ...patch };
  try {
    localStorage.setItem(CFG_KEY, JSON.stringify(next));
  } catch {
    /* ignore quota */
  }
  return next;
}

// ---- Android Keystore 安全桥（patch-android-splash 注入的 __HG_ANDROID__）----
type SecretBridge = {
  secretSet?: (ns: string, key: string, value: string) => string;
  secretGet?: (ns: string, key: string) => string;
  secretRemove?: (ns: string, key: string) => string;
};
const secretBridge = (): SecretBridge | undefined => {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { __HG_ANDROID__?: SecretBridge }).__HG_ANDROID__;
};

export function secureAvailable(): boolean {
  const b = secretBridge();
  return !!b && typeof b.secretSet === "function" && typeof b.secretGet === "function";
}

/** 保存账号/密码到 Keystore（加密）。返回是否成功；桥不可用时 false（调用方应提示仅 Android 支持）。 */
export function secureSaveCredentials(username: string, password: string): boolean {
  const b = secretBridge();
  if (!b || typeof b.secretSet !== "function") return false;
  try {
    const r1 = b.secretSet(SECRET_NS, "u", username);
    const r2 = b.secretSet(SECRET_NS, "p", password);
    return r1 === "ok" && r2 === "ok";
  } catch {
    return false;
  }
}

export function secureLoadCredentials(): { username: string; password: string } {
  const b = secretBridge();
  if (!b || typeof b.secretGet !== "function") return { username: DEFAULT_CRED, password: DEFAULT_CRED };
  try {
    return { username: b.secretGet(SECRET_NS, "u") || DEFAULT_CRED, password: b.secretGet(SECRET_NS, "p") || DEFAULT_CRED };
  } catch {
    return { username: DEFAULT_CRED, password: DEFAULT_CRED };
  }
}

export function secureClearCredentials(): void {
  const b = secretBridge();
  if (!b || typeof b.secretRemove !== "function") return;
  try {
    b.secretRemove(SECRET_NS, "u");
    b.secretRemove(SECRET_NS, "p");
  } catch {
    /* ignore */
  }
}

export function buildConfig(
  patch: { baseUrl: string; remoteDir: string; allowInvalidCerts: boolean },
): WebDavConfig {
  const { username, password } = secureLoadCredentials();
  return {
    baseUrl: patch.baseUrl.trim(),
    username,
    password,
    remoteDir: patch.remoteDir.trim(),
    allowInvalidCerts: patch.allowInvalidCerts,
  };
}

// ---- 目标坐标指纹 / 空盘兜底 ----
/** 目标坐标指纹：规范化 baseUrl + 去首尾斜杠的 remoteDir + username，**不含密码**。
 *  用于把去重基线绑定到具体盘/目录/账号：任一坐标变化→指纹变化→旧基线自动失效并放行补传；
 *  仅密码/应用密码变化不改变指纹→不会触发强制全量重传（符合需求）。同步 FNV-1a → 8 位 hex（不把 URL/用户名明文写进 localStorage）。 */
export function webdavScope(cfg: { baseUrl: string; remoteDir: string; username: string }): string {
  const host = cfg.baseUrl.trim().replace(/\/+$/, "").toLowerCase();
  const dir = cfg.remoteDir.trim().replace(/^\/+|\/+$/g, "");
  const s = `${host}\n${dir}\n${cfg.username.trim()}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** 空盘兜底：命中去重前探测目标目录是否已有任一本应用备份文件（latest 或分项）；缺则视为需补传。
 *  仅在连通测试已通过、内容判定未变时调用；list 报错保守返回 true（维持去重），避免网络抖动引发每次全量重传。 */
export async function webdavHasCoreBackup(cfg: WebDavConfig): Promise<boolean> {
  try {
    const es = await webdavList(cfg);
    return es.some((e) => !e.isDir && e.name.startsWith("HGhubX-Android-") && e.name.endsWith(".json"));
  } catch {
    return true;
  }
}

// ---- Tauri 命令封装 ----
export function webdavTest(cfg: WebDavConfig): Promise<WebDavTestResult> {
  return invoke<WebDavTestResult>("webdav_test", { cfg });
}

export function webdavList(cfg: WebDavConfig): Promise<WebDavRemoteEntry[]> {
  return invoke<WebDavRemoteEntry[]>("webdav_list", { cfg });
}

export function webdavUpload(
  cfg: WebDavConfig,
  prefs: WebDavPrefsBlob,
  lastCatHashes: Record<string, string>,
): Promise<WebDavUploadResult> {
  return invoke<WebDavUploadResult>("webdav_upload", { cfg, prefs, lastCatHashes });
}

export function webdavRestore(cfg: WebDavConfig): Promise<WebDavRestoreResult> {
  return invoke<WebDavRestoreResult>("webdav_restore", { cfg });
}
