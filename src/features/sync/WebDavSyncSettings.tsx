// Android 端手动 WebDAV 同步设置面板（仅在「设置 → 存储与诊断」内、isAndroid 时渲染）。
import { useState } from "react";
import { useToast } from "../../shared/model/store";
import { tr } from "../../shared/i18n";
import { Button, Input } from "../../shared/ui/ios/controls";
import { IGlobe, IEye, IEyeOff } from "../../shared/ui/icons";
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

export default function WebDavSyncSettings() {
  const toast = useToast();
  const cfg0 = readPublicConfig();
  const cred0 = secureLoadCredentials();
  const [baseUrl, setBaseUrl] = useState(cfg0.baseUrl);
  const [remoteDir, setRemoteDir] = useState(cfg0.remoteDir);
  const [username, setUsername] = useState(cred0.username);
  const [password, setPassword] = useState(cred0.password);
  const [showPw, setShowPw] = useState(false);
  const [allowInvalid, setAllowInvalid] = useState(cfg0.allowInvalidCerts);
  const [busy, setBusy] = useState<"" | "save" | "test" | "upload" | "restore">("");
  const [lastSyncAt, setLastSyncAt] = useState(cfg0.lastSyncAt);
  const [lastResult, setLastResult] = useState(cfg0.lastResult);

  const secureOk = secureAvailable();
  const disabled = busy !== "" || !secureOk;
  const scope = { baseUrl, remoteDir, allowInvalidCerts: allowInvalid };

  const save = () => {
    setBusy("save");
    try {
      writePublicConfig({ baseUrl: baseUrl.trim(), remoteDir: remoteDir.trim(), allowInvalidCerts: allowInvalid });
      const ok = secureSaveCredentials(username, password);
      toast(ok ? tr("webdav.saved") : tr("webdav.secureUnavailable"), ok ? "ok" : "info");
    } finally {
      setBusy("");
    }
  };

  const test = async () => {
    setBusy("test");
    try {
      const res = await webdavTest(buildConfig(scope));
      toast(
        res.ok
          ? tr("webdav.testOk")
          : res.status === 401 || res.status === 403
            ? tr("webdav.authFail")
            : tr("webdav.connFail"),
        res.ok ? "ok" : "info",
      );
    } catch (e) {
      toast(String((e as Error)?.message || e) || tr("webdav.connFail"), "info");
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
      const r = await uploadNow(scope);
      refreshStatus();
      const label = r.ok
        ? tr("webdav.uploadDone") + (r.detail?.sourceCount != null ? ` · ${r.detail.sourceCount}` : "")
        : r.message === "webdav.busy"
          ? tr("webdav.busy")
          : r.message === "webdav.noUrl"
            ? tr("webdav.noUrl")
            : tr("webdav.uploadFail");
      toast(label, r.ok ? "ok" : "info");
    } finally {
      setBusy("");
    }
  };

  const doRestore = async () => {
    setBusy("restore");
    try {
      const r = await restoreNow(scope);
      refreshStatus();
      const label = r.ok
        ? tr("webdav.restoreDone")
        : r.message === "webdav.busy"
          ? tr("webdav.busy")
          : r.message === "webdav.noUrl"
            ? tr("webdav.noUrl")
            : tr("webdav.restoreFail");
      toast(label, r.ok ? "ok" : "info");
    } finally {
      setBusy("");
    }
  };

  const fmtTime = (ms: number) =>
    ms > 0 ? new Date(ms).toLocaleString() : tr("webdav.neverSynced");
  const statusText = lastResult
    ? lastResult === "ok"
      ? `${tr("webdav.lastSync")}: ${fmtTime(lastSyncAt)}`
      : `${tr("webdav.lastSync")}: ${fmtTime(lastSyncAt)} · ${lastResult}`
    : `${tr("webdav.lastSync")}: ${fmtTime(lastSyncAt)}`;

  return (
    <div className="ios-settings-column webdav-sync-panel" style={{ gap: 8, padding: "4px 0" }}>
      <div className="ios-settings-row items-center" style={{ cursor: "default" }}>
        <span className="ios-setting-icon" aria-hidden="true">
          <IGlobe size={16} />
        </span>
        <div className="flex-1 min-w-0">
          <div className="text-[14px] text-on">{tr("webdav.title")}</div>
          <div className="text-[12px] text-mut">{tr("webdav.desc")}</div>
        </div>
      </div>

      {!secureOk && (
        <div className="ios-settings-row" style={{ cursor: "default" }}>
          <div className="text-[12px] text-mut">{tr("webdav.secureUnavailable")}</div>
        </div>
      )}

      <div style={{ padding: "2px 12px" }}>
        <label className="text-[12px] text-mut">{tr("webdav.serverUrl")}</label>
        <Input
          aria-label={tr("webdav.serverUrl")}
          type="text"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="https://nas.example.com/dav"
          value={baseUrl}
          disabled={disabled}
          onChange={(e) => setBaseUrl(e.target.value)}
        />
        <label className="text-[12px] text-mut" style={{ marginTop: 10, display: "block" }}>{tr("webdav.remoteDir")}</label>
        <Input
          aria-label={tr("webdav.remoteDir")}
          type="text"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="HGhubX"
          value={remoteDir}
          disabled={disabled}
          onChange={(e) => setRemoteDir(e.target.value)}
        />
        <label className="text-[12px] text-mut" style={{ marginTop: 10, display: "block" }}>{tr("webdav.username")}</label>
        <Input
          aria-label={tr("webdav.username")}
          type="text"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={username}
          disabled={disabled}
          onChange={(e) => setUsername(e.target.value)}
        />
        <label className="text-[12px] text-mut" style={{ marginTop: 10, display: "block" }}>{tr("webdav.password")}</label>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <Input
            aria-label={tr("webdav.password")}
            type={showPw ? "text" : "password"}
            autoComplete="new-password"
            value={password}
            disabled={disabled}
            style={{ flex: 1, minWidth: 0 }}
            onChange={(e) => setPassword(e.target.value)}
          />
          <Button type="button" aria-label={tr("webdav.showPassword")} onClick={() => setShowPw((v) => !v)} disabled={disabled}>
            {showPw ? <IEyeOff size={18} /> : <IEye size={18} />}
          </Button>
        </div>

        <label className="ios-settings-row" style={{ marginTop: 12, display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={allowInvalid}
            disabled={disabled}
            onChange={(e) => setAllowInvalid(e.target.checked)}
          />
          <span className="text-[13px] text-on">{tr("webdav.allowInvalidCerts")}</span>
        </label>

        <div className="text-[12px] text-mut" style={{ marginTop: 10 }}>{statusText}</div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
          <Button variant="secondary" disabled={disabled} onClick={save} className="min-h-11 px-3">
            {busy === "save" ? tr("common.saving") : tr("webdav.save")}
          </Button>
          <Button variant="secondary" disabled={disabled} onClick={() => void test()} className="min-h-11 px-3">
            {busy === "test" ? tr("webdav.testing") : tr("webdav.testConnection")}
          </Button>
          <Button variant="primary" disabled={disabled} onClick={() => void doUpload()} className="min-h-11 px-3">
            {busy === "upload" ? tr("webdav.uploading") : tr("webdav.uploadNow")}
          </Button>
          <Button variant="secondary" disabled={disabled} onClick={() => void doRestore()} className="min-h-11 px-3">
            {busy === "restore" ? tr("webdav.restoring") : tr("webdav.restoreNow")}
          </Button>
        </div>
      </div>
    </div>
  );
}
