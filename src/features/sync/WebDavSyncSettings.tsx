// WebDAV 设置面板：作为「数据与诊断」下与「存储与诊断」平级的子栏目，行样式与公共设置行对齐；
// 「编辑 WebDAV 配置」行沿用「固定倍速」的“标题 + 全宽值框”布局，点击值框打开配置弹窗；
// 弹窗为设置页通用的居中弹窗（与「清理日志」同款：标题 + 正文 + 底部左「测试连接」右「确定」），
// 上传/恢复改为与「网络诊断」同款可点击行（无右侧箭头），移至自动同步开关上方。
import { useEffect, useState } from "react";
import { showToast, useAccount, useSourceState } from "../../shared/model/store";
import { tr } from "../../shared/i18n";
import { Button, Input } from "../../shared/ui/ios/controls";
import { DialogHeader, Modal, Toggle } from "../../shared/ui/ui";
import { IChevR, ICloudDownload, IClock, IEye, IEyeOff, IHeart, IHistory, ISliders, IUpload } from "../../shared/ui/icons";
import {
  buildConfig,
  readPublicConfig,
  secureAvailable,
  secureLoadCredentials,
  secureSaveCredentials,
  webdavTest,
  writePublicConfig,
} from "./webdavApi";
import { runWebdavRestore, uploadNow } from "./webdavSync";
import { ensureAutoSyncStarted, getAutoSyncState, type AutoSyncState } from "./webdavAutoSync";

