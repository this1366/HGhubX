import { useEffect, useState } from "react";
import { Modal, Toggle } from "../../shared/ui/ui";
import { Button, Input } from "../../shared/ui/ios/controls";
import { IEye, IEyeOff } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { showToast } from "../../shared/model/store";
import {
  readPublicConfig,
  writePublicConfig,
  secureAvailable,
  secureSaveCredentials,
  secureLoadCredentials,
} from "./webdavApi";

/**
 * 独立 WebDAV 内容设置弹窗：自带受控开关（open/onClose），直接复用底层 webdavApi 读写与校验
 * （readPublicConfig / writePublicConfig / secure*Credentials），不依赖「设置 > 存储 > WebDAV」
 * 页内组件（WebDavSyncSettings）的挂载状态与卸载清理，故该设置小栏目被删除/重构后本弹窗仍可用。
 */
export default function WebDavContentDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [baseUrl, setBaseUrl] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [allowInvalid, setAllowInvalid] = useState(true);
  const [autoSync, setAutoSync] = useState(false);
  const [syncHistory, setSyncHistory] = useState(true);
  const [showAcc, setShowAcc] = useState(false);
  const [showPw, setShowPw] = useState(false);
  const [busy, setBusy] = useState(false);
  const secureOk = secureAvailable();

  // 每次打开重新从同一份存储读取，避免与设置页共用组件生命周期导致的脏状态。
  useEffect(() => {
    if (!open) return;
    const c = readPublicConfig();
    setBaseUrl(c.baseUrl);
    setAllowInvalid(c.allowInvalidCerts !== false);
    setAutoSync(c.autoSync === true);
    setSyncHistory(c.syncHistory !== false);
    const cr = secureLoadCredentials();
    setUsername(cr.username);
    setPassword(cr.password);
  }, [open]);

  const save = () => {
    setBusy(true);
    try {
      // 仅落盘内容相关字段；remoteDir 等未提交字段由 writePublicConfig 合并保留。
      writePublicConfig({ baseUrl: baseUrl.trim(), allowInvalidCerts: allowInvalid, autoSync, syncHistory });
      const ok = secureSaveCredentials(username, password);
      showToast(ok ? tr("webdav.saved") : tr("webdav.secureUnavailable"), ok ? "ok" : "info", "webdav");
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const fieldCls = "flex flex-col gap-1 rounded-xl px-3 py-2";
  const rowCls = "flex items-center justify-between gap-3 rounded-2xl px-3.5 py-3";
  const fieldStyle = { background: "var(--md-sys-color-surface-container-high, var(--p-s2))" } as const;
  const eyeCls = "absolute right-1 top-1/2 -translate-y-1/2 grid place-items-center text-primary";
  const eyeStyle = { width: 36, height: 36, padding: 0, border: "none", background: "transparent", cursor: "pointer" } as const;
  const inputStyle = { width: "100%", boxSizing: "border-box" as const, background: "transparent", border: "none", boxShadow: "none" };
  const inputPwStyle = { ...inputStyle, paddingRight: 44 };

  return (
    <Modal open={open} onClose={onClose} label={tr("webdav.title")} width={360}>
      <div className="flex flex-col gap-3 p-1">
        <div className="text-[16px] font-bold text-on">{tr("webdav.title")}</div>
        {!secureOk && (
          <div className="text-[12px] text-mut">{tr("webdav.secureUnavailable")}</div>
        )}

        <div className={fieldCls} style={fieldStyle}>
          <label className="text-[12px] text-mut">{tr("webdav.serverUrl")}</label>
          <Input
            aria-label={tr("webdav.serverUrl")}
            type="text"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={baseUrl}
            style={inputStyle}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        </div>

        <div className={fieldCls} style={fieldStyle}>
          <label className="text-[12px] text-mut">{tr("webdav.username")}</label>
          <div className="relative">
            <Input
              aria-label={tr("webdav.username")}
              type={showAcc ? "text" : "password"}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={username}
              disabled={!secureOk}
              style={inputPwStyle}
              onChange={(e) => setUsername(e.target.value)}
            />
            <button type="button" aria-label={tr("webdav.showAccount")} onClick={() => setShowAcc((v) => !v)} className={eyeCls} style={eyeStyle}>
              {showAcc ? <IEyeOff size={18} /> : <IEye size={18} />}
            </button>
          </div>
        </div>

        <div className={fieldCls} style={fieldStyle}>
          <label className="text-[12px] text-mut">{tr("webdav.password")}</label>
          <div className="relative">
            <Input
              aria-label={tr("webdav.password")}
              type={showPw ? "text" : "password"}
              autoComplete="new-password"
              value={password}
              disabled={!secureOk}
              style={inputPwStyle}
              onChange={(e) => setPassword(e.target.value)}
            />
            <button type="button" aria-label={tr("webdav.showPassword")} onClick={() => setShowPw((v) => !v)} className={eyeCls} style={eyeStyle}>
              {showPw ? <IEyeOff size={18} /> : <IEye size={18} />}
            </button>
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <div className={rowCls} style={fieldStyle}>
            <span className="min-w-0">
              <span className="block text-[13px] text-on">{tr("webdav.autoSyncTitle")}</span>
              <span className="block text-[12px] text-mut">{tr("webdav.autoSyncToggleDesc")}</span>
            </span>
            <Toggle desktop on={autoSync} disabled={!secureOk} label={tr("webdav.autoSyncTitle")} onChange={setAutoSync} />
          </div>
          <div className={rowCls} style={fieldStyle}>
            <span className="min-w-0">
              <span className="block text-[13px] text-on">{tr("webdav.allowInvalidCerts")}</span>
              <span className="block text-[12px] text-mut">{tr("webdav.allowInvalidCertsDesc")}</span>
            </span>
            <Toggle desktop on={allowInvalid} label={tr("webdav.allowInvalidCerts")} onChange={setAllowInvalid} />
          </div>
          <div className={rowCls} style={fieldStyle}>
            <span className="min-w-0">
              <span className="block text-[13px] text-on">{tr("webdav.syncHistory")}</span>
              <span className="block text-[12px] text-mut">{tr("webdav.syncHistoryDesc")}</span>
            </span>
            <Toggle desktop on={syncHistory} disabled={!secureOk} label={tr("webdav.syncHistory")} onChange={setSyncHistory} />
          </div>
        </div>

        <div className="mt-1 flex gap-3">
          <Button variant="secondary" onClick={onClose} className="flex-1 min-h-11">{tr("common.cancel")}</Button>
          <Button variant="secondary" disabled={busy || !secureOk} onClick={save} className="flex-1 min-h-11">
            {busy ? tr("common.saving") : tr("webdav.save")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
