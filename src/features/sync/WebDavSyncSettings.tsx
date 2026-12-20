// Android 端手动 WebDAV 同步设置面板（仅在「设置 → 存储与诊断」内、isAndroid 时渲染）。
import { useEffect, useState } from "react";
import { useAccount, useSourceState } from "../../shared/model/store";
import { tr } from "../../shared/i18n";
import { Button, Input } from "../../shared/ui/ios/controls";
import { IGlobe, IEye, IEyeOff, IChevR, ICheck, IInfo } from "../../shared/ui/icons";
import {
  buildConfig,
  readPublicConfig,
  secureAvailable,
  secureLoadCredentials,
  secureSaveCredentials,
  webdavTest,
  writePublicConfig,
} from "./webdavApi";
import { restoreNow, uploadNow } from "./webdavSync";
import { ensureAutoSyncStarted, type AutoSyncState } from "./webdavAutoSync";

export default function WebDavSyncSettings({ defaultExpanded, forceOpen }: { defaultExpanded?: boolean; forceOpen?: boolean } = {}) {
  // WebDAV 专属反馈：组件内自绘浅色 Material 3 卡片（替代全应用共享的黑底 ToastHost，仅本 Android 组件生效）。
  const [feedback, setFeedback] = useState<{ msg: string; ok: boolean; nonce: number } | null>(null);
  const notify = (msg: string, ok: boolean) => setFeedback({ msg, ok, nonce: Date.now() });
  // 复用实时 store 的多源收藏合并（与 LAN 同步同一通路），用于恢复后刷新“我的”。
  const { mergePeerLibraries, mergePeerLibrary } = useAccount();
  const { sourceState, refreshSourceState } = useSourceState();
  const cfg0 = readPublicConfig();
  const cred0 = secureLoadCredentials();
  const [baseUrl, setBaseUrl] = useState(cfg0.baseUrl);
  const [remoteDir, setRemoteDir] = useState(cfg0.remoteDir);
  const [username, setUsername] = useState(cred0.username);
  const [password, setPassword] = useState(cred0.password);
  const [showPw, setShowPw] = useState(false);
  const [showAcc, setShowAcc] = useState(false);
  const [allowInvalid, setAllowInvalid] = useState(cfg0.allowInvalidCerts);
  // 流量敏感的主开关：后台自动同步总闸（默认开），关闭后不再自动上传，仅手动「立即上传」。
  const [autoSync, setAutoSync] = useState(cfg0.autoSync !== false);
  const [syncHistory, setSyncHistory] = useState(cfg0.syncHistory !== false);
  const [busy, setBusy] = useState<"" | "save" | "test" | "upload" | "restore">("");
  const [lastSyncAt, setLastSyncAt] = useState(cfg0.lastSyncAt);
  const [lastResult, setLastResult] = useState(cfg0.lastResult);
  // ③：后台自动同步可见状态（默认"已开启"待命），由 hg:webdav-autosync-status 事件驱动。
  const [autoSyncState, setAutoSyncState] = useState<AutoSyncState>("on");
  const autoSyncOn = autoSync;
  // WebDAV 区块折叠/展开：默认折叠，选择持久化（不影响草稿与同步状态）。
  const EXPAND_KEY = "hghubx_w…ded";
  const [expanded, setExpanded] = useState(() => {
    if (forceOpen) return true;
    if (typeof defaultExpanded === "boolean") return defaultExpanded;
    try { return localStorage.getItem(EXPAND_KEY) === "1"; } catch { return false; }
  });
  // 搜索命中时实时展开（不改折叠持久化与手动切换）。
  useEffect(() => {
    if (forceOpen) setExpanded(true);
  }, [forceOpen]);
  const toggleExpanded = () => setExpanded((v) => {
    const n = !v;
    try { localStorage.setItem(EXPAND_KEY, n ? "1" : "0"); } catch { /* ignore */ }
    return n;
  });

  const secureOk = secureAvailable();
  const disabled = busy !== "" || !secureOk;

  // 点击测试/上传/恢复前调用：将当前输入框草稿（服务器/目录/账号/密码/两个开关）
  // 先 trim、非空则走现有加密/公共存储落盘，返回已生效配置。修复"未点保存就读到旧/空凭据"。
  const applyCurrentDraft = () => {
    const cur = readPublicConfig();
    const b = baseUrl.trim();
    const rd = remoteDir.trim();
    const eff = { baseUrl: b || cur.baseUrl, remoteDir: rd || cur.remoteDir, allowInvalidCerts: allowInvalid };
    writePublicConfig({
      baseUrl: eff.baseUrl,
      remoteDir: eff.remoteDir,
      allowInvalidCerts: allowInvalid,
      syncHistory,
    });
    if (secureAvailable()) secureSaveCredentials(username, password);
    return eff;
  };

  // 启动 Android 后台自动同步调度（模块级单例，重复调用安全）。
  useEffect(() => {
    ensureAutoSyncStarted();
  }, []);

  // ③：订阅后台自动同步状态变更，驱动非阻断徽标（仅显隐/文案，不参与上传逻辑）。
  useEffect(() => {
    const on = (e: Event) => {
      const s = (e as CustomEvent<{ state?: AutoSyncState }>).detail?.state;
      if (s) setAutoSyncState(s);
    };
    window.addEventListener("hg:webdav-autosync-status", on);
    return () => window.removeEventListener("hg:webdav-autosync-status", on);
  }, []);

  // 反馈卡自动消失（成功短停、失败多停留便于阅读）；仅控制显隐，不改变触发逻辑。
  useEffect(() => {
    if (!feedback) return;
    const ms = feedback.ok ? 2600 : 4200;
    const id = window.setTimeout(() => setFeedback((cur) => (cur && cur.nonce === feedback.nonce ? null : cur)), ms);
    return () => window.clearTimeout(id);
  }, [feedback]);

  // “同步观看历史”开关：即时持久化，自动同步器下次触发即读取新值。
  // 即时落盘，无需点保存；关掉后 runAutoUpload 会因 !cfg.autoSync 直接跳过后台上传。
  const toggleAutoSync = (v: boolean) => {
    setAutoSync(v);
    writePublicConfig({ autoSync: v });
  };
  const toggleSyncHistory = (v: boolean) => {
    setSyncHistory(v);
    writePublicConfig({ syncHistory: v });
  };

  const save = () => {
    setBusy("save");
    try {
      writePublicConfig({ baseUrl: baseUrl.trim(), remoteDir: remoteDir.trim(), allowInvalidCerts: allowInvalid });
      const ok = secureSaveCredentials(username, password);
      notify(ok ? tr("webdav.saved") : tr("webdav.secureUnavailable"), ok);
    } finally {
      setBusy("");
    }
  };

  const test = async () => {
    setBusy("test");
    try {
      const eff = applyCurrentDraft();
      if (!eff.baseUrl) {
        notify(tr("webdav.noUrl"), false);
        return;
      }
      const res = await webdavTest(buildConfig(eff));
      notify(
        res.ok
          ? tr("webdav.testOk")
          : res.status === 401 || res.status === 403
            ? tr("webdav.authFail")
            : tr("webdav.connFail"),
        res.ok,
      );
    } catch (e) {
      notify(String((e as Error)?.message || e) || tr("webdav.connFail"), false);
    } finally {
      setBusy("");
    }
  };

  const refreshStatus = () => {
    const c = readPublicConfig();
    setLastSyncAt(c.lastSyncAt);
    setLastResult(c.lastResult);
  };

  const doUpload = async () => {
    setBusy("upload");
    try {
      const r = await uploadNow({ ...applyCurrentDraft(), syncHistory: true, manual: true });
      refreshStatus();
      const catLabel = (n: string) =>
        n === "favorites" ? tr("webdav.catFavorites")
        : n === "history" ? tr("webdav.catHistory")
        : n === "sources" ? tr("webdav.catSources")
        : n === "cookies" ? tr("webdav.catCookies")
        : n === "groups" ? tr("webdav.catGroups")
        : n;
      const failed = r.detail?.failed ?? [];
      const has = (n: number) => (r.message || "").includes(String(n)) || failed.some((f) => f.status === n);
      const label = r.ok
        ? r.message === "webdav.cooldown"
          ? tr("webdav.cooldown")
          : r.message === "webdav.noChange"
            ? tr("webdav.noChange")
            : r.message === "webdav.emptyGuard"
              ? tr("webdav.emptyGuard")
              : tr("webdav.uploadDone") + (r.detail?.sourceCount != null ? ` · ${r.detail.sourceCount}` : "")
        : r.message === "webdav.busy"
          ? tr("webdav.busy")
          : r.message === "webdav.noUrl"
            ? tr("webdav.noUrl")
            : has(401)
              ? tr("webdav.errUnauthorized")
              : has(403)
                ? tr("webdav.errForbidden")
                : has(429)
                  ? tr("webdav.errRateLimit")
                  : failed.length
                    ? `${tr("webdav.partialFail")}: ${failed.map((f) => `${catLabel(f.name)}(${f.status || "?"})`).join(" ")}`
                    : tr("webdav.uploadFail");
      notify(label, r.ok);
      // 手动上传成功（含“无变更跳过”，证明连通与鉴权可用）→ 通知后台同步解除鉴权/网络退避。
      if (r.ok) window.dispatchEvent(new Event("hg:webdav-synced"));
    } finally {
      setBusy("");
    }
  };

  const doRestore = async () => {
    setBusy("restore");
    try {
      const installedIds =
        sourceState && sourceState !== "unsupported" ? sourceState.sources.map((s) => s.id) : undefined;
      const r = await restoreNow({
        ...applyCurrentDraft(),
        applyFavorites: (buckets) => {
          try {
            mergePeerLibraries(buckets, installedIds, undefined);
          } catch {
            /* 刷新失败不阻断（磁盘已写入全量合并） */
          }
        },
        applyActive: (b) => {
          try {
            // 未限定 target → mergePeerLibrary 活跃分支 → persist(render+发布历史快照)，免重启刷新“我的”。
            mergePeerLibrary(b);
          } catch {
            /* 同上 */
          }
        },
      });
      // 恢复可能导入了新源/启用了默认源 → 刷新顶栏视频源胶囊与“已安装”状态。
      refreshSourceState();
      refreshStatus();
      const label = r.ok
        ? tr("webdav.restoreDone") + (r.detail?.groupCount != null ? ` · ${tr("webdav.catGroups")} ${r.detail.groupCount}` : "")
        : r.message === "webdav.busy"
          ? tr("webdav.busy")
          : r.message === "webdav.noUrl"
            ? tr("webdav.noUrl")
            : (r.message || "").includes("401")
              ? tr("webdav.errUnauthorized")
              : (r.message || "").includes("403")
                ? tr("webdav.errForbidden")
                : (r.message || "").includes("429")
                  ? tr("webdav.errRateLimit")
                  : tr("webdav.restoreFail");
      notify(label, r.ok);
    } finally {
      setBusy("");
    }
  };

  const fmtTime = (ms: number) =>
    ms > 0 ? new Date(ms).toLocaleString() : tr("webdav.neverSynced");
  // 将持久化的 lastResult 状态码映射为可读中文（尤其 403/401/429 与去重/空库跳过）。
  const resultLabel = (raw: string): string => {
    if (raw === "ok" || raw === "webdav.uploadDone") return tr("webdav.uploadDone");
    if (raw === "webdav.noChange") return tr("webdav.noChange");
    if (raw === "webdav.emptyGuard") return tr("webdav.emptyGuard");
    if (raw === "webdav.busy") return tr("webdav.busy");
    if (raw === "webdav.noUrl") return tr("webdav.noUrl");
    if (raw === "webdav.authFail") return tr("webdav.authFail");
    if (raw === "webdav.connFail") return tr("webdav.connFail");
    if (raw.includes("401")) return tr("webdav.errUnauthorized");
    if (raw.includes("403")) return tr("webdav.errForbidden");
    if (raw.includes("429")) return tr("webdav.errRateLimit");
    if (raw.startsWith("webdav.partialFail")) return tr("webdav.partialFail");
    if (raw.startsWith("webdav.uploadFail")) return tr("webdav.uploadFail");
    return raw;
  };
  // 状态回显槽：仅呈现上一次结果结论（“最近同步”时间摘要保留在顶部 header，不再重复）。
  const statusText = lastResult ? resultLabel(lastResult) : "";
  // ③：自动同步状态→小圆点颜色 + 可读文案（与上传逻辑解耦，纯展示）。
  const autoSyncDot =
    autoSyncState === "uploading" ? "#2F80ED"
    : autoSyncState === "ok" || autoSyncState === "latest" ? "#1C7854"
    : autoSyncState === "pending" ? "#C88A00"
    : autoSyncState === "backoff" ? "#B4463C"
    : "#9AA0A6";
  const autoSyncLabel =
    autoSyncState === "pending" ? tr("webdav.autoSyncPending")
    : autoSyncState === "uploading" ? tr("webdav.autoSyncUploading")
    : autoSyncState === "ok" ? tr("webdav.autoSyncDone")
    : autoSyncState === "latest" ? tr("webdav.autoSyncLatest")
    : autoSyncState === "backoff" ? tr("webdav.autoSyncBackoff")
    : tr("webdav.autoSyncOn");

  return (
    <div
      className="diag-sync-panel"
      style={{
        background: "var(--md-sys-color-surface-container-low, var(--p-s1))",
        borderRadius: 24,
        border: "none",
        boxShadow: "0 1px 4px rgba(0,0,0,0.10)",
        overflow: "hidden",
      }}
    >
      <div
        className="ios-settings-row items-center"
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={toggleExpanded}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleExpanded(); } }}
        style={{ cursor: "pointer", border: "none" }}
      >
        <span className="ios-setting-icon" aria-hidden="true">
          <IGlobe size={16} />
        </span>
        <div className="flex-1 min-w-0">
          <div className="text-[14px] text-on">{tr("webdav.title")}</div>
          <div className="text-[12px] text-mut truncate">
            {baseUrl.trim() ? `${tr("webdav.lastSync")}: ${fmtTime(lastSyncAt)}` : tr("webdav.desc")}
          </div>
        </div>
        <span
          aria-hidden="true"
          className="text-mut"
          style={{ display: "inline-flex", flexShrink: 0, transition: "transform 240ms ease", transform: expanded ? "rotate(90deg)" : "rotate(0deg)" }}
        >
          <IChevR size={18} />
        </span>
      </div>

      <div style={{ display: "grid", gridTemplateRows: expanded ? "1fr" : "0fr", transition: "grid-template-rows 280ms ease" }}>
        <div style={{ minHeight: 0, overflow: "hidden" }}>

      {!secureOk && (
        <div className="ios-settings-row" style={{ cursor: "default" }}>
          <div className="text-[12px] text-mut">{tr("webdav.secureUnavailable")}</div>
        </div>
      )}

      <div style={{ padding: "4px 14px 16px", display: "flex", flexDirection: "column", gap: 10 }}>
        {/* 服务器地址：M3 filled field，去硬描边靠色阶分层 */}
        <div style={{ display: "flex", flexDirection: "column", gap: 4, background: "var(--md-sys-color-surface-container-high, var(--p-s2))", borderRadius: 14, padding: "8px 14px" }}>
          <label className="text-[12px]" style={{ color: "var(--md-sys-color-on-surface-variant, #5F6368)" }}>{tr("webdav.serverUrl")}</label>
          <Input
            aria-label={tr("webdav.serverUrl")}
            type="text"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={baseUrl}
            disabled={disabled}
            style={{ width: "100%", boxSizing: "border-box", background: "transparent", border: "none", boxShadow: "none" }}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        </div>

        {/* 远端目录 */}
        <div style={{ display: "flex", flexDirection: "column", gap: 4, background: "var(--md-sys-color-surface-container-high, var(--p-s2))", borderRadius: 14, padding: "8px 14px" }}>
          <label className="text-[12px]" style={{ color: "var(--md-sys-color-on-surface-variant, #5F6368)" }}>{tr("webdav.remoteDir")}</label>
          <Input
            aria-label={tr("webdav.remoteDir")}
            type="text"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="HGhubX"
            value={remoteDir}
            disabled={disabled}
            style={{ width: "100%", boxSizing: "border-box", background: "transparent", border: "none", boxShadow: "none" }}
            onChange={(e) => setRemoteDir(e.target.value)}
          />
        </div>

        {/* 账号：右侧眼睛图标切换明文；M3 filled field 去硬描边 */}
        <div style={{ display: "flex", flexDirection: "column", gap: 4, background: "var(--md-sys-color-surface-container-high, var(--p-s2))", borderRadius: 14, padding: "8px 14px" }}>
          <label className="text-[12px]" style={{ color: "var(--md-sys-color-on-surface-variant, #5F6368)" }}>{tr("webdav.username")}</label>
          <div style={{ position: "relative", width: "100%" }}>
            <Input
              aria-label={tr("webdav.username")}
              type={showAcc ? "text" : "password"}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={username}
              disabled={disabled}
              style={{ width: "100%", boxSizing: "border-box", paddingRight: 48, background: "transparent", border: "none", boxShadow: "none" }}
              onChange={(e) => setUsername(e.target.value)}
            />
            <button
              type="button"
              aria-label={tr("webdav.showAccount")}
              onClick={() => setShowAcc((v) => !v)}
              disabled={disabled}
              style={{
                position: "absolute",
                right: 6,
                top: "50%",
                transform: "translateY(-50%)",
                width: 36,
                height: 36,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: 0,
                border: "none",
                background: "transparent",
                boxShadow: "none",
                color: "var(--md-sys-color-primary, var(--p-primary))",
                cursor: "pointer",
              }}
            >
              {showAcc ? <IEyeOff size={18} /> : <IEye size={18} />}
            </button>
          </div>
        </div>

        {/* 密码：眼睛图标内嵌右侧；M3 filled field 去硬描边 */}
        <div style={{ display: "flex", flexDirection: "column", gap: 4, background: "var(--md-sys-color-surface-container-high, var(--p-s2))", borderRadius: 14, padding: "8px 14px" }}>
          <label className="text-[12px]" style={{ color: "var(--md-sys-color-on-surface-variant, #5F6368)" }}>{tr("webdav.password")}</label>
          <div style={{ position: "relative", width: "100%" }}>
            <Input
              aria-label={tr("webdav.password")}
              type={showPw ? "text" : "password"}
              autoComplete="new-password"
              value={password}
              disabled={disabled}
              style={{ width: "100%", boxSizing: "border-box", paddingRight: 48, background: "transparent", border: "none", boxShadow: "none" }}
              onChange={(e) => setPassword(e.target.value)}
            />
            <button
              type="button"
              aria-label={tr("webdav.showPassword")}
              onClick={() => setShowPw((v) => !v)}
              disabled={disabled}
              style={{
                position: "absolute",
                right: 6,
                top: "50%",
                transform: "translateY(-50%)",
                width: 36,
                height: 36,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: 0,
                border: "none",
                background: "transparent",
                boxShadow: "none",
                color: "var(--md-sys-color-primary, var(--p-primary))",
                cursor: "pointer",
              }}
            >
              {showPw ? <IEyeOff size={18} /> : <IEye size={18} />}
            </button>
          </div>
        </div>

        {/* 统一开关选项行：filled 行 + bodySmall/onSurfaceVariant 副说明，开关靠右 */}
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, background: "var(--md-sys-color-surface-container-high, var(--p-s2))", borderRadius: 16, padding: "12px 14px", cursor: "pointer" }}>
            <span style={{ minWidth: 0 }}>
              <span className="text-[13px] text-on" style={{ display: "block" }}>{tr("webdav.autoSyncTitle")}</span>
              <span style={{ display: "block", fontSize: 12, lineHeight: 1.35, color: "var(--md-sys-color-on-surface-variant, #5F6368)" }}>{tr("webdav.autoSyncToggleDesc")}</span>
            </span>
            <input type="checkbox" checked={autoSync} disabled={disabled} onChange={(e) => toggleAutoSync(e.target.checked)} style={{ width: 20, height: 20, flexShrink: 0, accentColor: "var(--md-sys-color-primary, var(--p-primary))" }} />
          </label>
          <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, background: "var(--md-sys-color-surface-container-high, var(--p-s2))", borderRadius: 16, padding: "12px 14px", cursor: "pointer" }}>
            <span style={{ minWidth: 0 }}>
              <span className="text-[13px] text-on" style={{ display: "block" }}>{tr("webdav.allowInvalidCerts")}</span>
              <span style={{ display: "block", fontSize: 12, lineHeight: 1.35, color: "var(--md-sys-color-on-surface-variant, #5F6368)" }}>{tr("webdav.allowInvalidCertsDesc")}</span>
            </span>
            <input type="checkbox" checked={allowInvalid} disabled={disabled} onChange={(e) => setAllowInvalid(e.target.checked)} style={{ width: 20, height: 20, flexShrink: 0, accentColor: "var(--md-sys-color-primary, var(--p-primary))" }} />
          </label>
          <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, background: "var(--md-sys-color-surface-container-high, var(--p-s2))", borderRadius: 16, padding: "12px 14px", cursor: "pointer" }}>
            <span style={{ minWidth: 0 }}>
              <span className="text-[13px] text-on" style={{ display: "block" }}>{tr("webdav.syncHistory")}</span>
              <span style={{ display: "block", fontSize: 12, lineHeight: 1.35, color: "var(--md-sys-color-on-surface-variant, #5F6368)" }}>{tr("webdav.syncHistoryDesc")}</span>
            </span>
            <input type="checkbox" checked={syncHistory} disabled={disabled} onChange={(e) => toggleSyncHistory(e.target.checked)} style={{ width: 20, height: 20, flexShrink: 0, accentColor: "var(--md-sys-color-primary, var(--p-primary))" }} />
          </label>
        </div>

        {/* 按钮：2×2 等宽网格（第一行 上传/恢复，第二行 保存/测试） */}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
          <Button variant="secondary" disabled={disabled} onClick={() => void doUpload()} className="min-h-11 px-3" style={{ width: "100%", borderRadius: 14, background: "var(--md-sys-color-primary-container, #D6E2FF)", color: "var(--md-sys-color-on-primary-container, #041E49)", border: "none", fontWeight: 600 }}>
            {busy === "upload" ? tr("webdav.uploading") : tr("webdav.uploadNow")}
          </Button>
          <Button variant="secondary" disabled={disabled} onClick={() => void doRestore()} className="min-h-11 px-3" style={{ width: "100%", borderRadius: 14 }}>
            {busy === "restore" ? tr("webdav.restoring") : tr("webdav.restoreNow")}
          </Button>
          <Button variant="secondary" disabled={disabled} onClick={save} className="min-h-11 px-3" style={{ width: "100%", borderRadius: 14 }}>
            {busy === "save" ? tr("common.saving") : tr("webdav.save")}
          </Button>
          <Button variant="secondary" disabled={disabled} onClick={() => void test()} className="min-h-11 px-3" style={{ width: "100%", borderRadius: 14 }}>
            {busy === "test" ? tr("webdav.testing") : tr("webdav.testConnection")}
          </Button>
        </div>

        {/* WebDAV 浅色 M3 反馈卡：置于按钮区下方，不遮挡操作按钮与右侧控件，自动消失 */}
        {feedback && (
          <div
            role="status"
            aria-live="polite"
            style={{
              marginTop: 2,
              display: "flex",
              alignItems: "flex-start",
              gap: 8,
              padding: "10px 12px",
              borderRadius: 14,
              fontSize: 13,
              lineHeight: 1.4,
              // 浅色 tonal surface，主题无关，避免深色黑条；成功/失败仅做克制图标与边框区分
              background: feedback.ok ? "#F1F8F4" : "#FDF4F3",
              color: feedback.ok ? "#183A2A" : "#4A1D1B",
              border: `1px solid ${feedback.ok ? "rgba(28,120,84,0.34)" : "rgba(180,70,60,0.38)"}`,
              boxShadow: "0 1px 3px rgba(0,0,0,0.12), 0 1px 2px rgba(0,0,0,0.06)",
            }}
          >
            <span style={{ flexShrink: 0, marginTop: 1, display: "inline-flex", color: feedback.ok ? "#1C7854" : "#B4463C" }}>
              {feedback.ok ? <ICheck size={16} /> : <IInfo size={16} />}
            </span>
            <span style={{ minWidth: 0, wordBreak: "break-word" }}>{feedback.msg}</span>
          </div>
        )}

        {/* 状态回显槽：结果结论（去底部重复的“最近同步”时间） */}
        {statusText ? (
          <div style={{ marginTop: 4, fontSize: 12, color: "var(--md-sys-color-on-surface-variant, #5F6368)", textAlign: "left" }}>{statusText}</div>
        ) : null}
        {/* ③：后台自动同步非阻断状态徽标（仅在已配地址且开启自动同步时显示） */}
        {autoSyncOn && baseUrl.trim() ? (
          <div
            className="text-[12px]"
            role="status"
            aria-live="polite"
            style={{ marginTop: 4, display: "flex", alignItems: "center", gap: 6, textAlign: "left", color: "var(--md-sys-color-on-surface-variant, #5F6368)" }}
          >
            <span style={{ width: 8, height: 8, borderRadius: 999, background: autoSyncDot, display: "inline-block", flexShrink: 0 }} />
            {`${tr("webdav.autoSyncTitle")}: ${autoSyncLabel}`}
          </div>
        ) : null}
      </div>
        </div>
      </div>
    </div>
  );
}