export default function WebDavSyncSettings({ onConfigChange }: { onConfigChange?: () => void }) {
  const notify = (msg: string, ok: boolean) => showToast(msg, ok ? "ok" : "info", "webdav");
  const { mergePeerLibraries, mergePeerLibrary } = useAccount();
  const { sourceState, refreshSourceState } = useSourceState();
  const cfg0 = readPublicConfig();
  const cred0 = secureLoadCredentials();
  const [baseUrl, setBaseUrl] = useState(cfg0.baseUrl);
  const [remoteDir, setRemoteDir] = useState(cfg0.remoteDir);
  const [username, setUsername] = useState(cred0.username);
  const [password, setPassword] = useState(cred0.password);
  const [showPw, setShowPw] = useState(false);
  const [allowInvalid, setAllowInvalid] = useState(cfg0.allowInvalidCerts);
  const [autoSync, setAutoSync] = useState(cfg0.autoSync !== false);
  const [syncHistory, setSyncHistory] = useState(cfg0.syncHistory !== false);
  const [syncFavorites, setSyncFavorites] = useState(cfg0.syncFavorites !== false);
  const [busy, setBusy] = useState<"" | "save" | "test" | "upload" | "restore">("");
  const [lastSyncAt, setLastSyncAt] = useState(cfg0.lastSyncAt);
  const [lastResult, setLastResult] = useState(cfg0.lastResult);
  const [autoSyncState, setAutoSyncState] = useState<AutoSyncState>(() => getAutoSyncState());
  const [editorOpen, setEditorOpen] = useState(false);
  const autoSyncOn = autoSync;

  const secureOk = secureAvailable();
  const disabled = busy !== "" || !secureOk;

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
      syncFavorites,
    });
    if (secureAvailable()) secureSaveCredentials(username, password);
    onConfigChange?.();
    return eff;
  };

  useEffect(() => {
    ensureAutoSyncStarted();
  }, []);

  useEffect(() => {
    const on = (e: Event) => {
      const s = (e as CustomEvent<{ state?: AutoSyncState }>).detail?.state;
      if (s) setAutoSyncState(s);
    };
    window.addEventListener("hg:webdav-autosync-status", on);
    return () => window.removeEventListener("hg:webdav-autosync-status", on);
  }, []);

  const toggleAutoSync = (v: boolean) => {
    setAutoSync(v);
    writePublicConfig({ autoSync: v });
    onConfigChange?.();
  };
  const toggleSyncHistory = (v: boolean) => {
    setSyncHistory(v);
    writePublicConfig({ syncHistory: v });
    onConfigChange?.();
  };
  const toggleSyncFavorites = (v: boolean) => {
    setSyncFavorites(v);
    writePublicConfig({ syncFavorites: v });
    onConfigChange?.();
  };

  const openEditor = () => {
    const cur = readPublicConfig();
    const cred = secureLoadCredentials();
    setBaseUrl(cur.baseUrl);
    setUsername(cred.username);
    setPassword(cred.password);
    setShowPw(false);
    setEditorOpen(true);
  };

  const closeEditor = () => {
    if (busy) return;
    const cur = readPublicConfig();
    const cred = secureLoadCredentials();
    setBaseUrl(cur.baseUrl);
    setUsername(cred.username);
    setPassword(cred.password);
    setEditorOpen(false);
  };

  const save = () => {
    setBusy("save");
    try {
      writePublicConfig({ baseUrl: baseUrl.trim(), remoteDir: remoteDir.trim(), allowInvalidCerts: allowInvalid });
      onConfigChange?.();
      const ok = secureSaveCredentials(username, password);
      notify(ok ? tr("webdav.saved") : tr("webdav.secureUnavailable"), ok);
      if (ok) setEditorOpen(false);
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
      const r = await uploadNow({ ...applyCurrentDraft(), syncHistory: true, syncFavorites, manual: true });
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
      const { ok, label } = await runWebdavRestore({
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
            mergePeerLibrary(b);
          } catch {
            /* 同上 */
          }
        },
      });
      refreshSourceState();
      refreshStatus();
      notify(label, ok);
    } finally {
      setBusy("");
    }
  };

  const fmtTime = (ms: number) =>
    ms > 0 ? new Date(ms).toLocaleString() : tr("webdav.neverSynced");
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
  const statusText = lastResult ? resultLabel(lastResult) : "";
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

  const syncDesc = [
    baseUrl.trim() && lastSyncAt > 0 ? `${tr("webdav.lastSync")}: ${fmtTime(lastSyncAt)}` : "",
    statusText,
  ].filter(Boolean).join("  ");

  const fieldClass = "w-full min-w-0";
  const eyeBtnClass = "absolute right-1 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-11 h-11 min-w-11 min-h-11 p-0 border-0 rounded-full bg-transparent shadow-none text-mut";

  const editorBody = (
    <>
      <DialogHeader
        title={tr("webdav.editConfig")}
        onClose={closeEditor}
        closeDisabled={busy !== ""}
      />
      <div className="ios-confirm-body">
        <div className="space-y-3">
          <Input
            aria-label={tr("webdav.serverUrl")}
            placeholder={tr("webdav.serverUrl")}
            type="text"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={baseUrl}
            disabled={disabled}
            className={fieldClass}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
          <Input
            aria-label={tr("webdav.username")}
            placeholder={tr("webdav.username")}
            type="text"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={username}
            disabled={disabled}
            className={fieldClass}
            onChange={(e) => setUsername(e.target.value)}
          />
          <div className="relative">
            <Input
              aria-label={tr("webdav.password")}
              placeholder={tr("webdav.password")}
              type={showPw ? "text" : "password"}
              autoComplete="new-password"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={password}
              disabled={disabled}
              className={fieldClass}
              style={{ paddingRight: 52 }}
              onChange={(e) => setPassword(e.target.value)}
            />
            <Button
              type="button"
              aria-label={tr("webdav.showPassword")}
              aria-pressed={showPw}
              onClick={() => setShowPw((v) => !v)}
              disabled={disabled}
              className={eyeBtnClass}
            >
              {showPw ? <IEyeOff size={20} /> : <IEye size={20} />}
            </Button>
          </div>
        </div>
      </div>
      <div className="ios-confirm-actions">
        <Button
          type="button"
          variant="secondary"
          disabled={disabled}
          onClick={() => void test()}
        >
          {busy === "test" ? tr("webdav.testing") : tr("webdav.testConnection")}
        </Button>
        <Button
          type="button"
          variant="primary"
          disabled={disabled}
          onClick={save}
        >
          {busy === "save" ? tr("common.saving") : tr("webdav.confirm")}
        </Button>
      </div>
    </>
  );

  return (
    <>
      {!secureOk && (
        <div className="ios-settings-row text-[12px] text-mut">{tr("webdav.secureUnavailable")}</div>
      )}

      <div className="ios-settings-row ios-select-row">
        <span className="ios-setting-icon" aria-hidden="true"><ISliders size={16} /></span>
        <div className="flex-1 min-w-0">
          <div className="text-[14px] text-on">{tr("webdav.editConfig")}</div>
          <div className="text-[12px] text-mut break-words">{syncDesc || tr("webdav.desc")}</div>
        </div>
        <div className="min-w-0 ios-select-control">
          <Button
            type="button"
            className="ios-input source-select-trigger"
            aria-label={tr("webdav.editConfig")}
            aria-haspopup="dialog"
            disabled={!secureOk}
            onClick={openEditor}
          >
            <span className="min-w-0 truncate">{baseUrl.trim() || tr("webdav.serverUrl")}</span>
            <IChevR size={16} className="text-mut" aria-hidden="true" />
          </Button>
        </div>
      </div>

      <Button
        type="button"
        disabled={disabled}
        onClick={() => void doUpload()}
        aria-label={tr("webdav.syncNow")}
        className="ios-settings-row text-left pressable disabled:opacity-60"
      >
        <span className="ios-setting-icon" aria-hidden="true"><IUpload size={16} /></span>
        <div className="flex-1 min-w-0">
          <div className="text-[14px] text-on">{busy === "upload" ? tr("webdav.uploading") : tr("webdav.syncNow")}</div>
          <div className="text-[12px] text-mut break-words">{tr("webdav.syncNowDesc")}</div>
        </div>
      </Button>
      <Button
        type="button"
        disabled={disabled}
        onClick={() => void doRestore()}
        aria-label={tr("webdav.restoreCloud")}
        className="ios-settings-row text-left pressable disabled:opacity-60"
      >
        <span className="ios-setting-icon" aria-hidden="true"><ICloudDownload size={16} /></span>
        <div className="flex-1 min-w-0">
          <div className="text-[14px] text-on">{busy === "restore" ? tr("webdav.restoring") : tr("webdav.restoreCloud")}</div>
          <div className="text-[12px] text-mut break-words">{tr("webdav.restoreCloudDesc")}</div>
        </div>
      </Button>

      <div className="ios-settings-row">
        <span className="ios-setting-icon" aria-hidden="true"><IClock size={16} /></span>
        <div className="flex-1 min-w-0">
          <div className="text-[14px] text-on">{tr("webdav.autoSyncTitle")}</div>
          <div className="text-[12px] text-mut break-words">{tr("webdav.autoSyncDesc")}</div>
        </div>
        <Toggle on={autoSync} disabled={disabled} label={tr("webdav.autoSyncTitle")} onChange={toggleAutoSync} />
      </div>
      <div className="ios-settings-row">
        <span className="ios-setting-icon" aria-hidden="true"><IHistory size={16} /></span>
        <div className="flex-1 min-w-0">
          <div className="text-[14px] text-on">{tr("webdav.syncHistory")}</div>
          <div className="text-[12px] text-mut break-words">{tr("webdav.syncHistoryDesc")}</div>
        </div>
        <Toggle on={syncHistory} disabled={disabled} label={tr("webdav.syncHistory")} onChange={toggleSyncHistory} />
      </div>
      <div className="ios-settings-row">
        <span className="ios-setting-icon" aria-hidden="true"><IHeart size={16} /></span>
        <div className="flex-1 min-w-0">
          <div className="text-[14px] text-on">{tr("webdav.syncFavorites")}</div>
          <div className="text-[12px] text-mut break-words">{tr("webdav.syncFavoritesDesc")}</div>
        </div>
        <Toggle on={syncFavorites} disabled={disabled} label={tr("webdav.syncFavorites")} onChange={toggleSyncFavorites} />
      </div>
      {autoSyncOn && baseUrl.trim() ? (
        <div className="ios-settings-row items-center gap-2 text-[12px] text-mut" role="status" aria-live="polite">
          <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 999, background: autoSyncDot, display: "inline-block", flexShrink: 0 }} />
          {`${tr("webdav.autoSyncTitle")}: ${autoSyncLabel}`}
        </div>
      ) : null}

      <Modal
        open={editorOpen}
        onClose={closeEditor}
        label={tr("webdav.editConfig")}
        width={420}
        dismissible={busy === ""}
        confirmDialog
      >
        {editorBody}
      </Modal>
    </>
  );
}
